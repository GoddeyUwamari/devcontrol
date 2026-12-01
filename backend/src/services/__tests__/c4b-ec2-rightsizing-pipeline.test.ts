/**
 * C4b: EC2 rightsizing inside the real analyzeAllResources(), with the real low-activity
 * (ec2_idle) detector on fake EC2/CloudWatch/ELB/Auto Scaling clients and a fake Compute
 * Optimizer client. The other detectors are stubbed. Fixtures only: no AWS SDK client is
 * constructed, and no network call is made.
 *
 *   - the catalog rule is 'planned', so by default the detector never runs: no Compute
 *     Optimizer call and no rightsizing check on the run;
 *   - switched on (as the v2 publication PR will): idle wins and the two observations never
 *     carry the same instance; the run records the counts and the state; every state from
 *     the rulings reaches the run record as specified.
 */
import costOptimizationService from '../cost-optimization.service';
import { AWSClientFactory, type AWSClients } from '../aws-client-factory.service';
import { OptimizationRuleConfigService } from '../optimization-rule-config.service';
import { summarizeDetectors } from '../cost-analysis-outcome';
import { buildCostRunResult } from '../cost-run-result';
import { aggregateEstimatedSavings, savingsFigure } from '../estimated-savings';
import { ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING, OPTIMIZATION_RULES } from '../../config/optimization-rules';
import { accessDenied, fakeAutoScaling, fakeClassicElb, fakeCloudWatch, fakeEc2, fakeElb } from './helpers/low-activity-aws';

const ACCOUNT = '123456789012';
const OTHER_ACCOUNT = '111122223333';
const BUSY = 'i-0aaaaaaaaaaaaaaaa';
const QUIET = 'i-0bbbbbbbbbbbbbbbb';
const ORG = 'org-c4b-pipeline';
const DAY = 24 * 60 * 60 * 1000;
const service = costOptimizationService as any;

const OTHER_DETECTORS = [
  'detectUnusedElasticIPs', 'detectUnattachedEBSVolumes', 'detectGp2ToGp3Migrations', 'detectS3LifecycleOptimization',
  'detectLowUsageLambdaFunctions', 'detectDynamoDBCapacityOptimization', 'detectDynamoDBOnDemandVsProvisionedOptimization',
  'detectReservedInstanceOpportunities', 'detectIdleRDSInstances', 'detectOldEBSSnapshots', 'detectIdleNatGateways', 'detectUnusedLogGroups', 'detectEksExtendedSupport',
];

const arn = (id: string, account = ACCOUNT, region = 'us-east-1') => `arn:aws:ec2:${region}:${account}:instance/${id}`;
const ec2Instance = (id: string, extra: Record<string, unknown> = {}) => ({
  InstanceId: id, InstanceType: 'm5.xlarge', LaunchTime: new Date(Date.now() - 60 * DAY), State: { Name: 'running' },
  Placement: { Tenancy: 'default' }, PlatformDetails: 'Linux/UNIX', ...extra,
});
const overProvisioned = (id: string, extra: Record<string, unknown> = {}) => ({
  instanceArn: arn(id), accountId: ACCOUNT, currentInstanceType: 'm5.xlarge', instanceState: 'running', finding: 'OVER_PROVISIONED',
  findingReasonCodes: ['CPUOverprovisioned'], lookBackPeriodInDays: 14, recommendationSources: [{ recommendationSourceType: 'Ec2Instance' }],
  recommendationOptions: [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, savingsOpportunity: { estimatedMonthlySavings: { currency: 'USD', value: 70.08 } } }],
  ...extra,
});

function awsError(name: string): Error {
  return Object.assign(new Error('free text from AWS'), { name });
}

/** A fake Compute Optimizer client that records the command names it receives. */
function fakeComputeOptimizer(answer: { enrollment?: () => unknown; recommendations?: () => unknown } = {}) {
  const calls: string[] = [];
  const send = jest.fn(async (command: any) => {
    const name = command.constructor.name as string;
    calls.push(name);
    if (name === 'GetEnrollmentStatusCommand') return (answer.enrollment ?? (() => ({ status: 'Active' })))();
    if (name === 'GetEC2InstanceRecommendationsCommand') return (answer.recommendations ?? (() => ({ instanceRecommendations: [] })))();
    throw new Error(`unexpected ${name}`);
  });
  return { send, calls };
}

interface Setup {
  instances?: Array<Record<string, unknown>> | Error;
  region?: string;
  computeOptimizer?: ReturnType<typeof fakeComputeOptimizer>;
  asgMembers?: string[];
  accountId?: string;
}

function connect(setup: Setup = {}) {
  const now = new Date();
  const computeOptimizer = setup.computeOptimizer ?? fakeComputeOptimizer();
  const clients = {
    enabled: true,
    region: setup.region ?? 'us-east-1',
    accountId: setup.accountId ?? ACCOUNT,
    ec2: fakeEc2((setup.instances ?? [ec2Instance(BUSY), ec2Instance(QUIET)]) as any),
    cloudWatch: fakeCloudWatch(now, { [BUSY]: { cpu: () => 55 } }),
    elb: fakeElb({}),
    elbClassic: fakeClassicElb({}),
    autoScaling: fakeAutoScaling({ autoScalingMembers: setup.asgMembers ?? [] }),
    computeOptimizer,
  };
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(clients as unknown as AWSClients);
  jest.spyOn(OptimizationRuleConfigService.prototype, 'resolveEffectiveConfig').mockResolvedValue(
    { ruleId: 'lambda_low_usage', parameterId: 'max_invocations', value: 10, source: 'default' } as any
  );
  for (const detector of OTHER_DETECTORS) jest.spyOn(service, detector).mockResolvedValue({ success: true, issues: [] });
  return { computeOptimizer, clients };
}

const originalEnabled = service.rightsizingEnabled;
function switchOn() { service.rightsizingEnabled = () => true; }

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  service.rightsizingEnabled = originalEnabled;
  jest.restoreAllMocks();
});

async function analyze() {
  const analysis = await costOptimizationService.analyzeAllResources(ORG);
  const summary = summarizeDetectors(analysis.observations, analysis.riSucceeded, analysis.riRecommendations, analysis.riFailureReason);
  return { analysis, summary, rightsizing: analysis.observations.find((o) => o.issue === ISSUE_EC2_RIGHTSIZING), check: summary.checks.find((c) => c.issue === ISSUE_EC2_RIGHTSIZING) };
}

describe('the catalog keeps ec2_rightsizing planned, so the detector does not run', () => {
  it('the rule is planned, with no issue identity and its detail unchanged', () => {
    const rule = OPTIMIZATION_RULES.find((r) => r.id === 'ec2_rightsizing')!;
    expect(rule).toEqual({
      id: 'ec2_rightsizing', service: 'EC2', name: 'EC2 rightsizing', detail: 'Instances sized larger than their observed CPU/memory usage requires', status: 'planned',
    });
  });

  it('by default: no Compute Optimizer call, no rightsizing observation and no rightsizing check on the run', async () => {
    const { computeOptimizer } = connect({ computeOptimizer: fakeComputeOptimizer({ recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY)] }) }) });
    const { analysis, rightsizing, check } = await analyze();
    expect(computeOptimizer.send).not.toHaveBeenCalled();
    expect(rightsizing).toBeUndefined();
    expect(check).toBeUndefined();
    expect(analysis.observations.find((o) => o.issue === ISSUE_EC2_IDLE_INSTANCE)!.recommendations.map((r) => r.resource_id)).toEqual([QUIET]);
  });
});

describe('switched on (the v2 publication PR): rightsizing in the pipeline', () => {
  it('idle wins: the quiet instance is an idle finding only, the busy one a rightsizing finding only; one claim per instance before persistence', async () => {
    switchOn();
    const { computeOptimizer } = connect({
      computeOptimizer: fakeComputeOptimizer({ recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY), overProvisioned(QUIET)] }) }),
    });
    const { analysis, rightsizing, check, summary } = await analyze();
    const idle = analysis.observations.find((o) => o.issue === ISSUE_EC2_IDLE_INSTANCE)!;
    expect(idle.recommendations.map((r) => r.resource_id)).toEqual([QUIET]);
    expect(rightsizing!.recommendations.map((r) => r.resource_id)).toEqual([BUSY]);
    // Across every observation, each instance carries at most one EC2 finding.
    const ec2Ids = analysis.observations.flatMap((o) => o.recommendations).filter((r) => r.resource_type === 'EC2').map((r) => r.resource_id);
    expect(new Set(ec2Ids).size).toBe(ec2Ids.length);
    expect(computeOptimizer.calls).toEqual(['GetEnrollmentStatusCommand', 'GetEC2InstanceRecommendationsCommand']);

    const rec = rightsizing!.recommendations[0];
    expect(rec).toMatchObject({ resource_type: 'EC2', issue: ISSUE_EC2_RIGHTSIZING, aws_region: 'us-east-1', potential_savings: 0, severity: 'LOW' });
    expect(rec.metadata).toMatchObject({ savings_note: 'no_regional_price_source', severity_basis: 'fixed_low_unknown_price' });
    expect(rec.metadata).not.toHaveProperty('savings_basis');
    expect(savingsFigure(rec)).toEqual({ kind: 'none' });
    // AWS's $70.08 is evidence only: no total includes it.
    expect(aggregateEstimatedSavings(rightsizing!.recommendations)).toEqual({ total: 0, byResourceType: {}, ceilingTotal: 0, ceilingByResourceType: {} });
    expect(rec.description).toContain('AWS Compute Optimizer estimate: $70/mo at On-Demand rates.');
    expect(rec.description).toContain('No DevControl estimate');

    expect(check).toMatchObject({ rule_id: null, outcome: 'complete', detected: 1, unknown: 0 });
    expect(check!.ec2_rightsizing).toMatchObject({ state: 'checked', evaluated: 2, flagged: 1, excluded: { ec2_idle: 1 } });
    expect(summary.state).toBe('completed');
  });

  it('an Auto Scaling group member is excluded and counted (membership read for the candidate)', async () => {
    switchOn();
    connect({ asgMembers: [BUSY], computeOptimizer: fakeComputeOptimizer({ recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY)] }) }) });
    const { rightsizing, check } = await analyze();
    expect(rightsizing!.recommendations).toEqual([]);
    expect(check!.ec2_rightsizing!.excluded.auto_scaling_group).toBe(1);
  });

  it('Spot is excluded and counted', async () => {
    switchOn();
    connect({
      instances: [ec2Instance(BUSY, { InstanceLifecycle: 'spot' })],
      computeOptimizer: fakeComputeOptimizer({ recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY)] }) }),
    });
    const { rightsizing, check } = await analyze();
    expect(rightsizing!.recommendations).toEqual([]);
    expect(check!.ec2_rightsizing!.excluded.spot).toBe(1);
  });

  it('another account\'s recommendation for the same instance ID is never mixed in', async () => {
    switchOn();
    connect({
      computeOptimizer: fakeComputeOptimizer({ recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY, { instanceArn: arn(BUSY, OTHER_ACCOUNT), accountId: OTHER_ACCOUNT })] }) }),
    });
    const { rightsizing, check } = await analyze();
    expect(rightsizing!.recommendations).toEqual([]);
    expect(check!.ec2_rightsizing).toMatchObject({ ignored: { account_mismatch: 1 }, not_flagged: { no_recommendation: 1 } });
  });

  it('not enrolled: the check completes with the instance couldn\'t be fully checked and the state recorded, never "no savings"', async () => {
    switchOn();
    const { computeOptimizer } = connect({ computeOptimizer: fakeComputeOptimizer({ enrollment: () => ({ status: 'Inactive' }) }) });
    const { rightsizing, check, summary } = await analyze();
    expect(computeOptimizer.calls).toEqual(['GetEnrollmentStatusCommand']);
    expect(rightsizing!.recommendations).toEqual([]);
    expect(rightsizing!.unknownResourceIds).toEqual([BUSY]);
    expect(check).toMatchObject({ outcome: 'complete', detected: 0, unknown: 1 });
    expect(check!.ec2_rightsizing).toMatchObject({ state: 'not_enrolled', couldnt_check: { no_aws_evidence: 1 }, not_flagged: { no_recommendation: 0 } });
    // The run's banner facts: amber "couldn't be fully checked", never a clean "no opportunities".
    const result = buildCostRunResult({ id: 'r', state: summary.state, completedAt: null, checks: summary.checks, newCount: 0, openCount: 0, unknownResourceCount: summary.unknownResourceCount, message: null, findingsUnchanged: false });
    expect(result.unknownResourceCount).toBeGreaterThan(0);
  });

  it('OptInRequiredException on the recommendations call is the same not-enrolled state', async () => {
    switchOn();
    connect({ computeOptimizer: fakeComputeOptimizer({ recommendations: () => { throw awsError('OptInRequiredException'); } }) });
    const { check } = await analyze();
    expect(check).toMatchObject({ outcome: 'complete', unknown: 1 });
    expect(check!.ec2_rightsizing!.state).toBe('not_enrolled');
  });

  it('a v1 role (AccessDenied): only the rightsizing check reads "Update your DevControl connection"; nothing else changes and nothing throws', async () => {
    switchOn();
    connect({ computeOptimizer: fakeComputeOptimizer({ enrollment: () => { throw accessDenied(); } }) });
    const { analysis, check, summary } = await analyze();
    expect(check).toMatchObject({ outcome: 'complete', unknown: 1 });
    expect(check!.ec2_rightsizing!.state).toBe('update_connection');
    expect(check).not.toHaveProperty('failure_reason');
    expect(summary.failedDetectorCount).toBe(0);
    expect(summary.state).toBe('completed');
    expect(analysis.observations.find((o) => o.issue === ISSUE_EC2_IDLE_INSTANCE)!.recommendations.map((r) => r.resource_id)).toEqual([QUIET]);
  });

  it('a home region with no Compute Optimizer endpoint: not available in this region, and no call', async () => {
    switchOn();
    const { computeOptimizer } = connect({ region: 'ca-west-1' });
    const { check } = await analyze();
    expect(computeOptimizer.send).not.toHaveBeenCalled();
    expect(check).toMatchObject({ outcome: 'complete', unknown: 1 });
    expect(check!.ec2_rightsizing).toMatchObject({ state: 'not_available_in_region', not_flagged: { no_recommendation: 0 } });
  });

  it('an unknown failure fails the check as "Couldn\'t check" with its class, never permissions', async () => {
    switchOn();
    connect({ computeOptimizer: fakeComputeOptimizer({ recommendations: () => { throw awsError('InternalServerException'); } }) });
    const { check, summary } = await analyze();
    expect(check).toMatchObject({ outcome: 'failed', failure_reason: 'error', detected: 0 });
    expect(check).not.toHaveProperty('ec2_rightsizing');
    expect(summary.state).toBe('partial');
  });

  it('no running instance: no Compute Optimizer call at all', async () => {
    switchOn();
    const { computeOptimizer } = connect({ instances: [] });
    const { check } = await analyze();
    expect(computeOptimizer.send).not.toHaveBeenCalled();
    expect(check).toMatchObject({ outcome: 'complete', detected: 0, unknown: 0 });
    expect(check!.ec2_rightsizing!.state).toBe('no_instances');
  });

  it('the idle listing failed: rightsizing fails with the same class and makes no call (nothing to map to)', async () => {
    switchOn();
    const { computeOptimizer } = connect({ instances: accessDenied() });
    const { check } = await analyze();
    expect(computeOptimizer.send).not.toHaveBeenCalled();
    expect(check).toMatchObject({ outcome: 'failed', failure_reason: 'permissions' });
  });

  it('no 12-digit account is known for the connection: couldn\'t check, no call', async () => {
    switchOn();
    const { computeOptimizer } = connect({ accountId: 'unknown' });
    const { check } = await analyze();
    expect(check).toMatchObject({ outcome: 'failed', failure_reason: 'error' });
    expect(computeOptimizer.send).not.toHaveBeenCalled();
  });
});
