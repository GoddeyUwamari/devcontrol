/**
 * C4b: AWS Compute Optimizer as the EC2 rightsizing source (compute-optimizer-ec2-source.ts).
 * Fixtures only: the client is a plain object whose send() is a mock. No AWS SDK client,
 * credential, STS or Compute Optimizer endpoint is constructed or reached.
 *
 * States: not enrolled (Inactive, OptInRequiredException), pending, failed, a region with no
 * endpoint (no call), an AccessDenied (PR-2, G-2/D7: couldn't check, marked accessDenied; never
 * update_connection, which only the saved compare decides), unknown failures (couldn't check, never
 * permissions), Active and still analysing (PR-2), and the strict parser (both finding spellings; unknown values kept as
 * 'unrecognized', never coerced; no AWS text carried).
 */
import { GetEC2InstanceRecommendationsCommand, GetEnrollmentStatusCommand } from '@aws-sdk/client-compute-optimizer';
import {
  ComputeOptimizerEc2Source,
  classifyComputeOptimizerError,
  computeOptimizerAvailableIn,
  enrollmentValueOf,
  ENROLLMENT_SETTLE_MS,
  parseInstanceRecommendation,
} from '../compute-optimizer-ec2-source';
import { COMPUTE_OPTIMIZER_UNAVAILABLE_REGIONS } from '../../config/ec2-rightsizing-rule';

const ACCOUNT = '123456789012';
const ARN = (id: string, account = ACCOUNT, region = 'us-east-1') => `arn:aws:ec2:${region}:${account}:instance/${id}`;

function awsError(name: string, status?: number): Error {
  const error = new Error('User: arn:aws:sts::123456789012:assumed-role/DevControlRole/x is not authorized to perform this') as Error & Record<string, unknown>;
  error.name = name;
  if (status) error.$metadata = { httpStatusCode: status };
  return error;
}

/** A fake Compute Optimizer client: enrollment status and recommendation pages, each replaceable. */
function fakeComputeOptimizer(answers: { enrollment?: () => unknown; pages?: Array<() => unknown> } = {}) {
  const pages = answers.pages ?? [() => ({ instanceRecommendations: [] })];
  let page = 0;
  const send = jest.fn(async (command: unknown) => {
    if (command instanceof GetEnrollmentStatusCommand) return (answers.enrollment ?? (() => ({ status: 'Active' })))();
    if (command instanceof GetEC2InstanceRecommendationsCommand) return pages[Math.min(page++, pages.length - 1)]();
    throw new Error('unexpected command');
  });
  const names = () => send.mock.calls.map(([c]) => (c as object).constructor.name);
  return { send, names };
}

let warn: jest.SpyInstance;
beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

describe('enrollment and availability states', () => {
  it.each(COMPUTE_OPTIMIZER_UNAVAILABLE_REGIONS)('%s has no endpoint: not available in this region, and no call is made', async (region) => {
    const client = fakeComputeOptimizer();
    expect(await new ComputeOptimizerEc2Source(client).read({ region })).toEqual({ state: 'not_available_in_region' });
    expect(client.send).not.toHaveBeenCalled();
    expect(computeOptimizerAvailableIn(region)).toBe(false);
  });

  it('pins the six regions from Stage A', () => {
    expect([...COMPUTE_OPTIMIZER_UNAVAILABLE_REGIONS].sort()).toEqual(['ap-east-2', 'ap-southeast-5', 'ap-southeast-6', 'ap-southeast-7', 'ca-west-1', 'mx-central-1']);
    expect(computeOptimizerAvailableIn('us-east-1')).toBe(true);
  });

  it('Inactive is not enrolled, and no recommendation call is made', async () => {
    const client = fakeComputeOptimizer({ enrollment: () => ({ status: 'Inactive', statusReason: 'free text from AWS' }) });
    expect(await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' })).toEqual({ state: 'not_enrolled' });
    expect(client.names()).toEqual(['GetEnrollmentStatusCommand']);
  });

  it('OptInRequiredException on the recommendations call is not enrolled, never an error or a permission failure', async () => {
    const client = fakeComputeOptimizer({ pages: [() => { throw awsError('OptInRequiredException', 400); }] });
    expect(await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' })).toEqual({ state: 'not_enrolled' });
  });

  it('OptInRequiredException is classified before the generic classifier (which would say error)', () => {
    expect(classifyComputeOptimizerError(awsError('OptInRequiredException'))).toEqual({ state: 'not_enrolled' });
  });

  it.each([
    ['Pending', 'enrollment_pending'],
    ['Failed', 'enrollment_failed'],
  ])('%s enrollment is %s, with no recommendation call', async (status, state) => {
    const client = fakeComputeOptimizer({ enrollment: () => ({ status }) });
    expect(await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' })).toEqual({ state });
    expect(client.names()).toEqual(['GetEnrollmentStatusCommand']);
  });

  it('an enrollment status DevControl does not know is couldn\'t check, never enrolled', async () => {
    const client = fakeComputeOptimizer({ enrollment: () => ({ status: 'SomethingNew' }) });
    expect(await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' })).toEqual({ state: 'couldnt_check', reason: 'error' });
  });

  // PR-2 (G-2, D7): the source is called only for a v2-ready role, so a refusal is an SCP, a boundary or an
  // explicit deny: "Couldn't check", marked accessDenied for the D5 hold. Never update_connection.
  it.each(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation'])('%s is couldn\'t check (accessDenied) on either call, never update_connection', async (name) => {
    const denied = { state: 'couldnt_check', reason: 'error', accessDenied: true };
    const onEnrollment = fakeComputeOptimizer({ enrollment: () => { throw awsError(name, 400); } });
    expect(await new ComputeOptimizerEc2Source(onEnrollment).read({ region: 'us-east-1' })).toEqual(denied);
    const onRecommendations = fakeComputeOptimizer({ pages: [() => { throw awsError(name, 400); }] });
    expect(await new ComputeOptimizerEc2Source(onRecommendations).read({ region: 'us-east-1' })).toEqual(denied);
    expect(classifyComputeOptimizerError(awsError(name, 400))).toEqual(denied);
  });

  it('PR-2: Active, updated less than 24 hours ago, is still analysing (active_not_ready); the listing is still read', async () => {
    const now = new Date('2026-12-14T12:00:00.000Z');
    const client = fakeComputeOptimizer({ enrollment: () => ({ status: 'Active', lastUpdatedTimestamp: new Date(now.getTime() - ENROLLMENT_SETTLE_MS + 1) }) });
    expect(await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1', now })).toEqual({ state: 'available', enrollment: 'active_not_ready', records: [], resourceErrorIdentifiers: [] });
    expect(client.names()).toEqual(['GetEnrollmentStatusCommand', 'GetEC2InstanceRecommendationsCommand']);
  });

  it('PR-2: Active for exactly 24 hours, or with no update time, is active', async () => {
    const now = new Date('2026-12-14T12:00:00.000Z');
    expect(enrollmentValueOf({ status: 'Active', lastUpdatedTimestamp: new Date(now.getTime() - ENROLLMENT_SETTLE_MS) }, now)).toBe('active');
    expect(enrollmentValueOf({ status: 'Active' }, now)).toBe('active');
    expect(enrollmentValueOf({ status: 'Active', lastUpdatedTimestamp: 'not a date' }, now)).toBe('active');
    expect(enrollmentValueOf({ status: 'Inactive', lastUpdatedTimestamp: now }, now)).toBe('inactive');
    expect(enrollmentValueOf({ status: 'Pending' }, now)).toBe('pending');
    expect(enrollmentValueOf({ status: 'Failed' }, now)).toBe('failed');
    expect(enrollmentValueOf({ status: 'active' }, now)).toBe('unrecognized');
    expect(enrollmentValueOf(undefined, now)).toBe('unrecognized');
  });

  it.each([
    ['ThrottlingException', 400, 'rate_limited'],
    ['TimeoutError', undefined, 'timeout'],
    ['InternalServerException', 500, 'error'],
    ['ServiceUnavailableException', 503, 'error'],
    ['ResourceNotFoundException', 400, 'error'],
    ['MissingAuthenticationToken', 400, 'error'],
    // J-6: an unnamed 403, or a credential failure, is "Couldn't check", never "access denied".
    ['Forbidden', 403, 'error'],
    ['AuthFailure', 401, 'error'],
    ['UnrecognizedClientException', 400, 'error'],
  ])('%s is couldn\'t check (%s), never permissions', async (name, status, reason) => {
    const client = fakeComputeOptimizer({ enrollment: () => { throw awsError(name, status); } });
    const read = await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' });
    expect(read).toEqual({ state: 'couldnt_check', reason });
  });

  it('no client is couldn\'t check, with no call', async () => {
    expect(await new ComputeOptimizerEc2Source(undefined).read({ region: 'us-east-1' })).toEqual({ state: 'couldnt_check', reason: 'error' });
  });

  it('logs error names only, never AWS message text', async () => {
    const client = fakeComputeOptimizer({ enrollment: () => { throw awsError('AccessDeniedException', 400); } });
    await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' });
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain('AccessDeniedException');
    expect(logged).not.toContain('not authorized');
    expect(logged).not.toMatch(/\d{12}/);
  });
});

describe('the recommendations read', () => {
  it('reads every page, at most 1000 a page, and never passes accountIds, filters or a lookback', async () => {
    const client = fakeComputeOptimizer({
      pages: [
        () => ({ instanceRecommendations: [{ instanceArn: ARN('i-0aaaaaaaaaaaaaaaa'), finding: 'OPTIMIZED' }], nextToken: 't2' }),
        () => ({ instanceRecommendations: [{ instanceArn: ARN('i-0bbbbbbbbbbbbbbbb'), finding: 'OPTIMIZED' }], errors: [] }),
      ],
    });
    const read = await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' });
    expect(read.state).toBe('available');
    if (read.state !== 'available') return;
    expect(read.records.map((r) => r.instanceArn)).toEqual([ARN('i-0aaaaaaaaaaaaaaaa'), ARN('i-0bbbbbbbbbbbbbbbb')]);
    const inputs = client.send.mock.calls.filter(([c]) => c instanceof GetEC2InstanceRecommendationsCommand).map(([c]) => (c as GetEC2InstanceRecommendationsCommand).input);
    expect(inputs).toEqual([{ maxResults: 1000, nextToken: undefined }, { maxResults: 1000, nextToken: 't2' }]);
    expect(JSON.stringify(inputs)).not.toMatch(/accountIds|filters|recommendationPreferences/);
  });

  it('a listing stopped at its page cap is couldn\'t check (too many resources), never partial evidence', async () => {
    const client = fakeComputeOptimizer({ pages: [() => ({ instanceRecommendations: [], nextToken: 'again' })] });
    expect(await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' })).toEqual({ state: 'couldnt_check', reason: 'too_many_resources' });
  });

  it('errors[] keeps identifiers only: never AWS\'s code or message', async () => {
    const client = fakeComputeOptimizer({
      pages: [() => ({ instanceRecommendations: [], errors: [{ identifier: ARN('i-0aaaaaaaaaaaaaaaa'), code: 'SomeCode', message: 'free text from AWS' }] })],
    });
    const read = await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' });
    expect(read).toEqual({ state: 'available', enrollment: 'active', records: [], resourceErrorIdentifiers: [ARN('i-0aaaaaaaaaaaaaaaa')] });
    expect(JSON.stringify(read)).not.toMatch(/free text|SomeCode/);
  });
});

describe('parseInstanceRecommendation', () => {
  // Runbook-confirmed shape (redacted, placeholders only): upper-snake finding, camel-case reason codes,
  // instanceState present, no idle field, no Memory metric, CostExplorerRightsizing with savings present.
  const base = {
    instanceArn: ARN('i-0aaaaaaaaaaaaaaaa'),
    accountId: ACCOUNT,
    currentInstanceType: 'm5.xlarge',
    instanceState: 'running',
    finding: 'OVER_PROVISIONED',
    findingReasonCodes: ['CPUOverprovisioned', 'EBSIOPSOverprovisioned'],
    currentPerformanceRisk: 'Low',
    lookBackPeriodInDays: 14,
    lastRefreshTimestamp: new Date('2026-11-27T01:06:38.675Z'),
    utilizationMetrics: [{ name: 'Cpu', statistic: 'Maximum', value: 7 }],
    recommendationSources: [{ recommendationSourceArn: ARN('i-0aaaaaaaaaaaaaaaa'), recommendationSourceType: 'Ec2Instance' }],
    effectiveRecommendationPreferences: { savingsEstimationMode: { source: 'CostExplorerRightsizing' } },
    recommendationOptions: [
      {
        rank: 1, instanceType: 'm5.large', performanceRisk: 1, migrationEffort: 'VeryLow', platformDifferences: ['Hypervisor'],
        savingsOpportunity: { savingsOpportunityPercentage: 50, estimatedMonthlySavings: { currency: 'USD', value: 70.08 } },
      },
    ],
  };

  it('keeps every field the rule reads, normalised', () => {
    expect(parseInstanceRecommendation(base)).toEqual({
      instanceArn: ARN('i-0aaaaaaaaaaaaaaaa'),
      accountId: ACCOUNT,
      currentInstanceType: 'm5.xlarge',
      finding: 'over_provisioned',
      reasonCodes: ['CPUOverprovisioned', 'EBSIOPSOverprovisioned'],
      unrecognizedReasonCodes: 0,
      instanceState: 'running',
      idle: null,
      sourceKinds: ['ec2_instance'],
      currentPerformanceRisk: 'Low',
      lookBackPeriodInDays: 14,
      lastRefreshTimestamp: '2026-11-27T01:06:38.675Z',
      memoryAnalysed: false,
      savingsEstimationSource: 'CostExplorerRightsizing',
      options: [{
        rank: 1, instanceType: 'm5.large', performanceRisk: 1, migrationEffort: 'VeryLow',
        platformDifferences: ['Hypervisor'], unrecognizedPlatformDifferences: 0,
        awsOnDemandMonthlySavings: { currency: 'USD', value: 70.08 }, awsAfterDiscountsMonthlySavings: null,
      }],
    });
  });

  it.each([
    ['OVER_PROVISIONED', 'over_provisioned'],
    ['UNDER_PROVISIONED', 'under_provisioned'],
    ['OPTIMIZED', 'optimized'],
  ])('finding %s reads as %s (the runbook-confirmed values)', (finding, expected) => {
    expect(parseInstanceRecommendation({ ...base, finding }).finding).toBe(expected);
  });

  // Runbook-confirmed: anything but those three values is unknown, the SDK documentation's camel case included.
  it.each(['Overprovisioned', 'Underprovisioned', 'Optimized', 'NotOptimized', 'NOT_OPTIMIZED', 'overprovisioned', 'Over_Provisioned', 'Rightsized', 'toString', 42])(
    'an unknown finding %p is unrecognized, never a known value',
    (finding) => {
      expect(parseInstanceRecommendation({ ...base, finding }).finding).toBe('unrecognized');
    }
  );

  it('an absent idle field stays null: never inferred as idle or not idle', () => {
    expect(parseInstanceRecommendation(base).idle).toBeNull();
    expect(parseInstanceRecommendation({ ...base, idle: 'False' }).idle).toBe('false');
    expect(parseInstanceRecommendation({ ...base, idle: 'True' }).idle).toBe('true');
  });

  it('rank 2-3 options without saving fields have no AWS figure, never 0 (a normal API shape)', () => {
    const parsed = parseInstanceRecommendation({
      ...base,
      recommendationOptions: [
        ...base.recommendationOptions,
        { rank: 2, instanceType: 'm5a.large', performanceRisk: 1, migrationEffort: 'Low', platformDifferences: [] },
        { rank: 3, instanceType: 'r5.large', performanceRisk: 1, migrationEffort: 'Low', platformDifferences: [] },
      ],
    });
    expect(parsed.options.map((o) => [o.rank, o.awsOnDemandMonthlySavings, o.awsAfterDiscountsMonthlySavings])).toEqual([
      [1, { currency: 'USD', value: 70.08 }, null],
      [2, null, null],
      [3, null, null],
    ]);
  });

  it('a missing finding is null (no invented classification)', () => {
    const { finding: _drop, ...rest } = base;
    expect(parseInstanceRecommendation(rest).finding).toBeNull();
  });

  it('unknown reason codes, platform differences, states, sources and currencies are counted or marked, never dropped as if absent', () => {
    const parsed = parseInstanceRecommendation({
      ...base,
      findingReasonCodes: ['CPUOverprovisioned', 'QuantumOverprovisioned'],
      instanceState: 'hibernating',
      idle: 'Maybe',
      recommendationSources: [{ recommendationSourceType: 'Ec2Instance' }, { recommendationSourceType: 'Mainframe' }],
      currentPerformanceRisk: 'Extreme',
      effectiveRecommendationPreferences: { savingsEstimationMode: { source: 'Psychic' } },
      recommendationOptions: [{
        rank: 1, instanceType: 'm5.large', performanceRisk: 1, migrationEffort: 'Trivial', platformDifferences: ['Hypervisor', 'Colour'],
        savingsOpportunity: { estimatedMonthlySavings: { currency: 'EUR', value: 3 } },
      }],
    });
    expect(parsed).toMatchObject({
      reasonCodes: ['CPUOverprovisioned'], unrecognizedReasonCodes: 1,
      instanceState: 'unrecognized', idle: 'unrecognized', sourceKinds: ['ec2_instance', 'unrecognized'],
      currentPerformanceRisk: 'unrecognized', savingsEstimationSource: 'unrecognized',
    });
    expect(parsed.options[0]).toMatchObject({
      migrationEffort: 'unrecognized', platformDifferences: ['Hypervisor'], unrecognizedPlatformDifferences: 1,
      awsOnDemandMonthlySavings: { currency: 'unrecognized', value: 3 },
    });
  });

  it('memory counts as analysed only when AWS returned a Memory metric', () => {
    expect(parseInstanceRecommendation({ ...base, utilizationMetrics: [{ name: 'Memory', statistic: 'Maximum', value: 20 }] }).memoryAnalysed).toBe(true);
    expect(parseInstanceRecommendation({ ...base, utilizationMetrics: [] }).memoryAnalysed).toBe(false);
  });

  it('absent or malformed savings are no figure, never 0', () => {
    const parsed = parseInstanceRecommendation({
      ...base,
      recommendationOptions: [
        { rank: 1, instanceType: 'm5.large', performanceRisk: 1 },
        { rank: 2, instanceType: 'm5.medium', performanceRisk: 2, savingsOpportunity: { estimatedMonthlySavings: { currency: 'USD', value: 'NaN' } } },
        { rank: 3, instanceType: 't3.large', performanceRisk: 2, savingsOpportunity: {} },
      ],
    });
    expect(parsed.options.map((o) => o.awsOnDemandMonthlySavings)).toEqual([null, null, null]);
  });

  it('a non-finite risk or rank is null', () => {
    const parsed = parseInstanceRecommendation({ ...base, recommendationOptions: [{ rank: 'one', instanceType: 'm5.large', performanceRisk: Number.NaN }] });
    expect(parsed.options[0]).toMatchObject({ rank: null, performanceRisk: null });
  });
});
