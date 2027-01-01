/**
 * M8 V1-B: which AWS account a piece of work runs in, with two accounts in one workspace.
 *
 *   1. The check (services/aws-account-selection.ts): only an active connection of the workspace
 *      itself, refused before any work, with one answer that names nothing.
 *   2. The jobs: every account is visited, each with its own lease, rows and failures.
 *   3. The weekly email and scheduled reports: the primary account.
 *   4. Static: nothing else may choose an account.
 *
 * As a role like devcontrol (row level security applies). Serial (jest.serial-files.js): it takes
 * the one-account keys off and puts them back.
 */
import { A, B, C, TwoAccountFixture, useAppRole } from './helpers/two-account-workspace';
const ROLE = `v1b_app_${process.pid}`;
const restoreOptions = useAppRole(ROLE);

import * as fs from 'fs';
import * as path from 'path';
import type { PoolClient } from 'pg';

/* eslint-disable @typescript-eslint/no-require-imports */
const { pool, requestContext } = require('../../config/database') as typeof import('../../config/database');
const { chosenAwsAccountId, workspaceTagSql } = require('../../config/aws-account-scope') as typeof import('../../config/aws-account-scope');
const { ensureSharedFixtureTable } = require('../../routes/__tests__/shared-fixture-tables') as typeof import('../../routes/__tests__/shared-fixture-tables');
const { AwsAccountNotInWorkspaceError, primaryAwsAccount, readEligibleAwsAccounts, runInAwsAccount, runInPrimaryAwsAccount } =
  require('../aws-account-selection') as typeof import('../aws-account-selection');
const { ResourceDiscoveryJob } = require('../../jobs/resourceDiscovery.job') as typeof import('../../jobs/resourceDiscovery.job');
const { runCostAnomalyDaily } = require('../../jobs/cost-anomaly-daily.job') as typeof import('../../jobs/cost-anomaly-daily.job');
const { RiskTrackingService } = require('../risk-tracking.service') as typeof import('../risk-tracking.service');
const riskTracking = require('../risk-tracking.service') as typeof import('../risk-tracking.service');
const { discoveryJobName } = require('../scan-session') as typeof import('../scan-session');
const { PlatformAwsCredentialsUnavailableError } = require('../platform-sts') as typeof import('../platform-sts');
const { WeeklySummaryRepository } = require('../../repositories/weekly-summary.repository') as typeof import('../../repositories/weekly-summary.repository');
const { ScheduledReportsService } = require('../scheduled-reports.service') as typeof import('../scheduled-reports.service');
const { CostAnalysisRunsRepository } = require('../../repositories/cost-analysis-runs.repository') as typeof import('../../repositories/cost-analysis-runs.repository');
const { AWSResourceDiscoveryService } = require('../awsResourceDiscovery') as typeof import('../awsResourceDiscovery');
const clientFactory = require('../aws-client-factory.service') as typeof import('../aws-client-factory.service');
const { explorerBeforeSearch } = require('./helpers/scan-source') as typeof import('./helpers/scan-source');
const costOptimization = require('../cost-optimization.service') as typeof import('../cost-optimization.service');
/* eslint-enable @typescript-eslint/no-require-imports */

const fixture = new TwoAccountFixture(ROLE);
const { admin } = fixture;
let logs: string[];

beforeAll(async () => {
  await ensureSharedFixtureTable(admin, 'aws_accounts');
  await fixture.createRole();
  await fixture.allowTwoAccounts();
}, 60_000);

afterAll(async () => {
  await fixture.cleanup();
  await pool.end();
  await fixture.end();
  restoreOptions();
});

beforeEach(() => {
  logs = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map((a) => (a instanceof Error ? `${a.name} ${a.message}` : String(a))).join(' ')); });
  }
});
afterEach(async () => {
  jest.restoreAllMocks();
  // One account belongs to one workspace: each test connects its own.
  await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [fixture.orgs]);
});

/** The two accounts of a new workspace; A was connected first. */
async function twoAccounts(tier?: string) {
  const org = await fixture.workspace(tier);
  const a = await fixture.connect(org, A, { connectedAt: '2026-01-01' });
  const b = await fixture.connect(org, B, { connectedAt: '2026-02-01' });
  return { org, a, b };
}
/** What the database says a statement of this work is about. */
async function scopeNow(org: string): Promise<{ account: string | null; workspace: string }> {
  const client = await pool.connect();
  try {
    await client.query(workspaceTagSql(), [org]);
    return (await client.query(`SELECT current_aws_account_scope() AS account, current_setting('app.current_organization_id') AS workspace`)).rows[0];
  } finally {
    client.release();
  }
}
const run = (org: string, connection: string, fn: (account: { id: string }) => Promise<unknown> = async () => undefined) =>
  runInAwsAccount(pool, org, connection, fn);

describe('the check', () => {
  it("another workspace's connection is refused: the work never runs and nothing is written", async () => {
    const { org } = await twoAccounts();
    const other = await fixture.workspace();
    const foreign = await fixture.connect(other, C);
    const work = jest.fn(async () => {
      const client = await pool.connect();
      try {
        await client.query(workspaceTagSql(), [org]);
        await client.query(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region) VALUES ($1, 'arn:x', 'x', 's3', 'us-east-1')`, [org]);
      } finally {
        client.release();
      }
    });
    await expect(run(org, foreign, work)).rejects.toBeInstanceOf(AwsAccountNotInWorkspaceError);
    expect(work).not.toHaveBeenCalled();
    expect(await fixture.rowsPerAccount(org, 'aws_resources')).toEqual({});
    // The same work in the workspace that holds the connection does run.
    await expect(run(other, foreign)).resolves.toBeUndefined();
  });

  it('unknown, malformed, foreign, disconnecting and disconnected connections, and one with no usable account ID, are refused alike', async () => {
    const org = await fixture.workspace();
    const other = await fixture.workspace();
    const refused = {
      foreign: await fixture.connect(other, C),
      disconnected: await fixture.connect(org, A, { status: 'disconnected' }),
      disconnecting: await fixture.connect(org, B, { status: 'disconnecting' }),
      noAccountId: await fixture.connect(org, 'ph-not-an-account'),
      unknown: '00000000-0000-4000-8000-000000000000',
      malformed: "x' OR '1'='1",
      empty: '',
      accountId: A,
    };
    const answers = new Set<string>();
    for (const [name, connection] of Object.entries(refused)) {
      const work = jest.fn();
      const error = await run(org, connection, work).then(() => null, (e: Error) => e);
      expect([name, error instanceof AwsAccountNotInWorkspaceError, work.mock.calls.length]).toEqual([name, true, 0]);
      answers.add(JSON.stringify([error!.name, error!.message, { ...error }]));
      // The caller of the refused work, and every log line, learns no ID.
      for (const text of [error!.message, error!.stack!, ...logs]) for (const id of [A, B, C, refused.foreign]) expect(text).not.toContain(id);
    }
    expect(answers.size).toBe(1);
  });

  it("a valid connection runs in its row's own account, and the rows written carry only that account", async () => {
    const { org, a, b } = await twoAccounts();
    for (const [connection, account] of [[a, A], [b, B]] as const) {
      const seen = await runInAwsAccount(pool, org, connection, async (row) => {
        const client = await pool.connect();
        try {
          await client.query(workspaceTagSql(), [org]);
          await client.query(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region) VALUES ($1, 'arn:shared', 'shared', 's3', 'us-east-1')`, [org]);
        } finally {
          client.release();
        }
        return { row: row.account_id, chosen: chosenAwsAccountId(), scope: await scopeNow(org) };
      });
      expect(seen).toEqual({ row: account, chosen: account, scope: { account, workspace: org } });
    }
    expect(await fixture.rowsPerAccount(org, 'aws_resources')).toEqual({ [A]: 1, [B]: 1 });
  });

  it('two selections at once are independent, and none is left afterwards', async () => {
    const { org, a, b } = await twoAccounts();
    const both = await Promise.all(Array.from({ length: 10 }, (_, i) => run(org, i % 2 ? b : a, async () => {
      await new Promise((resolve) => setTimeout(resolve, i));
      return (await scopeNow(org)).account;
    })));
    expect(both).toEqual(Array.from({ length: 10 }, (_, i) => (i % 2 ? B : A)));
    expect(chosenAwsAccountId()).toBeUndefined();
    await expect(scopeNow(org)).rejects.toMatchObject({ code: 'DC409' });
  });

  it("the work leaves the request: it never uses the request's own connection", async () => {
    const { org, b } = await twoAccounts();
    const request = await pool.connect();
    try {
      const onRequest = jest.spyOn(request, 'query');
      await requestContext.run(request as PoolClient, () => run(org, b, async () => {
        expect(requestContext.getStore()).toBeUndefined();
        await pool.query('SELECT 1');
      }));
      expect(onRequest).not.toHaveBeenCalled();
    } finally {
      request.release();
    }
  });

  it('the primary account is the first connected; no date counts last; the next takes over when it ends; none runs the work as before', async () => {
    const org = await fixture.workspace();
    const late = await fixture.connect(org, C, { connectedAt: null });
    const second = await fixture.connect(org, A, { connectedAt: '2026-05-01' });
    const first = await fixture.connect(org, B, { connectedAt: '2026-04-01' });
    expect((await readEligibleAwsAccounts(pool, org)).map((row) => row.id)).toEqual([first, second, late]);
    expect(primaryAwsAccount([])).toBeNull();
    const chosen = () => runInPrimaryAwsAccount(pool, org, async () => chosenAwsAccountId());
    expect(await chosen()).toBe(B);
    await admin.query(`UPDATE aws_accounts SET status = 'disconnecting' WHERE id = $1`, [first]);
    expect(await chosen()).toBe(A);
    await admin.query(`UPDATE aws_accounts SET status = 'disconnected' WHERE org_id = $1`, [org]);
    expect(await chosen()).toBeUndefined();
  });
});

describe('a real scan, with fake AWS clients', () => {
  const REGION = 'us-east-1';
  const queue = (account: string, name: string) => ({
    Arn: `arn:aws:sqs:${REGION}:${account}:${name}`, OwningAccountId: account, Region: REGION, Service: 'sqs', CfnResourceType: 'AWS::SQS::Queue', Properties: [],
  });
  /** What each account's Resource Explorer returns. B's index also shows A's queues. */
  const INDEXED: Record<string, ReturnType<typeof queue>[]> = {
    [A]: [queue(A, 'shared'), queue(A, 'only-a')],
    [B]: [queue(B, 'shared'), queue(B, 'only-b'), queue(A, 'shared'), queue(A, 'only-a')],
  };
  /** Clients of the account the work is in: the chosen one, else the workspace's only one. */
  function fakeAws(org: string): void {
    const account = new Map<object, Record<string, unknown>>();
    jest.spyOn(clientFactory.AWSClientFactory, 'createClients').mockImplementation(async () => {
      const chosen = chosenAwsAccountId() ?? null;
      const { rows } = await admin.query(`SELECT * FROM aws_accounts WHERE org_id = $1 AND status = 'active' AND ($2::text IS NULL OR account_id = $2)`, [org, chosen]);
      if (rows.length !== 1) throw new Error('placeholder: no single account');
      const send = async (command: unknown) => explorerBeforeSearch(command) ?? { Resources: INDEXED[rows[0].account_id], Count: { Complete: true } };
      const clients = { enabled: true, region: REGION, accountId: rows[0].account_id, resourceExplorer: { send } };
      account.set(clients, rows[0]);
      return clients as never;
    });
    jest.spyOn(clientFactory, 'assumedRoleSourceOf').mockImplementation((clients) => ({
      organizationId: org, account: account.get(clients) as never, region: REGION,
      credentials: { accessKeyId: 'ASIAPLACEHOLDER', secretAccessKey: 'placeholder-secret', sessionToken: 'placeholder-token' },
      expiration: new Date(Date.now() + 3_600_000),
    }));
    jest.spyOn(costOptimization.default, 'analyzeAllResources').mockResolvedValue({ observations: [], riRecommendations: [], riSucceeded: true } as never);
  }
  const scan = (org: string) => new AWSResourceDiscoveryService(pool).discoverAllResources(org);
  /** Every stored queue of one account, whole. */
  const stored = async (org: string, account: string) => (await admin.query(
    `SELECT * FROM aws_resources WHERE organization_id = $1 AND aws_account_ref = $2 AND resource_type = 'sqs' ORDER BY resource_id`, [org, await fixture.ref(account)])).rows;
  const names = (rows: { resource_arn: string }[]) => rows.map((row) => row.resource_arn.split(':').pop());

  it("A, then B twice: A's rows are unchanged, the shared name is stored once under each, and A's queues never under B", async () => {
    const { org, a, b } = await twoAccounts('starter');
    fakeAws(org);
    await run(org, a, () => scan(org));
    const afterA = await stored(org, A);
    expect(names(afterA).sort()).toEqual(['only-a', 'shared']);
    await run(org, b, () => scan(org));
    await run(org, b, () => scan(org));
    expect(await stored(org, A)).toEqual(afterA);
    expect(names(await stored(org, B)).sort()).toEqual(['only-b', 'shared']);
    expect(await fixture.rowsPerAccount(org, 'aws_resources')).toEqual({ [A]: 2, [B]: 2 });
    expect(await fixture.rowsPerAccount(org, 'resource_discovery_jobs').catch(() => null)).toBeNull(); // no reference there: it has the account itself
    const { rows: jobs } = await admin.query('SELECT aws_account_id AS account, count(*)::int AS n FROM resource_discovery_jobs WHERE organization_id = $1 GROUP BY 1 ORDER BY 1', [org]);
    expect(jobs).toEqual([{ account: A, n: 1 }, { account: B, n: 2 }]);
  });

  it('one account: a scan with it chosen leaves the same rows as one with none chosen, as before V1-B', async () => {
    const org = await fixture.workspace('starter');
    const a = await fixture.connect(org, A);
    fakeAws(org);
    const same = ({ last_synced_at: _s, updated_at: _u, ...row }: Record<string, unknown>) => row;
    await scan(org);
    const implied = (await stored(org, A)).map(same);
    expect(implied).toHaveLength(2);
    await run(org, a, () => scan(org));
    expect((await stored(org, A)).map(same)).toEqual(implied);
    expect(await fixture.rowsPerAccount(org, 'aws_resources')).toEqual({ [A]: 2 });
  });
});

describe('the discovery job', () => {
  type Discover = (org: string) => Promise<unknown>;
  const done = { job_id: 'job', resources_discovered: 0, resources_updated: 0, resources_deleted: 0, errors: [] };
  function jobWith(discover: Discover) {
    const job = new ResourceDiscoveryJob(pool);
    const evidence = jest.fn(async (_org: string, _lease: { key: { jobName: string } }) => chosenAwsAccountId());
    (job as any).service = { discoverAllResources: discover };
    (job as any).soc2EvidenceService = { computeAndPersistEvidence: evidence };
    return { job, evidence };
  }
  const names = async (org: string) => (await admin.query('SELECT job_name FROM job_leases WHERE organization_id = $1 AND last_completed_at IS NOT NULL', [org])).rows.map((r) => r.job_name).sort();

  it("a lease's name is the connection's ID, and fits the column and its pattern", () => {
    const name = discoveryJobName('20000000-0000-4000-8000-00000000000B');
    expect(name).toBe('resource_discovery_2000000000004000800000000000000b');
    expect(name).toHaveLength(51);
    expect(name).toMatch(/^[a-z0-9_]{1,64}$/);
  });

  it('scans every account in order, each with its own lease and SOC 2 evidence', async () => {
    const { org, a, b } = await twoAccounts();
    const scanned: unknown[] = [];
    const { job, evidence } = jobWith(async () => { scanned.push(chosenAwsAccountId()); return done; });
    const summary = await job.scanOrganizations([{ id: org, name: 'two' }]);
    expect(scanned).toEqual([A, B]);
    expect(summary).toEqual({ organizations: 1, accounts: 2, scanned: 2, skipped: 0, inactive: 0, failed: 0, locked: 0, platformFailed: 0, notAttempted: 0 });
    expect(await Promise.all(evidence.mock.results.map((r) => r.value))).toEqual([A, B]);
    expect(evidence.mock.calls.map(([, lease]) => lease.key.jobName)).toEqual([discoveryJobName(a), discoveryJobName(b)]);
    expect(await names(org)).toEqual([discoveryJobName(a), discoveryJobName(b)].sort());
    expect(logs.join('\n')).not.toMatch(new RegExp(`${A}|${B}`));
    // Both ran within the cycle: a second run is locked out, each by its own lease.
    expect(await job.scanOrganizations([{ id: org, name: 'two' }])).toMatchObject({ scanned: 0, locked: 2 });
    expect(scanned).toHaveLength(2);
  });

  it("one account's recent run never holds back the other", async () => {
    const { org, a, b } = await twoAccounts();
    const scanned: unknown[] = [];
    const { job } = jobWith(async () => { scanned.push(chosenAwsAccountId()); return done; });
    await job.scanOrganizations([{ id: org, name: 'two' }]);
    await admin.query('DELETE FROM job_leases WHERE organization_id = $1 AND job_name = $2', [org, discoveryJobName(b)]);
    expect(await job.scanOrganizations([{ id: org, name: 'two' }])).toMatchObject({ scanned: 1, locked: 1 });
    expect(scanned).toEqual([A, B, B]);
    expect(a).not.toBe(b);
  });

  it("the first account's failure is counted and the second still runs, with its evidence", async () => {
    const { org, a } = await twoAccounts();
    const { job, evidence } = jobWith(async () => { if (chosenAwsAccountId() === A) throw new Error('AWS_NOT_CONNECTED: placeholder'); return done; });
    expect(await job.scanOrganizations([{ id: org, name: 'two' }])).toMatchObject({ scanned: 1, failed: 1 });
    expect(await Promise.all(evidence.mock.results.map((r) => r.value))).toEqual([B]);
    expect(logs).toContain(`[Resource Discovery Job] Failed for org ${org}, connection ${a} (Error (tag=AWS_NOT_CONNECTED))`);
  });

  it('a connection that ends between the list and its turn is refused, and the next still runs', async () => {
    const { org, b } = await twoAccounts();
    const third = await fixture.connect(org, C, { connectedAt: '2026-03-01' });
    const scanned: unknown[] = [];
    const { job } = jobWith(async () => {
      scanned.push(chosenAwsAccountId());
      await admin.query(`UPDATE aws_accounts SET status = 'disconnecting' WHERE id = $1`, [b]);
      return done;
    });
    expect(await job.scanOrganizations([{ id: org, name: 'three' }])).toMatchObject({ accounts: 3, scanned: 2, failed: 1 });
    expect(scanned).toEqual([A, C]);
    expect(third).not.toBe(b);
  });

  it("one workspace's two credential failures don't stop the run; two workspaces in a row do", async () => {
    const { org } = await twoAccounts();
    const next = await fixture.workspace();
    await fixture.connect(next, C);
    const last = await fixture.workspace();
    const failing = async () => {
      throw new PlatformAwsCredentialsUnavailableError(Object.assign(new Error('Could not load credentials from any providers'), { name: 'CredentialsProviderError' }));
    };
    const list = [org, next, last].map((id) => ({ id, name: id }));
    expect(await jobWith(failing).job.scanOrganizations(list)).toMatchObject({ platformFailed: 3, notAttempted: 1 });
    await admin.query('DELETE FROM job_leases WHERE organization_id = ANY($1)', [[org, next]]);
    expect(await jobWith(async (id) => (id === org ? failing() : done)).job.scanOrganizations(list)).toMatchObject({ platformFailed: 2, scanned: 1, skipped: 1, notAttempted: 0 });
  });
});

describe('the other jobs', () => {
  it('daily spend anomalies: each account has its own reads and runs, and one failing does not stop the next', async () => {
    const { org, a } = await twoAccounts('pro');
    const read: string[] = [];
    const deps = {
      source: pool, enabled: () => true, now: () => new Date('2026-12-02T20:00:00Z'), log: (line: string) => { logs.push(line); },
      listOrganizations: async () => [org],
      fetchTrend: async () => { read.push(`trend ${chosenAwsAccountId()}`); throw new Error('placeholder'); },
      fetchCredits: async (_org: string, account: { account_id: string | null }) => {
        read.push(`credits ${chosenAwsAccountId()} ${account.account_id}`);
        return [{ month: '2026-10-01', recordType: 'Credit', service: 'S', amount: -5 }];
      },
    };
    await admin.query(`CREATE OR REPLACE FUNCTION v1b_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.aws_account_id = '${A}' THEN RAISE EXCEPTION 'refused'; END IF; RETURN NEW; END $$`);
    try {
      expect(await runCostAnomalyDaily(deps)).toMatchObject({ ran: true, summary: { organizations: 1, accounts: 2, detectionRuns: 2, creditReads: 2 } });
      expect(read).toEqual([`trend ${A}`, `credits ${A} ${A}`, `trend ${B}`, `credits ${B} ${B}`]);
      const perAccount = async () => (await admin.query('SELECT aws_account_id AS account, count(*)::int AS n FROM cost_anomaly_runs WHERE organization_id = $1 GROUP BY 1 ORDER BY 1', [org])).rows;
      expect(await perAccount()).toEqual([{ account: A, n: 2 }, { account: B, n: 2 }]);

      await admin.query('DELETE FROM cost_anomaly_credit_evidence WHERE organization_id = $1', [org]);
      await admin.query('DELETE FROM cost_anomaly_runs WHERE organization_id = $1', [org]);
      await admin.query('CREATE TRIGGER v1b_refuse BEFORE INSERT ON cost_anomaly_runs FOR EACH ROW EXECUTE FUNCTION v1b_refuse()');
      await runCostAnomalyDaily(deps);
      expect(await perAccount()).toEqual([{ account: B, n: 2 }]);
      expect(logs).toContain(`[cost-anomaly-daily] org ${org}: visit failed (connection ${a})`);
    } finally {
      await admin.query('DROP FUNCTION v1b_refuse() CASCADE');
    }
  });

  it("risk snapshots: one per account, from that account's rows, naming its connection; one failing does not stop the next", async () => {
    const { org, a, b } = await twoAccounts();
    await fixture.resource(org, A, 'i-a1');
    await fixture.resource(org, B, 'i-b1');
    await fixture.resource(org, B, 'i-b2');
    jest.spyOn(riskTracking, 'listRiskSnapshotOrganizations');
    const service = new RiskTrackingService(pool);
    const onlyMine = async () => {
      const real = pool.connect.bind(pool);
      jest.spyOn(pool, 'connect').mockImplementation((async () => {
        const client = await (real as () => Promise<PoolClient>)();
        const query = client.query.bind(client) as any;
        client.query = ((text: any, values?: any) => (typeof text === 'string' && /^SELECT o\.id, o\.name FROM organizations/.test(text)
          ? Promise.resolve({ rows: [{ id: org, name: 'two' }] }) : query(text, values))) as any;
        return client;
      }) as any);
      await service.storeAllOrganizationSnapshots();
    };
    await onlyMine();
    const snapshots = async () => (await admin.query(
      'SELECT aws_connection_id::text AS connection, aws_account_ref AS ref, total_resources AS n FROM risk_score_history WHERE organization_id = $1 ORDER BY total_resources', [org])).rows;
    const both = [{ connection: a, ref: await fixture.ref(A), n: 1 }, { connection: b, ref: await fixture.ref(B), n: 2 }];
    expect(await snapshots()).toEqual(both);

    await admin.query('DELETE FROM risk_score_history WHERE organization_id = $1', [org]);
    const store = service.storeDailySnapshot.bind(service);
    jest.spyOn(service, 'storeDailySnapshot').mockImplementation(async (id, client) => {
      if (chosenAwsAccountId() === A) throw new Error('placeholder');
      return store(id, client);
    });
    await service.storeAllOrganizationSnapshots();
    expect(await snapshots()).toEqual([both[1]]);
    expect(logs.join('\n')).not.toMatch(new RegExp(`${A}|${B}`));
  });

  it("closing interrupted cost runs touches the scanned account's only", async () => {
    const { org, b } = await twoAccounts();
    for (const account of [A, B]) {
      await admin.query(`INSERT INTO cost_analysis_runs (organization_id, status, source, created_at, aws_account_ref) VALUES ($1, 'running', 'discovery', now() - interval '3 days', $2)`, [org, await fixture.ref(account)]);
    }
    expect(await run(org, b, () => new CostAnalysisRunsRepository().recoverInterrupted(org, new Date()))).toBe(1);
    const { rows } = await admin.query('SELECT aws_account_ref AS ref, status FROM cost_analysis_runs WHERE organization_id = $1 ORDER BY status', [org]);
    expect(rows).toEqual([{ ref: await fixture.ref(B), status: 'interrupted' }, { ref: await fixture.ref(A), status: 'running' }]);
  });
});

describe('the weekly email and scheduled reports', () => {
  it('both are about the primary account, and about the next one when it ends', async () => {
    const { org, a } = await twoAccounts('enterprise');
    await fixture.resource(org, A, 'i-a1');
    await fixture.resource(org, B, 'i-b1');
    await fixture.resource(org, B, 'i-b2');
    const weekly = () => new WeeklySummaryRepository(pool).withOrganizationClient(org, async (client) => ({
      chosen: chosenAwsAccountId(), resources: (await client.query('SELECT count(*)::int AS n FROM aws_resources WHERE organization_id = $1', [org])).rows[0].n,
    }));
    const service = new ScheduledReportsService(pool) as any;
    const generated: unknown[] = [];
    service.reportGenerator = { generateCostSummaryReport: async () => { generated.push(chosenAwsAccountId()); return {}; } };
    const deliver = jest.spyOn(service, 'deliverReport').mockResolvedValue({ emailSuccess: true, slackSuccess: false });
    service.repository = { logExecution: jest.fn(), updateRunStatus: jest.fn(), update: jest.fn(), advanceNextRun: jest.fn() };
    const report = { id: 'r', name: 'r', organization_id: org, report_type: 'cost_summary', format: 'csv', schedule_type: 'daily', schedule_time: '09:00:00' };
    const counted = () => (deliver.mock.calls.at(-1)![1] as { recordsProcessed: number }).recordsProcessed;

    expect(await weekly()).toEqual({ chosen: A, resources: 1 });
    await service.executeReport(report);
    expect([generated, counted()]).toEqual([[A], 1]);

    await admin.query(`UPDATE aws_accounts SET status = 'disconnected' WHERE id = $1`, [a]);
    expect(await weekly()).toEqual({ chosen: B, resources: 2 });
    await service.executeReport(report);
    expect([generated, counted()]).toEqual([[A, B], 2]);
  });

  /** A due report of `org`, on real tables, and the job's run of it; only generation and delivery are replaced. */
  async function dueReport(org: string) {
    // 12 hours from now, so the next run is in the future in any session time zone.
    const { rows } = await admin.query(
      `INSERT INTO scheduled_reports (organization_id, name, report_type, schedule_type, schedule_time, delivery_email, email_recipients, format, enabled, next_run_at)
       VALUES ($1, 'r', 'cost_summary', 'daily', ((NOW() AT TIME ZONE 'UTC') + interval '12 hours')::time(0), true, '{reports@example.com}', 'csv', true, NOW() - interval '1 minute') RETURNING id`, [org]);
    const id: string = rows[0].id;
    const service = new ScheduledReportsService(pool) as any;
    const findDue = service.repository.findDueReports.bind(service.repository);
    const beforeRun = jest.fn();
    const picked: number[] = [];
    service.repository.findDueReports = async () => {
      const own = (await findDue()).filter((r: { id: string }) => r.id === id);
      picked.push(own.length);
      beforeRun();
      return own;
    };
    const generated: unknown[] = [];
    service.reportGenerator = { generateCostSummaryReport: async () => { generated.push(chosenAwsAccountId()); return {}; } };
    const deliver = jest.spyOn(service, 'deliverReport').mockResolvedValue({ emailSuccess: true, slackSuccess: false });
    const executions = async () => (await admin.query('SELECT status, email_sent, slack_sent, error_message FROM scheduled_report_executions WHERE scheduled_report_id = $1', [id])).rows;
    const schedule = async () => (await admin.query(
      'SELECT enabled, last_run_status, last_run_error, run_count, last_run_at IS NOT NULL AS ran, next_run_at > NOW() AS waits FROM scheduled_reports WHERE id = $1', [id])).rows[0];
    return { service, beforeRun, picked, generated, deliver, executions, schedule };
  }

  it.each([
    ['the primary connection has no usable account ID', 'ph-not-an-account', false],
    ['the database fails while it is read', A, true],
  ])('a report whose account cannot be chosen (%s) is recorded as failed, and waits for its next run (v1br-2)', async (_why, account, databaseFails) => {
    const org = await fixture.workspace('enterprise');
    await fixture.connect(org, account);
    const report = await dueReport(org);
    if (databaseFails) {
      report.beforeRun.mockImplementationOnce(() => {
        jest.spyOn(pool, 'connect').mockImplementationOnce((() => Promise.reject(new Error('placeholder database failure'))) as never);
      });
    }

    await report.service.processScheduledReports();
    const executions = await report.executions();
    const stored = expect.stringMatching(/^internal DC-[A-Z]{12}$/); // the code and reference any other failed run stores
    expect(executions).toEqual([{ status: 'failed', email_sent: false, slack_sent: false, error_message: stored }]);
    const failed = { enabled: true, last_run_status: 'failed', last_run_error: executions[0].error_message, run_count: 1, ran: true, waits: true };
    expect(await report.schedule()).toEqual(failed);

    // The job's next check finds nothing due: no retry.
    await report.service.processScheduledReports();
    expect(report.picked).toEqual([1, 0]);
    expect(await report.executions()).toEqual(executions);
    expect(await report.schedule()).toEqual(failed);
    expect([report.generated, report.deliver.mock.calls.length]).toEqual([[], 0]);
  });

  it('a report whose account is chosen runs once, in it, and is recorded as sent', async () => {
    const { org } = await twoAccounts('enterprise');
    const report = await dueReport(org);
    await report.service.processScheduledReports();
    await report.service.processScheduledReports();
    expect(report.picked).toEqual([1, 0]);
    expect([report.generated, report.deliver.mock.calls.length]).toEqual([[A], 1]);
    expect(await report.executions()).toEqual([{ status: 'success', email_sent: true, slack_sent: false, error_message: null }]);
    expect(await report.schedule()).toEqual({ enabled: true, last_run_status: 'success', last_run_error: null, run_count: 1, ran: true, waits: true });
  });
});

describe('static: nothing else may choose an account', () => {
  const SRC = path.join(__dirname, '../..');
  const sources = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? (entry.name === '__tests__' ? [] : sources(full)) : entry.name.endsWith('.ts') ? [full] : [];
  });
  const code = (file: string) => fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const files = sources(SRC).map((file) => ({ file: path.relative(SRC, file), text: code(file) }));

  it('only aws-account-selection.ts uses runWithAwsAccount', () => {
    expect(files.filter(({ text }) => /\brunWithAwsAccount\b/.test(text)).map(({ file }) => file).sort())
      .toEqual(['config/aws-account-scope.ts', 'services/aws-account-selection.ts']);
  });

  it('no job starts a scan or snapshot outside runInAwsAccount', () => {
    const job = files.find(({ file }) => file === 'jobs/resourceDiscovery.job.ts')!.text;
    expect(job.match(/discoverAllResources\(/g)).toHaveLength(1);
    expect(job).toMatch(/runInAwsAccount\(this\.pool, org\.id, connectionId, \(account\) => this\.scanAccount\(/);
    const routes = files.find(({ file }) => file === 'routes/aws.routes.ts')!.text;
    const starts = [...routes.matchAll(/discoverAllResources\(/g)].map((m) => routes.slice(Math.max(0, m.index! - 140), m.index));
    expect(starts).toHaveLength(2);
    for (const before of starts) expect(before).toMatch(/runInAwsAccount\(pool, orgId, [\w.[\]]+, \(\) =>\s*discoveryService\.$/);
  });

  it('the refusal never reaches a client: no route, controller or middleware names it', () => {
    expect(files.filter(({ file, text }) => /^(routes|controllers|middleware)\//.test(file) && /AWS_ACCOUNT_NOT_IN_WORKSPACE|AwsAccountNotInWorkspace/.test(text))).toEqual([]);
  });

  it("V1-B's own module changes no connection and no stored row", () => {
    const own = files.filter(({ file }) => ['services/aws-account-selection.ts', 'services/aws-resource-owner.ts'].includes(file));
    expect(own).toHaveLength(2);
    for (const { text } of own) expect(text).not.toMatch(/\b(INSERT INTO|UPDATE|DELETE FROM)\b/);
  });
});
