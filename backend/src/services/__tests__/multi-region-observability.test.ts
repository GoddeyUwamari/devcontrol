/**
 * Multi-region PR-3 (observability), through real scans: real Postgres, fake AWS clients
 * (no AWS call is made). Placeholders only; the two 12-digit account IDs are AWS's own
 * documentation examples.
 *
 *   - region_history: one entry per requested region, its bucket the one the coverage
 *     screen shows (aws_account_regions through regionState); counts reconcile with the
 *     job's region_incomplete warning; the summary line and the region lines agree;
 *   - lease loss mid-pool: the running region interrupted, the unstarted ones not
 *     attempted, history on the 'failed' row only; a lost lease whose close failed (row
 *     still 'running') writes no history; a row a newer scan closed gets none;
 *   - a failed history write leaves the job completed, with its totals;
 *   - Q7: resources added per region = rows newly inserted; a resource already present
 *     is never an addition; a repeat scan adds nothing; job totals unchanged;
 *   - aws_account_id on new jobs only (no backfill), per account, across a reconnect to
 *     another account; two organizations scanning at once each get their own history;
 *   - home-only (flag off): no history, one summary line, region lines none;
 *   - nothing logged or stored carries an account ID;
 *   - fix round 1: Q7 on the Resource Explorer path (L-2); the job's account comes from the
 *     role ARN the lease is keyed on, never from aws_accounts.account_id (L-3); a throwing
 *     measurement step never keeps the lease from being released or replaces the scan's
 *     own result or error (L-5).
 */
import { Pool } from 'pg';
import { AWSResourceDiscoveryService, MultiRegionTiming } from '../awsResourceDiscovery';
import { AWSClientFactory } from '../aws-client-factory.service';
import costOptimizationService from '../cost-optimization.service';
import { LeaseTiming } from '../scan-session';
import { isLeaseLost } from '../scan-lease';
import { DEFAULT_AWS_CALL_POLICY } from '../../utils/awsCallPolicy';
import * as foundation from '../../repositories/multi-region-foundation.repository';
import { regionState } from '../region-state';
import { ScanObserver, REGION_HISTORY_V1_KEYS } from '../region-history';
import { ACTIVE_INDEX, DEFAULT_VIEW, PLACEHOLDER_ACCOUNT_ROW, connectPlaceholderAccount, refreshPlaceholderAccount, removePlaceholderAccounts, stubScanSource } from './helpers/scan-source';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});
const HOME = 'us-east-1';
const EU = 'eu-west-1';
const FAST: LeaseTiming = { heartbeat: { intervalMs: 200 }, pollMs: 50, acquireLockTimeoutMs: 15_000 };
const SCAN_ORDER = ['us-east-1', 'ap-south-1', 'eu-west-1', 'me-central-1', 'us-west-2'];
const REGION_LIST = {
  Regions: [
    ...SCAN_ORDER.map((RegionName) => ({ RegionName, OptInStatus: RegionName === 'me-central-1' ? 'opted-in' : 'opt-in-not-required' })),
    { RegionName: 'ap-east-1', OptInStatus: 'not-opted-in' },
  ],
};
const DOC_ACCOUNT_A = '111122223333';
const DOC_ACCOUNT_B = '444455556666';
const createdOrgIds: string[] = [];

type Answer = (input: any) => any;
const awsError = (name: string) => Object.assign(new Error(`placeholder ${name}`), { name });

function fake(region: string, answers: Record<string, Answer>, fail?: (command: string) => Error | undefined) {
  return {
    send: jest.fn(async (command: { constructor: { name: string }; input?: any }) => {
      const failure = fail?.(command.constructor.name);
      if (failure) throw failure;
      const answer = answers[command.constructor.name];
      if (!answer) throw awsError('Unexpected');
      return answer(command.input ?? {});
    }),
  };
}

interface RegionAnswers {
  ec2?: Record<string, Answer>;
  explorer?: Record<string, Answer>;
  fail?: (command: string) => Error | undefined;
}

function regionClients(region: string, answers: RegionAnswers = {}): any {
  const f = answers.fail;
  const cloudWatch = fake(region, { GetMetricStatisticsCommand: () => ({ Datapoints: [] }) }, f);
  return {
    enabled: true,
    region,
    accountId: DOC_ACCOUNT_A,
    costExplorer: {},
    ec2: fake(region, {
      DescribeRegionsCommand: () => REGION_LIST,
      DescribeInstancesCommand: () => ({ Reservations: [] }),
      DescribeVolumesCommand: () => ({ Volumes: [] }),
      DescribeSecurityGroupsCommand: () => ({ SecurityGroups: [] }),
      ...answers.ec2,
    }, f),
    rds: fake(region, { DescribeDBInstancesCommand: () => ({ DBInstances: [] }), DescribeDBClustersCommand: () => ({ DBClusters: [] }) }, f),
    s3: fake(region, { ListBucketsCommand: () => ({ Buckets: [] }) }),
    s3Control: {},
    cloudWatch,
    lambda: fake(region, { ListFunctionsCommand: () => ({ Functions: [] }) }, f),
    ecs: {},
    elb: fake(region, { DescribeLoadBalancersCommand: () => ({ LoadBalancers: [] }) }, f),
    eks: {},
    dynamodb: {},
    cloudFront: fake('us-east-1', { ListDistributionsCommand: () => ({ DistributionList: { Items: [] } }) }),
    apiGateway: {},
    elastiCache: {},
    sqs: {},
    sns: {},
    iam: fake('us-east-1', { ListUsersCommand: () => ({ Users: [] }) }),
    backup: fake(region, { ListRecoveryPointsByResourceCommand: () => ({ RecoveryPoints: [] }) }, f),
    securityHub: {},
    resourceExplorer: fake(region, {
      GetIndexCommand: () => ACTIVE_INDEX,
      GetDefaultViewCommand: () => DEFAULT_VIEW,
      SearchCommand: () => ({ Resources: [], Count: { TotalResources: 0, Complete: true } }),
      ...answers.explorer,
    }, f),
    getDynamoDBClientForRegion: () => fake(region, {}),
    getApplicationAutoScalingClientForRegion: () => ({}),
    getCloudWatchClientForRegion: () => cloudWatch,
    getS3ClientForRegion: () => ({}),
  };
}

function mockAws(answers: Record<string, RegionAnswers> = {}) {
  stubScanSource();
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(regionClients(HOME, answers[HOME]));
  const built = jest.spyOn(AWSClientFactory, 'buildClients').mockImplementation((region: string) => regionClients(region, answers[region]));
  jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({ observations: [], riRecommendations: [], riSucceeded: true, homeRegion: HOME });
  return { built };
}

async function insertOrg({ flag = true, account }: { flag?: boolean; account?: string } = {}): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $2, $1, 'starter', 'active') RETURNING id`,
    [`MRO Org ${suffix}`, `mro-org-${suffix}`]
  );
  const orgId = rows[0].id;
  createdOrgIds.push(orgId);
  await connectPlaceholderAccount(pool, orgId);
  if (account) await setAccount(orgId, account);
  if (flag) {
    await pool.query(`INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by, note) VALUES ($1, 'multi_region_discovery', true, 'test', 'test')`, [orgId]);
  }
  return orgId;
}

/**
 * The organization's connection now assumes a role in `account` (a reconnect to another
 * AWS account, in place): the scan's account is the one its role ARN names.
 */
async function setAccount(orgId: string, account: string) {
  await pool.query(`UPDATE aws_accounts SET role_arn = $2 WHERE org_id = $1`, [orgId, `arn:aws:iam::${account}:role/devcontrol-readonly`]);
  await refreshPlaceholderAccount(pool, orgId);
}

function service(timing: Partial<MultiRegionTiming> = {}): AWSResourceDiscoveryService {
  const svc = new AWSResourceDiscoveryService(pool);
  (svc as any).leaseTiming = FAST;
  (svc as any).callPolicy = { ...DEFAULT_AWS_CALL_POLICY, sleep: async () => undefined };
  (svc as any).multiRegionTiming = { regionPool: 3, regionDeadlineMs: 60_000, scanBudgetMs: 60 * 60_000, scanDeadlineMs: 2 * 60 * 60_000, now: Date.now, ...timing };
  return svc;
}

async function jobs(orgId: string) {
  return (
    await pool.query(
      `SELECT id, status, resources_discovered, resources_updated, to_jsonb(j) -> 'warnings' AS warnings, region_history, aws_account_id
         FROM resource_discovery_jobs j WHERE organization_id = $1 ORDER BY created_at`,
      [orgId]
    )
  ).rows;
}
const lastJob = async (orgId: string) => (await jobs(orgId)).at(-1);

async function connectionId(orgId: string): Promise<string> {
  return (await pool.query(`SELECT id::text AS id FROM aws_accounts WHERE org_id = $1`, [orgId])).rows[0].id;
}

/** What the coverage screen shows for each region: regionState() of its stored row. */
async function coverageStates(orgId: string): Promise<Record<string, string>> {
  const { rows } = await pool.query(`SELECT region, last_scan_status, last_error_code FROM aws_account_regions WHERE organization_id = $1`, [orgId]);
  return Object.fromEntries(rows.map((r) => [r.region, regionState(r.last_scan_status, r.last_error_code, 'done', true)]));
}

const COVERAGE_GROUP: Record<string, string> = {
  checked: 'completed', checked_with_warnings: 'partly_checked', failed: 'couldnt_check', denied: 'couldnt_check', not_ready: 'couldnt_check',
  not_checked_deadline: 'timed_out_or_interrupted', not_checked_budget: 'not_attempted',
};

const logged = (event: string) =>
  [...(console.log as jest.Mock).mock.calls, ...(console.warn as jest.Mock).mock.calls]
    .map((args) => String(args[0]))
    .filter((line) => line.startsWith(`{"event":"${event}"`))
    .map((line) => JSON.parse(line));
const allLogText = () =>
  [...(console.log as jest.Mock).mock.calls, ...(console.warn as jest.Mock).mock.calls, ...(console.error as jest.Mock).mock.calls].map((args) => args.map(String).join(' ')).join('\n');

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  if (createdOrgIds.length > 0) {
    for (const table of [
      'soc2_evidence_observations', 'soc2_control_evaluations', 'account_security_findings', 'cost_recommendations', 'cost_analysis_runs',
      'framework_evaluation_runs', 'aws_resources', 'resource_discovery_jobs', 'aws_scan_leases', 'job_leases', 'aws_account_regions',
      'organization_feature_flags',
    ]) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [createdOrgIds]).catch(() => undefined);
    }
    await removePlaceholderAccounts(pool, createdOrgIds);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  }
  await pool.end();
}, 30_000);

// ---------------------------------------------------------------------------
describe('a completed multi-region scan', () => {
  it('history: one entry per requested region, each bucket the coverage screen\'s; counts reconcile with region_incomplete; lines agree; no account ID', async () => {
    const orgId = await insertOrg({ account: DOC_ACCOUNT_A });
    mockAws({
      'ap-south-1': { fail: (command) => (command === 'DescribeInstancesCommand' ? awsError('UnauthorizedOperation') : undefined) },
      [EU]: { fail: (command) => (command === 'DescribeDBInstancesCommand' ? awsError('InternalError') : undefined) },
    });
    await service().discoverAllResources(orgId);

    const job = await lastJob(orgId);
    expect(job.status).toBe('completed');
    expect(job.warnings).toContain('region_incomplete');
    const history = job.region_history;
    // JSONB stores keys in its own order: the set is pinned.
    expect(Object.keys(history).sort()).toEqual([...REGION_HISTORY_V1_KEYS].sort());
    expect(history).toMatchObject({ v: 1, mode: 'multi_region', connection_id: await connectionId(orgId), home_region: HOME, region_list: 'stored', outcome: 'completed_with_regions_not_checked' });
    expect(history.regions.map((r: any) => r.region)).toEqual(SCAN_ORDER);

    // Each bucket is what the coverage screen shows for the region.
    const states = await coverageStates(orgId);
    for (const entry of history.regions) expect([entry.region, entry.bucket]).toEqual([entry.region, COVERAGE_GROUP[states[entry.region]]]);
    expect(history.regions.find((r: any) => r.region === 'ap-south-1')).toMatchObject({ bucket: 'couldnt_check', status: 'denied', code: 'access_denied' });
    expect(history.regions.find((r: any) => r.region === EU)).toMatchObject({ bucket: 'couldnt_check', status: 'failed', code: 'error' });

    // Counts: the sum is the regions requested; not checked > 0 exactly as the warning says.
    const c = history.counts;
    expect(c.completed + c.partly_checked + c.couldnt_check + c.timed_out_or_interrupted + c.not_attempted).toBe(c.requested);
    expect(c).toMatchObject({ requested: 5, attempted: 5, couldnt_check: 2 });
    expect(c.couldnt_check + c.timed_out_or_interrupted + c.not_attempted > 0).toBe(job.warnings.includes('region_incomplete'));

    // The summary line = the history's counts = the bucket counts of the region lines.
    const [summary] = logged('discovery_scan_summary');
    expect(summary).toMatchObject({ mode: 'multi_region', job_id: job.id, outcome: history.outcome, history_recorded: true, job_row_closed: true });
    expect(summary.counts).toEqual(c);
    const lines = logged('discovery_region_scan');
    expect(lines).toHaveLength(5);
    for (const line of lines) expect(line).toMatchObject({ v: 2, job_id: job.id, connection_id: history.connection_id });
    const fromLines: Record<string, number> = {};
    for (const line of lines) fromLines[line.bucket] = (fromLines[line.bucket] ?? 0) + 1;
    expect(fromLines.couldnt_check).toBe(c.couldnt_check);
    expect((fromLines.completed ?? 0) + (fromLines.partly_checked ?? 0)).toBe(c.completed + c.partly_checked);

    // The account: its own column, never in the history or a log line.
    expect(job.aws_account_id).toBe(DOC_ACCOUNT_A);
    // The two values in play, literally (the scan's account and the fixture's placeholder account): a random
    // connection UUID can itself end in 12 digits, so no shape match here.
    expect(JSON.stringify(history)).not.toContain(DOC_ACCOUNT_A);
    expect(JSON.stringify(history)).not.toContain(PLACEHOLDER_ACCOUNT_ROW.account_id!);
    expect(allLogText()).not.toContain(DOC_ACCOUNT_A);
  }, 60_000);

  it('scan budget: regions never started are not_attempted (scan_budget); attempted = requested - not_attempted', async () => {
    const orgId = await insertOrg();
    let now = 1_000_000;
    mockAws({ [HOME]: { ec2: { DescribeInstancesCommand: () => { now += 60 * 60_000; return { Reservations: [] }; } } } });
    await service({ regionPool: 2, scanBudgetMs: 30 * 60_000, scanDeadlineMs: 3 * 60 * 60_000, now: () => now }).discoverAllResources(orgId);
    const job = await lastJob(orgId);
    expect(job.warnings).toEqual(['scan_budget', 'region_incomplete']);
    const h = job.region_history;
    expect(h.regions.filter((r: any) => r.bucket === 'not_attempted').map((r: any) => [r.region, r.reason, r.started_offset_ms])).toEqual([
      [EU, 'scan_budget', null], ['me-central-1', 'scan_budget', null], ['us-west-2', 'scan_budget', null],
    ]);
    expect(h.counts).toMatchObject({ requested: 5, attempted: 2, not_attempted: 3 });
    // The account the connection's role names (the fixture's placeholder role).
    expect(job.aws_account_id).toBe('123456789012');
  }, 60_000);
});

// ---------------------------------------------------------------------------
describe('lease loss and the authoritative job state', () => {
  /** After `afterRegion`'s status write, the organization's connection changes: the next fence stops the scan. */
  function changeConnectionAfter(orgId: string, afterRegion: string) {
    const realWrite = foundation.recordRegionScanStatus;
    jest.spyOn(foundation, 'recordRegionScanStatus').mockImplementation(async (client, lease, scan) => {
      const written = await realWrite(client, lease, scan);
      if (scan.region === afterRegion) {
        await pool.query(`UPDATE aws_accounts SET role_arn = 'arn:aws:iam::111122223333:role/devcontrol-readonly' WHERE org_id = $1`, [orgId]);
      }
      return written;
    });
  }

  it('mid-pool: the region running is interrupted, those never started not attempted; history on the failed row, never "completed"', async () => {
    const orgId = await insertOrg();
    mockAws();
    changeConnectionAfter(orgId, 'ap-south-1');
    const error = await service({ regionPool: 1 }).discoverAllResources(orgId).catch((err) => err);
    expect(isLeaseLost(error)).toBe(true);
    const job = await lastJob(orgId);
    expect(job.status).toBe('failed');
    const h = job.region_history;
    expect(h.outcome).toBe('account_changed');
    expect(h.regions.map((r: any) => [r.region, r.bucket, r.reason])).toEqual([
      [HOME, 'completed', null],
      ['ap-south-1', 'completed', null],
      [EU, 'timed_out_or_interrupted', 'account_changed'],
      ['me-central-1', 'not_attempted', 'account_changed'],
      ['us-west-2', 'not_attempted', 'account_changed'],
    ]);
    expect(h.counts).toEqual({ requested: 5, attempted: 3, completed: 2, partly_checked: 0, couldnt_check: 0, timed_out_or_interrupted: 1, not_attempted: 2 });
    expect(logged('discovery_scan_summary')[0]).toMatchObject({ outcome: 'account_changed', stop: 'account_changed', history_recorded: true });
  }, 60_000);

  it('a lost lease whose close failed (the row still running): no history is written', async () => {
    const orgId = await insertOrg();
    mockAws();
    changeConnectionAfter(orgId, 'ap-south-1');
    jest.spyOn(AWSResourceDiscoveryService.prototype as any, 'recordLeaseLost').mockRejectedValue(new Error('placeholder close failure'));
    await service({ regionPool: 1 }).discoverAllResources(orgId).catch(() => undefined);
    const job = await lastJob(orgId);
    expect(job.status).toBe('running');
    expect(job.region_history).toBeNull();
    expect(logged('discovery_scan_summary')[0]).toMatchObject({ outcome: 'account_changed', history_recorded: false });
  }, 60_000);

  it('a row a newer scan closed before this one finished: the final UPDATE closes nothing, and no history is written', async () => {
    const orgId = await insertOrg();
    mockAws();
    const realWrite = foundation.recordRegionScanStatus;
    let written = 0;
    jest.spyOn(foundation, 'recordRegionScanStatus').mockImplementation(async (client, lease, scan) => {
      const result = await realWrite(client, lease, scan);
      if (++written === SCAN_ORDER.length) await pool.query(`UPDATE resource_discovery_jobs SET status = 'failed', completed_at = NOW() WHERE organization_id = $1 AND status = 'running'`, [orgId]);
      return result;
    });
    await service().discoverAllResources(orgId).catch(() => undefined);
    const job = await lastJob(orgId);
    expect(job.status).toBe('failed');
    expect(job.region_history).toBeNull();
    expect(logged('discovery_scan_summary')[0]).toMatchObject({ job_row_closed: false, history_recorded: null });
  }, 60_000);

  it('a history write that fails (refused by the database) leaves the job completed with its totals', async () => {
    const orgId = await insertOrg();
    mockAws();
    const realHistory = ScanObserver.prototype.history;
    jest.spyOn(ScanObserver.prototype, 'history').mockImplementation(function (this: ScanObserver) {
      const h = realHistory.call(this);
      return h && ({ ...h, v: 0 } as any); // the CHECK refuses an unversioned history
    });
    const result = await service().discoverAllResources(orgId);
    const job = await lastJob(orgId);
    expect(job).toMatchObject({ status: 'completed', region_history: null, resources_discovered: result.resources_discovered });
    expect(allLogText()).toMatch(/region_history_not_recorded: org [0-9a-f-]+ job [0-9a-f-]+ \(\w+\); the job is unchanged/);
    expect(logged('discovery_scan_summary')[0]).toMatchObject({ outcome: 'completed', history_recorded: false });
  }, 60_000);

  it('a row that already holds a history (another writer got there first) is never overwritten', async () => {
    const orgId = await insertOrg();
    mockAws();
    const proto = AWSResourceDiscoveryService.prototype as any;
    const realRecord = proto.recordRegionHistory;
    jest.spyOn(proto, 'recordRegionHistory').mockImplementation(async function (this: unknown, ...args: any[]) {
      const [, observer, jobId] = args as [unknown, ScanObserver, string];
      const earlier = { ...observer.history()!, process: { ...observer.history()!.process, concurrent_scans_at_start: 4242 } };
      await pool.query(`UPDATE resource_discovery_jobs SET region_history = $1::jsonb WHERE id = $2`, [JSON.stringify(earlier), jobId]);
      return realRecord.apply(this, args);
    });
    await service().discoverAllResources(orgId);
    const job = await lastJob(orgId);
    expect(job.status).toBe('completed');
    expect(job.region_history.process.concurrent_scans_at_start).toBe(4242);
    expect(logged('discovery_scan_summary')[0]).toMatchObject({ outcome: 'completed', history_recorded: false });
  }, 60_000);
});

// ---------------------------------------------------------------------------
describe('Q7: resources added per region', () => {
  const instance = (id: string) => ({ InstanceId: id, InstanceType: 't3.micro', State: { Name: 'running' }, Tags: [] });

  it('added = rows newly inserted in that region; one already present is updated, never added; a repeat scan adds nothing; job totals unchanged', async () => {
    const HOME_NEW = 'i-0cccccccccccccccc';
    const orgId = await insertOrg();
    const OLD = 'i-0aaaaaaaaaaaaaaaa';
    const NEW = 'i-0bbbbbbbbbbbbbbbb';
    await pool.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, missing_scan_count, tags, metadata)
       VALUES ($1, $2, $3, $3, 'ec2', $4, 'active', 0, '{}'::jsonb, '{}'::jsonb)`,
      [orgId, `arn:aws:ec2:${EU}:*:instance/${OLD}`, OLD, EU]
    );
    // Two regions each add one: a region's count is its own, never the scan's running total.
    mockAws({
      [EU]: { ec2: { DescribeInstancesCommand: () => ({ Reservations: [{ Instances: [instance(OLD), instance(NEW)] }] }) } },
      [HOME]: { ec2: { DescribeInstancesCommand: () => ({ Reservations: [{ Instances: [instance(HOME_NEW)] }] }) } },
    });
    await service().discoverAllResources(orgId);
    const first = await lastJob(orgId);
    const eu = first.region_history.regions.find((r: any) => r.region === EU);
    expect(eu).toMatchObject({ resources_added: 1, resources_updated: 1 });
    expect(first.region_history.regions.find((r: any) => r.region === HOME)).toMatchObject({ resources_added: 1, resources_updated: 0 });
    for (const r of first.region_history.regions.filter((x: any) => x.region !== EU && x.region !== HOME)) expect([r.region, r.resources_added]).toEqual([r.region, 0]);
    // The job's own totals are counted as before: every region's together.
    const sum = (key: string) => first.region_history.regions.reduce((s: number, r: any) => s + r[key], 0);
    expect(first.resources_discovered).toBe(sum('resources_added'));
    expect(first.resources_updated).toBe(sum('resources_updated'));

    jest.restoreAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockAws({ [EU]: { ec2: { DescribeInstancesCommand: () => ({ Reservations: [{ Instances: [instance(OLD), instance(NEW)] }] }) } } });
    await service().discoverAllResources(orgId);
    const second = (await lastJob(orgId)).region_history.regions.find((r: any) => r.region === EU);
    expect(second).toMatchObject({ resources_added: 0, resources_updated: 2 });
  }, 90_000);

  it('Resource Explorer path (review L-2): a region\'s generic resources are added once; seen again they are updated, never added', async () => {
    const REGION = 'ap-south-1';
    const vpc = (n: number) => ({
      Arn: `arn:aws:ec2:${REGION}:123456789012:vpc/vpc-0000000${n}`, Region: REGION, Service: 'ec2', CfnResourceType: 'AWS::EC2::VPC', Properties: [],
    });
    const explorer = { SearchCommand: () => ({ Resources: [vpc(1), vpc(2)], Count: { TotalResources: 2, Complete: true } }) };
    const orgId = await insertOrg();
    mockAws({ [REGION]: { explorer } });
    await service().discoverAllResources(orgId);
    const first = (await lastJob(orgId)).region_history.regions.find((r: any) => r.region === REGION);
    expect(first).toMatchObject({ bucket: 'completed', resources_added: 2, resources_updated: 0 });
    const stored = await pool.query(`SELECT count(*)::int AS n FROM aws_resources WHERE organization_id = $1 AND region = $2`, [orgId, REGION]);
    expect(stored.rows[0].n).toBe(2);

    jest.restoreAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockAws({ [REGION]: { explorer } });
    await service().discoverAllResources(orgId);
    const second = (await lastJob(orgId)).region_history.regions.find((r: any) => r.region === REGION);
    expect(second).toMatchObject({ bucket: 'completed', resources_added: 0, resources_updated: 2 });
  }, 90_000);
});

// ---------------------------------------------------------------------------
describe('accounts, tenants and the home-only path', () => {
  it('aws_account_id: new jobs only (no backfill), per account; a reconnect to another account changes new jobs, never old ones', async () => {
    const orgId = await insertOrg({ account: DOC_ACCOUNT_A });
    // A job from before PR-3's column existed (NULL): it stays unknown.
    await pool.query(`INSERT INTO resource_discovery_jobs (organization_id, status) VALUES ($1, 'completed')`, [orgId]);
    mockAws();
    await service().discoverAllResources(orgId);
    await setAccount(orgId, DOC_ACCOUNT_B);
    await service().discoverAllResources(orgId);
    expect((await jobs(orgId)).map((j) => j.aws_account_id)).toEqual([null, DOC_ACCOUNT_A, DOC_ACCOUNT_B]);
  }, 90_000);

  it('aws_account_id comes from the role ARN the lease is keyed on, never from aws_accounts.account_id, even when that column holds a different 12-digit value (review L-3)', async () => {
    const orgId = await insertOrg({ account: DOC_ACCOUNT_A });
    const placeholderColumn = (await pool.query(`SELECT account_id FROM aws_accounts WHERE org_id = $1`, [orgId])).rows[0].account_id;
    // A different, valid 12-digit value in the account row's own column (AWS's documentation example).
    await pool.query(`UPDATE aws_accounts SET account_id = $2 WHERE org_id = $1`, [orgId, DOC_ACCOUNT_B]);
    try {
      await refreshPlaceholderAccount(pool, orgId);
      mockAws();
      await service().discoverAllResources(orgId);
      const job = await lastJob(orgId);
      expect(job.status).toBe('completed');
      expect(job.aws_account_id).toBe(DOC_ACCOUNT_A);
      // The two values in play, literally: a random connection UUID can itself end in 12 digits, so no shape match here.
      expect(JSON.stringify(job.region_history)).not.toContain(DOC_ACCOUNT_A);
      expect(JSON.stringify(job.region_history)).not.toContain(DOC_ACCOUNT_B);
      expect(allLogText()).not.toContain(DOC_ACCOUNT_A);
      expect(allLogText()).not.toContain(DOC_ACCOUNT_B);
    } finally {
      // The fixture's cleanup removes placeholder rows only: put the column back.
      await pool.query(`UPDATE aws_accounts SET account_id = $2 WHERE org_id = $1`, [orgId, placeholderColumn]);
      await refreshPlaceholderAccount(pool, orgId);
    }
  }, 60_000);

  it('two organizations scanning at once: each job gets its own history, its own connection, its own account', async () => {
    const orgA = await insertOrg({ account: DOC_ACCOUNT_A });
    const orgB = await insertOrg({ account: DOC_ACCOUNT_B });
    mockAws({ 'ap-south-1': { fail: (command) => (command === 'DescribeInstancesCommand' ? awsError('UnauthorizedOperation') : undefined) } });
    await Promise.all([service().discoverAllResources(orgA), service().discoverAllResources(orgB)]);
    const [a, b] = [await lastJob(orgA), await lastJob(orgB)];
    expect([a.aws_account_id, b.aws_account_id]).toEqual([DOC_ACCOUNT_A, DOC_ACCOUNT_B]);
    expect(a.region_history.connection_id).toBe(await connectionId(orgA));
    expect(b.region_history.connection_id).toBe(await connectionId(orgB));
    for (const h of [a.region_history, b.region_history]) expect(h.counts).toMatchObject({ requested: 5, couldnt_check: 1 });
    // Each scan's summary names its own job.
    const summaries = logged('discovery_scan_summary');
    expect(summaries.map((s) => s.job_id).sort()).toEqual([a.id, b.id].sort());
  }, 90_000);

  it('flag off (home only): no history, no region line, one summary line (counts null); the job otherwise as before', async () => {
    const orgId = await insertOrg({ flag: false, account: DOC_ACCOUNT_A });
    const { built } = mockAws();
    await service().discoverAllResources(orgId);
    const job = await lastJob(orgId);
    expect(job).toMatchObject({ status: 'completed', region_history: null, aws_account_id: DOC_ACCOUNT_A });
    expect(built).not.toHaveBeenCalled();
    expect(logged('discovery_region_scan')).toEqual([]);
    const summaries = logged('discovery_scan_summary');
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ mode: 'home_only', counts: null, outcome: 'completed', history_recorded: null });
    expect(allLogText()).not.toContain(DOC_ACCOUNT_A);
  }, 60_000);
});

// ---------------------------------------------------------------------------
describe('measurement never changes the scan (review L-5)', () => {
  async function leaseState(orgId: string) {
    return (await pool.query(`SELECT released_at, heartbeat_at FROM aws_scan_leases WHERE organization_id = $1`, [orgId])).rows[0];
  }

  /** The lease was released and its heartbeat stopped (heartbeat_at no longer moves). */
  async function expectLeaseReleased(orgId: string) {
    const before = await leaseState(orgId);
    expect(before.released_at).not.toBeNull();
    await new Promise((r) => setTimeout(r, 600)); // three heartbeat intervals (FAST: 200 ms)
    expect((await leaseState(orgId)).heartbeat_at).toEqual(before.heartbeat_at);
  }

  /** The heartbeat stopped (heartbeat_at no longer moves). For a lost lease, which is no longer this scan's to release. */
  async function expectHeartbeatStopped(orgId: string) {
    const before = await leaseState(orgId);
    expect(before.heartbeat_at).not.toBeNull();
    await new Promise((r) => setTimeout(r, 600)); // three heartbeat intervals (FAST: 200 ms)
    expect((await leaseState(orgId)).heartbeat_at).toEqual(before.heartbeat_at);
  }

  function measurementThrows() {
    const finish = jest.spyOn(ScanObserver.prototype, 'finish').mockImplementation(() => {
      throw Object.assign(new Error('placeholder measurement failure'), { name: 'MeasurementFailure' });
    });
    const summary = jest.spyOn(ScanObserver.prototype, 'summaryLine').mockImplementation(() => {
      throw Object.assign(new Error('placeholder summary failure'), { name: 'SummaryFailure' });
    });
    return { finish, summary };
  }

  it('a fatal scan error: the measurement calls in its catch and finally throw; the original error propagates and the lease is released', async () => {
    const orgId = await insertOrg();
    mockAws();
    const original = Object.assign(new Error('placeholder fatal step'), { name: 'PlaceholderFatal' });
    jest.spyOn(AWSResourceDiscoveryService.prototype as any, 'discoveryWarningsColumnExists').mockRejectedValue(original);
    const { finish, summary } = measurementThrows();
    const error = await service().discoverAllResources(orgId).catch((err) => err);
    expect(error).toBe(original);
    expect(finish).toHaveBeenCalled();
    expect(summary).toHaveBeenCalled();
    expect((await lastJob(orgId)).status).toBe('failed');
    await expectLeaseReleased(orgId);
    expect(allLogText()).toMatch(/scan_measurement_failed: org [0-9a-f-]+ finish \(MeasurementFailure\); the scan is unchanged/);
    expect(allLogText()).toMatch(/scan_measurement_failed: org [0-9a-f-]+ summary \(SummaryFailure\); the scan is unchanged/);
  }, 60_000);

  it('a lost lease: finish throws on the lease-lost path; the lease-lost error itself propagates and the heartbeat stops', async () => {
    const orgId = await insertOrg();
    mockAws();
    const realWrite = foundation.recordRegionScanStatus;
    jest.spyOn(foundation, 'recordRegionScanStatus').mockImplementation(async (client, lease, scan) => {
      const written = await realWrite(client, lease, scan);
      if (scan.region === 'ap-south-1') await pool.query(`UPDATE aws_accounts SET role_arn = 'arn:aws:iam::111122223333:role/devcontrol-readonly' WHERE org_id = $1`, [orgId]);
      return written;
    });
    const { finish } = measurementThrows();
    const error = await service({ regionPool: 1 }).discoverAllResources(orgId).catch((err) => err);
    expect(isLeaseLost(error)).toBe(true);
    expect(finish).toHaveBeenCalled();
    expect((await lastJob(orgId)).status).toBe('failed');
    await expectHeartbeatStopped(orgId);
  }, 60_000);

  it('a completed scan: finish and the summary line throw; the scan still returns its result, the job is completed and the lease released', async () => {
    const orgId = await insertOrg();
    mockAws();
    jest.spyOn(ScanObserver.prototype, 'history').mockImplementation(() => {
      throw Object.assign(new Error('placeholder history failure'), { name: 'HistoryFailure' });
    });
    measurementThrows();
    const result = await service().discoverAllResources(orgId);
    expect(result.errors).toEqual([]);
    const job = await lastJob(orgId);
    expect(job).toMatchObject({ status: 'completed', resources_discovered: result.resources_discovered, region_history: null });
    await expectLeaseReleased(orgId);
  }, 60_000);
});
