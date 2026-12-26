/**
 * AWS connect PR B, end to end through the real discovery service: the
 * organization's connection is replaced (same AWS account, role ARN and region,
 * new row) while a scan that started under the old one is mid-run, inside its
 * cost step. The stale scan commits nothing more; it closes only its own job
 * and run rows (only while still running), with the existing approved texts;
 * the new connection's job row is untouched. Same harness as
 * awsResourceDiscovery.cost-run-record.test.ts. Placeholders only.
 */
import { Client, Pool } from 'pg';
import { AWSResourceDiscoveryService } from '../awsResourceDiscovery';
import { AWSClientFactory } from '../aws-client-factory.service';
import { connectPlaceholderAccount, removePlaceholderAccounts, stubScanSource, PLACEHOLDER_ACCOUNT_ROW } from './helpers/scan-source';
import costOptimizationService from '../cost-optimization.service';
import { LeaseLostError } from '../scan-lease';
import * as scanLease from '../scan-lease';
import { DISCOVERY_INTERRUPTED_MESSAGE } from '../scan-session';
import { DISCOVERY_WARNING_CONNECTION_CHANGED } from '../discovery-warnings';
import { withConnectionChange } from '../aws-connection-fence';
import { organizationService } from '../organization.service';
import { CostAnalysisRunsRepository } from '../../repositories/cost-analysis-runs.repository';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});
const createdOrgIds: string[] = [];

async function insertOrg(): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $2, $1, 'free', 'free') RETURNING id`,
    [`Connection Change Org ${suffix}`, `connection-change-org-${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  await connectPlaceholderAccount(pool, rows[0].id);
  return rows[0].id;
}

/** B becomes active: the org's row replaced by one with the same account, role ARN and region (only the id differs). */
async function replaceConnection(orgId: string): Promise<void> {
  await withConnectionChange(pool, orgId, async (c) => {
    const { rows } = await c.query(`DELETE FROM aws_accounts WHERE org_id = $1 RETURNING account_id, region`, [orgId]);
    await c.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status) VALUES ($1, $2, $3, 'placeholder-external-id', $4, 'active')`,
      [orgId, PLACEHOLDER_ACCOUNT_ROW.role_arn, rows[0].account_id, rows[0].region]
    );
  });
}

function mockClients() {
  stubScanSource();
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({
    enabled: true, region: 'us-east-1', costExplorer: {}, ec2: {}, rds: {}, s3: {}, cloudWatch: {}, lambda: {}, ecs: {}, elb: {}, eks: {},
    dynamodb: {}, cloudFront: {}, apiGateway: {}, elastiCache: {}, sqs: {}, sns: {}, iam: {}, resourceExplorer: {},
  } as any);
}

const finding = { resource_id: 'i-1234567890abcdef0', resource_name: 'x', resource_type: 'EC2', issue: 'Idle Instance', description: 'x', potential_savings: 1, severity: 'LOW', aws_region: 'us-east-1', metadata: {} } as any;

afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  if (createdOrgIds.length > 0) {
    await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [createdOrgIds]);
    await removePlaceholderAccounts(pool, createdOrgIds);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  }
  await pool.end();
});

describe('discovery: the connection changes mid-scan', () => {
  it('the stale scan writes nothing more; its own job and run are closed with the approved texts; the new connection\'s job row is untouched', async () => {
    const orgId = await insertOrg();
    mockClients();
    let newJobId = '';
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockImplementation(async () => {
      // B becomes active while A's scan is in its cost step, and B's first job already exists.
      await replaceConnection(orgId);
      newJobId = (await pool.query(
        `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, completed_at, resource_types, regions) VALUES ($1, 'completed', NOW(), NOW(), '{}', '{}') RETURNING id`,
        [orgId]
      )).rows[0].id;
      return { observations: [{ issue: 'Idle Instance', success: true, recommendations: [finding] }], riRecommendations: [], riSucceeded: true, homeRegion: 'us-east-1' };
    });
    const newJobBefore = async () => (await pool.query(`SELECT * FROM resource_discovery_jobs WHERE id = $1`, [newJobId])).rows[0];

    await expect(new AWSResourceDiscoveryService(pool).discoverAllResources(orgId)).rejects.toMatchObject({ reason: 'account_changed' });

    // Nothing from the stale scan after the change.
    expect((await pool.query(`SELECT count(*)::int AS n FROM cost_recommendations WHERE organization_id = $1`, [orgId])).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT count(*)::int AS n FROM aws_account_regions WHERE organization_id = $1 AND last_scan_status IS NOT NULL`, [orgId])).rows[0].n).toBe(0);
    // Its own job: failed, with the approved interrupted text and the unrendered code.
    const jobs = (await pool.query(`SELECT * FROM resource_discovery_jobs WHERE organization_id = $1 AND id <> $2`, [orgId, newJobId])).rows;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: 'failed', error_message: DISCOVERY_INTERRUPTED_MESSAGE });
    if ('warnings' in jobs[0]) expect(jobs[0].warnings).toEqual([DISCOVERY_WARNING_CONNECTION_CHANGED]);
    // Its own cost run: interrupted.
    const runs = (await pool.query(`SELECT status FROM cost_analysis_runs WHERE organization_id = $1`, [orgId])).rows;
    expect(runs.map((r) => r.status)).toEqual(['interrupted']);
    // The new connection's job row: exactly as B wrote it.
    expect(await newJobBefore()).toMatchObject({ status: 'completed', error_message: null });
  });

  it('the workspace is deleted mid-scan (soft-delete PR 1): nothing more is written, and only the scan\'s own rows are closed', async () => {
    const orgId = await insertOrg();
    mockClients();
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockImplementation(async () => {
      await organizationService.deleteOrganization(orgId, '00000000-0000-4000-8000-0000000000b1');
      return { observations: [{ issue: 'Idle Instance', success: true, recommendations: [finding] }], riRecommendations: [], riSucceeded: true, homeRegion: 'us-east-1' };
    });
    await expect(new AWSResourceDiscoveryService(pool).discoverAllResources(orgId)).rejects.toMatchObject({ reason: 'account_changed' });
    expect((await pool.query(`SELECT status FROM aws_accounts WHERE org_id = $1`, [orgId])).rows).toEqual([{ status: 'disconnected' }]);
    expect((await pool.query(`SELECT count(*)::int AS n FROM cost_recommendations WHERE organization_id = $1`, [orgId])).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT status, error_message FROM resource_discovery_jobs WHERE organization_id = $1`, [orgId])).rows)
      .toEqual([{ status: 'failed', error_message: DISCOVERY_INTERRUPTED_MESSAGE }]);
    expect((await pool.query(`SELECT status FROM cost_analysis_runs WHERE organization_id = $1`, [orgId])).rows).toEqual([{ status: 'interrupted' }]);
  });

  it('the change lands after the last fenced write: the job\'s final status is fenced too, so it is never marked completed', async () => {
    const orgId = await insertOrg();
    mockClients();
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({ observations: [], riRecommendations: [], riSucceeded: false, homeRegion: 'us-east-1' });
    // The connection changes right after the home-region status step, the last fenced
    // write before the job's final status update.
    const discovery = new AWSResourceDiscoveryService(pool);
    const realRecord = (discovery as any).recordHomeRegionStatus.bind(discovery);
    jest.spyOn(discovery as any, 'recordHomeRegionStatus').mockImplementation(async (...args: unknown[]) => {
      await realRecord(...args);
      await replaceConnection(orgId);
    });
    await expect(discovery.discoverAllResources(orgId)).rejects.toMatchObject({ reason: 'account_changed' });
    const jobs = (await pool.query(`SELECT status, error_message FROM resource_discovery_jobs WHERE organization_id = $1`, [orgId])).rows;
    expect(jobs).toEqual([{ status: 'failed', error_message: DISCOVERY_INTERRUPTED_MESSAGE }]);
  });

  it('a newer scan already closed the stale job: the stale worker does not overwrite that row', async () => {
    const orgId = await insertOrg();
    mockClients();
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockImplementation(async () => {
      await replaceConnection(orgId);
      // A newer scan's recovery closed every running job before the stale worker finished.
      await pool.query(`UPDATE resource_discovery_jobs SET status = 'failed', error_message = 'closed by the newer scan' WHERE organization_id = $1 AND status = 'running'`, [orgId]);
      return { observations: [{ issue: 'Idle Instance', success: true, recommendations: [finding] }], riRecommendations: [], riSucceeded: true, homeRegion: 'us-east-1' };
    });
    await expect(new AWSResourceDiscoveryService(pool).discoverAllResources(orgId)).rejects.toBeInstanceOf(LeaseLostError);
    const jobs = (await pool.query(`SELECT error_message FROM resource_discovery_jobs WHERE organization_id = $1`, [orgId])).rows;
    expect(jobs).toEqual([{ error_message: 'closed by the newer scan' }]);
  });
});

/**
 * AWS connect PR C (C-a), L3: a worker whose connection is no longer the active one
 * creates no job row and no cost run. The job row and the lease's link to it are
 * written in one fenced transaction after the scan lease is taken.
 */
describe('discovery: a stale worker creates no job row (L3)', () => {
  const jobCount = async (orgId: string) =>
    (await pool.query(`SELECT count(*)::int AS n FROM resource_discovery_jobs WHERE organization_id = $1`, [orgId])).rows[0].n;
  const runCount = async (orgId: string) =>
    (await pool.query(`SELECT count(*)::int AS n FROM cost_analysis_runs WHERE organization_id = $1`, [orgId])).rows[0].n;

  it('the connection changes after the scan lease is taken and before the job row: no job row and no cost run', async () => {
    const orgId = await insertOrg();
    mockClients();
    const analyze = jest.spyOn(costOptimizationService, 'analyzeAllResources');
    const discovery = new AWSResourceDiscoveryService(pool);
    const realRecover = (discovery as any).recoverInterruptedCostRuns.bind(discovery);
    jest.spyOn(discovery as any, 'recoverInterruptedCostRuns').mockImplementation(async (...args: unknown[]) => {
      await realRecover(...args);
      await replaceConnection(orgId);
    });
    await expect(discovery.discoverAllResources(orgId)).rejects.toMatchObject({ reason: 'account_changed' });
    expect(await jobCount(orgId)).toBe(0);
    expect(await runCount(orgId)).toBe(0);
    expect(analyze).not.toHaveBeenCalled();
  });

  it('concurrent: a change holding the connection lock makes the job-row transaction wait; after it commits, no job row is created', async () => {
    const orgId = await insertOrg();
    mockClients();
    const discovery = new AWSResourceDiscoveryService(pool);
    const realRecover = (discovery as any).recoverInterruptedCostRuns.bind(discovery);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let change: Promise<void> | undefined;
    jest.spyOn(discovery as any, 'recoverInterruptedCostRuns').mockImplementation(async (...args: unknown[]) => {
      await realRecover(...args);
      let entered!: () => void;
      const inside = new Promise<void>((resolve) => (entered = resolve));
      change = withConnectionChange(pool, orgId, async (c) => {
        const { rows } = await c.query(`DELETE FROM aws_accounts WHERE org_id = $1 RETURNING account_id, region`, [orgId]);
        await c.query(
          `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status) VALUES ($1, $2, $3, 'placeholder-external-id', $4, 'active')`,
          [orgId, PLACEHOLDER_ACCOUNT_ROW.role_arn, rows[0].account_id, rows[0].region]
        );
        entered();
        await held;
      });
      await inside;
    });
    let settled = false;
    const scan = discovery.discoverAllResources(orgId).then(
      () => { settled = true; return 'resolved'; },
      (error: unknown) => { settled = true; return error; }
    );
    try {
      const deadline = Date.now() + 10_000;
      while ((await pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)).rows[0].n === 0) {
        if (settled || Date.now() > deadline) throw new Error('the job-row transaction never waited for the connection lock');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(settled).toBe(false);
      expect(await jobCount(orgId)).toBe(0);
    } finally {
      // Always end the held change, so a failing run never leaves the lock (and the pool) held.
      release();
      await change;
    }
    expect(await scan).toMatchObject({ reason: 'account_changed' });
    expect(await jobCount(orgId)).toBe(0);
  }, 30_000);
});

/**
 * AWS connect PR C (C-a), L3: the discovery cost run is created under the scan
 * lease's fence. When that fence finds the lease lost, the scan stops there: no
 * cost run row, no detector runs (no AWS call), and the job is closed as interrupted.
 */
describe('discovery: the cost-run fence finds the lease lost (L3)', () => {
  it('the scan stops: no cost run, no detectors, the job is interrupted', async () => {
    const orgId = await insertOrg();
    mockClients();
    const analyze = jest.spyOn(costOptimizationService, 'analyzeAllResources');
    const realCreateFenced = CostAnalysisRunsRepository.prototype.createFenced;
    const createFenced = jest.spyOn(CostAnalysisRunsRepository.prototype, 'createFenced').mockImplementation(async function (this: CostAnalysisRunsRepository, ...args) {
      // The connection changes just before the cost run's fenced transaction.
      await replaceConnection(orgId);
      return realCreateFenced.apply(this, args);
    });
    await expect(new AWSResourceDiscoveryService(pool).discoverAllResources(orgId)).rejects.toMatchObject({ reason: 'account_changed' });
    expect(createFenced).toHaveBeenCalledTimes(1);
    expect(analyze).not.toHaveBeenCalled();
    expect((await pool.query(`SELECT count(*)::int AS n FROM cost_analysis_runs WHERE organization_id = $1`, [orgId])).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT count(*)::int AS n FROM cost_recommendations WHERE organization_id = $1`, [orgId])).rows[0].n).toBe(0);
    const jobs = (await pool.query(`SELECT status, error_message FROM resource_discovery_jobs WHERE organization_id = $1`, [orgId])).rows;
    expect(jobs).toEqual([{ status: 'failed', error_message: DISCOVERY_INTERRUPTED_MESSAGE }]);
  });
});

/**
 * AWS connect PR C (C-a), L3, as behaviour (multi-region PR-3, founder Q1 revert: this
 * replaces a static pin of the INSERT's exact text). Every statement the scan sends is
 * traced on its connection. The running job row must be created:
 *   - exactly once per scan, for the scan's own organization (tenant scope);
 *   - inside one transaction that ran the whole fence first (SET LOCAL limits, the
 *     organization's connection lock SHARED, the lease row FOR SHARE with this worker's
 *     token, the connection check), with no other write before it;
 *   - linked to the scan lease (linkScanLeaseJob) in that same transaction, with nothing
 *     else written after it, and committed only then;
 *   - with the scan's AWS account in that same INSERT (ruling Q1); an account that cannot
 *     be attributed, or a lease link that fails, rolls the transaction back: no row.
 * The stale-worker tests above prove the fence itself stops a changed connection.
 */
describe('the running job row is created only inside the fenced job-opening transaction (L3, behavioural)', () => {
  const SCAN_ACCOUNT = '123456789012'; // the account the placeholder role ARN names (helpers/scan-source.ts)
  interface Statement { client: unknown; text: string; values: unknown[]; rowCount: number | null; error: boolean }

  /** Records every statement any pg connection sends while the scan runs (the test's own included; filtered by connection). */
  function traceStatements(): Statement[] {
    const trace: Statement[] = [];
    const realQuery = Client.prototype.query as (...args: any[]) => any;
    jest.spyOn(Client.prototype, 'query').mockImplementation(function (this: unknown, ...args: any[]) {
      const [first, second] = args;
      const entry: Statement = {
        client: this,
        text: typeof first === 'string' ? first : String(first?.text ?? ''),
        values: Array.isArray(second) ? second : Array.isArray(first?.values) ? first.values : [],
        rowCount: null,
        error: false,
      };
      trace.push(entry);
      const result = realQuery.apply(this, args);
      if (result && typeof result.then === 'function') {
        result.then((r: any) => { entry.rowCount = r?.rowCount ?? null; }, () => { entry.error = true; });
      }
      return result;
    } as any);
    return trace;
  }

  const isJobInsert = (st: Statement) => /^\s*INSERT INTO resource_discovery_jobs\b/.test(st.text) && st.values[1] === 'running';
  const isWrite = (st: Statement) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(st.text);

  /** The transaction (BEGIN .. COMMIT/ROLLBACK) on the same connection that holds `statement`. */
  function transactionOf(trace: Statement[], statement: Statement) {
    const own = trace.filter((st) => st.client === statement.client);
    const at = own.indexOf(statement);
    let begin = at;
    while (begin >= 0 && own[begin].text.trim() !== 'BEGIN') begin--;
    let end = at;
    while (end < own.length && !['COMMIT', 'ROLLBACK'].includes(own[end].text.trim())) end++;
    return { begun: begin >= 0, before: own.slice(begin + 1, at), after: own.slice(at + 1, end), end: own[end]?.text.trim() };
  }

  const jobs = async (orgId: string) =>
    (await pool.query(`SELECT id, organization_id, status, aws_account_id FROM resource_discovery_jobs WHERE organization_id = $1 ORDER BY created_at`, [orgId])).rows;

  function quietScan() {
    mockClients();
    jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({ observations: [], riRecommendations: [], riSucceeded: true, homeRegion: 'us-east-1' });
  }

  it('one INSERT per scan, after the whole fence, carrying the organization and the scan\'s account, linked to the lease and committed in that same transaction', async () => {
    const orgId = await insertOrg();
    quietScan();
    const trace = traceStatements();
    await new AWSResourceDiscoveryService(pool).discoverAllResources(orgId).catch(() => undefined);
    jest.restoreAllMocks();

    const inserts = trace.filter(isJobInsert);
    expect(inserts).toHaveLength(1);
    const [insert] = inserts;
    // Tenant scope and attribution: in the INSERT itself (no later UPDATE writes the account).
    expect(insert.values[0]).toBe(orgId);
    expect(insert.text).toMatch(/\baws_account_id\b/);
    expect(insert.values).toContain(SCAN_ACCOUNT);
    expect(trace.some((st) => /UPDATE resource_discovery_jobs SET aws_account_id/.test(st.text))).toBe(false);

    const tx = transactionOf(trace, insert);
    expect(tx.begun).toBe(true);
    // The fence ran first, in this transaction, in its order; nothing was written before the INSERT.
    const before = tx.before.map((st) => st.text);
    const lock = before.findIndex((t) => /pg_advisory_xact_lock_shared/.test(t));
    const lease = before.findIndex((t) => /FROM aws_scan_leases[\s\S]*FOR SHARE/.test(t));
    expect(before.filter((t) => /^SET LOCAL statement_timeout/.test(t))).toHaveLength(1);
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lease).toBeGreaterThan(lock);
    expect(before.slice(lease + 1).some((t) => /FROM aws_accounts/.test(t))).toBe(true); // the connection check
    expect(tx.before.filter(isWrite)).toEqual([]);
    // Then only the lease link to this job, in the same transaction, and COMMIT.
    const [row] = await jobs(orgId);
    expect(tx.after.map((st) => st.text.replace(/\s+/g, ' ').trim().slice(0, 33))).toEqual(['UPDATE aws_scan_leases SET job_id']);
    expect(tx.after[0].values[tx.after[0].values.length - 1]).toBe(row.id);
    expect(tx.after[0].rowCount).toBe(1);
    expect(tx.end).toBe('COMMIT');
    // The committed row: this organization, this account.
    expect(row).toMatchObject({ organization_id: orgId, aws_account_id: SCAN_ACCOUNT });
  }, 60_000);

  it('an account that cannot be attributed: the transaction rolls back before any INSERT, and no job row is committed', async () => {
    const orgId = await insertOrg();
    quietScan();
    const discovery = new AWSResourceDiscoveryService(pool);
    const realOpen = (discovery as any).openDiscoveryJob.bind(discovery);
    jest.spyOn(discovery as any, 'openDiscoveryJob').mockImplementation(async (...args: unknown[]) => {
      args[5] = '12345'; // not twelve digits
      return realOpen(...args);
    });
    const trace = traceStatements();
    const error = await discovery.discoverAllResources(orgId).catch((e: unknown) => e);
    const analyzed = (costOptimizationService.analyzeAllResources as jest.Mock).mock.calls.length;
    jest.restoreAllMocks();
    expect(error).toMatchObject({ name: 'DiscoveryJobAttributionError' });
    expect(String((error as Error).message)).not.toMatch(/\d{5}/);
    expect(trace.some((st) => /INSERT INTO resource_discovery_jobs/.test(st.text))).toBe(false);
    expect(trace.some((st) => st.text.trim() === 'ROLLBACK')).toBe(true);
    expect(await jobs(orgId)).toEqual([]);
    expect(analyzed).toBe(0);
  }, 60_000);

  it('the lease link fails after the INSERT: the INSERT is rolled back with it, no job row is committed', async () => {
    const orgId = await insertOrg();
    quietScan();
    jest.spyOn(scanLease, 'linkScanLeaseJob').mockResolvedValue(false);
    const trace = traceStatements();
    await expect(new AWSResourceDiscoveryService(pool).discoverAllResources(orgId)).rejects.toMatchObject({ reason: 'lease_lost' });
    jest.restoreAllMocks();
    const insert = trace.find(isJobInsert)!;
    expect(insert).toBeDefined();
    expect(transactionOf(trace, insert).end).toBe('ROLLBACK');
    expect(await jobs(orgId)).toEqual([]);
  }, 60_000);

  it('existing jobs are never backfilled: a NULL account stays NULL; each new job carries its own', async () => {
    const orgId = await insertOrg();
    const old = (await pool.query(`INSERT INTO resource_discovery_jobs (organization_id, status) VALUES ($1, 'completed') RETURNING id`, [orgId])).rows[0].id;
    quietScan();
    await new AWSResourceDiscoveryService(pool).discoverAllResources(orgId).catch(() => undefined);
    quietScan();
    await new AWSResourceDiscoveryService(pool).discoverAllResources(orgId).catch(() => undefined);
    const rows = await jobs(orgId);
    expect(rows.map((r) => [r.id === old, r.aws_account_id])).toEqual([[true, null], [false, SCAN_ACCOUNT], [false, SCAN_ACCOUNT]]);
  }, 90_000);

  it('before admin migration 202612091400 (no column): the INSERT is the one it always was, and the job opens', async () => {
    const orgId = await insertOrg();
    quietScan();
    jest.spyOn(AWSResourceDiscoveryService.prototype as any, 'discoveryJobPr3Columns').mockResolvedValue({ regionHistory: false, awsAccountId: false });
    const trace = traceStatements();
    await new AWSResourceDiscoveryService(pool).discoverAllResources(orgId).catch(() => undefined);
    jest.restoreAllMocks();
    const [insert] = trace.filter(isJobInsert);
    expect(insert.text).not.toMatch(/aws_account_id/);
    expect(insert.values).not.toContain(SCAN_ACCOUNT);
    expect(transactionOf(trace, insert).end).toBe('COMMIT');
    expect((await jobs(orgId))[0]).toMatchObject({ organization_id: orgId, aws_account_id: null });
  }, 60_000);
});
