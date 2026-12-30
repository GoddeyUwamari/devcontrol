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
import { GetEC2InstanceRecommendationsCommand, GetEnrollmentStatusCommand, GetIdleRecommendationsCommand } from '@aws-sdk/client-compute-optimizer';
import {
  ComputeOptimizerEc2Source,
  classifyComputeOptimizerError,
  computeOptimizerAvailableIn,
  enrollmentValueOf,
  ENROLLMENT_SETTLE_MS,
  IDLE_RECOMMENDATIONS_PAGE_SIZE,
  parseIdleRecommendation,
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

/** A fake Compute Optimizer client: enrollment status, recommendation pages and idle pages, each replaceable. The last page repeats. */
function fakeComputeOptimizer(answers: { enrollment?: () => unknown; pages?: Array<() => unknown>; idlePages?: Array<() => unknown> } = {}) {
  const idlePages = answers.idlePages ?? [() => ({ idleRecommendations: [] })];
  let idlePage = 0;
  const pages = answers.pages ?? [() => ({ instanceRecommendations: [] })];
  let page = 0;
  const send = jest.fn(async (command: unknown) => {
    if (command instanceof GetEnrollmentStatusCommand) return (answers.enrollment ?? (() => ({ status: 'Active' })))();
    if (command instanceof GetEC2InstanceRecommendationsCommand) return pages[Math.min(page++, pages.length - 1)]();
    if (command instanceof GetIdleRecommendationsCommand) return idlePages[Math.min(idlePage++, idlePages.length - 1)]();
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
    expect(await new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1', now })).toEqual({ state: 'available', enrollment: 'active_not_ready', records: [], idleRecords: [], resourceErrorIdentifiers: [], idleResourceErrorIdentifiers: [] });
    expect(client.names()).toEqual(['GetEnrollmentStatusCommand', 'GetEC2InstanceRecommendationsCommand', 'GetIdleRecommendationsCommand']);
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
    expect(read).toEqual({ state: 'available', enrollment: 'active', records: [], idleRecords: [], resourceErrorIdentifiers: [ARN('i-0aaaaaaaaaaaaaaaa')], idleResourceErrorIdentifiers: [] });
    expect(JSON.stringify(read)).not.toMatch(/free text|SomeCode/);
  });
});

describe('the idle read (C4b-on ON-4)', () => {
  const E = 'GetEnrollmentStatusCommand';
  const R = 'GetEC2InstanceRecommendationsCommand';
  const I = 'GetIdleRecommendationsCommand';
  const idle = (id: string) => ({ resourceArn: ARN(id), finding: 'Idle' });
  const inputsOf = (client: ReturnType<typeof fakeComputeOptimizer>) =>
    client.send.mock.calls.map(([c]) => c).filter((c): c is GetIdleRecommendationsCommand => c instanceof GetIdleRecommendationsCommand).map((c) => c.input);
  const read = (client: ReturnType<typeof fakeComputeOptimizer>) => new ComputeOptimizerEc2Source(client).read({ region: 'us-east-1' });

  it('AWS\'s documented page maximum for this call is 100, not the EC2 call\'s 1000', () => {
    expect(IDLE_RECOMMENDATIONS_PAGE_SIZE).toBe(100);
  });

  it('one enrollment call, then every EC2 page, then every idle page (an empty page included), and nothing else', async () => {
    const client = fakeComputeOptimizer({
      pages: [() => ({ instanceRecommendations: [], nextToken: 'r2' }), () => ({ instanceRecommendations: [] })],
      idlePages: [
        () => ({ idleRecommendations: [idle('i-0aaaaaaaaaaaaaaaa')], nextToken: 'i2' }),
        () => ({ idleRecommendations: [], nextToken: 'i3' }),
        () => ({ idleRecommendations: [idle('i-0bbbbbbbbbbbbbbbb')] }),
      ],
    });
    const result = await read(client);
    expect(client.names()).toEqual([E, R, R, I, I, I]);
    expect(result).toMatchObject({ state: 'available', records: [] });
    expect(result.state === 'available' && result.idleRecords.map((r) => r.instanceArn)).toEqual([ARN('i-0aaaaaaaaaaaaaaaa'), ARN('i-0bbbbbbbbbbbbbbbb')]);
    // Exact inputs: the EC2 filter on every page, and never accountIds, resourceArns or orderBy.
    const base = { filters: [{ name: 'ResourceType', values: ['EC2Instance'] }], maxResults: 100 };
    expect(inputsOf(client)).toEqual([{ ...base, nextToken: undefined }, { ...base, nextToken: 'i2' }, { ...base, nextToken: 'i3' }]);
    for (const input of inputsOf(client)) expect(Object.keys(input).sort()).toEqual(['filters', 'maxResults', 'nextToken']);
  });

  it.each([[{}], [undefined]])('an answer with no list (%p) is read in full, with no idle instance', async (answer) => {
    const client = fakeComputeOptimizer({ idlePages: [() => answer] });
    expect(await read(client)).toEqual({ state: 'available', enrollment: 'active', records: [], idleRecords: [], resourceErrorIdentifiers: [], idleResourceErrorIdentifiers: [] });
    expect(client.names()).toEqual([E, R, I]);
  });

  it('a token AWS keeps repeating stops at the page limit: too many resources, never partial evidence', async () => {
    const client = fakeComputeOptimizer({
      pages: [() => ({ instanceRecommendations: [{ instanceArn: ARN('i-0aaaaaaaaaaaaaaaa'), finding: 'OPTIMIZED' }] })],
      idlePages: [() => ({ idleRecommendations: [idle('i-0aaaaaaaaaaaaaaaa')], nextToken: 'again' })],
    });
    expect(await read(client)).toEqual({ state: 'couldnt_check', reason: 'too_many_resources' });
    expect(client.names().filter((n) => n === I)).toHaveLength(100);
  });

  it.each([
    ['AccessDeniedException', 403, { state: 'couldnt_check', reason: 'error', accessDenied: true }],
    ['ThrottlingException', 429, { state: 'couldnt_check', reason: 'rate_limited' }],
    ['TimeoutError', undefined, { state: 'couldnt_check', reason: 'timeout' }],
    ['InternalServerException', 500, { state: 'couldnt_check', reason: 'error' }],
    ['OptInRequiredException', 403, { state: 'not_enrolled' }],
  ])('FD-3: %s on the idle call, on the first page or a later one, fails the whole read: the EC2 records are not returned', async (name, status, expected) => {
    const pages = [() => ({ instanceRecommendations: [{ instanceArn: ARN('i-0aaaaaaaaaaaaaaaa'), finding: 'OVER_PROVISIONED' }] })];
    const refuse = () => { throw awsError(name, status); };
    const first = fakeComputeOptimizer({ pages, idlePages: [refuse] });
    expect(await read(first)).toEqual(expected);
    expect(first.names()).toEqual([E, R, I]);
    const later = fakeComputeOptimizer({ pages, idlePages: [() => ({ idleRecommendations: [idle('i-0aaaaaaaaaaaaaaaa')], nextToken: 'i2' }), refuse] });
    expect(await read(later)).toEqual(expected);
    expect(later.names()).toEqual([E, R, I, I]);
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain(`GetIdleRecommendations did not succeed (${name})`);
    expect(logged).not.toMatch(/not authorized|\d{12}/);
  });

  it('errors[] on every idle page: identifiers only, in their own field, never mixed with the EC2 list (FD-C)', async () => {
    const failed = (identifier: unknown) => ({ identifier, code: 'SomeCode', message: 'free text from AWS', resourceType: 'EC2Instance' });
    const client = fakeComputeOptimizer({
      pages: [() => ({ instanceRecommendations: [], errors: [failed(ARN('i-0cccccccccccccccc'))] })],
      idlePages: [
        () => ({ idleRecommendations: [idle('i-0dddddddddddddddd')], errors: [failed(ARN('i-0aaaaaaaaaaaaaaaa'))], nextToken: 'i2' }),
        () => ({ idleRecommendations: [], errors: [failed(ARN('i-0bbbbbbbbbbbbbbbb')), failed(undefined), failed(''), failed(7), null] }),
      ],
    });
    const result = await read(client);
    expect(result).toMatchObject({
      state: 'available',
      resourceErrorIdentifiers: [ARN('i-0cccccccccccccccc')],
      idleResourceErrorIdentifiers: [ARN('i-0aaaaaaaaaaaaaaaa'), ARN('i-0bbbbbbbbbbbbbbbb')],
    });
    // An entry is not an idle record.
    expect(result.state === 'available' && result.idleRecords.map((r) => r.instanceArn)).toEqual([ARN('i-0dddddddddddddddd')]);
    expect(JSON.stringify(result)).not.toMatch(/free text|SomeCode/);
  });

  it.each([
    ['the EC2 listing failed', { pages: [() => { throw awsError('ThrottlingException', 400); }] }],
    ['the EC2 listing stopped at its page limit', { pages: [() => ({ instanceRecommendations: [], nextToken: 'again' })] }],
    ['enrollment is Inactive', { enrollment: () => ({ status: 'Inactive' }) }],
    ['enrollment is Pending', { enrollment: () => ({ status: 'Pending' }) }],
    ['the enrollment call failed', { enrollment: () => { throw awsError('AccessDeniedException', 400); } }],
  ])('no idle call when %s', async (_label, answers) => {
    const client = fakeComputeOptimizer(answers);
    expect((await read(client)).state).not.toBe('available');
    expect(client.names()).not.toContain(I);
  });

  describe('parseIdleRecommendation', () => {
    const money = (currency: unknown, value: unknown) => ({ savingsOpportunityPercentage: 100, estimatedMonthlySavings: { currency, value } });
    const raw = {
      resourceArn: ARN('i-0aaaaaaaaaaaaaaaa'), resourceId: 'i-0aaaaaaaaaaaaaaaa', resourceType: 'EC2Instance', accountId: ACCOUNT,
      finding: 'Idle', findingDescription: 'free text from AWS', lookBackPeriodInDays: 14, lastRefreshTimestamp: new Date('2026-12-20T01:02:03.000Z'),
      savingsOpportunity: money('USD', 70.08), savingsOpportunityAfterDiscounts: money('USD', 61.5),
      tags: [{ key: 'Owner', value: 'placeholder' }], utilizationMetrics: [{ name: 'CPU', statistic: 'Maximum', value: 1 }],
    };

    it('keeps exactly the six fields: no account ID field, tag or AWS text', () => {
      expect(parseIdleRecommendation(raw)).toEqual({
        instanceArn: ARN('i-0aaaaaaaaaaaaaaaa'), finding: 'idle', onDemand: { currency: 'USD', value: 70.08 }, afterDiscounts: { currency: 'USD', value: 61.5 },
        lookBack: 14, lastRefresh: '2026-12-20T01:02:03.000Z',
      });
    });

    it.each([
      ['USD', money('USD', 12.5), { currency: 'USD', value: 12.5 }],
      ['a real 0', money('USD', 0), { currency: 'USD', value: 0 }],
      ['non-USD: kept as AWS sent it, never converted', money('CNY', 480.2), { currency: 'CNY', value: 480.2 }],
      ['an unrecognized currency: no figure', money('EUR', 9), null],
      ['another spelling: no figure', money('usd', 9), null],
      ['a missing currency: no figure, never assumed USD', money(undefined, 9), null],
      ['a missing value: no figure, never 0', money('USD', undefined), null],
      ['a value that is not a finite number', money('USD', Number.NaN), null],
      ['a value sent as text', money('USD', '9'), null],
      ['no estimate', {}, null],
      ['nothing', undefined, null],
    ])('money, %s', (_label, amount, expected) => {
      expect(parseIdleRecommendation({ ...raw, savingsOpportunity: amount }).onDemand).toEqual(expected);
      expect(parseIdleRecommendation({ ...raw, savingsOpportunityAfterDiscounts: amount }).afterDiscounts).toEqual(expected);
      // One figure never stands in for the other.
      expect(parseIdleRecommendation({ ...raw, savingsOpportunity: amount }).afterDiscounts).toEqual({ currency: 'USD', value: 61.5 });
    });

    it.each([
      ['Idle', 'idle'], ['Unattached', 'unattached'], ['Unused', 'unused'],
      // Any letter case (FD-B): the live spelling is not known until G17.
      ['IDLE', 'idle'], ['idle', 'idle'], ['UNATTACHED', 'unattached'], ['unused', 'unused'],
      ['NotIdle', 'unrecognized'], ['NOT_IDLE', 'unrecognized'], [' Idle', 'unrecognized'], ['constructor', 'unrecognized'], ['toString', 'unrecognized'], ['', 'unrecognized'], [42, 'unrecognized'],
      [undefined, null], [null, null],
    ])('finding %p reads as %p', (finding, expected) => {
      expect(parseIdleRecommendation({ ...raw, finding }).finding).toBe(expected);
    });

    it.each([[{}], [null], [undefined]])('an empty record (%p) is all null: nothing invented', (value) => {
      expect(parseIdleRecommendation(value)).toEqual({ instanceArn: null, finding: null, onDemand: null, afterDiscounts: null, lookBack: null, lastRefresh: null });
    });

    it('a malformed ARN, look-back or date is null', () => {
      expect(parseIdleRecommendation({ ...raw, resourceArn: 7, lookBackPeriodInDays: '14', lastRefreshTimestamp: new Date('nope') }))
        .toMatchObject({ instanceArn: null, lookBack: null, lastRefresh: null });
    });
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
