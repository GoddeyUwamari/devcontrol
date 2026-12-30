/**
 * C4b: EC2 rightsizing inside the real analyzeAllResources(), with the real low-activity
 * (ec2_idle) detector on fake EC2/CloudWatch/ELB/Auto Scaling clients and a fake Compute
 * Optimizer client. The other detectors are stubbed. Fixtures only: no AWS SDK client is
 * constructed, and no network call is made.
 *
 *   - the catalog rule is 'planned', so by default the detector never runs: no Compute
 *     Optimizer call and no rightsizing check on the run;
 *   - switched on (as C4b-on will; test seams only): idle wins and the two observations never
 *     carry the same instance; the run records the counts and the state; every state from
 *     the rulings reaches the run record as specified.
 *   - Compute Optimizer PR-2: the read is decided from the connection's saved compare (a fake
 *     store here): only a v2-ready role is called; a known v1 role is never called and reads
 *     update_connection; an AccessDenied is "Couldn't check" (G-2, D7).
 */
import costOptimizationService from '../cost-optimization.service';
import { AWSClientFactory, type AWSClients } from '../aws-client-factory.service';
import { OptimizationRuleConfigService } from '../optimization-rule-config.service';
import { summarizeDetectors } from '../cost-analysis-outcome';
import { buildCostRunResult } from '../cost-run-result';
import { aggregateEstimatedSavings, savingsFigure } from '../estimated-savings';
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING, OPTIMIZATION_RULES } from '../../config/optimization-rules';
import { accessDenied, fakeAutoScaling, fakeClassicElb, fakeCloudWatch, fakeEc2, fakeElb } from './helpers/low-activity-aws';
import type { PolicyCompareResult } from '../connect-policy-compare';
import type { RightsizingReadinessStore } from '../compute-optimizer-scan-read';
import type { StoredComputeOptimizerReadiness } from '../compute-optimizer-readiness';
import { LeaseLostError } from '../scan-lease';
import { EC2_RIGHTSIZING_RULE } from '../../config/ec2-rightsizing-rule';
import * as evaluation from '../ec2-rightsizing-evaluation';
import { runPermissionCheck } from '../connect-permission-check';
import { readFileSync } from 'fs';
import { join } from 'path';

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
function fakeComputeOptimizer(answer: { enrollment?: () => unknown; recommendations?: () => unknown; idle?: () => unknown } = {}) {
  const calls: string[] = [];
  const send = jest.fn(async (command: any) => {
    const name = command.constructor.name as string;
    calls.push(name);
    if (name === 'GetEnrollmentStatusCommand') return (answer.enrollment ?? (() => ({ status: 'Active' })))();
    if (name === 'GetEC2InstanceRecommendationsCommand') return (answer.recommendations ?? (() => ({ instanceRecommendations: [] })))();
    if (name === 'GetIdleRecommendationsCommand') return (answer.idle ?? (() => ({ idleRecommendations: [] })))();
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
  // C3b: the unused log group check also carries the log retention check's result (one listing, two checks).
  service.detectUnusedLogGroups.mockResolvedValue({ success: true, issues: [], logGroupRetention: { success: true, issues: [] } });
  return { computeOptimizer, clients };
}

/** A compare as compareRolePolicies returns it: role contract v2 with both managed policies (v2-ready) unless overridden. */
const compare = (overrides: Record<string, unknown> = {}) => ({
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches', ...overrides,
}) as PolicyCompareResult;
const V2 = compare();
const V1 = compare({ computeOptimizerRead: 'missing', denyExtras: 'missing' });

/** The saved compare and readiness, in memory (PR-2): the database store's stand-in. */
function memoryStore(policy: PolicyCompareResult | null) {
  const saved: StoredComputeOptimizerReadiness[] = [];
  const store: RightsizingReadinessStore = {
    readChecks: jest.fn(async () => ({ policy_result: policy, policy_checked_at: new Date() })),
    scanCompareDue: jest.fn(() => false),
    savePolicy: jest.fn(async () => true),
    readReadiness: jest.fn(async () => saved[saved.length - 1] ?? null),
    saveReadiness: jest.fn(async (_org, _connection, readiness) => { saved.push(readiness); return true; }),
  };
  return { store, saved };
}

const originalEnabled = service.rightsizingEnabled;
const originalStore = service.rightsizingStore;
const originalConnectionFor = service.rightsizingConnectionFor;
const originalPlanIncludes = service.rightsizingPlanIncludes;
let memory: ReturnType<typeof memoryStore>;
/** The gate on through the test seams (D6), for a connection whose saved compare is `policy`. */
function switchOn(policy: PolicyCompareResult | null = V2) {
  service.rightsizingEnabled = () => true;
  // C4b-on ON-1: switched on means the gate AND a plan that includes EC2 rightsizing (a Pro organization).
  service.rightsizingPlanIncludes = async () => true;
  memory = memoryStore(policy);
  service.rightsizingStore = memory.store;
  service.rightsizingConnectionFor = () => ({ awsAccountRowId: '00000000-0000-4000-8000-0000000000a1', identity: 'connection-a1', roleArn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, awsAccountId: ACCOUNT });
}

beforeEach(() => {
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
    // PR-2: a v2-ready store is even in place; the gate alone keeps it, the compare and the connection unread.
    memory = memoryStore(V2);
    service.rightsizingStore = memory.store;
    const connectionFor = jest.fn(originalConnectionFor);
    service.rightsizingConnectionFor = connectionFor;
    const { computeOptimizer } = connect({ computeOptimizer: fakeComputeOptimizer({ recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY)] }) }) });
    const { analysis, rightsizing, check } = await analyze();
    expect(computeOptimizer.send).not.toHaveBeenCalled();
    expect(connectionFor).not.toHaveBeenCalled();
    for (const method of Object.values(memory.store)) expect(method).not.toHaveBeenCalled();
    expect(rightsizing).toBeUndefined();
    expect(check).toBeUndefined();
    expect(analysis.observations.find((o) => o.issue === ISSUE_EC2_IDLE_INSTANCE)!.recommendations.map((r) => r.resource_id)).toEqual([QUIET]);
  });
});

describe('PR-2 fix round (L-2): the caller\'s scan lease reaches the rightsizing read', () => {
  it('lease held: analyzeAllResources passes the check through; it runs before the readiness save, which happens', async () => {
    switchOn();
    connect();
    const checkpoint = jest.fn();
    const onCall = jest.fn();
    await costOptimizationService.analyzeAllResources(ORG, undefined, { checkpoint, onCall });
    // Before each AWS call (soft-delete PR 1), before the readiness save, and once at the end of the pass.
    expect(onCall.mock.calls.length).toBeGreaterThan(0);
    expect(checkpoint).toHaveBeenCalledTimes(onCall.mock.calls.length + 2);
    expect(checkpoint.mock.invocationCallOrder[0]).toBeLessThan((memory.store.saveReadiness as jest.Mock).mock.invocationCallOrder[0]);
    expect(memory.saved).toHaveLength(1);
  });

  it('lease lost: the analysis stops with LeaseLostError and no readiness is saved', async () => {
    switchOn();
    connect();
    const checkpoint = jest.fn(() => { throw new LeaseLostError('lease_lost', { table: 'job_leases', organizationId: ORG, jobName: 'placeholder' }); });
    await expect(costOptimizationService.analyzeAllResources(ORG, undefined, { checkpoint })).rejects.toBeInstanceOf(LeaseLostError);
    expect(memory.store.saveReadiness).not.toHaveBeenCalled();
    expect(memory.saved).toHaveLength(0);
  });

  it('lease lost once Compute Optimizer has answered: still no readiness saved, and the pass stops with LeaseLostError', async () => {
    switchOn();
    const { computeOptimizer } = connect();
    const checkpoint = jest.fn(() => {
      if (computeOptimizer.calls.length > 0) throw new LeaseLostError('account_changed', { table: 'job_leases', organizationId: ORG, jobName: 'placeholder' });
    });
    await expect(costOptimizationService.analyzeAllResources(ORG, undefined, { checkpoint })).rejects.toBeInstanceOf(LeaseLostError);
    expect(computeOptimizer.calls).toHaveLength(1);
    expect(memory.store.saveReadiness).not.toHaveBeenCalled();
  });

  it('both production callers pass their lease check (the discovery scan; the analyze route)', () => {
    const src = (file: string) => readFileSync(join(__dirname, '..', '..', file), 'utf8');
    const discoveryCalls = src('services/awsResourceDiscovery.ts').match(/costOptimizationService\.analyzeAllResources\([^\n]*/g) ?? [];
    expect(discoveryCalls).toHaveLength(2);
    for (const call of discoveryCalls) expect(call).toContain('checkpoint: () => scan.checkpoint()');
    expect(src('controllers/cost-recommendations.controller.ts')).toContain('checkpoint: () => heldSession.checkpoint()');
  });
});

describe('switched on (test seams, as C4b-on will): rightsizing in the pipeline', () => {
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
    expect(computeOptimizer.calls).toEqual(['GetEnrollmentStatusCommand', 'GetEC2InstanceRecommendationsCommand', 'GetIdleRecommendationsCommand']);

    const rec = rightsizing!.recommendations[0];
    expect(rec).toMatchObject({ resource_type: 'EC2', issue: ISSUE_EC2_RIGHTSIZING, aws_region: 'us-east-1', potential_savings: 0, severity: 'LOW' });
    expect(rec.metadata).toMatchObject({ savings_note: 'no_regional_price_source', severity_basis: 'fixed_low_unknown_price' });
    expect(rec.metadata!.savings_basis).toBe('aws_estimate');
    expect(savingsFigure(rec)).toEqual({ kind: 'none' });
    // AWS's $70.08 is evidence only: no total includes it.
    expect(aggregateEstimatedSavings(rightsizing!.recommendations)).toEqual({ total: 0, byResourceType: {}, ceilingTotal: 0, ceilingByResourceType: {} });
    expect(rec.description).toMatch(/^AWS Compute Optimizer recommends m5\.large instead of m5\.xlarge\./);
    expect(rec.description).not.toMatch(/\$|70/);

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
    // P-1: one state of the account, not an unknown instance.
    expect(check).toMatchObject({ outcome: 'complete', detected: 0, unknown: 0 });
    expect(check!.ec2_rightsizing).toMatchObject({ state: 'not_enrolled', couldnt_check: { no_aws_evidence: 1 }, not_flagged: { no_recommendation: 0 } });
    // The run's banner no longer counts the instance; the account's state is on the check for the account message (ON-7, ON-8).
    const result = buildCostRunResult({ id: 'r', state: summary.state, completedAt: null, checks: summary.checks, newCount: 0, openCount: 0, unknownResourceCount: summary.unknownResourceCount, message: null, findingsUnchanged: false });
    expect(result.unknownResourceCount).toBe(0);
  });

  it('OptInRequiredException on the recommendations call is the same not-enrolled state', async () => {
    switchOn();
    connect({ computeOptimizer: fakeComputeOptimizer({ recommendations: () => { throw awsError('OptInRequiredException'); } }) });
    const { check } = await analyze();
    expect(check).toMatchObject({ outcome: 'complete', unknown: 0 });
    expect(check!.ec2_rightsizing!.state).toBe('not_enrolled');
  });

  it('PR-2: a known v1 role is never called; only the rightsizing check reads "update_connection"; nothing else changes and nothing throws', async () => {
    switchOn(V1);
    const { computeOptimizer } = connect({ computeOptimizer: fakeComputeOptimizer({ enrollment: () => { throw accessDenied(); } }) });
    const { analysis, check, summary } = await analyze();
    expect(computeOptimizer.send).not.toHaveBeenCalled();
    expect(check).toMatchObject({ outcome: 'complete', unknown: 0 });
    expect(check!.ec2_rightsizing!.state).toBe('update_connection');
    expect(check).not.toHaveProperty('failure_reason');
    expect(summary.failedDetectorCount).toBe(0);
    expect(summary.state).toBe('completed');
    expect(analysis.observations.find((o) => o.issue === ISSUE_EC2_IDLE_INSTANCE)!.recommendations.map((r) => r.resource_id)).toEqual([QUIET]);
    expect(memory.saved.map((r) => [r.permission, r.call, r.readiness, r.hold])).toEqual([['update_required', 'none', 'update_required', null]]);
  });

  it('PR-2 (G-2, D7): AccessDenied on a v2-ready role is "Couldn\'t check", never update_connection, and is held 24 hours', async () => {
    switchOn(V2);
    const { computeOptimizer } = connect({ computeOptimizer: fakeComputeOptimizer({ enrollment: () => { throw accessDenied(); } }) });
    const { check } = await analyze();
    expect(computeOptimizer.calls).toEqual(['GetEnrollmentStatusCommand']);
    expect(check).toMatchObject({ outcome: 'failed', failure_reason: 'error' });
    expect(check).not.toHaveProperty('ec2_rightsizing');
    expect(memory.saved.map((r) => [r.readiness, r.failure, r.hold?.reason])).toEqual([['couldnt_check', 'access_denied', 'access_denied']]);
    // The next scan, inside the hold, makes no call.
    computeOptimizer.send.mockClear();
    await analyze();
    expect(computeOptimizer.send).not.toHaveBeenCalled();
  });

  it.each([
    ['not v2-ready (SecurityAudit missing)', compare({ securityAudit: 'missing' }), 'not_capable', 'complete'],
    ['an unknown role (no usable saved compare, none due)', null, undefined, 'failed'],
  ])('PR-2: %s is never called', async (_label, policy, state, outcome) => {
    switchOn(policy);
    const { computeOptimizer } = connect({ computeOptimizer: fakeComputeOptimizer({ recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY)] }) }) });
    const { check } = await analyze();
    expect(computeOptimizer.send).not.toHaveBeenCalled();
    expect(check).toMatchObject({ outcome });
    if (state) expect(check!.ec2_rightsizing!.state).toBe(state);
  });

  it('a home region with no Compute Optimizer endpoint: not available in this region, and no call', async () => {
    switchOn();
    const { computeOptimizer } = connect({ region: 'ca-west-1' });
    const { check } = await analyze();
    expect(computeOptimizer.send).not.toHaveBeenCalled();
    expect(check).toMatchObject({ outcome: 'complete', unknown: 0 });
    expect(check!.ec2_rightsizing).toMatchObject({ state: 'not_available_in_region', not_flagged: { no_recommendation: 0 } });
  });

  it.each(['rightsizing', 'AWS-only idle', 'low-activity'])('a %s finding that would store the account ID where it is served: the check fails, none of its findings is stored, ec2_idle\'s stay as they were', async (kind) => {
    connect();
    const today = (await analyze()).analysis.observations.find((o) => o.issue === ISSUE_EC2_IDLE_INSTANCE)!.recommendations;
    switchOn();
    const own = jest.requireActual('../ec2-rightsizing-evaluation').storedFindingViolation;
    const bad = { rightsizing: ISSUE_EC2_RIGHTSIZING, 'AWS-only idle': ISSUE_EC2_AWS_IDLE, 'low-activity': ISSUE_EC2_IDLE_INSTANCE }[kind];
    jest.spyOn(evaluation, 'storedFindingViolation').mockImplementation((finding: any, account) =>
      own(finding.issue === bad ? { ...finding, description: `${finding.description} ${account}` } : finding, account));
    const answer = kind === 'AWS-only idle'
      ? { idle: () => ({ idleRecommendations: [{ resourceArn: arn(BUSY), finding: 'Idle' }] }) }
      : { recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY), overProvisioned(QUIET)] }) };
    connect({ computeOptimizer: fakeComputeOptimizer(answer) });
    const { analysis, check, summary } = await analyze();
    const found = (issue: string) => analysis.observations.find((o) => o.issue === issue)!;
    expect(check).toMatchObject({ outcome: 'failed', failure_reason: 'error', detected: 0 });
    expect(summary.failedDetectorCount).toBe(1);
    expect([found(ISSUE_EC2_RIGHTSIZING).recommendations, found(ISSUE_EC2_AWS_IDLE).recommendations]).toEqual([[], []]);
    const bare = (recs: typeof today) => recs.map(({ metadata, ...rec }) => ({ ...rec, keys: Object.keys(metadata!) }));
    expect(bare(found(ISSUE_EC2_IDLE_INSTANCE).recommendations)).toEqual(bare(today));
    // The log names the kind of defect, never the account.
    expect(JSON.stringify((console.error as jest.Mock).mock.calls)).not.toContain(ACCOUNT);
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

describe('C4b-on ON-4: the idle read in the scan', () => {
  const E = 'GetEnrollmentStatusCommand';
  const R = 'GetEC2InstanceRecommendationsCommand';
  const I = 'GetIdleRecommendationsCommand';
  const WRITES = /^(Update|Put|Delete|Export|Create|Start|Tag|Untag)/;

  it('a v2 role: enrollment once, the EC2 pages, the idle pages, nothing else, and no write', async () => {
    switchOn();
    let ec2Page = 0;
    let idlePage = 0;
    const { computeOptimizer } = connect({ computeOptimizer: fakeComputeOptimizer({
      recommendations: () => (ec2Page++ === 0 ? { instanceRecommendations: [overProvisioned(BUSY)], nextToken: 'r2' } : { instanceRecommendations: [] }),
      idle: () => (idlePage++ < 2 ? { idleRecommendations: [], nextToken: `i${idlePage}` } : { idleRecommendations: [] }),
    }) });
    await analyze();
    expect(computeOptimizer.calls).toEqual([E, R, R, I, I, I]);
    // The rule names exactly the calls made, in order.
    expect(EC2_RIGHTSIZING_RULE.source.calls).toEqual([...new Set(computeOptimizer.calls)].map((name) => `compute-optimizer:${name.replace(/Command$/, '')}`));
    expect(computeOptimizer.calls.filter((name) => WRITES.test(name))).toEqual([]);
  });

  it.each([
    ['a known v1 role', V1],
    ['a role that is not capable', compare({ viewOnlyAccess: 'missing' })],
    ['an unknown role', null],
  ])('%s: 0 calls', async (_label, policy) => {
    switchOn(policy);
    const { computeOptimizer } = connect();
    await analyze();
    expect(computeOptimizer.calls).toEqual([]);
  });

  const HOUR = 60 * 60 * 1000;
  it.each([
    ['AccessDeniedException', { failure: 'access_denied', call: 'access_denied' }, 'access_denied', 24 * HOUR, true, [E, R, I]],
    ['ThrottlingException', { failure: 'rate_limited', call: 'failed' }, 'transient', HOUR / 2, false, [E, R, I, I]],
    ['TimeoutError', { failure: 'timeout', call: 'failed' }, 'transient', HOUR / 2, true, [E, R, I]],
  ] as const)('%s on the idle call: couldn\'t check with no finding (FD-3), the D5 hold, 0 calls while held; Check again as before', async (name, outcome, reason, holdMs, checkAgainCalls, calls) => {
    switchOn();
    const { computeOptimizer } = connect({ computeOptimizer: fakeComputeOptimizer({
      recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY)] }), idle: () => { throw awsError(name); },
    }) });
    const { rightsizing, check, analysis } = await analyze();
    // The scan's call policy (awsCallPolicy.ts) retries a throttled call once, as it does for every other call.
    expect(computeOptimizer.calls).toEqual(calls);
    expect(rightsizing!.recommendations).toEqual([]);
    expect(check).toMatchObject({ outcome: 'failed', detected: 0, failure_reason: outcome.failure === 'access_denied' ? 'error' : outcome.failure });
    // The low-activity check is not affected.
    expect(analysis.observations.find((o) => o.issue === ISSUE_EC2_IDLE_INSTANCE)!.recommendations.map((r) => r.resource_id)).toEqual([QUIET]);
    expect(memory.saved).toHaveLength(1);
    const [stored] = memory.saved;
    expect(stored).toMatchObject({ readiness: 'couldnt_check', ...outcome, hold: { reason } });
    expect(Date.parse(stored.hold!.until) - Date.parse(stored.checked_at)).toBe(holdMs);

    // The next scan, while the hold is in force: no call.
    await analyze();
    expect(computeOptimizer.calls).toEqual(calls);

    // Check again: bypasses DevControl's own holds with its one enrollment call; never a throttling hold.
    const probe = fakeComputeOptimizer();
    const ok = { send: jest.fn().mockResolvedValue({}) };
    await runPermissionCheck({
      credentials: null, region: 'us-east-1', context: 'test', rightsizingEnabled: () => true,
      clients: { ec2: ok, s3: ok, lambda: ok, cloudWatch: ok, costExplorer: ok, resourceExplorer: ok, computeOptimizer: probe } as any,
      rightsizing: { compare: Promise.resolve(V2), stored, caller: 'check_again' },
    });
    expect(probe.calls).toEqual(checkAgainCalls ? [E] : []);
  });

  it('an idle listing that never ends: too many resources, no finding, held as a transient failure', async () => {
    switchOn();
    connect({ computeOptimizer: fakeComputeOptimizer({
      recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY)] }), idle: () => ({ idleRecommendations: [], nextToken: 'again' }),
    }) });
    const { rightsizing, check } = await analyze();
    expect(rightsizing!.recommendations).toEqual([]);
    expect(check).toMatchObject({ outcome: 'failed', failure_reason: 'too_many_resources' });
    expect(memory.saved[0]).toMatchObject({ failure: 'too_many_resources', hold: { reason: 'transient' } });
  });

  it('the idle records and the idle error list decide the instance (ON-5): idle is the AWS-only idle finding, an error is couldn\'t check', async () => {
    const run = async (idle: () => unknown) => {
      switchOn();
      connect({ computeOptimizer: fakeComputeOptimizer({ recommendations: () => ({ instanceRecommendations: [overProvisioned(BUSY)] }), idle }) });
      const { analysis, rightsizing, check, summary } = await analyze();
      expect(summary.checks.filter((c) => c.issue === ISSUE_EC2_AWS_IDLE)).toEqual([]);
      return { over: rightsizing!.recommendations.map((r) => r.resource_id), idle: analysis.observations.find((o) => o.issue === ISSUE_EC2_AWS_IDLE)!, check: check! };
    };
    const without = await run(() => ({ idleRecommendations: [] }));
    expect([without.over, without.idle.recommendations, without.check.detected, without.check.unknown]).toEqual([[BUSY], [], 1, 0]);

    const withIdle = await run(() => ({ idleRecommendations: [{ resourceArn: arn(BUSY), finding: 'Idle', savingsOpportunity: { estimatedMonthlySavings: { currency: 'USD', value: 98765 } } }] }));
    expect(withIdle.over).toEqual([]);
    expect(withIdle.idle.recommendations).toHaveLength(1);
    expect(withIdle.idle.recommendations[0]).toMatchObject({ resource_id: BUSY, potential_savings: 0, severity: 'LOW', metadata: { savings_basis: 'aws_estimate', aws_idle_estimate: { monthly: { currency: 'USD', value: 98765 }, kind: 'ondemand' } } });
    // One check for both kinds of finding.
    expect(withIdle.check).toMatchObject({ detected: 1, unknown: 0, ec2_rightsizing: { flagged: 0, excluded: { aws_idle: 1 } } });

    const withIdleError = await run(() => ({ idleRecommendations: [], errors: [{ identifier: arn(BUSY), code: 'SomeCode', message: 'placeholder' }] }));
    expect([withIdleError.over, withIdleError.idle.recommendations]).toEqual([[], []]);
    expect(withIdleError.check).toMatchObject({ detected: 0, unknown: 1, ec2_rightsizing: { couldnt_check: { aws_idle_error: 1 } } });
  });
});
