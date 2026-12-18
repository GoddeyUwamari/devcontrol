/**
 * C4b (J-8, review B-1): compute-optimizer:GetEnrollmentStatus in the post-connect permission
 * check, as an optional role contract v2 capability, behind the one EC2 rightsizing gate
 * (isEc2RightsizingEnabled, config/ec2-rightsizing-rule.ts) that the scan's detector uses too.
 *
 *   - gate off (today: the catalog rule is planned): no Compute Optimizer client is
 *     built, none passed in is used, no Compute Optimizer command is constructed or sent, and
 *     the capability is not_verified. A v1 role therefore writes no AccessDenied into the
 *     customer's CloudTrail.
 *   - gate on (test override only, as C4b-on will make it; Compute Optimizer PR-2): the probe
 *     decides from the role's compare (computeOptimizerCallDecision). A known v1 role is never
 *     called and reads "update_required"; an unknown or not-v2-ready role is never called; only a
 *     v2-ready role is sent GetEnrollmentStatus, whose enrollment value is reported. An
 *     AccessDenied is "Couldn't check", never update_required (G-2, D7). Check again bypasses
 *     DevControl's holds except one left by AWS throttling (D5).
 *
 * Either way the six `checks` (what the Connect page counts and warns about, and what is saved)
 * are exactly what they were, and the connection is never failed by it. Fixtures only: every
 * client is a plain object with a mocked send(), and every SDK client constructor is mocked.
 */
const mockCoClientBuilt = jest.fn();
const mockCoCommandBuilt = jest.fn();
jest.mock('@aws-sdk/client-compute-optimizer', () => {
  const actual = jest.requireActual('@aws-sdk/client-compute-optimizer');
  class ComputeOptimizerClient {
    constructor(config: unknown) { mockCoClientBuilt(config); }
    send() { throw new Error('a Compute Optimizer client built by probeClientsFor must never send in a test'); }
  }
  class GetEnrollmentStatusCommand extends actual.GetEnrollmentStatusCommand {
    constructor(input: unknown) { super(input); mockCoCommandBuilt(input); }
  }
  return { ...actual, ComputeOptimizerClient, GetEnrollmentStatusCommand };
});
// The six v1 clients probeClientsFor builds: constructors only, never a real SDK client.
for (const [path, name] of [
  ['@aws-sdk/client-ec2', 'EC2Client'],
  ['@aws-sdk/client-s3', 'S3Client'],
  ['@aws-sdk/client-lambda', 'LambdaClient'],
  ['@aws-sdk/client-cloudwatch', 'CloudWatchClient'],
  ['@aws-sdk/client-cost-explorer', 'CostExplorerClient'],
  ['@aws-sdk/client-resource-explorer-2', 'ResourceExplorer2Client'],
] as const) {
  jest.doMock(path, () => ({ ...jest.requireActual(path), [name]: jest.fn() }));
}

import { GetEnrollmentStatusCommand } from '@aws-sdk/client-compute-optimizer';
import { PERMISSION_CHECKS, probeClientsFor, rightsizingProbeOutcome, runPermissionCheck, type OptionalProbeClients, type ProbeClients, type RightsizingProbeInput } from '../connect-permission-check';
import type { PolicyCompareResult } from '../connect-policy-compare';
import { storedReadiness, type StoredComputeOptimizerReadiness } from '../compute-optimizer-readiness';
import * as rightsizingRule from '../../config/ec2-rightsizing-rule';
import * as optimizationRules from '../../config/optimization-rules';
import costOptimizationService from '../cost-optimization.service';
import { isComputeOptimizerEligible } from '../aws-client-factory.service';
import * as subscriptionMiddleware from '../../middleware/subscription.middleware';

const ACTIONS = PERMISSION_CHECKS.map((c) => c.action);
const creds = { accessKeyId: 'ASIAEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'token-example' };
const on = () => true;
/**
 * What Connect and Check again pass (aws.routes.ts): the real isComputeOptimizerEligible answer, here
 * for an organization whose plan includes EC2 rightsizing, so the shared gate alone decides it.
 */
async function routeAnswer(): Promise<() => boolean> {
  jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement').mockResolvedValue(true);
  const eligible = await isComputeOptimizerEligible('org-optional-capability');
  return () => eligible;
}
const NOT_VERIFIED = { capability: 'ec2_rightsizing', action: 'compute-optimizer:GetEnrollmentStatus', status: 'not_verified' };

/** A compare as compareRolePolicies returns it: role contract v2 with both managed policies (v2-ready) unless overridden. */
const compare = (overrides: Record<string, unknown> = {}) => ({
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches', ...overrides,
}) as PolicyCompareResult;
const V2 = compare();
const V1 = compare({ computeOptimizerRead: 'missing', denyExtras: 'missing' });
const UNREADABLE = { unreadable: true, contractVersion: 1 } as PolicyCompareResult;
const role = (c: PolicyCompareResult, extra: Partial<RightsizingProbeInput> = {}): { rightsizing: RightsizingProbeInput } =>
  ({ rightsizing: { compare: Promise.resolve(c), caller: 'connect', ...extra } });

function awsError(name: string, status?: number): Error {
  const error = new Error('User: arn:aws:sts::123456789012:assumed-role/DevControlRole/x is not authorized') as Error & Record<string, unknown>;
  error.name = name;
  if (status) error.$metadata = { httpStatusCode: status };
  return error;
}

/** Every v1 probe answering, and a Compute Optimizer client answering with `computeOptimizer`. */
function clients(computeOptimizer?: jest.Mock): ProbeClients & OptionalProbeClients {
  const ok = () => ({ send: jest.fn().mockResolvedValue({}) });
  return {
    ec2: { send: jest.fn().mockResolvedValue({ Regions: [{ RegionName: 'us-east-1', OptInStatus: 'opt-in-not-required', Endpoint: 'ec2.us-east-1.amazonaws.com' }, { RegionName: 'ca-west-1', OptInStatus: 'opted-in', Endpoint: 'ec2.ca-west-1.amazonaws.com' }] }) },
    s3: ok(), lambda: ok() as unknown as ProbeClients['lambda'], cloudWatch: ok(), costExplorer: ok(),
    resourceExplorer: {
      send: jest.fn(async (command: any) => {
        const name = command.constructor.name;
        if (name === 'GetIndexCommand') return { State: 'ACTIVE', Type: 'LOCAL' };
        if (name === 'GetDefaultViewCommand') return { ViewArn: 'arn:aws:resource-explorer-2:us-east-1:123456789012:view/default-view/00000000-0000-4000-8000-00000000000c' };
        return { Resources: [] };
      }),
    },
    ...(computeOptimizer ? { computeOptimizer: { send: computeOptimizer } } : {}),
  };
}

const allVerified = ACTIONS.map((action) => ({ action, status: 'verified' }));

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockCoClientBuilt.mockClear();
  mockCoCommandBuilt.mockClear();
});
afterEach(() => jest.restoreAllMocks());

describe('gate off (while ec2_rightsizing is planned): no Compute Optimizer client and no call', () => {
  it('the shared gate is off: the catalog rule is planned', () => {
    expect(optimizationRules.getOptimizationRules().find((r) => r.id === 'ec2_rightsizing')!.status).toBe('planned');
    expect(rightsizingRule.isEc2RightsizingEnabled()).toBe(false);
  });

  it('a v1 role: no client used, no command built, no call; not_verified; the six checks all verified and unchanged', async () => {
    const send = jest.fn().mockRejectedValue(awsError('AccessDeniedException', 400));
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: await routeAnswer() });
    expect(send).not.toHaveBeenCalled();
    expect(mockCoCommandBuilt).not.toHaveBeenCalled();
    expect(mockCoClientBuilt).not.toHaveBeenCalled();
    expect(report.checks).toEqual(allVerified);
    expect(report.checks).toHaveLength(6);
    expect(report.optional).toEqual([NOT_VERIFIED]);
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('Optional capability'));
  });

  it('a v2 role answering would be verified, but nothing is asked: not_verified', async () => {
    const send = jest.fn().mockResolvedValue({ status: 'Active' });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: await routeAnswer() });
    expect(send).not.toHaveBeenCalled();
    expect(report.optional).toEqual([NOT_VERIFIED]);
  });

  it('a home region with no Compute Optimizer endpoint: still no call, and not_verified (the gate comes first)', async () => {
    const send = jest.fn();
    const report = await runPermissionCheck({ credentials: creds, region: 'ca-west-1', context: 'test', clients: clients(send), rightsizingEnabled: await routeAnswer() });
    expect(send).not.toHaveBeenCalled();
    expect(report.optional).toEqual([NOT_VERIFIED]);
  });

  it('probeClientsFor (the production path): the six v1 clients, no Compute Optimizer client constructed', async () => {
    const built = probeClientsFor(creds, 'us-east-1', (await routeAnswer())());
    expect(mockCoClientBuilt).not.toHaveBeenCalled();
    expect(Object.keys(built).sort()).toEqual(['cloudWatch', 'costExplorer', 'ec2', 'lambda', 'resourceExplorer', 's3']);
    expect(built).not.toHaveProperty('computeOptimizer');
  });

  it('runPermissionCheck on credentials alone (as Connect and Check again call it): no Compute Optimizer client, command or call', async () => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', rightsizingEnabled: await routeAnswer() });
    expect(mockCoClientBuilt).not.toHaveBeenCalled();
    expect(mockCoCommandBuilt).not.toHaveBeenCalled();
    expect(report.checks).toHaveLength(6);
    expect(report.optional).toEqual([NOT_VERIFIED]);
  });

  it('no credentials: no call at all, and the capability is not_verified', async () => {
    const report = await runPermissionCheck({ credentials: null, region: 'us-east-1', context: 'test', rightsizingEnabled: await routeAnswer() });
    expect(report.optional).toEqual([NOT_VERIFIED]);
    expect(mockCoClientBuilt).not.toHaveBeenCalled();
  });
});

describe('gate on (test override, as C4b-on will make it): the optional capability, decided from the compare (PR-2)', () => {
  const ENTRY = { capability: 'ec2_rightsizing', action: 'compute-optimizer:GetEnrollmentStatus' };

  it('a known v1 role: update_required with NO call (D3); the six checks are all verified and unchanged', async () => {
    const send = jest.fn().mockRejectedValue(awsError('AccessDeniedException', 400));
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on, ...role(V1) });
    expect(report.checks).toEqual(allVerified);
    expect(report.checks).toHaveLength(6);
    expect(report.optional).toEqual([{ ...ENTRY, status: 'update_required', readiness: 'update_required', enrollment: 'not_checked' }]);
    expect(send).not.toHaveBeenCalled();
    expect(mockCoCommandBuilt).not.toHaveBeenCalled();
    expect(rightsizingProbeOutcome(report)).toMatchObject({ decision: 'update_required', outcome: { call: 'none' } });
  });

  it.each([
    ['an unreadable compare', UNREADABLE, 'unknown_role'],
    ['no compare at all (#416-era: no DenyExtras verdict)', compare({ denyExtras: undefined }), 'unknown_role'],
    ['an unreadable inline policy', compare({ computeOptimizerRead: 'unreadable' }), 'unknown_role'],
    ['v2 without SecurityAudit', compare({ securityAudit: 'missing' }), 'not_capable'],
    ['v2 without ViewOnlyAccess', compare({ viewOnlyAccess: 'missing' }), 'not_capable'],
    ['v1 without ViewOnlyAccess', compare({ computeOptimizerRead: 'missing', denyExtras: 'missing', viewOnlyAccess: 'missing' }), 'not_capable'],
    ['ReadOnlyAccess without the v2 inline policies', compare({ computeOptimizerRead: 'missing', denyExtras: 'missing', readOnlyAccess: true }), 'not_capable'],
    ['a v2 policy that differs', compare({ computeOptimizerRead: 'differs' }), 'not_capable'],
  ])('%s: no call, not_verified (%s), never update_required', async (_label, c, readiness) => {
    const send = jest.fn().mockResolvedValue({ status: 'Active' });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on, ...role(c) });
    expect(send).not.toHaveBeenCalled();
    expect(report.optional).toEqual([{ ...ENTRY, status: 'not_verified', readiness, enrollment: 'not_checked' }]);
  });

  it('no compare given: unknown, no call', async () => {
    const send = jest.fn().mockResolvedValue({ status: 'Active' });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on });
    expect(send).not.toHaveBeenCalled();
    expect(report.optional[0]).toMatchObject({ status: 'not_verified', readiness: 'unknown_role' });
  });

  it.each([
    [{ status: 'Active', lastUpdatedTimestamp: new Date(Date.now() - 48 * 3600_000) }, 'active', 'available'],
    [{ status: 'Active', lastUpdatedTimestamp: new Date(Date.now() - 3600_000) }, 'active_not_ready', 'active_not_ready'],
    [{ status: 'Inactive' }, 'inactive', 'not_enrolled'],
    [{ status: 'Pending' }, 'pending', 'enrollment_pending'],
    [{ status: 'Failed', statusReason: 'free text from AWS' }, 'failed', 'enrollment_failed'],
    [{ status: 'NewValue' }, 'unrecognized', 'couldnt_check'],
  ])('a v2-ready role: verified, with the enrollment value (%j -> %s)', async (answer, enrollment, readiness) => {
    const send = jest.fn().mockResolvedValue(answer);
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on, ...role(V2) });
    expect(report.checks).toEqual(allVerified);
    expect(report.optional).toEqual([{ ...ENTRY, status: 'verified', readiness, enrollment }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetEnrollmentStatusCommand);
    expect(JSON.stringify(report)).not.toContain('free text');
  });

  it.each(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation'])('D7: %s on a v2-ready role is "Couldn\'t check" (not_verified), never update_required', async (name) => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(jest.fn().mockRejectedValue(awsError(name, 400))), rightsizingEnabled: on, ...role(V2) });
    expect(report.optional).toEqual([{ ...ENTRY, status: 'not_verified', readiness: 'couldnt_check', enrollment: 'couldnt_check' }]);
    expect(rightsizingProbeOutcome(report)!.outcome).toEqual({ call: 'access_denied', enrollment: 'couldnt_check', readiness: 'couldnt_check', failure: 'access_denied' });
  });

  it.each([
    ['ThrottlingException', 400, 'couldnt_check'],
    ['InternalServerException', 500, 'couldnt_check'],
    ['Forbidden', 403, 'couldnt_check'],
    ['OptInRequiredException', 400, 'not_enrolled'],
  ])('%s is not_verified, never update_required', async (name, status, readiness) => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(jest.fn().mockRejectedValue(awsError(name, status))), rightsizingEnabled: on, ...role(V2) });
    expect(report.optional[0]).toMatchObject({ status: 'not_verified', readiness });
    expect(report.checks).toEqual(allVerified);
  });

  it('a home region with no Compute Optimizer endpoint: no call, not_available_in_region, whatever the role', async () => {
    for (const c of [V2, V1, UNREADABLE]) {
      const send = jest.fn();
      const report = await runPermissionCheck({ credentials: creds, region: 'ca-west-1', context: 'test', clients: clients(send), rightsizingEnabled: on, ...role(c) });
      expect(send).not.toHaveBeenCalled();
      expect(report.optional[0]).toMatchObject({ status: 'not_available_in_region', readiness: 'not_available_in_region' });
      expect(rightsizingProbeOutcome(report)).toBeNull();
    }
  });

  it('no Compute Optimizer client: not_verified, and the six checks are unaffected', async () => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(), rightsizingEnabled: on, ...role(V2) });
    expect(report.checks).toEqual(allVerified);
    expect(report.optional[0].status).toBe('not_verified');
  });

  it('a call that never answers is cancelled and not_verified', async () => {
    jest.useFakeTimers();
    try {
      const send = jest.fn(() => new Promise(() => {}));
      const pending = runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), timeoutMs: 1_000, rightsizingEnabled: on, ...role(V2) });
      await jest.advanceTimersByTimeAsync(1_001);
      expect((await pending).optional[0]).toMatchObject({ status: 'not_verified', readiness: 'couldnt_check' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('the report carries no AWS text, ARN or account ID', async () => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(jest.fn().mockRejectedValue(awsError('AccessDeniedException'))), rightsizingEnabled: on, ...role(V2) });
    expect(JSON.stringify(report)).not.toMatch(/not authorized|arn:|\d{12}/);
  });

  describe('D5 holds: Check again bypasses DevControl\'s holds but respects AWS throttling; Connect has none', () => {
    const at = new Date(Date.now() - 60_000);
    const held = (outcome: Parameters<typeof storedReadiness>[0]['outcome']): StoredComputeOptimizerReadiness =>
      storedReadiness({ outcome, decision: 'call', roleKey: 'contract:2;sa:1;voa:1;roa:0', at, trigger: 'scan' });
    const NOT_ENROLLED = held({ call: 'succeeded', enrollment: 'inactive', readiness: 'not_enrolled', failure: null });
    const DENIED = held({ call: 'access_denied', enrollment: 'couldnt_check', readiness: 'couldnt_check', failure: 'access_denied' });
    const FAILED = held({ call: 'failed', enrollment: 'couldnt_check', readiness: 'couldnt_check', failure: 'timeout' });
    const THROTTLED = held({ call: 'failed', enrollment: 'couldnt_check', readiness: 'couldnt_check', failure: 'rate_limited' });

    it.each([['not enrolled', NOT_ENROLLED], ['AccessDenied', DENIED], ['a transient failure', FAILED]])('Check again bypasses the %s hold: one call', async (_label, stored) => {
      expect(stored.hold).not.toBeNull();
      const send = jest.fn().mockResolvedValue({ status: 'Active' });
      const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on, ...role(V2, { caller: 'check_again', stored }) });
      expect(send).toHaveBeenCalledTimes(1);
      expect(report.optional[0].status).toBe('verified');
    });

    it('Check again respects a hold left by AWS throttling: no call, couldn\'t check, nothing to store', async () => {
      const send = jest.fn().mockResolvedValue({ status: 'Active' });
      const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on, ...role(V2, { caller: 'check_again', stored: THROTTLED }) });
      expect(send).not.toHaveBeenCalled();
      expect(report.optional[0]).toMatchObject({ status: 'not_verified', readiness: 'couldnt_check' });
      expect(rightsizingProbeOutcome(report)).toBeNull();
    });

    it('a throttling hold that has ended does not stop Check again', async () => {
      const ended = storedReadiness({ outcome: { call: 'failed', enrollment: 'couldnt_check', readiness: 'couldnt_check', failure: 'rate_limited' }, decision: 'call', roleKey: 'k', at: new Date(Date.now() - 31 * 60_000), trigger: 'scan' });
      const send = jest.fn().mockResolvedValue({ status: 'Active' });
      await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on, ...role(V2, { caller: 'check_again', stored: ended }) });
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('Connect ignores any stored hold (a new connection)', async () => {
      const send = jest.fn().mockResolvedValue({ status: 'Active' });
      await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on, ...role(V2, { caller: 'connect', stored: THROTTLED }) });
      expect(send).toHaveBeenCalledTimes(1);
    });
  });

  it('probeClientsFor with the gate on builds the Compute Optimizer client in the home region (constructed, never sent here)', () => {
    const built = probeClientsFor(creds, 'eu-west-1', true);
    expect(mockCoClientBuilt).toHaveBeenCalledTimes(1);
    expect(mockCoClientBuilt).toHaveBeenCalledWith({ region: 'eu-west-1', credentials: creds, maxAttempts: 1 });
    expect(built).toHaveProperty('computeOptimizer');
  });
});

describe('one gate: the scan detector and the permission check follow the same source of truth', () => {
  const scanGate = () => (costOptimizationService as unknown as { rightsizingEnabled: () => boolean }).rightsizingEnabled();
  async function probeCalls(): Promise<number> {
    const send = jest.fn().mockResolvedValue({ status: 'Active' });
    await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: await routeAnswer(), ...role(V2) });
    return send.mock.calls.length;
  }

  it('the shared helper switched on: both the scan and the permission check are on', async () => {
    jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(true);
    expect(scanGate()).toBe(true);
    expect(await probeCalls()).toBe(1);
  });

  it('the shared helper switched off: both are off', async () => {
    jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(false);
    expect(scanGate()).toBe(false);
    expect(await probeCalls()).toBe(0);
  });

  it('it is the catalog status: the rule as implemented turns both on; as planned, both off', async () => {
    expect(scanGate()).toBe(false);
    expect(await probeCalls()).toBe(0);
    const real = optimizationRules.getOptimizationRules();
    jest.spyOn(optimizationRules, 'getOptimizationRules').mockReturnValue(
      real.map((rule) => (rule.id === 'ec2_rightsizing' ? { ...rule, status: 'implemented' as const } : rule)),
    );
    expect(rightsizingRule.isEc2RightsizingEnabled()).toBe(true);
    expect(scanGate()).toBe(true);
    expect(await probeCalls()).toBe(1);
  });

  it('the Compute Optimizer probe is never one of the six checks', () => {
    expect(ACTIONS).not.toContain('compute-optimizer:GetEnrollmentStatus');
    expect(ACTIONS).toHaveLength(6);
  });
});
