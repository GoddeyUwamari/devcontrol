/**
 * C4b: what EC2 rightsizing findings do to stored rows (live database, like
 * cost-recommendations-rds-retired.test.ts). AWS is faked: the real analyzeAllResources()
 * and the real low-activity (ec2_idle) detector run on fake EC2/CloudWatch/ELB/Auto Scaling
 * clients and a fake Compute Optimizer client; the other detectors are stubbed. No AWS SDK
 * client is constructed and no network call is made. The rightsizing switch is turned on
 * here through the test seams, as C4b-on will; the catalog rule itself stays 'planned'.
 * Compute Optimizer PR-2: the connection's saved compare is v2-ready (an in-memory store, which
 * keeps no hold between scans: holds are tested in compute-optimizer-scan-read.test.ts).
 *
 *   - idle and rightsizing on the same instance: one stored claim, idle's;
 *   - an instance that becomes idle loses its rightsizing row (one claim, never two);
 *   - a stored rightsizing row has no DevControl dollar figure and is never summed;
 *   - not enrolled later: the earlier rightsizing row does not outlive its evidence;
 *   - another organization with the same instance IDs is never touched.
 */
import { Pool } from 'pg';
import { CostRecommendationsRepository } from '../cost-recommendations.repository';
import costOptimizationService from '../../services/cost-optimization.service';
import { AWSClientFactory } from '../../services/aws-client-factory.service';
import { OptimizationRuleConfigService } from '../../services/optimization-rule-config.service';
import { savingsFigure } from '../../services/estimated-savings';
import { ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING } from '../../config/optimization-rules';
import { TestLeases } from '../../services/__tests__/helpers/scan-source';
import { fakeAutoScaling, fakeClassicElb, fakeCloudWatch, fakeEc2, fakeElb } from '../../services/__tests__/helpers/low-activity-aws';

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const pool = new Pool(dbConfig());
const repository = new CostRecommendationsRepository();
const createdOrgIds: string[] = [];
const leases = new TestLeases(pool);
const service = costOptimizationService as any;
const ACCOUNT = '123456789012';
const BUSY = 'i-0aaaaaaaaaaaaaaaa';
const QUIET = 'i-0bbbbbbbbbbbbbbbb';
const DAY = 24 * 60 * 60 * 1000;
const SCOPE = { homeRegion: 'us-east-1' };

const OTHER_DETECTORS = [
  'detectUnusedElasticIPs', 'detectUnattachedEBSVolumes', 'detectGp2ToGp3Migrations', 'detectS3LifecycleOptimization',
  'detectLowUsageLambdaFunctions', 'detectDynamoDBCapacityOptimization', 'detectDynamoDBOnDemandVsProvisionedOptimization',
  'detectReservedInstanceOpportunities', 'detectIdleRDSInstances', 'detectOldEBSSnapshots', 'detectIdleNatGateways', 'detectUnusedLogGroups',
];

async function insertOrg(): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'free', 'free') RETURNING id`,
    [`C4b Org ${suffix}`, `c4b-org-${suffix}`, `C4b Org ${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  await leases.hold(rows[0].id);
  return rows[0].id as string;
}

async function ec2Rows(orgId: string) {
  await pool.query("SELECT set_config('app.current_organization_id', $1, false)", [orgId]);
  const { rows } = await pool.query(
    `SELECT resource_id, issue, status, potential_savings, metadata FROM cost_recommendations
     WHERE organization_id = $1 AND resource_type = 'EC2' ORDER BY resource_id, issue`,
    [orgId]
  );
  return rows;
}
const brief = (rows: Array<{ resource_id: string; issue: string; status: string }>) => rows.map((r) => `${r.resource_id}:${r.issue}:${r.status}`);

const overProvisioned = (id: string) => ({
  instanceArn: `arn:aws:ec2:us-east-1:${ACCOUNT}:instance/${id}`, accountId: ACCOUNT, currentInstanceType: 'm5.xlarge',
  instanceState: 'running', finding: 'OVER_PROVISIONED', findingReasonCodes: ['CPUOverprovisioned'], lookBackPeriodInDays: 14,
  recommendationSources: [{ recommendationSourceType: 'Ec2Instance' }],
  recommendationOptions: [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, savingsOpportunity: { estimatedMonthlySavings: { currency: 'USD', value: 70.08 } } }],
});

/** One scan's fake account: which instances are busy, and what Compute Optimizer answers. */
function connect(opts: { busy: string[]; enrollment?: string }) {
  const now = new Date();
  const instance = (id: string) => ({ InstanceId: id, InstanceType: 'm5.xlarge', LaunchTime: new Date(Date.now() - 60 * DAY), State: { Name: 'running' }, Placement: { Tenancy: 'default' }, PlatformDetails: 'Linux/UNIX' });
  const computeOptimizer = {
    send: jest.fn(async (command: any) => {
      if (command.constructor.name === 'GetEnrollmentStatusCommand') return { status: opts.enrollment ?? 'Active' };
      return { instanceRecommendations: [overProvisioned(BUSY), overProvisioned(QUIET)] };
    }),
  };
  const clients = {
    enabled: true, region: 'us-east-1', accountId: ACCOUNT,
    ec2: fakeEc2([instance(BUSY), instance(QUIET)] as any),
    cloudWatch: fakeCloudWatch(now, Object.fromEntries(opts.busy.map((id) => [id, { cpu: () => 55 }]))),
    elb: fakeElb({}), elbClassic: fakeClassicElb({}), autoScaling: fakeAutoScaling({}),
    computeOptimizer,
  };
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(clients as any);
  jest.spyOn(OptimizationRuleConfigService.prototype, 'resolveEffectiveConfig').mockResolvedValue({ ruleId: 'lambda_low_usage', parameterId: 'max_invocations', value: 10, source: 'default' } as any);
  // C3b: the unused log group check also carries the log retention result (the commit-D stub shape).
  for (const detector of OTHER_DETECTORS) {
    jest.spyOn(service, detector).mockResolvedValue(
      detector === 'detectUnusedLogGroups' ? { success: true, issues: [], logGroupRetention: { success: true, issues: [] } } : { success: true, issues: [] },
    );
  }
}

async function scan(orgId: string, opts: { busy: string[]; enrollment?: string }) {
  connect(opts);
  const { observations } = await costOptimizationService.analyzeAllResources(orgId);
  await repository.reconcileActiveRecommendations(orgId, observations, SCOPE, leases.of(orgId));
  jest.restoreAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
}

/** v2-ready: contract 2 with SecurityAudit and ViewOnlyAccess (PR-2, D2). */
const V2_COMPARE = {
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches',
};
const v2ReadyStore = () => ({
  readChecks: async () => ({ policy_result: V2_COMPARE, policy_checked_at: new Date() }),
  scanCompareDue: () => false,
  savePolicy: async () => true,
  readReadiness: async () => null,
  saveReadiness: async () => true,
});

const originalEnabled = service.rightsizingEnabled;
const originalStore = service.rightsizingStore;
const originalConnectionFor = service.rightsizingConnectionFor;
const originalPlanIncludes = service.rightsizingPlanIncludes;
beforeEach(() => {
  service.rightsizingEnabled = () => true;
  // C4b-on ON-1: switched on means the gate AND a plan that includes EC2 rightsizing (a Pro organization).
  service.rightsizingPlanIncludes = async () => true;
  service.rightsizingStore = v2ReadyStore();
  service.rightsizingConnectionFor = () => ({ awsAccountRowId: '00000000-0000-4000-8000-0000000000a1', identity: 'connection-a1', roleArn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, awsAccountId: ACCOUNT });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  service.rightsizingEnabled = originalEnabled;
  service.rightsizingStore = originalStore;
  service.rightsizingConnectionFor = originalConnectionFor;
  service.rightsizingPlanIncludes = originalPlanIncludes;
  jest.restoreAllMocks();
});
afterAll(async () => {
  await leases.cleanup();
  if (createdOrgIds.length > 0) await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  await pool.end();
});

describe('C4b: EC2 rightsizing rows', () => {
  it('idle wins at persistence: one stored claim per instance; the rightsizing row has no DevControl figure', async () => {
    const orgId = await insertOrg();
    await scan(orgId, { busy: [BUSY] });
    const rows = await ec2Rows(orgId);
    expect(brief(rows)).toEqual([`${BUSY}:${ISSUE_EC2_RIGHTSIZING}:ACTIVE`, `${QUIET}:${ISSUE_EC2_IDLE_INSTANCE}:ACTIVE`]);
    const rightsizing = rows.find((r) => r.issue === ISSUE_EC2_RIGHTSIZING)!;
    expect(rightsizing.potential_savings).toBe('0.00');
    expect(rightsizing.metadata).not.toHaveProperty('savings_basis');
    expect(rightsizing.metadata.ec2_rightsizing.aws_compute_optimizer_estimate).toMatchObject({ on_demand_monthly: { currency: 'USD', value: 70.08 }, counted_in_totals: false });
    expect(savingsFigure(rightsizing)).toEqual({ kind: 'none' });
    const breakdown = await repository.getActiveSavingsBreakdown(orgId);
    expect(JSON.stringify(breakdown)).not.toContain('70.08');
  });

  it('an instance that becomes idle loses its rightsizing row: never two claims', async () => {
    const orgId = await insertOrg();
    await scan(orgId, { busy: [BUSY] });
    await scan(orgId, { busy: [] });
    expect(brief((await ec2Rows(orgId)).filter((r) => r.status === 'ACTIVE'))).toEqual([
      `${BUSY}:${ISSUE_EC2_IDLE_INSTANCE}:ACTIVE`,
      `${QUIET}:${ISSUE_EC2_IDLE_INSTANCE}:ACTIVE`,
    ]);
  });

  it('not enrolled later: the earlier rightsizing row does not outlive its evidence', async () => {
    const orgId = await insertOrg();
    await scan(orgId, { busy: [BUSY] });
    await scan(orgId, { busy: [BUSY], enrollment: 'Inactive' });
    expect(brief((await ec2Rows(orgId)).filter((r) => r.status === 'ACTIVE'))).toEqual([`${QUIET}:${ISSUE_EC2_IDLE_INSTANCE}:ACTIVE`]);
  });

  it('another organization with the same instance IDs is never touched', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    await scan(orgB, { busy: [QUIET] });
    const before = brief(await ec2Rows(orgB));
    expect(before).toEqual([`${BUSY}:${ISSUE_EC2_IDLE_INSTANCE}:ACTIVE`, `${QUIET}:${ISSUE_EC2_RIGHTSIZING}:ACTIVE`]);
    await scan(orgA, { busy: [BUSY] });
    await scan(orgA, { busy: [], enrollment: 'Inactive' });
    expect(brief(await ec2Rows(orgB))).toEqual(before);
  });
});
