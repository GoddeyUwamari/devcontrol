/**
 * Unit tests for the post-connect permission check (connect-permission-check.ts):
 * the three states, strict attribution of "denied", timeouts, no AWS call
 * without credentials, and no AWS text in the result.
 */
import { DescribeRegionsCommand } from '@aws-sdk/client-ec2';
import { GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import { GetDefaultViewCommand, GetIndexCommand, SearchCommand } from '@aws-sdk/client-resource-explorer-2';
import { CostExplorerServiceException, DataUnavailableException } from '@aws-sdk/client-cost-explorer';
import {
  PERMISSION_CHECKS,
  isKnownPermissionStatus,
  knownNotVerifiedCause,
  knownRefusedAction,
  permissionStatusOf,
  runPermissionCheck,
  type ProbeClients,
} from '../connect-permission-check';

const ACTIONS = [
  'ec2:DescribeRegions',
  's3:ListAllMyBuckets',
  'lambda:ListFunctions',
  'cloudwatch:GetMetricData',
  'ce:GetCostAndUsage',
  'resource-explorer-2:Search',
];

function awsError(name: string, status?: number): Error {
  const error = new Error('User: arn:aws:sts::123456789012:assumed-role/DevControlRole/x is not authorized') as Error & Record<string, unknown>;
  error.name = name;
  if (status) error.$metadata = { httpStatusCode: status };
  return error;
}

type Mocks = Record<keyof ProbeClients, jest.Mock>;

const VIEW_ARN = 'arn:aws:resource-explorer-2:us-east-1:123456789012:view/default-view/00000000-0000-4000-8000-00000000000c';

/**
 * A Resource Explorer client set up for a Search (region-access PR 1): GetIndex ACTIVE,
 * GetDefaultView naming a view, Search answering. Each answer can be replaced.
 */
function explorer(answers: { index?: () => unknown; view?: () => unknown; search?: () => unknown } = {}): jest.Mock {
  return jest.fn(async (command: unknown) => {
    if (command instanceof GetIndexCommand) return (answers.index ?? (() => ({ State: 'ACTIVE', Type: 'LOCAL' })))();
    if (command instanceof GetDefaultViewCommand) return (answers.view ?? (() => ({ ViewArn: VIEW_ARN })))();
    if (command instanceof SearchCommand) return (answers.search ?? (() => ({ Resources: [] })))();
    throw new Error('unexpected command');
  });
}
const throws = (error: Error) => () => { throw error; };

/** Probe clients whose send() is a mock; `mocks` exposes those mocks by client name. */
function clients(overrides: Partial<Mocks> = {}): ProbeClients & { mocks: Mocks } {
  const ok = () => jest.fn().mockResolvedValue({});
  // DescribeRegions must list the home region as enabled, as AWS does.
  const regions = () => jest.fn().mockResolvedValue({ Regions: [{ RegionName: 'us-east-1', OptInStatus: 'opt-in-not-required', Endpoint: 'ec2.us-east-1.amazonaws.com' }] });
  const mocks: Mocks = {
    ec2: regions(), s3: ok(), lambda: ok(), cloudWatch: ok(), costExplorer: ok(), resourceExplorer: explorer(),
    ...overrides,
  };
  const wrapped = Object.fromEntries(Object.entries(mocks).map(([k, send]) => [k, { send }])) as unknown as ProbeClients;
  return Object.assign(wrapped, { mocks });
}

let warnSpy: jest.SpyInstance;
beforeEach(() => { warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { jest.restoreAllMocks(); });

const creds = { accessKeyId: 'ASIAEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'token-example' };
/** The required eligibility answer: no EC2 rightsizing (these tests are about the six checks). */
const off = () => false;

describe('permissionStatusOf', () => {
  it.each(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation'])('%s is denied', (name) => {
    expect(permissionStatusOf(awsError(name))).toBe('denied');
  });
  it.each([
    ['a bare 403 with another name', awsError('Forbidden', 403)],
    ['AuthFailure (a credential problem, not a permission)', awsError('AuthFailure')],
    ['throttling', awsError('ThrottlingException')],
    ['a timeout', awsError('TimeoutError')],
    ['no Resource Explorer view', awsError('ResourceNotFoundException')],
    ['a non-error value', undefined],
  ])('%s is not_verified', (_label, error) => {
    expect(permissionStatusOf(error)).toBe('not_verified');
  });
});

describe('runPermissionCheck', () => {
  it('tests exactly the six listed actions, in order', () => {
    expect(PERMISSION_CHECKS.map((c) => c.action)).toEqual(ACTIONS);
  });

  it('every call succeeding is verified for every action', async () => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: off, clients: clients() });
    expect(report.checks).toEqual(ACTIONS.map((action) => ({ action, status: 'verified' })));
  });

  it('reports each action in its own state: verified, denied and not_verified together', async () => {
    const c = clients({
      s3: jest.fn().mockRejectedValue(awsError('AccessDenied', 403)),
      ec2: jest.fn().mockRejectedValue(awsError('UnauthorizedOperation', 403)),
      resourceExplorer: jest.fn().mockRejectedValue(awsError('ResourceNotFoundException', 404)),
      costExplorer: jest.fn().mockRejectedValue(awsError('ThrottlingException', 400)),
    });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: off, clients: c });
    const byAction = Object.fromEntries(report.checks.map((e) => [e.action, e.status]));
    expect(byAction).toEqual({
      'ec2:DescribeRegions': 'denied',
      's3:ListAllMyBuckets': 'denied',
      'lambda:ListFunctions': 'verified',
      'cloudwatch:GetMetricData': 'verified',
      'ce:GetCostAndUsage': 'not_verified',
      'resource-explorer-2:Search': 'not_verified',
    });
  });

  it.each([
    ['AccessDenied', 403, 'denied'],
    ['UnauthorizedOperation', 403, 'denied'],
    ['Forbidden', 403, 'not_verified'],
    ['AuthFailure', 401, 'not_verified'],
    ['UnrecognizedClientException', 400, 'not_verified'],
    ['RequestLimitExceeded', 503, 'not_verified'],
  ])('ec2:DescribeRegions follows the same narrow rule: %s (%s) is %s', async (name, status, expected) => {
    const c = clients({ ec2: jest.fn().mockRejectedValue(awsError(name, status)) });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: off, clients: c });
    expect(report.checks.find((e) => e.action === 'ec2:DescribeRegions')!.status).toBe(expected);
  });

  it('ec2:DescribeRegions answered without the home region is not_verified, never denied', async () => {
    const c = clients({ ec2: jest.fn().mockResolvedValue({ Regions: [] }) });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: off, clients: c });
    expect(report.checks.find((e) => e.action === 'ec2:DescribeRegions')!.status).toBe('not_verified');
  });

  it('no credentials: no AWS call at all, and every action is not_verified', async () => {
    const report = await runPermissionCheck({ credentials: null, region: 'us-east-1', context: 'test', rightsizingEnabled: off });
    expect(report.checks).toEqual(ACTIONS.map((action) => ({ action, status: 'not_verified' })));
  });

  it('a call that hangs is not_verified after the timeout, and the others still report', async () => {
    jest.useFakeTimers();
    try {
      const c = clients({ lambda: jest.fn().mockReturnValue(new Promise(() => {})) });
      const pending = runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: off, clients: c, timeoutMs: 5_000 });
      await jest.advanceTimersByTimeAsync(5_000);
      const report = await pending;
      expect(report.checks.find((e) => e.action === 'lambda:ListFunctions')!.status).toBe('not_verified');
      expect(report.checks.filter((e) => e.status === 'verified')).toHaveLength(5);
    } finally {
      jest.useRealTimers();
    }
  });

  it('sends read-only, minimal requests: DescribeRegions, and a one-day Cost Explorer window', async () => {
    const c = clients();
    await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: off, clients: c, now: () => Date.UTC(2026, 10, 3, 12) });
    expect(c.mocks.ec2.mock.calls[0][0]).toBeInstanceOf(DescribeRegionsCommand);
    expect(c.mocks.lambda.mock.calls[0][0].input).toEqual({ MaxItems: 1 });
    const ce = c.mocks.costExplorer.mock.calls[0][0];
    expect(ce).toBeInstanceOf(GetCostAndUsageCommand);
    expect(ce.input).toEqual({ TimePeriod: { Start: '2026-11-02', End: '2026-11-03' }, Granularity: 'DAILY', Metrics: ['UnblendedCost'] });
    for (const [name, mock] of Object.entries(c.mocks)) expect([name, mock.mock.calls.length]).toEqual([name, name === 'resourceExplorer' ? 3 : 1]);
    // Region-access PR 1: GetIndex, GetDefaultView, then one Search WITH the default view's ARN.
    const re = c.mocks.resourceExplorer.mock.calls.map(([command]) => command);
    expect(re.map((command) => command.constructor)).toEqual([GetIndexCommand, GetDefaultViewCommand, SearchCommand]);
    expect(re[2].input).toEqual({ ViewArn: VIEW_ARN, QueryString: '', MaxResults: 1 });
  });

  it('the result and logs carry no AWS message or account metadata', async () => {
    const c = clients({ s3: jest.fn().mockRejectedValue(awsError('AccessDenied', 403)) });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: off, clients: c });
    const text = JSON.stringify(report) + JSON.stringify(warnSpy.mock.calls);
    expect(text).not.toContain('not authorized');
    expect(text).not.toContain('123456789012');
    expect(text).not.toContain('secret-example');
  });
});

describe('runPermissionCheck: the Resource Explorer Search probe (region-access PR 1)', () => {
  const searchStatus = async (resourceExplorer: jest.Mock) => {
    const report = await runPermissionCheck({ credentials: creds, region: 'eu-central-1', context: 'test', rightsizingEnabled: off, clients: clients({ resourceExplorer }) });
    return report.checks.find((e) => e.action === 'resource-explorer-2:Search')!.status;
  };
  const searches = (mock: jest.Mock) => mock.mock.calls.filter(([command]) => command instanceof SearchCommand).map(([command]) => command.input);
  const searchEntry = async (resourceExplorer: jest.Mock) => {
    const report = await runPermissionCheck({ credentials: creds, region: 'eu-central-1', context: 'test', rightsizingEnabled: off, clients: clients({ resourceExplorer }) });
    return report.checks.find((e) => e.action === 'resource-explorer-2:Search');
  };

  it('index + default view: Search is sent WITH the view ARN, and is verified', async () => {
    const mock = explorer();
    expect(await searchStatus(mock)).toBe('verified');
    expect(searches(mock)).toEqual([{ ViewArn: VIEW_ARN, QueryString: '', MaxResults: 1 }]);
  });

  it('index + no default view (GetDefaultView answers with no ViewArn): no Search, not_verified, never denied', async () => {
    for (const view of [() => ({}), () => ({ ViewArn: '' }), () => undefined]) {
      const mock = explorer({ view });
      expect(await searchStatus(mock)).toBe('not_verified');
      expect(searches(mock)).toEqual([]);
    }
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('resource-explorer-2:Search: not_verified (ResourceExplorerNoDefaultView)');
  });

  it('index + default view + Search 403: still denied (a real refusal)', async () => {
    const mock = explorer({ search: throws(awsError('AccessDeniedException', 403)) });
    expect(await searchStatus(mock)).toBe('denied');
    expect(searches(mock)).toEqual([{ ViewArn: VIEW_ARN, QueryString: '', MaxResults: 1 }]);
  });

  it('Search 403 itself: the entry names no other refused call (review N-1)', async () => {
    expect(await searchEntry(explorer({ search: throws(awsError('AccessDeniedException', 403)) })))
      .toEqual({ action: 'resource-explorer-2:Search', status: 'denied' });
  });

  it('GetDefaultView refused (403): denied by the existing rule, not "no view"; no Search', async () => {
    const mock = explorer({ view: throws(awsError('AccessDeniedException', 403)) });
    expect(await searchStatus(mock)).toBe('denied');
    expect(searches(mock)).toEqual([]);
  });

  it('GetDefaultView refused (403): the entry names GetDefaultView as the refused call, not Search (review N-1)', async () => {
    expect(await searchEntry(explorer({ view: throws(awsError('AccessDeniedException', 403)) }))).toEqual({
      action: 'resource-explorer-2:Search',
      status: 'denied',
      refusedAction: 'resource-explorer-2:GetDefaultView',
    });
    expect(JSON.stringify(warnSpy.mock.calls)).toContain(
      'Permission check resource-explorer-2:Search: denied (AccessDeniedException at resource-explorer-2:GetDefaultView) for test'
    );
  });

  it('GetDefaultView failing otherwise (throttled): not_verified by the existing rule; no Search', async () => {
    const mock = explorer({ view: throws(awsError('ThrottlingException', 400)) });
    expect(await searchStatus(mock)).toBe('not_verified');
    expect(searches(mock)).toEqual([]);
  });

  it('a prerequisite failing without a refusal (throttled, not found) carries no refusedAction; the log names the call', async () => {
    expect(await searchEntry(explorer({ view: throws(awsError('ThrottlingException', 400)) })))
      .toEqual({ action: 'resource-explorer-2:Search', status: 'not_verified' });
    expect(await searchEntry(explorer({ index: throws(awsError('ResourceNotFoundException', 404)) })))
      .toEqual({ action: 'resource-explorer-2:Search', status: 'not_verified' });
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('not_verified (ThrottlingException at resource-explorer-2:GetDefaultView)');
  });

  it('no index (ResourceNotFoundException, or an index being created): no GetDefaultView, no Search, not_verified', async () => {
    for (const index of [throws(awsError('ResourceNotFoundException', 404)), () => ({ State: 'CREATING' }), () => ({})]) {
      const mock = explorer({ index });
      expect(await searchStatus(mock)).toBe('not_verified');
      expect(mock.mock.calls.map(([command]) => command.constructor)).toEqual([GetIndexCommand]);
    }
  });

  it('GetIndex refused (403): denied by the existing rule; no Search', async () => {
    const mock = explorer({ index: throws(awsError('AccessDeniedException', 403)) });
    expect(await searchStatus(mock)).toBe('denied');
    expect(searches(mock)).toEqual([]);
  });

  it('GetIndex refused (403): the entry names GetIndex as the refused call, not Search (review N-1)', async () => {
    expect(await searchEntry(explorer({ index: throws(awsError('AccessDeniedException', 403)) }))).toEqual({
      action: 'resource-explorer-2:Search',
      status: 'denied',
      refusedAction: 'resource-explorer-2:GetIndex',
    });
  });

  it('a refused prerequisite never leaks onto another probe: other actions carry no refusedAction', async () => {
    const report = await runPermissionCheck({
      credentials: creds,
      region: 'eu-central-1',
      context: 'test',
      rightsizingEnabled: off,
      clients: clients({
        resourceExplorer: explorer({ view: throws(awsError('AccessDeniedException', 403)) }),
        s3: jest.fn().mockRejectedValue(awsError('AccessDenied', 403)),
      }),
    });
    expect(report.checks.filter((e) => 'refusedAction' in e).map((e) => e.action)).toEqual(['resource-explorer-2:Search']);
  });
});

describe('knownRefusedAction (what is stored and served as refusedAction)', () => {
  const SEARCH = 'resource-explorer-2:Search';

  it('keeps GetIndex and GetDefaultView on a denied Resource Explorer Search entry only', () => {
    expect(knownRefusedAction(SEARCH, 'denied', 'resource-explorer-2:GetIndex')).toBe('resource-explorer-2:GetIndex');
    expect(knownRefusedAction(SEARCH, 'denied', 'resource-explorer-2:GetDefaultView')).toBe('resource-explorer-2:GetDefaultView');
    expect(knownRefusedAction(SEARCH, 'not_verified', 'resource-explorer-2:GetDefaultView')).toBeUndefined();
    expect(knownRefusedAction(SEARCH, 'verified', 'resource-explorer-2:GetIndex')).toBeUndefined();
    expect(knownRefusedAction('lambda:ListFunctions', 'denied', 'resource-explorer-2:GetIndex')).toBeUndefined();
  });

  it('drops anything else (another action, AWS text, a non-string)', () => {
    for (const value of ['resource-explorer-2:Search', 's3:ListAllMyBuckets', 'User: arn:aws:sts::123456789012:x', '', null, undefined, 7, {}]) {
      expect(knownRefusedAction(SEARCH, 'denied', value)).toBeUndefined();
    }
  });
});

describe('runPermissionCheck: the Cost Explorer probe (Cost Explorer not-ready fix, F1/F2/F5/F6)', () => {
  const NOT_ENABLED = 'User not enabled for cost explorer access';
  const SCP_DENIAL = 'User: arn:aws:sts::111122223333:assumed-role/DevControlRole/x is not authorized to perform: ce:GetCostAndUsage with an explicit deny in a service control policy';
  const plain = (name: string, message: string, status = 400) => Object.assign(new Error(message), { name, $metadata: { httpStatusCode: status } });
  const ceEntry = async (error: unknown) => {
    const c = clients({ costExplorer: jest.fn().mockRejectedValue(error) });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test org', rightsizingEnabled: off, clients: c });
    return { report, entry: report.checks.find((e) => e.action === 'ce:GetCostAndUsage')! };
  };

  it.each([
    ['not enabled (AccessDeniedException + the exact phrase, 400)', plain('AccessDeniedException', NOT_ENABLED, 400), { action: 'ce:GetCostAndUsage', status: 'not_ready' }],
    ['not enabled, 403, upper case', plain('AccessDeniedException', NOT_ENABLED.toUpperCase(), 403), { action: 'ce:GetCostAndUsage', status: 'not_ready' }],
    ['not enabled, the SDK service exception', new CostExplorerServiceException({ name: 'AccessDeniedException', $fault: 'client', message: NOT_ENABLED, $metadata: { httpStatusCode: 400 } }), { action: 'ce:GetCostAndUsage', status: 'not_ready' }],
    ['data not ready (DataUnavailableException)', new DataUnavailableException({ $metadata: { httpStatusCode: 400 }, message: 'The requested data is unavailable.' }), { action: 'ce:GetCostAndUsage', status: 'not_ready' }],
    ['data not ready (BillingViewHealthStatusException)', plain('BillingViewHealthStatusException', 'x'), { action: 'ce:GetCostAndUsage', status: 'not_ready' }],
    ['an IAM denial', plain('AccessDeniedException', 'User: arn:aws:sts::111122223333:assumed-role/R/S is not authorized to perform: ce:GetCostAndUsage', 403), { action: 'ce:GetCostAndUsage', status: 'denied' }],
    ['an SCP denial', plain('AccessDeniedException', SCP_DENIAL, 403), { action: 'ce:GetCostAndUsage', status: 'denied' }],
    ['the fail-safe: a reworded denial', plain('AccessDeniedException', 'Cost Explorer is disabled', 400), { action: 'ce:GetCostAndUsage', status: 'denied' }],
    ['the fail-safe: an empty denial', plain('AccessDeniedException', '', 400), { action: 'ce:GetCostAndUsage', status: 'denied' }],
    ['throttling', plain('ThrottlingException', 'Rate exceeded'), { action: 'ce:GetCostAndUsage', status: 'not_verified', cause: 'transient' }],
    ['LimitExceededException', plain('LimitExceededException', 'x'), { action: 'ce:GetCostAndUsage', status: 'not_verified', cause: 'transient' }],
    ['a 503', plain('ServiceUnavailable', 'x', 503), { action: 'ce:GetCostAndUsage', status: 'not_verified', cause: 'transient' }],
    ['ECONNRESET', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), { action: 'ce:GetCostAndUsage', status: 'not_verified', cause: 'transient' }],
    ['UnrecognizedClientException', plain('UnrecognizedClientException', 'x'), { action: 'ce:GetCostAndUsage', status: 'not_verified' }],
    ['an unknown error', plain('SomethingElse', 'x'), { action: 'ce:GetCostAndUsage', status: 'not_verified' }],
  ])('%s', async (_label, error, expected) => {
    const { entry } = await ceEntry(error);
    expect(entry).toEqual(expected);
  });

  it('the probe\'s own timeout is transient', async () => {
    jest.useFakeTimers();
    try {
      const c = clients({ costExplorer: jest.fn().mockReturnValue(new Promise(() => {})) });
      const pending = runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: off, clients: c, timeoutMs: 5_000 });
      await jest.advanceTimersByTimeAsync(5_000);
      const report = await pending;
      expect(report.checks.find((e) => e.action === 'ce:GetCostAndUsage')).toEqual({ action: 'ce:GetCostAndUsage', status: 'not_verified', cause: 'transient' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('the other five probes are unaffected: the same errors on them keep the narrow rule, with no cause', async () => {
    const c = clients({
      s3: jest.fn().mockRejectedValue(plain('AccessDenied', NOT_ENABLED, 403)),
      lambda: jest.fn().mockRejectedValue(plain('ThrottlingException', 'x')),
      cloudWatch: jest.fn().mockRejectedValue(plain('DataUnavailableException', 'x')),
      costExplorer: jest.fn().mockRejectedValue(plain('AccessDeniedException', NOT_ENABLED)),
    });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: off, clients: c });
    expect(report.checks).toEqual([
      { action: 'ec2:DescribeRegions', status: 'verified' },
      { action: 's3:ListAllMyBuckets', status: 'denied' },
      { action: 'lambda:ListFunctions', status: 'not_verified' },
      { action: 'cloudwatch:GetMetricData', status: 'not_verified' },
      { action: 'ce:GetCostAndUsage', status: 'not_ready' },
      { action: 'resource-explorer-2:Search', status: 'verified' },
    ]);
  });

  it('logs the error name and the kind, never the AWS message', async () => {
    await ceEntry(plain('AccessDeniedException', NOT_ENABLED));
    await ceEntry(plain('AccessDeniedException', SCP_DENIAL, 403));
    await ceEntry(plain('ThrottlingException', 'Rate exceeded for 111122223333'));
    const lines = warnSpy.mock.calls.map((call) => call.join(' ')).filter((line) => line.includes('ce:GetCostAndUsage'));
    expect(lines).toEqual([
      '[Connect AWS] Permission check ce:GetCostAndUsage: not_ready (AccessDeniedException, not_enabled) for test org',
      '[Connect AWS] Permission check ce:GetCostAndUsage: denied (AccessDeniedException, denied) for test org',
      '[Connect AWS] Permission check ce:GetCostAndUsage: not_verified (ThrottlingException, transient) for test org',
    ]);
    const all = JSON.stringify(warnSpy.mock.calls);
    expect(all).not.toMatch(/not enabled for cost explorer|not authorized|service control policy|111122223333|Rate exceeded/i);
  });

  it('the report never carries the AWS message', async () => {
    const { report } = await ceEntry(plain('AccessDeniedException', NOT_ENABLED));
    expect(JSON.stringify(report)).not.toMatch(/not enabled for cost explorer/i);
  });
});

describe('isKnownPermissionStatus and knownNotVerifiedCause (what readers keep)', () => {
  it('not_ready only on ce:GetCostAndUsage; the three states on every action; anything else dropped', () => {
    expect(isKnownPermissionStatus('ce:GetCostAndUsage', 'not_ready')).toBe(true);
    for (const action of ACTIONS.filter((a) => a !== 'ce:GetCostAndUsage')) expect(isKnownPermissionStatus(action, 'not_ready')).toBe(false);
    for (const action of ACTIONS) for (const status of ['verified', 'denied', 'not_verified']) expect(isKnownPermissionStatus(action, status)).toBe(true);
    for (const status of ['pending', 'waiting', 'NOT_READY', '', null, undefined, 1]) expect(isKnownPermissionStatus('ce:GetCostAndUsage', status)).toBe(false);
  });
  it('cause: transient only, on a not_verified ce:GetCostAndUsage entry only', () => {
    expect(knownNotVerifiedCause('ce:GetCostAndUsage', 'not_verified', 'transient')).toBe('transient');
    expect(knownNotVerifiedCause('ce:GetCostAndUsage', 'denied', 'transient')).toBeUndefined();
    expect(knownNotVerifiedCause('ce:GetCostAndUsage', 'not_ready', 'transient')).toBeUndefined();
    expect(knownNotVerifiedCause('s3:ListAllMyBuckets', 'not_verified', 'transient')).toBeUndefined();
    for (const value of ['Rate exceeded', 'other', '', null, undefined, {}]) expect(knownNotVerifiedCause('ce:GetCostAndUsage', 'not_verified', value)).toBeUndefined();
  });
});
