/**
 * Compute Optimizer PR-2: the gate-off proof (Client ruling + D6). While the catalog rule
 * ec2_rightsizing is 'planned' (production today), DevControl constructs NO Compute Optimizer
 * client and sends NO Compute Optimizer command, and no environment variable, config or flag
 * can turn the gate on.
 *
 * Static: which files may import the SDK, construct a client or a command; every client
 * construction is behind the gate; the gate reads only the catalog; no production caller
 * passes a gate override. Runtime: with the Compute Optimizer SDK module replaced by recorders,
 * the scan's factory (buildClients), probeClientsFor and runPermissionCheck (with and without
 * a role to decide for) construct nothing and send nothing. The scan pipeline's own gate-off
 * run is in c4b-ec2-rightsizing-pipeline.test.ts ("by default").
 */
import { readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { join } from 'path';

const mockClientBuilt = jest.fn();
const mockCommandBuilt = jest.fn();
const mockSend = jest.fn();
jest.mock('@aws-sdk/client-compute-optimizer', () => {
  class ComputeOptimizerClient {
    constructor(config: unknown) { mockClientBuilt(config); }
    send(...args: unknown[]) { return mockSend(...args); }
    destroy() {}
  }
  const command = (name: string) => class {
    constructor(public input: unknown) { mockCommandBuilt(name); }
  };
  return {
    ComputeOptimizerClient,
    GetEnrollmentStatusCommand: command('GetEnrollmentStatusCommand'),
    GetEC2InstanceRecommendationsCommand: command('GetEC2InstanceRecommendationsCommand'),
    GetIdleRecommendationsCommand: command('GetIdleRecommendationsCommand'),
  };
});

import { AWSClientFactory, isComputeOptimizerEligible, type TemporaryCredentials } from '../aws-client-factory.service';
import * as subscriptionMiddleware from '../../middleware/subscription.middleware';
import { probeClientsFor, runPermissionCheck, type OptionalProbeClients, type ProbeClients } from '../connect-permission-check';
import { isEc2RightsizingEnabled } from '../../config/ec2-rightsizing-rule';
import { getOptimizationRules } from '../../config/optimization-rules';
import type { PolicyCompareResult } from '../connect-policy-compare';

const BACKEND = join(__dirname, '..', '..', '..');
const REPO = join(BACKEND, '..');
const code = (file: string) => readFileSync(join(BACKEND, 'src', file), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
/** Tracked production source files (tests excluded) whose text matches `pattern`. */
function filesMatching(pattern: string): string[] {
  try {
    const out = execFileSync('git', ['grep', '-l', '-E', pattern, '--', 'backend/src', 'lib', 'app', 'components', ':!*__tests__*', ':!*.test.*'], { cwd: REPO, encoding: 'utf8' });
    return out.split('\n').filter(Boolean).sort();
  } catch (error: unknown) {
    // git grep exits 1 for "no match" (anything else is a real failure).
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

const creds = { accessKeyId: 'AKIAEXAMPLEPLACEHOLDER', secretAccessKey: 'placeholder-secret', sessionToken: 'placeholder-token' } as unknown as TemporaryCredentials;
const V2 = {
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches',
} as PolicyCompareResult;

/** The six probe clients as fakes (no AWS), plus a recorded Compute Optimizer client when given. */
function fakeClients(computeOptimizer?: { send: jest.Mock }): ProbeClients & OptionalProbeClients {
  const ok = () => ({ send: jest.fn().mockResolvedValue({}) });
  return {
    ec2: { send: jest.fn().mockResolvedValue({ Regions: [{ RegionName: 'us-east-1', OptInStatus: 'opt-in-not-required', Endpoint: 'ec2.us-east-1.amazonaws.com' }] }) },
    s3: ok(), lambda: ok() as unknown as ProbeClients['lambda'], cloudWatch: ok(), costExplorer: ok(),
    resourceExplorer: {
      send: jest.fn(async (command: any) => {
        const name = command.constructor.name;
        if (name === 'GetIndexCommand') return { State: 'ACTIVE', Type: 'LOCAL' };
        if (name === 'GetDefaultViewCommand') return { ViewArn: 'placeholder-view' };
        return { Resources: [] };
      }),
    },
    ...(computeOptimizer ? { computeOptimizer } : {}),
  } as ProbeClients & OptionalProbeClients;
}

beforeEach(() => {
  mockClientBuilt.mockClear();
  mockCommandBuilt.mockClear();
  mockSend.mockClear();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('static: where Compute Optimizer can be reached', () => {
  it('the gate is off: the catalog rule is literally planned', () => {
    expect(getOptimizationRules().find((r) => r.id === 'ec2_rightsizing')!.status).toBe('planned');
    expect(isEc2RightsizingEnabled()).toBe(false);
    expect(code('config/optimization-rules.ts')).toMatch(/id: 'ec2_rightsizing',[\s\S]{0,400}?status: 'planned'/);
  });

  it('D6: the gate reads only the catalog; no environment variable, config or flag in either file', () => {
    for (const file of ['config/ec2-rightsizing-rule.ts', 'config/optimization-rules.ts']) {
      expect(code(file)).not.toMatch(/process\.env|getenv|featureFlag|feature_flag|platform_feature_switches|readFileSync/i);
    }
    const gate = code('config/ec2-rightsizing-rule.ts');
    const body = gate.slice(gate.indexOf('export function isEc2RightsizingEnabled'));
    expect(body.slice(0, body.indexOf('\n}') + 2)).toMatch(
      /^export function isEc2RightsizingEnabled\(\): boolean \{\s*return getOptimizationRules\(\)\.some\(\(rule\) => rule\.id === EC2_RIGHTSIZING_RULE\.id && rule\.status === 'implemented'\);\s*\}$/);
  });

  it('only three production files import the Compute Optimizer SDK (none in the frontend)', () => {
    expect(filesMatching('client-compute-optimizer')).toEqual([
      'backend/src/services/aws-client-factory.service.ts',
      'backend/src/services/compute-optimizer-ec2-source.ts',
      'backend/src/services/connect-permission-check.ts',
    ]);
  });

  it('clients are constructed in two places, each behind the gate on the same line', () => {
    expect(filesMatching('new ComputeOptimizerClient\\(')).toEqual([
      'backend/src/services/aws-client-factory.service.ts',
      'backend/src/services/connect-permission-check.ts',
    ]);
    const factory = code('services/aws-client-factory.service.ts').split('\n').filter((l) => l.includes('new ComputeOptimizerClient('));
    // C4b-on ON-1: and only when the caller asks for it (an entitled organization's scan).
    expect(factory).toEqual([expect.stringMatching(/^\s*\.\.\.\(isEc2RightsizingEnabled\(\) && options\?\.computeOptimizer === true \? \{ computeOptimizer: new ComputeOptimizerClient\(config\) \} : \{\}\),$/)]);
    const probe = code('services/connect-permission-check.ts').split('\n').filter((l) => l.includes('new ComputeOptimizerClient('));
    expect(probe).toEqual([expect.stringMatching(/^\s*\.\.\.\(rightsizingOn \? \{ computeOptimizer: new ComputeOptimizerClient\(config\) \} : \{\}\),$/)]);
    // ON-1 fix round 2: the probe's answer is required, with no default.
    expect(code('services/connect-permission-check.ts')).toMatch(/^\s*rightsizingOn: boolean,$/m);
    expect(code('services/connect-permission-check.ts')).not.toMatch(/rightsizingOn: boolean =/);
  });

  it('commands are constructed only by the source and the probe', () => {
    expect(filesMatching('new (GetEnrollmentStatusCommand|GetEC2InstanceRecommendationsCommand|Get[A-Za-z0-9]*RecommendationsCommand)\\(')).toEqual([
      'backend/src/services/compute-optimizer-ec2-source.ts',
      'backend/src/services/connect-permission-check.ts',
    ]);
  });

  it('C4b-on ON-4: GetIdleRecommendations is reachable only through the gated scan read', () => {
    // One construction, in the source's read(), and no other production file names the command.
    expect(filesMatching('GetIdleRecommendationsCommand')).toEqual(['backend/src/services/compute-optimizer-ec2-source.ts']);
    const source = code('services/compute-optimizer-ec2-source.ts');
    expect(source.match(/new GetIdleRecommendationsCommand\(/g)).toHaveLength(1);
    expect(source.indexOf('new GetIdleRecommendationsCommand(')).toBeGreaterThan(source.indexOf('async read('));
    // The source is built only by the scan's seam, which is used once, inside the gated read.
    expect(filesMatching('new ComputeOptimizerEc2Source\\(')).toEqual(['backend/src/services/cost-optimization.service.ts']);
    expect(filesMatching('readRightsizingForScan\\(')).toEqual(['backend/src/services/compute-optimizer-scan-read.ts', 'backend/src/services/cost-optimization.service.ts']);
    const service = code('services/cost-optimization.service.ts');
    expect(service.match(/new ComputeOptimizerEc2Source\(/g)).toHaveLength(1);
    expect(service.match(/this\.rightsizingSourceFor\(/g)).toHaveLength(1);
    expect(service.match(/readRightsizingForScan\(/g)).toHaveLength(1);
    // The gate comes first: rightsizingOn starts with it, and the read is only in rightsizingOn's true branch.
    expect(service.match(/const rightsizingOn = [^\n]*/g)).toEqual(['const rightsizingOn = this.rightsizingEnabled()']);
    expect(service).toMatch(/const rightsizingOn = this\.rightsizingEnabled\(\)\s*&& \(/);
    const gated = /const rightsizingReadPromise: [^=]*= rightsizingOn\s*\? (idleEC2Promise\.then\([\s\S]*?: null\))\s*: Promise\.resolve\(null\);/.exec(service);
    expect(gated).not.toBeNull();
    expect(gated![1]).toContain('readRightsizingForScan({');
    expect(gated![1]).toContain('source: this.rightsizingSourceFor(clients)');
  });

  it('no production caller overrides the gate (rightsizingEnabled / rightsizingOn are test seams only)', () => {
    // C4b-on ON-1: the routes (Connect, Check again) pass rightsizingEnabled ONLY as their
    // isComputeOptimizerEligible answer (the gate AND the plan), never anything that could turn the
    // gate on; probeClientsFor is never given a third argument.
    const routes = code('routes/aws.routes.ts');
    expect(routes.match(/rightsizingEnabled[^\n]*/g)).toEqual(['rightsizingEnabled: () => rightsizingEligible,', 'rightsizingEnabled: () => rightsizingEligible,']);
    expect(routes.match(/rightsizingEligible = [^\n]*/g)).toEqual(['rightsizingEligible = await isComputeOptimizerEligible(orgId)', 'rightsizingEligible = await isComputeOptimizerEligible(orgId)']);
    expect(routes.match(/rightsizingEligible\b/g)).toHaveLength(4);
    expect(routes).not.toMatch(/rightsizingOn/);
    // Every other `rightsizingEnabled:` in production source is one of the two declarations (none passes a value).
    const lines = execFileSync('git', ['grep', '-h', '-E', 'rightsizingEnabled\\??\\s*:', '--', 'backend/src', ':!*__tests__*', ':!*.test.*'], { cwd: REPO, encoding: 'utf8' })
      .split('\n').filter(Boolean).map((l) => l.trim()).sort();
    expect(lines).toEqual([
      'private rightsizingEnabled: () => boolean = () => isEc2RightsizingEnabled();',
      'rightsizingEnabled: () => boolean;',
      'rightsizingEnabled: () => rightsizingEligible,',
      'rightsizingEnabled: () => rightsizingEligible,',
    ]);
    expect(filesMatching('probeClientsFor\\([^)]*,[^)]*,')).toEqual(['backend/src/services/connect-permission-check.ts']);
    // The scan's seam is a private field set only by its own initializer.
    expect(filesMatching('\\.rightsizingEnabled\\s*=')).toEqual([]);
  });

  it('the compiler refuses a runPermissionCheck call without the eligibility answer (ON-1 review L-2)', () => {
    // Type-checked, never called. If the field or the argument becomes optional again, the marker
    // above that call is unused and type-checking this file fails (TS2578).
    const refused = {
      // @ts-expect-error rightsizingEnabled is required: no default stands in for the caller's eligibility answer
      withoutTheField: () => runPermissionCheck({ credentials: null, region: 'us-east-1', context: 'test' }),
      // @ts-expect-error the argument itself is required
      withoutTheArgument: () => runPermissionCheck(),
      // @ts-expect-error probeClientsFor's eligibility answer is required too: no default stands in for it (fix round 2)
      probeWithoutTheAnswer: () => probeClientsFor(creds, 'us-east-1'),
    };
    expect(Object.keys(refused)).toEqual(['withoutTheField', 'withoutTheArgument', 'probeWithoutTheAnswer']);
  });
});

describe('runtime: nothing constructed, nothing sent while the gate is off', () => {
  /**
   * No network: the factory and probeClientsFor build real SDK clients here (only Compute Optimizer is a
   * recorder). Every other client's send is replaced by a refusal, and each test asserts none was called.
   */
  const refusedSends: jest.SpyInstance[] = [];
  function sealed<T extends object>(clients: T): T {
    for (const [name, client] of Object.entries(clients)) {
      if (name === 'computeOptimizer' || typeof (client as { send?: unknown } | null)?.send !== 'function') continue;
      refusedSends.push(jest.spyOn(client as { send: () => Promise<unknown> }, 'send').mockRejectedValue(new Error(`${name}: no AWS call in this test`)) as jest.SpyInstance);
    }
    return clients;
  }
  afterEach(() => {
    for (const send of refusedSends.splice(0)) expect(send).not.toHaveBeenCalled();
  });

  it('the scan\'s factory (buildClients): no Compute Optimizer client', () => {
    const clients = sealed(AWSClientFactory.buildClients('us-east-1', creds, '123456789012'));
    expect(clients.computeOptimizer).toBeUndefined();
    expect(mockClientBuilt).not.toHaveBeenCalled();
  });

  it('probeClientsFor, given the routes\' own answer (a plan that includes rightsizing): no Compute Optimizer client', async () => {
    jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement').mockResolvedValue(true);
    const eligible = await isComputeOptimizerEligible('org-gate-off');
    expect(eligible).toBe(false);
    const built = sealed(probeClientsFor(creds, 'us-east-1', eligible));
    expect(refusedSends).toHaveLength(6);
    expect(built).not.toHaveProperty('computeOptimizer');
    expect(mockClientBuilt).not.toHaveBeenCalled();
  });

  it('runPermissionCheck, as Connect and Check again call it (a v2-ready role to decide for): no client, no command, no send', async () => {
    // The routes' own answer (isComputeOptimizerEligible), for a plan that includes rightsizing, and
    // a Compute Optimizer client is even present: the gate alone keeps it unused.
    jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement').mockResolvedValue(true);
    const eligible = await isComputeOptimizerEligible('org-gate-off');
    const report = await runPermissionCheck({
      credentials: creds, region: 'us-east-1', context: 'test', clients: fakeClients({ send: mockSend }), rightsizingEnabled: () => eligible,
      rightsizing: { compare: Promise.resolve(V2), caller: 'check_again' },
    });
    expect(report.optional).toEqual([{ capability: 'ec2_rightsizing', action: 'compute-optimizer:GetEnrollmentStatus', status: 'not_verified' }]);
    expect(mockClientBuilt).not.toHaveBeenCalled();
    expect(mockCommandBuilt).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('control: the recorders do record (the gate on through the test seam builds and sends)', async () => {
    const built = sealed(probeClientsFor(creds, 'us-east-1', true));
    expect(mockClientBuilt).toHaveBeenCalledTimes(1);
    mockSend.mockResolvedValue({ status: 'Active' });
    // Only the (recorded) Compute Optimizer client is the built one; the six checks are fakes: no AWS.
    await runPermissionCheck({
      credentials: creds, region: 'us-east-1', context: 'test', clients: fakeClients(built.computeOptimizer as never), rightsizingEnabled: () => true,
      rightsizing: { compare: Promise.resolve(V2), caller: 'connect' },
    });
    expect(mockCommandBuilt).toHaveBeenCalledWith('GetEnrollmentStatusCommand');
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});
