/**
 * C4b-on ON-5, gate off: everything the EC2 checks hand to the run is what it was before ON-5.
 * The committed snapshot was written by this same file on ON-5's base (78bb8319), not by ON-5's
 * code, so a difference here is a change customers would see today. Never update it with -u.
 * AWS is faked: no client is constructed and no network call is made.
 */
import costOptimizationService from '../cost-optimization.service';
import { AWSClientFactory } from '../aws-client-factory.service';
import { OptimizationRuleConfigService } from '../optimization-rule-config.service';
import { summarizeDetectors } from '../cost-analysis-outcome';
import { fakeAutoScaling, fakeClassicElb, fakeCloudWatch, fakeEc2, fakeElb } from './helpers/low-activity-aws';

const NOW = new Date('2026-12-26T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const service = costOptimizationService as any;
const OTHER_DETECTORS = [
  'detectUnusedElasticIPs', 'detectUnattachedEBSVolumes', 'detectGp2ToGp3Migrations', 'detectS3LifecycleOptimization',
  'detectLowUsageLambdaFunctions', 'detectDynamoDBCapacityOptimization', 'detectDynamoDBOnDemandVsProvisionedOptimization',
  'detectReservedInstanceOpportunities', 'detectIdleRDSInstances', 'detectOldEBSSnapshots', 'detectIdleNatGateways', 'detectUnusedLogGroups', 'detectEksExtendedSupport',
];
const instance = (id: string, type: string, extra: Record<string, unknown> = {}) => ({
  InstanceId: id, InstanceType: type, LaunchTime: new Date(NOW.getTime() - 60 * DAY), State: { Name: 'running' },
  Placement: { Tenancy: 'default' }, PlatformDetails: 'Linux/UNIX', ...extra,
});
/** Low activity at a list price and at the $50 default; busy; restarted; in an Auto Scaling group. */
const FLEET = [
  instance('i-0aaaaaaaaaaaaaaaa', 'm5.xlarge'), instance('i-0bbbbbbbbbbbbbbbb', 'm7i.large'), instance('i-0cccccccccccccccc', 'm5.xlarge'),
  instance('i-0dddddddddddddddd', 'm5.xlarge', { LaunchTime: new Date(NOW.getTime() - DAY) }), instance('i-0eeeeeeeeeeeeeeee', 'm5.xlarge'),
];

beforeEach(() => {
  // Only the clock: the checks' own timers and promises run as they do in production.
  jest.useFakeTimers({ now: NOW, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  for (const method of ['warn', 'error', 'log'] as const) jest.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function run(instances: unknown) {
  const computeOptimizer = { send: jest.fn(async () => { throw new Error('unexpected Compute Optimizer call'); }) };
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({
    enabled: true, region: 'us-east-1', accountId: '111122223333', ec2: fakeEc2(instances as any),
    cloudWatch: fakeCloudWatch(NOW, { 'i-0cccccccccccccccc': { cpu: () => 55 } }),
    elb: fakeElb({}), elbClassic: fakeClassicElb({}), autoScaling: fakeAutoScaling({ autoScalingMembers: ['i-0eeeeeeeeeeeeeeee'] }), computeOptimizer,
  } as any);
  jest.spyOn(OptimizationRuleConfigService.prototype, 'resolveEffectiveConfig').mockResolvedValue({ ruleId: 'lambda_low_usage', parameterId: 'max_invocations', value: 10, source: 'default' } as any);
  for (const detector of OTHER_DETECTORS) {
    jest.spyOn(service, detector).mockResolvedValue({ success: true, issues: [], ...(detector === 'detectUnusedLogGroups' ? { logGroupRetention: { success: true, issues: [] } } : {}) });
  }
  const analysis = await costOptimizationService.analyzeAllResources('org-placeholder');
  expect(computeOptimizer.send).not.toHaveBeenCalled();
  const { observations, riSucceeded, riRecommendations, riFailureReason } = analysis;
  return { observations, summary: summarizeDetectors(observations, riSucceeded, riRecommendations, riFailureReason) };
}

it('a scan with every kind of low-activity outcome', async () => {
  expect(await run(FLEET)).toMatchSnapshot();
});

it('a scan whose EC2 listing failed', async () => {
  expect(await run(new Error('placeholder'))).toMatchSnapshot();
});
