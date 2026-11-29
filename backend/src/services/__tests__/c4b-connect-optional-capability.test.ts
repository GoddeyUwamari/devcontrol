/**
 * C4b (J-8, review B-1): compute-optimizer:GetEnrollmentStatus in the post-connect permission
 * check, as an optional role contract v2 capability, behind the one EC2 rightsizing gate
 * (isEc2RightsizingEnabled, config/ec2-rightsizing-rule.ts) that the scan's detector uses too.
 *
 *   - gate off (the default: the catalog rule is planned): no Compute Optimizer client is
 *     built, none passed in is used, no Compute Optimizer command is constructed or sent, and
 *     the capability is not_verified. A v1 role therefore writes no AccessDenied into the
 *     customer's CloudTrail.
 *   - gate on (test override only, as the v2 publication PR will make it): a v1 role is refused
 *     the call, which is the EC2 rightsizing capability's "update_required" only.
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
import { PERMISSION_CHECKS, probeClientsFor, runPermissionCheck, type OptionalProbeClients, type ProbeClients } from '../connect-permission-check';
import * as rightsizingRule from '../../config/ec2-rightsizing-rule';
import * as optimizationRules from '../../config/optimization-rules';
import costOptimizationService from '../cost-optimization.service';

const ACTIONS = PERMISSION_CHECKS.map((c) => c.action);
const creds = { accessKeyId: 'ASIAEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'token-example' };
const on = () => true;
const NOT_VERIFIED = { capability: 'ec2_rightsizing', action: 'compute-optimizer:GetEnrollmentStatus', status: 'not_verified' };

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

describe('gate off (the default while ec2_rightsizing is planned): no Compute Optimizer client and no call', () => {
  it('the shared gate is off: the catalog rule is planned', () => {
    expect(optimizationRules.getOptimizationRules().find((r) => r.id === 'ec2_rightsizing')!.status).toBe('planned');
    expect(rightsizingRule.isEc2RightsizingEnabled()).toBe(false);
  });

  it('a v1 role: no client used, no command built, no call; not_verified; the six checks all verified and unchanged', async () => {
    const send = jest.fn().mockRejectedValue(awsError('AccessDeniedException', 400));
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send) });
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
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send) });
    expect(send).not.toHaveBeenCalled();
    expect(report.optional).toEqual([NOT_VERIFIED]);
  });

  it('a home region with no Compute Optimizer endpoint: still no call, and not_verified (the gate comes first)', async () => {
    const send = jest.fn();
    const report = await runPermissionCheck({ credentials: creds, region: 'ca-west-1', context: 'test', clients: clients(send) });
    expect(send).not.toHaveBeenCalled();
    expect(report.optional).toEqual([NOT_VERIFIED]);
  });

  it('probeClientsFor (the production path): the six v1 clients, no Compute Optimizer client constructed', () => {
    const built = probeClientsFor(creds, 'us-east-1');
    expect(mockCoClientBuilt).not.toHaveBeenCalled();
    expect(Object.keys(built).sort()).toEqual(['cloudWatch', 'costExplorer', 'ec2', 'lambda', 'resourceExplorer', 's3']);
    expect(built).not.toHaveProperty('computeOptimizer');
  });

  it('runPermissionCheck on credentials alone (as Connect and Check again call it): no Compute Optimizer client, command or call', async () => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test' });
    expect(mockCoClientBuilt).not.toHaveBeenCalled();
    expect(mockCoCommandBuilt).not.toHaveBeenCalled();
    expect(report.checks).toHaveLength(6);
    expect(report.optional).toEqual([NOT_VERIFIED]);
  });

  it('no credentials: no call at all, and the capability is not_verified', async () => {
    const report = await runPermissionCheck({ credentials: null, region: 'us-east-1', context: 'test' });
    expect(report.optional).toEqual([NOT_VERIFIED]);
    expect(mockCoClientBuilt).not.toHaveBeenCalled();
  });
});

describe('gate on (test override, as the v2 publication PR will make it): the optional capability as built', () => {
  it('a v1 role (AccessDeniedException): update_required for rightsizing only; the six checks are all verified and unchanged', async () => {
    const send = jest.fn().mockRejectedValue(awsError('AccessDeniedException', 400));
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on });
    expect(report.checks).toEqual(allVerified);
    expect(report.checks).toHaveLength(6);
    expect(report.optional).toEqual([{ capability: 'ec2_rightsizing', action: 'compute-optimizer:GetEnrollmentStatus', status: 'update_required' }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetEnrollmentStatusCommand);
  });

  it('a v2 role: verified', async () => {
    const send = jest.fn().mockResolvedValue({ status: 'Inactive' });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), rightsizingEnabled: on });
    expect(report.checks).toEqual(allVerified);
    // Enrollment is the customer's choice, reported by the scan: an Inactive answer still proves the permission.
    expect(report.optional[0].status).toBe('verified');
  });

  it.each([
    ['ThrottlingException', 400],
    ['InternalServerException', 500],
    ['Forbidden', 403],
    ['OptInRequiredException', 400],
  ])('%s is not_verified, never update_required', async (name, status) => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(jest.fn().mockRejectedValue(awsError(name, status))), rightsizingEnabled: on });
    expect(report.optional[0].status).toBe('not_verified');
    expect(report.checks).toEqual(allVerified);
  });

  it('a home region with no Compute Optimizer endpoint: no call, not_available_in_region', async () => {
    const send = jest.fn();
    const report = await runPermissionCheck({ credentials: creds, region: 'ca-west-1', context: 'test', clients: clients(send), rightsizingEnabled: on });
    expect(send).not.toHaveBeenCalled();
    expect(report.optional[0].status).toBe('not_available_in_region');
  });

  it('no Compute Optimizer client: not_verified, and the six checks are unaffected', async () => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(), rightsizingEnabled: on });
    expect(report.checks).toEqual(allVerified);
    expect(report.optional[0].status).toBe('not_verified');
  });

  it('a call that never answers is cancelled and not_verified', async () => {
    jest.useFakeTimers();
    try {
      const send = jest.fn(() => new Promise(() => {}));
      const pending = runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), timeoutMs: 1_000, rightsizingEnabled: on });
      await jest.advanceTimersByTimeAsync(1_001);
      expect((await pending).optional[0].status).toBe('not_verified');
    } finally {
      jest.useRealTimers();
    }
  });

  it('the report carries no AWS text, ARN or account ID', async () => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(jest.fn().mockRejectedValue(awsError('AccessDeniedException'))), rightsizingEnabled: on });
    expect(JSON.stringify(report)).not.toMatch(/not authorized|arn:|\d{12}/);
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
    await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send) });
    return send.mock.calls.length;
  }

  it('the shared helper switched on: both the scan and the default permission check are on', async () => {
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
