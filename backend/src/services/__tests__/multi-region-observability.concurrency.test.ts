/**
 * Multi-region PR-3, condition 2 (fix round 1, review N-2): SDK attempts are attributed
 * per operation under real concurrency, with real SDK retries. Adapted from the
 * independent reviewer's own test (pr3-review-logs/tests/zz-review-pr3-concurrency.test.ts),
 * the only test that caught mutants R3 (a region counting in the scan's sink) and R6 (the
 * scan not run inside its counting context).
 *
 * Two real discovery scans (real Postgres, fake listing clients) of two organizations with
 * two different AWS accounts run at the same time as a Monitoring sweep and as calls made
 * outside any counting context. Every fake listing call also makes REAL SDK CloudWatch
 * calls through clients built by the real AWSClientFactory.buildClients (so the counter is
 * the factory's), whose HTTP handler answers 500 to attempt 1 and 200 to attempt 2: each
 * send = exactly 2 HTTP attempts, one of them an SDK-internal retry. Ground truth is kept
 * at the call site (who called, in which region) and at the HTTP handler (every request).
 * No AWS call is made: the handler is local.
 *
 * Checks: each scan's history per region, cost pass and outside-regions counts equal its
 * own ground truth only (no counter contamination between the scans or from the sweep);
 * the sweep line equals its own calls only; uncontexted calls count nowhere; the handler
 * saw exactly the attempts counted plus the uncontexted ones (no extra request); summary
 * line = history calls. The two 12-digit account IDs are AWS's documentation examples.
 */
import { Pool } from 'pg';
import { GetMetricDataCommand, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { HttpResponse } from '@smithy/protocol-http';
import { AWSResourceDiscoveryService } from '../awsResourceDiscovery';
import { AWSClientFactory } from '../aws-client-factory.service';
import costOptimizationService from '../cost-optimization.service';
import { DEFAULT_AWS_CALL_POLICY } from '../../utils/awsCallPolicy';
import { CloudWatchCallMeter, metered } from '../cloudwatch-call-meter';
import { ACTIVE_INDEX, DEFAULT_VIEW, connectPlaceholderAccount, refreshPlaceholderAccount, removePlaceholderAccounts, stubScanSource } from './helpers/scan-source';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});
const HOME = 'us-east-1';
const SCAN_ORDER = ['us-east-1', 'ap-south-1', 'eu-west-1', 'me-central-1', 'us-west-2'];
const REGION_LIST = { Regions: SCAN_ORDER.map((RegionName) => ({ RegionName, OptInStatus: 'opt-in-not-required' })) };
const ACCT_A = '111122223333';
const ACCT_B = '444455556666';
const MULT: Record<string, number> = { [ACCT_A]: 1, [ACCT_B]: 3 };
const CREDS = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'placeholder-secret', expiration: new Date(Date.now() + 3600_000) };
const createdOrgIds: string[] = [];

// ---- the HTTP boundary: every request any real client sends ----
const boundary: { host: string }[] = [];
const handler = {
  handle: async (request: { headers: Record<string, string>; hostname?: string }) => {
    boundary.push({ host: request.hostname ?? '' });
    await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 6)));
    const attempt = Number(/attempt=(\d+)/.exec(request.headers['amz-sdk-request'] ?? '')?.[1] ?? '1');
    return {
      response: new HttpResponse({
        statusCode: attempt === 1 ? 500 : 200,
        headers: { 'content-type': request.headers['content-type'] ?? '', 'smithy-protocol': 'rpc-v2-cbor' },
        body: Buffer.alloc(0),
      }),
    };
  },
};

let realBuild: typeof AWSClientFactory.buildClients;
const realCw = new Map<string, any>();
function cw(region: string) {
  if (!realCw.has(region)) {
    const c = realBuild.call(AWSClientFactory, HOME, { ...CREDS } as any, undefined).getCloudWatchClientForRegion(region);
    (c.config as any).requestHandler = handler;
    realCw.set(region, c);
  }
  return realCw.get(region);
}
const gms = () => new GetMetricStatisticsCommand({ Namespace: 'N', MetricName: 'M', StartTime: new Date(0), EndTime: new Date(1000), Period: 60 });
const gmd = (n: number) => new GetMetricDataCommand({ MetricDataQueries: Array.from({ length: n }, (_, i) => ({ Id: `m${i}` })), StartTime: new Date(0), EndTime: new Date(1000) });

// ---- ground truth, kept at the call site ----
type Truth = { regions: Record<string, number>; cost: number; outside: number };
const truth: Record<string, Truth> = {};
const t = (acct: string) => (truth[acct] ??= { regions: {}, cost: 0, outside: 0 });

async function sideCalls(n: number, region: string) {
  for (let i = 0; i < n; i++) {
    const out = await cw(region).send(gms());
    if (out.$metadata.attempts !== 2) throw new Error(`expected 2 attempts, got ${out.$metadata.attempts}`);
  }
}

type Answer = (input: any) => any;
function fake(answers: Record<string, Answer>) {
  return {
    send: jest.fn(async (command: { constructor: { name: string }; input?: any }) => {
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 4)));
      const answer = answers[command.constructor.name];
      if (!answer) throw Object.assign(new Error('placeholder Unexpected'), { name: 'Unexpected' });
      return answer(command.input ?? {});
    }),
  };
}

function regionClients(region: string, acct: string): any {
  const cloudWatch = fake({ GetMetricStatisticsCommand: () => ({ Datapoints: [] }) });
  return {
    enabled: true,
    region,
    accountId: acct,
    costExplorer: {},
    ec2: fake({
      // Outside any region run (the account's region list, at the scan's start): 1 side call.
      DescribeRegionsCommand: async () => { t(acct).outside += 1; await sideCalls(1, HOME); return REGION_LIST; },
      // Inside the region's run: MULT side calls in this region.
      DescribeInstancesCommand: async () => {
        t(acct).regions[region] = (t(acct).regions[region] ?? 0) + MULT[acct];
        await sideCalls(MULT[acct], region);
        return { Reservations: [] };
      },
      DescribeVolumesCommand: () => ({ Volumes: [] }),
      DescribeSecurityGroupsCommand: () => ({ SecurityGroups: [] }),
    }),
    rds: fake({ DescribeDBInstancesCommand: () => ({ DBInstances: [] }), DescribeDBClustersCommand: () => ({ DBClusters: [] }) }),
    s3: fake({ ListBucketsCommand: () => ({ Buckets: [] }) }),
    s3Control: {},
    cloudWatch,
    lambda: fake({ ListFunctionsCommand: () => ({ Functions: [] }) }),
    ecs: {},
    elb: fake({ DescribeLoadBalancersCommand: () => ({ LoadBalancers: [] }) }),
    eks: {},
    dynamodb: {},
    cloudFront: fake({ ListDistributionsCommand: () => ({ DistributionList: { Items: [] } }) }),
    apiGateway: {},
    elastiCache: {},
    sqs: {},
    sns: {},
    iam: fake({ ListUsersCommand: () => ({ Users: [] }) }),
    backup: fake({ ListRecoveryPointsByResourceCommand: () => ({ RecoveryPoints: [] }) }),
    securityHub: {},
    resourceExplorer: fake({
      GetIndexCommand: () => ACTIVE_INDEX,
      GetDefaultViewCommand: () => DEFAULT_VIEW,
      SearchCommand: () => ({ Resources: [], Count: { TotalResources: 0, Complete: true } }),
    }),
    getDynamoDBClientForRegion: () => fake({}),
    getApplicationAutoScalingClientForRegion: () => ({}),
    getCloudWatchClientForRegion: () => cloudWatch,
    getS3ClientForRegion: () => ({}),
  };
}

const acctOf: Record<string, string> = {};

async function insertOrg(acct: string): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $2, $1, 'starter', 'active') RETURNING id`,
    [`MRO Concurrency ${suffix}`, `mro-conc-${suffix}`]
  );
  const orgId = rows[0].id;
  createdOrgIds.push(orgId);
  await connectPlaceholderAccount(pool, orgId);
  await pool.query(`UPDATE aws_accounts SET role_arn = $2 WHERE org_id = $1`, [orgId, `arn:aws:iam::${acct}:role/devcontrol-readonly`]);
  await refreshPlaceholderAccount(pool, orgId);
  await pool.query(`INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by, note) VALUES ($1, 'multi_region_discovery', true, 'test', 'test')`, [orgId]);
  acctOf[orgId] = acct;
  return orgId;
}

function service(): AWSResourceDiscoveryService {
  const svc = new AWSResourceDiscoveryService(pool);
  (svc as any).leaseTiming = { heartbeat: { intervalMs: 200 }, pollMs: 50, acquireLockTimeoutMs: 15_000 };
  (svc as any).callPolicy = { ...DEFAULT_AWS_CALL_POLICY, sleep: async () => undefined };
  (svc as any).multiRegionTiming = { regionPool: 3, regionDeadlineMs: 60_000, scanBudgetMs: 3600_000, scanDeadlineMs: 7200_000, now: Date.now };
  return svc;
}

const logged = (event: string) =>
  (console.log as jest.Mock).mock.calls.map((a) => String(a[0])).filter((l) => l.startsWith(`{"event":"${event}"`)).map((l) => JSON.parse(l));

beforeAll(() => {
  realBuild = AWSClientFactory.buildClients;
});
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  for (const table of ['soc2_evidence_observations', 'soc2_control_evaluations', 'account_security_findings', 'cost_recommendations', 'cost_analysis_runs',
    'framework_evaluation_runs', 'aws_resources', 'resource_discovery_jobs', 'aws_scan_leases', 'job_leases', 'aws_account_regions', 'organization_feature_flags']) {
    await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [createdOrgIds]).catch(() => undefined);
  }
  await removePlaceholderAccounts(pool, createdOrgIds);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  await pool.end();
}, 30_000);

it('two concurrent scans + a sweep + uncontexted calls, real SDK retries: every attempt lands in its own operation only; no extra request', async () => {
  const orgA = await insertOrg(ACCT_A);
  const orgB = await insertOrg(ACCT_B);
  stubScanSource();
  jest.spyOn(AWSClientFactory, 'createClients').mockImplementation(async (orgId: string) => regionClients(HOME, acctOf[orgId]));
  jest.spyOn(AWSClientFactory, 'buildClients').mockImplementation((region: string, _c: any, accountId: string | undefined) => regionClients(region, accountId!));
  // The cost pass: MULT GetMetricData calls in the home region and one in another region (an S3 bucket's).
  jest.spyOn(costOptimizationService, 'analyzeAllResources').mockImplementation(async (_org: string, scanContext: any) => {
    const acct = scanContext.awsAccountId as string;
    t(acct).cost += MULT[acct] + 1;
    for (let i = 0; i < MULT[acct]; i++) await cw(HOME).send(gmd(2));
    await cw('eu-central-1').send(gms());
    return { observations: [], riRecommendations: [], riSucceeded: true, homeRegion: HOME } as any;
  });

  // The sweep: its own calls in three regions (4 metrics per GetMetricData).
  const sweepTruth: Record<string, number> = { [HOME]: 2, 'eu-west-1': 3, 'sa-east-1': 1 };
  const meter = new CloudWatchCallMeter('cloudwatch_sweep_calls', { organization_id: 'placeholder-sweep', connection_id: null, range: '1h', force_refresh: false });
  const sweep = metered(meter, async () => {
    for (const [region, n] of Object.entries(sweepTruth)) {
      for (let i = 0; i < n; i++) {
        await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 10)));
        await cw(region).send(gmd(4));
      }
    }
    return { ok: true };
  });
  // Calls outside every counting context (as any other route would make).
  let uncontexted = 0;
  const outside = (async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 10)));
      uncontexted++;
      await cw(SCAN_ORDER[i % SCAN_ORDER.length]).send(gms());
    }
  })();

  await Promise.all([service().discoverAllResources(orgA), service().discoverAllResources(orgB), sweep, outside]);

  const jobOf = async (orgId: string) => (await pool.query(`SELECT id, status, region_history, aws_account_id FROM resource_discovery_jobs WHERE organization_id = $1`, [orgId])).rows[0];
  const summaries = logged('discovery_scan_summary');
  let countedTotal = 0;
  for (const [orgId, acct] of [[orgA, ACCT_A], [orgB, ACCT_B]] as const) {
    const job = await jobOf(orgId);
    expect(job.status).toBe('completed');
    expect(job.aws_account_id).toBe(acct);
    const h = job.region_history;
    const truthOf = t(acct);
    // Per region: exactly this org's own calls in that region, 2 attempts each.
    for (const entry of h.regions) expect([entry.region, entry.sdk_attempts]).toEqual([entry.region, 2 * (truthOf.regions[entry.region] ?? 0)]);
    for (const region of SCAN_ORDER) expect(truthOf.regions[region]).toBeGreaterThan(0);
    expect(h.calls.cost_pass.sdk_attempts).toBe(2 * truthOf.cost);
    expect(h.calls.cost_pass.get_metric_data_metrics).toBe(2 * 2 * MULT[acct]);
    expect(h.calls.outside_regions.sdk_attempts).toBe(2 * truthOf.outside);
    const regionSum = Object.values(truthOf.regions).reduce((s, n) => s + n, 0);
    expect(h.calls.sdk_attempts).toBe(2 * (regionSum + truthOf.cost + truthOf.outside));
    const summary = summaries.find((s) => s.job_id === job.id);
    expect(summary.calls).toEqual(h.calls);
    countedTotal += h.calls.sdk_attempts;
  }
  // The sweep: its own calls only.
  const [sweepLine] = logged('cloudwatch_sweep_calls');
  expect(sweepLine.sdk_attempts).toBe(2 * 6);
  for (const [region, n] of Object.entries(sweepTruth)) {
    expect([region, sweepLine.by_region[region]]).toEqual([region, { sdk_attempts: 2 * n, get_metric_data_requests: 2 * n, get_metric_data_metrics: 8 * n, get_metric_statistics_requests: 0, other_attempts: 0 }]);
  }
  expect(Object.keys(sweepLine.by_region).sort()).toEqual(Object.keys(sweepTruth).sort());
  countedTotal += sweepLine.sdk_attempts;
  // The boundary saw exactly every counted attempt plus the uncontexted ones: no extra request, nothing lost.
  expect(boundary.length).toBe(countedTotal + 2 * uncontexted);
}, 120_000);
