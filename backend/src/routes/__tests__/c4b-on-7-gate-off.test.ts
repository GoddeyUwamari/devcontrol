/**
 * C4b-on ON-7, gate off: the full response bodies of every endpoint ON-7 touches, over the real
 * routes, are byte for byte what they were before ON-7: POST /analyze, GET my-result, analysis-runs
 * and stats, Connect, GET checks and Check again.
 * The committed snapshot was written by this same file on ON-7's base (6608fc9e), not by ON-7's code,
 * so a difference here is a change customers would see today. Never update it with -u.
 * Only values that differ on every run (IDs, times, the placeholder account number, the generated External ID) are replaced, in
 * the raw text: key order, null against absent, and number against string all count.
 * STS, IAM, the probes, discovery and the detectors are faked. Placeholders only.
 */
import * as awsRoutes from '../aws.routes';
import costRecommendationsRoutes from '../cost-recommendations.routes';
import costOptimizationService, { type DetectorObservation } from '../../services/cost-optimization.service';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import * as checksRepository from '../../repositories/aws-connection-checks.repository';
import * as subscriptionMiddleware from '../../middleware/subscription.middleware';
import { createRoleGateHarness, type RoleGateOrg } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';

const mockStsSend = jest.fn();
jest.mock('@aws-sdk/client-sts', () => ({
  STSClient: jest.fn().mockImplementation(() => ({ send: (...args: unknown[]) => mockStsSend(...args) })),
  AssumeRoleCommand: jest.fn().mockImplementation((input: unknown) => input),
}));

const h = createRoleGateHarness('c4b-on7-off');
const savedPlatformAccountId = process.env.AWS_ACCOUNT_ID;
let org: RoleGateOrg;

function normalize(text: string): string {
  const ids = new Map<string, string>();
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
      if (!ids.has(id)) ids.set(id, `<id ${ids.size + 1}>`);
      return ids.get(id)!;
    })
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, '<time>')
    .replace(/(?<!\d)\d{12}(?!\d)/g, '<account>')
    .replace(/"external_id":"[A-Za-z0-9_-]{32}"/g, '"external_id":"<external id>"')
    .replace(/DC-[A-Z]{12}/g, '<reference>');
}
async function body(method: string, route: string, payload?: unknown) {
  const res = await h.sendAs(org.orgId, org.owner, method, route, payload);
  return { status: res.status, body: normalize(await res.text()) };
}

const finding = (id: string) => ({
  resource_id: id, resource_name: id, resource_type: 'EC2', issue: 'Idle Instance', description: 'placeholder', potential_savings: 12.5,
  severity: 'LOW' as const, aws_region: 'us-east-1', metadata: { savings_basis: 'estimated: placeholder' },
});
function analysis(observations: DetectorObservation[], riSucceeded = true) {
  jest.spyOn(costOptimizationService, 'analyzeAllResources').mockResolvedValue({ observations, riRecommendations: [], riSucceeded, homeRegion: 'us-east-1' });
}
const COMPLETE: DetectorObservation[] = [
  { issue: 'Idle Instance', success: true, recommendations: [finding('i-0aaaaaaaaaaaaaaaa')] },
  { issue: 'Unattached EBS Volume', success: true, recommendations: [] },
];

beforeAll(async () => {
  process.env.AWS_ACCOUNT_ID = '123456789012';
  await ensureSharedFixtureTable(h.pool, 'aws_accounts');
  await ensureSharedFixtureTable(h.pool, 'aws_connect_sessions');
  await h.listen((app) => {
    app.use('/api/aws', awsRoutes.default);
    app.use('/api/cost-recommendations', costRecommendationsRoutes);
  });
});
afterAll(async () => {
  if (savedPlatformAccountId === undefined) delete process.env.AWS_ACCOUNT_ID;
  else process.env.AWS_ACCOUNT_ID = savedPlatformAccountId;
  await h.close(async (orgIds) => {
    for (const table of ['cost_recommendations', 'cost_analysis_runs']) await h.pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds]);
    for (const table of ['aws_accounts', 'aws_connect_sessions']) await h.pool.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds]);
  });
});
beforeEach(async () => {
  for (const method of ['error', 'warn', 'log'] as const) jest.spyOn(console, method).mockImplementation(() => {});
  mockStsSend.mockReset();
  mockStsSend.mockResolvedValue({
    Credentials: { AccessKeyId: 'ASIAEXAMPLE', SecretAccessKey: 'secret-example', SessionToken: 'token-example', Expiration: new Date(Date.now() + 900e3) },
    AssumedRoleUser: { AssumedRoleId: 'AROAEXAMPLEROLEID0001:devcontrol-validation', Arn: 'arn:aws:sts::123456789012:assumed-role/DevControlRole/devcontrol-validation' },
  });
  jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({
    job_id: 'stub-job', resources_discovered: 0, resources_updated: 0, resources_deleted: 0, errors: [], warnings: [],
  } as any);
  const ok = () => ({ send: jest.fn(async () => ({ Regions: [{ RegionName: 'us-east-1', OptInStatus: 'opt-in-not-required' }] })) });
  awsRoutes.connectTestHooks.probeClients = { ec2: ok(), s3: ok(), lambda: ok(), cloudWatch: ok(), costExplorer: ok(), resourceExplorer: ok() } as any;
  awsRoutes.connectTestHooks.iam = {
    send: jest.fn(async (command: any) => (command.constructor.name === 'ListAttachedRolePoliciesCommand'
      ? { AttachedPolicies: [{ PolicyArn: 'arn:aws:iam::aws:policy/SecurityAudit' }, { PolicyArn: 'arn:aws:iam::aws:policy/job-function/ViewOnlyAccess' }], IsTruncated: false }
      : { PolicyNames: [], IsTruncated: false })),
  } as any;
  org = await h.buildOrg();
});
afterEach(() => {
  awsRoutes.resetConnectTestHooks();
  jest.restoreAllMocks();
});
const connect = () => body('POST', '/aws/accounts', { roleArn: `arn:aws:iam::${100000000000 + Math.floor(Math.random() * 899999999999)}:role/DevControlRole` });
const READS = { myResult: '/cost-recommendations/analysis-runs/my-result', runs: '/cost-recommendations/analysis-runs?source=all', stats: '/cost-recommendations/stats' };
async function reads() {
  return { myResult: await body('GET', READS.myResult), runs: await body('GET', READS.runs), stats: await body('GET', READS.stats) };
}

it('Connect, GET checks and Check again', async () => {
  const connected = await connect();
  expect(connected.status).toBe(201);
  const checks = await body('GET', '/aws/accounts/checks');
  const again = await body('POST', '/aws/accounts/check-again', {});
  expect([checks.status, again.status]).toEqual([200, 200]);
  expect({ connected, checks, again }).toMatchSnapshot();
});

it('before any run', async () => {
  await connect();
  expect(await reads()).toMatchSnapshot();
});

it.each<[string, DetectorObservation[], boolean]>([
  ['a run where every check completed', COMPLETE, true],
  ['a run with resources it couldn\'t check', [{ ...COMPLETE[0], unknownResourceIds: ['i-0bbbbbbbbbbbbbbbb'] }, COMPLETE[1]], true],
  ['a partial run', [COMPLETE[0], { issue: 'Unattached EBS Volume', success: false, recommendations: [], failureReason: 'permissions' }], true],
  ['a run where no check completed', COMPLETE.map(({ issue }) => ({ issue, success: false, recommendations: [], failureReason: 'rate_limited' as const })), false],
])('%s', async (_name, observations, riSucceeded) => {
  await connect();
  analysis(observations, riSucceeded);
  const analyze = await body('POST', '/cost-recommendations/analyze', {});
  expect({ analyze, ...(await reads()) }).toMatchSnapshot();
});

it('reads of a run recorded before checks were, a running one and an interrupted one', async () => {
  await connect();
  await h.pool.query(
    `INSERT INTO cost_analysis_runs (organization_id, status, source, initiated_by_user_id, started_at, created_at, completed_at, lease_acquired_at) VALUES
       ($1, 'completed', 'manual', $2, NOW() - interval '3 days', NOW() - interval '3 days', NOW() - interval '3 days', NULL),
       ($1, 'running', 'discovery', NULL, NOW() - interval '2 days', NOW() - interval '2 days', NULL, NOW() - interval '2 days')`,
    [org.orgId, org.owner]
  );
  expect(await reads()).toMatchSnapshot();
});

it('none of these reads looks at the plan for rightsizing or at the stored readiness', async () => {
  await connect();
  const plan = jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement');
  const entitlement = jest.spyOn(subscriptionMiddleware, 'getOrganizationEntitlement');
  const readiness = jest.spyOn(checksRepository, 'readComputeOptimizerReadinessOrNull');
  analysis(COMPLETE);
  await body('POST', '/cost-recommendations/analyze', {});
  await reads();
  await body('GET', '/aws/accounts/checks');
  await body('POST', '/aws/accounts/check-again', {});
  expect([plan.mock.calls, entitlement.mock.calls, readiness.mock.calls]).toEqual([[], [], []]);
});
