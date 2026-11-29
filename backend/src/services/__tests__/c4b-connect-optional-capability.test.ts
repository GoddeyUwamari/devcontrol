/**
 * C4b (J-8): compute-optimizer:GetEnrollmentStatus in the post-connect permission check, as an
 * optional role contract v2 capability. A v1 role is refused it; that is the EC2 rightsizing
 * capability's "update_required" only. The six `checks` (what the Connect page counts and
 * warns about, and what is saved) are exactly what they were, and the connection is never
 * failed by it. Fixtures only: every client is a plain object with a mocked send().
 */
import { GetEnrollmentStatusCommand } from '@aws-sdk/client-compute-optimizer';
import { PERMISSION_CHECKS, runPermissionCheck, type OptionalProbeClients, type ProbeClients } from '../connect-permission-check';

const ACTIONS = PERMISSION_CHECKS.map((c) => c.action);
const creds = { accessKeyId: 'ASIAEXAMPLE', secretAccessKey: 'secret-example', sessionToken: 'token-example' };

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

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

describe('the optional EC2 rightsizing capability', () => {
  it('a v1 role (AccessDeniedException): update_required for rightsizing only; the six checks are all verified and unchanged', async () => {
    const send = jest.fn().mockRejectedValue(awsError('AccessDeniedException', 400));
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send) });
    expect(report.checks).toEqual(allVerified);
    expect(report.checks).toHaveLength(6);
    expect(report.optional).toEqual([{ capability: 'ec2_rightsizing', action: 'compute-optimizer:GetEnrollmentStatus', status: 'update_required' }]);
    expect(send.mock.calls[0][0]).toBeInstanceOf(GetEnrollmentStatusCommand);
  });

  it('a v2 role: verified', async () => {
    const send = jest.fn().mockResolvedValue({ status: 'Inactive' });
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send) });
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
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(jest.fn().mockRejectedValue(awsError(name, status))) });
    expect(report.optional[0].status).toBe('not_verified');
    expect(report.checks).toEqual(allVerified);
  });

  it('a home region with no Compute Optimizer endpoint: no call, not_available_in_region', async () => {
    const send = jest.fn();
    const report = await runPermissionCheck({ credentials: creds, region: 'ca-west-1', context: 'test', clients: clients(send) });
    expect(send).not.toHaveBeenCalled();
    expect(report.optional[0].status).toBe('not_available_in_region');
  });

  it('no Compute Optimizer client: not_verified, and the six checks are unaffected', async () => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients() });
    expect(report.checks).toEqual(allVerified);
    expect(report.optional[0].status).toBe('not_verified');
  });

  it('no credentials: no call at all, and the capability is not_verified', async () => {
    const report = await runPermissionCheck({ credentials: null, region: 'us-east-1', context: 'test' });
    expect(report.optional).toEqual([{ capability: 'ec2_rightsizing', action: 'compute-optimizer:GetEnrollmentStatus', status: 'not_verified' }]);
  });

  it('a call that never answers is cancelled and not_verified', async () => {
    jest.useFakeTimers();
    try {
      const send = jest.fn(() => new Promise(() => {}));
      const pending = runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(send), timeoutMs: 1_000 });
      await jest.advanceTimersByTimeAsync(1_001);
      expect((await pending).optional[0].status).toBe('not_verified');
    } finally {
      jest.useRealTimers();
    }
  });

  it('the report carries no AWS text, ARN or account ID', async () => {
    const report = await runPermissionCheck({ credentials: creds, region: 'us-east-1', context: 'test', clients: clients(jest.fn().mockRejectedValue(awsError('AccessDeniedException'))) });
    expect(JSON.stringify(report)).not.toMatch(/not authorized|arn:|\d{12}/);
  });

  it('the Compute Optimizer probe is never one of the six checks', () => {
    expect(ACTIONS).not.toContain('compute-optimizer:GetEnrollmentStatus');
    expect(ACTIONS).toHaveLength(6);
  });
});
