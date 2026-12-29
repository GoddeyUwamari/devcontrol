/**
 * C4b-on ON-1: the server-side plan gate for EC2 rightsizing (AWS Compute Optimizer).
 *
 * With the EC2 rightsizing gate ON (test spy only, D6), an organization whose plan does not
 * include EC2 rightsizing (PLAN_ENTITLEMENTS.ec2Rightsizing = 'pro': Free, Starter, a held Pro
 * organization, an unknown organization, a plan that can't be read) gets NO Compute Optimizer
 * client (asserted on the real factory, through recorders standing in for the SDK) and NO
 * Compute Optimizer request, no readiness read or write, and no EC2 rightsizing check on its
 * run, on every path: the analyze route's scan (analyzeAllResources without a scan context),
 * the discovery scan (ScanContext + the cost pass), and the client factory every other caller
 * uses. Pro and Enterprise: exactly today's client and calls. Gate OFF: nothing changes and the
 * plan is never read. The Connect / Check again routes are covered in
 * routes/__tests__/aws-connection-checks-routes.test.ts.
 *
 * Organizations are real rows (the plan is resolved by the real organizationHasEntitlement and
 * entitlementOf). AWS: fakes only, no network; placeholder account IDs only.
 */
const mockClientBuilt = jest.fn();
const mockCommandBuilt = jest.fn();
const mockSend = jest.fn();
jest.mock('@aws-sdk/client-compute-optimizer', () => {
  class ComputeOptimizerClient {
    constructor(config: unknown) { mockClientBuilt(config); }
    send(...args: unknown[]) { return mockSend(...args); }
    destroy() {}
  }
  const command = (name: string) => {
    const Command = class {
      constructor(public input: unknown) { mockCommandBuilt(name); }
    };
    Object.defineProperty(Command, 'name', { value: name });
    return Command;
  };
  return {
    ComputeOptimizerClient,
    GetEnrollmentStatusCommand: command('GetEnrollmentStatusCommand'),
    GetEC2InstanceRecommendationsCommand: command('GetEC2InstanceRecommendationsCommand'),
    GetIdleRecommendationsCommand: command('GetIdleRecommendationsCommand'),
  };
});

import { Pool } from 'pg';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import costOptimizationService from '../cost-optimization.service';
import {
  AWSClientFactory, ec2RightsizingPlanIncludes, isComputeOptimizerEligible,
  type AWSClients, type CreateClientsOptions, type TemporaryCredentials,
} from '../aws-client-factory.service';
import * as accountsRepository from '../../repositories/aws-accounts.repository';
import { ScanContext } from '../scan-context';
import * as healthRecorder from '../connection-health-recorder';
import { AWSResourceDiscoveryService } from '../awsResourceDiscovery';
import { CostRecommendationsRepository } from '../../repositories/cost-recommendations.repository';
import { OptimizationRuleConfigService } from '../optimization-rule-config.service';
import { summarizeDetectors } from '../cost-analysis-outcome';
import { probeClientsFor } from '../connect-permission-check';
import * as rightsizingRule from '../../config/ec2-rightsizing-rule';
import * as subscriptionMiddleware from '../../middleware/subscription.middleware';
import { PLAN_ENTITLEMENTS } from '../../config/plan-entitlements';
import { ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING } from '../../config/optimization-rules';
import { fakeAutoScaling, fakeClassicElb, fakeCloudWatch, fakeEc2, fakeElb } from './helpers/low-activity-aws';
import { connectPlaceholderAccount, removePlaceholderAccounts, stubScanSource } from './helpers/scan-source';
import type { PolicyCompareResult } from '../connect-policy-compare';
import type { RightsizingReadinessStore } from '../compute-optimizer-scan-read';
import type { StoredComputeOptimizerReadiness } from '../compute-optimizer-readiness';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});

const ACCOUNT = '123456789012';
const BUSY = 'i-0aaaaaaaaaaaaaaaa';
const QUIET = 'i-0bbbbbbbbbbbbbbbb';
const DAY = 24 * 60 * 60 * 1000;
const UNKNOWN_ORG = '00000000-0000-4000-8000-0000000000c1';
const CREDS = { accessKeyId: 'AKIAEXAMPLEPLACEHOLDER', secretAccessKey: 'placeholder-secret', sessionToken: 'placeholder-token' } as unknown as TemporaryCredentials;
const service = costOptimizationService as any;

const OTHER_DETECTORS = [
  'detectUnusedElasticIPs', 'detectGp2ToGp3Migrations', 'detectLowUsageLambdaFunctions', 'detectDynamoDBCapacityOptimization',
  'detectDynamoDBOnDemandVsProvisionedOptimization', 'detectReservedInstanceOpportunities', 'detectIdleRDSInstances', 'detectOldEBSSnapshots',
  'detectIdleNatGateways', 'detectEksExtendedSupport',
];

const ec2Instance = (id: string) => ({
  InstanceId: id, InstanceType: 'm5.xlarge', LaunchTime: new Date(Date.now() - 60 * DAY), State: { Name: 'running' },
  Placement: { Tenancy: 'default' }, PlatformDetails: 'Linux/UNIX',
});
const overProvisioned = (id: string) => ({
  instanceArn: `arn:aws:ec2:us-east-1:${ACCOUNT}:instance/${id}`, accountId: ACCOUNT, currentInstanceType: 'm5.xlarge', instanceState: 'running',
  finding: 'OVER_PROVISIONED', findingReasonCodes: ['CPUOverprovisioned'], lookBackPeriodInDays: 14,
  recommendationSources: [{ recommendationSourceType: 'Ec2Instance' }],
  recommendationOptions: [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, savingsOpportunity: { estimatedMonthlySavings: { currency: 'USD', value: 70.08 } } }],
});
const V2 = {
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches',
} as PolicyCompareResult;

/** A v2-ready connection's saved compare and readiness, in memory (the database store's stand-in): every method recorded. */
function memoryStore() {
  const saved: StoredComputeOptimizerReadiness[] = [];
  const store: RightsizingReadinessStore = {
    readChecks: jest.fn(async () => ({ policy_result: V2, policy_checked_at: new Date() })),
    scanCompareDue: jest.fn(() => false),
    savePolicy: jest.fn(async () => true),
    readReadiness: jest.fn(async () => saved[saved.length - 1] ?? null),
    saveReadiness: jest.fn(async (_org, _connection, readiness) => { saved.push(readiness); return true; }),
  };
  return store;
}

// ---------------------------------------------------------------------------------------------
// Organizations: real rows, so the real plan resolution (effective tier) decides.
type Plan = 'free' | 'starter' | 'held-pro' | 'pro' | 'enterprise';
const createdOrgIds: string[] = [];
async function insertOrg(plan: Plan, connectAccount = false): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tier = plan === 'held-pro' ? 'pro' : plan;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status, billing_lifecycle_state)
     VALUES ($1, $2, $1, $3, 'active', $4) RETURNING id`,
    [`ON-1 Plan Gate ${suffix}`, `on1-plan-gate-${suffix}`, tier, plan === 'held-pro' ? 'restricted' : 'healthy']
  );
  createdOrgIds.push(rows[0].id);
  if (connectAccount) await connectPlaceholderAccount(pool, rows[0].id);
  return rows[0].id;
}

/** The gate ON, as C4b-on will turn it on (here a test spy only, D6): the factory, the scan and the eligibility check all read it. */
const gateOn = () => jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(true);
/** A plan that cannot be read (a database failure). */
const planUnreadable = () =>
  jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement').mockRejectedValue(Object.assign(new Error('connection terminated unexpectedly'), { code: '57P01' }));

/**
 * The scan's clients: fakes for the low-activity check (no AWS), plus whatever Compute Optimizer
 * client the REAL factory builds for the options the scan passed (the recorder above stands in
 * for the SDK client, so a construction is counted and a send is recorded, never sent).
 */
function scanClients(options?: CreateClientsOptions) {
  const built = AWSClientFactory.buildClients('us-east-1', CREDS, ACCOUNT, options);
  return {
    enabled: true, region: 'us-east-1', accountId: ACCOUNT,
    costExplorer: {}, rds: {}, s3: {}, lambda: {}, ecs: {}, eks: {}, dynamodb: {}, cloudFront: {}, apiGateway: {}, elastiCache: {}, sqs: {}, sns: {}, iam: {}, resourceExplorer: {},
    ec2: fakeEc2([ec2Instance(BUSY), ec2Instance(QUIET)] as any),
    cloudWatch: fakeCloudWatch(new Date(), { [BUSY]: { cpu: () => 55 } }),
    elb: fakeElb({}), elbClassic: fakeClassicElb({}), autoScaling: fakeAutoScaling({ autoScalingMembers: [] }),
    ...(built.computeOptimizer ? { computeOptimizer: built.computeOptimizer } : {}),
  } as unknown as AWSClients;
}

/** Stubs every cost detector but the low-activity one; the EBS and S3 checks each report one fixed finding. */
function stubOtherDetectors() {
  for (const detector of OTHER_DETECTORS) jest.spyOn(service, detector).mockResolvedValue({ success: true, issues: [] });
  jest.spyOn(service, 'detectUnattachedEBSVolumes').mockResolvedValue({ success: true, issues: [{
    resourceId: 'vol-1234567890abcdef0', resourceName: 'data', resourceType: 'EBS', issue: 'Unattached EBS Volume', description: 'x', potentialSavings: 8, severity: 'LOW', awsRegion: 'us-east-1', metadata: {},
  }] });
  jest.spyOn(service, 'detectS3LifecycleOptimization').mockResolvedValue({ success: true, issues: [{
    resourceId: 'placeholder-bucket', resourceName: 'placeholder-bucket', resourceType: 'S3', issue: 'S3 Lifecycle Optimization', description: 'x', potentialSavings: 3, severity: 'LOW', awsRegion: 'us-east-1', metadata: {},
  }] });
  jest.spyOn(service, 'detectUnusedLogGroups').mockResolvedValue({ success: true, issues: [], logGroupRetention: { success: true, issues: [] } });
  jest.spyOn(OptimizationRuleConfigService.prototype, 'resolveEffectiveConfig').mockResolvedValue(
    { ruleId: 'lambda_low_usage', parameterId: 'max_invocations', value: 10, source: 'default' } as any
  );
}

/** Compute Optimizer answers (only ever reached for an entitled organization). */
function answerComputeOptimizer() {
  mockSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    if (command.constructor.name === 'GetEnrollmentStatusCommand') return { status: 'Active' };
    if (command.constructor.name === 'GetEC2InstanceRecommendationsCommand') return { instanceRecommendations: [overProvisioned(BUSY)] };
    if (command.constructor.name === 'GetIdleRecommendationsCommand') return { idleRecommendations: [] };
    throw new Error(`unexpected ${command.constructor.name}`);
  });
}
const sentCommands = () => mockSend.mock.calls.map(([command]) => (command as { constructor: { name: string } }).constructor.name);

const originalStore = service.rightsizingStore;
const originalConnectionFor = service.rightsizingConnectionFor;
let store: ReturnType<typeof memoryStore>;

beforeEach(() => {
  mockClientBuilt.mockClear();
  mockCommandBuilt.mockClear();
  mockSend.mockReset();
  answerComputeOptimizer();
  store = memoryStore();
  service.rightsizingStore = store;
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  service.rightsizingStore = originalStore;
  service.rightsizingConnectionFor = originalConnectionFor;
  jest.restoreAllMocks();
});
afterAll(async () => {
  if (createdOrgIds.length > 0) {
    await removePlaceholderAccounts(pool, createdOrgIds);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  }
  await pool.end();
});

const expectNoRightsizing = () => {
  expect(mockClientBuilt).not.toHaveBeenCalled();
  expect(mockCommandBuilt).not.toHaveBeenCalled();
  expect(mockSend).not.toHaveBeenCalled();
  for (const method of Object.values(store)) expect(method).not.toHaveBeenCalled();
};

// ---------------------------------------------------------------------------------------------
describe('the plan: PLAN_ENTITLEMENTS.ec2Rightsizing = pro, resolved from the organization, failing closed', () => {
  it('the table names Pro (Pro and Enterprise)', () => {
    expect(PLAN_ENTITLEMENTS.ec2Rightsizing).toBe('pro');
  });

  it.each([
    ['free', false], ['starter', false], ['held-pro', false], ['pro', true], ['enterprise', true],
  ] as const)('gate on, a %s organization: eligible = %s', async (plan, eligible) => {
    gateOn();
    const org = await insertOrg(plan);
    expect(await isComputeOptimizerEligible(org)).toBe(eligible);
    expect(await ec2RightsizingPlanIncludes(org)).toBe(eligible);
  });

  it('gate on, an unknown organization (no row): not eligible', async () => {
    gateOn();
    expect(await isComputeOptimizerEligible(UNKNOWN_ORG)).toBe(false);
  });

  it('gate on, a plan that cannot be read: not eligible, never thrown; logged with the organization id and the error name only', async () => {
    gateOn();
    planUnreadable();
    const org = await insertOrg('pro');
    await expect(isComputeOptimizerEligible(org)).resolves.toBe(false);
    const warned = (console.warn as jest.Mock).mock.calls.map((args) => args.join(' ')).join('\n');
    expect(warned).toContain(`plan unreadable for org ${org} (Error)`);
    expect(warned).not.toContain('connection terminated');
  });

  it('gate off: never eligible, and the plan is not read at all', async () => {
    const read = jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement');
    const org = await insertOrg('enterprise');
    expect(await isComputeOptimizerEligible(org)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it('resolved only through organizationHasEntitlement (effective tier), never from a token or the request', () => {
    const factory = readFileSync(join(__dirname, '..', 'aws-client-factory.service.ts'), 'utf8');
    const body = factory.slice(factory.indexOf('export async function ec2RightsizingPlanIncludes'), factory.indexOf('export async function isComputeOptimizerEligible'));
    expect(body).toContain("return await organizationHasEntitlement(organizationId, 'ec2Rightsizing');");
    expect(body).not.toMatch(/req\b|request|jwt|token|user\./i);
  });
});

// ---------------------------------------------------------------------------------------------
describe('the client factory: a Compute Optimizer client only when the gate is on AND the caller asks', () => {
  const keysOf = (clients: AWSClients) => Object.keys(clients).sort();

  it('gate on, no option (every caller but the scan): no Compute Optimizer client; the client set is exactly the gate-off set', () => {
    const gateOffSet = keysOf(AWSClientFactory.buildClients('us-east-1', CREDS, ACCOUNT));
    const gateOffMonitoring = keysOf(AWSClientFactory.buildClients('us-east-1', CREDS, ACCOUNT, { cloudWatchUse: 'monitoring' }));
    gateOn();
    const plain = AWSClientFactory.buildClients('us-east-1', CREDS, ACCOUNT);
    const monitoring = AWSClientFactory.buildClients('us-east-1', CREDS, ACCOUNT, { cloudWatchUse: 'monitoring' });
    expect(plain.computeOptimizer).toBeUndefined();
    expect(monitoring.computeOptimizer).toBeUndefined();
    expect(keysOf(plain)).toEqual(gateOffSet);
    expect(keysOf(monitoring)).toEqual(gateOffMonitoring);
    expect(mockClientBuilt).not.toHaveBeenCalled();
  });

  it('createClients (the path every caller takes), gate on: no option or the monitoring option → no Compute Optimizer client; the scan\'s option → one', async () => {
    gateOn();
    jest.spyOn(accountsRepository, 'requireEligibleAwsAccount').mockResolvedValue({
      id: '00000000-0000-4000-8000-0000000000a1', org_id: 'org-on1', account_id: ACCOUNT, role_arn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`,
      external_id: 'placeholder-external-id', region: 'us-east-1', nickname: null, status: 'active', connected_at: null,
    } as any);
    jest.spyOn(AWSClientFactory, 'assumeAccountRole').mockResolvedValue({ credentials: CREDS, expiration: new Date(Date.now() + 3_600_000), attemptedAt: new Date(), roleUniqueId: null } as any);
    expect((await AWSClientFactory.createClients('org-on1')).computeOptimizer).toBeUndefined();
    expect((await AWSClientFactory.createClients('org-on1', { cloudWatchUse: 'monitoring' })).computeOptimizer).toBeUndefined();
    expect(mockClientBuilt).not.toHaveBeenCalled();
    expect((await AWSClientFactory.createClients('org-on1', { computeOptimizer: true })).computeOptimizer).toBeDefined();
    expect(mockClientBuilt).toHaveBeenCalledTimes(1);
  });

  it('gate off: none, even when asked (byte-for-byte today)', () => {
    expect(AWSClientFactory.buildClients('us-east-1', CREDS, ACCOUNT, { computeOptimizer: true }).computeOptimizer).toBeUndefined();
    expect(mockClientBuilt).not.toHaveBeenCalled();
  });

  it('the post-connect probe\'s own clients: none for an ineligible organization (the routes pass the eligibility answer)', () => {
    expect(probeClientsFor(CREDS, 'us-east-1', false)).not.toHaveProperty('computeOptimizer');
    expect(mockClientBuilt).not.toHaveBeenCalled();
  });

  it('static: only the scan asks for the client; every other factory and forOrg caller never asks and never reads it', () => {
    const REPO = join(__dirname, '..', '..', '..', '..');
    const grep = (pattern: string) => {
      try {
        return execFileSync('git', ['grep', '-n', '-E', pattern, '--', 'backend/src', ':!*__tests__*', ':!*.test.*'], { cwd: REPO, encoding: 'utf8' })
          .split('\n').filter(Boolean).map((line) => line.replace(/:\d+:.*/, ''));
      } catch (error: unknown) {
        if ((error as { status?: number }).status === 1) return [];
        throw error;
      }
    };
    // Who asks: the scan's context (home and other regions) and the analyze route's scan.
    expect(grep('computeOptimizer: true').sort()).toEqual([
      'backend/src/services/cost-optimization.service.ts',
      'backend/src/services/scan-context.ts',
      'backend/src/services/scan-context.ts',
    ]);
    // Who reads a client set's Compute Optimizer client: the scan's source only (the probe reads its own ProbeClients).
    expect(grep('clients\\.computeOptimizer|\\{[^}]*\\bcomputeOptimizer\\b[^}]*\\}\\s*=').sort()).toEqual([
      'backend/src/services/connect-permission-check.ts',
      'backend/src/services/cost-optimization.service.ts',
    ]);
    // Every other caller of the factory passes no option or the monitoring option only.
    const others = execFileSync('git', ['grep', '-h', '-E', 'AWSClientFactory\\.createClients\\(organizationId', '--',
      'backend/src/services/cloudwatch-alarms.service.ts', 'backend/src/services/cloudwatch.service.ts',
      'backend/src/services/observability-readiness.service.ts', 'backend/src/services/security-hub-sync.service.ts'], { cwd: REPO, encoding: 'utf8' })
      .split('\n').filter(Boolean).map((line) => line.trim());
    expect(others).toEqual([
      'const clients = await AWSClientFactory.createClients(organizationId)',
      'clients = await AWSClientFactory.createClients(organizationId, MONITORING_CLIENT_OPTIONS)',
      'clients = await AWSClientFactory.createClients(organizationId, MONITORING_CLIENT_OPTIONS)',
      'clients = await AWSClientFactory.createClients(organizationId)',
      'clients = await AWSClientFactory.createClients(organizationId);',
    ]);
    expect(grep('ScanContext\\.forOrg\\(')).toEqual(['backend/src/services/awsResourceDiscovery.ts']);
  });
});

// ---------------------------------------------------------------------------------------------
describe('the analyze route\'s scan (analyzeAllResources, no scan context)', () => {
  /** One scan of `org`, the factory replaced by fakes plus whatever Compute Optimizer client the real factory builds. */
  async function analyze(org: string) {
    stubOtherDetectors();
    const createClients = jest.spyOn(AWSClientFactory, 'createClients').mockImplementation(async (_org, options) => scanClients(options));
    service.rightsizingConnectionFor = () => ({ awsAccountRowId: '00000000-0000-4000-8000-0000000000a1', identity: 'connection-a1', roleArn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, awsAccountId: ACCOUNT });
    const analysis = await costOptimizationService.analyzeAllResources(org);
    const summary = summarizeDetectors(analysis.observations, analysis.riSucceeded, analysis.riRecommendations, analysis.riFailureReason);
    return { analysis, createClients, issues: analysis.observations.map((o) => o.issue), checkIssues: summary.checks.map((c) => c.issue) };
  }

  it.each(['free', 'starter', 'held-pro', 'unknown', 'unreadable'] as const)(
    'gate on, %s: no Compute Optimizer client, no call, no readiness, no EC2 rightsizing check',
    async (who) => {
      gateOn();
      if (who === 'unreadable') planUnreadable();
      const org = who === 'unknown' ? UNKNOWN_ORG : await insertOrg(who === 'unreadable' ? 'pro' : who);
      const { createClients, issues, checkIssues } = await analyze(org);
      expect(createClients.mock.calls).toEqual([[org]]);
      expectNoRightsizing();
      expect(issues).not.toContain(ISSUE_EC2_RIGHTSIZING);
      expect(checkIssues).not.toContain(ISSUE_EC2_RIGHTSIZING);
      expect(issues).toContain(ISSUE_EC2_IDLE_INSTANCE);
    }
  );

  it.each(['pro', 'enterprise'] as const)('gate on, %s: unchanged: one client, the same three calls, the readiness saved, the check on the run', async (plan) => {
    gateOn();
    const org = await insertOrg(plan);
    const { createClients, analysis, checkIssues } = await analyze(org);
    expect(createClients.mock.calls).toEqual([[org, { computeOptimizer: true }]]);
    expect(mockClientBuilt).toHaveBeenCalledTimes(1);
    expect(sentCommands()).toEqual(['GetEnrollmentStatusCommand', 'GetEC2InstanceRecommendationsCommand', 'GetIdleRecommendationsCommand']);
    expect(store.saveReadiness).toHaveBeenCalled();
    expect(checkIssues).toContain(ISSUE_EC2_RIGHTSIZING);
    expect(analysis.observations.find((o) => o.issue === ISSUE_EC2_RIGHTSIZING)!.recommendations.map((r) => r.resource_id)).toEqual([BUSY]);
    expect(analysis.observations.find((o) => o.issue === ISSUE_EC2_IDLE_INSTANCE)!.recommendations.map((r) => r.resource_id)).toEqual([QUIET]);
  });

  it('the plan is resolved once per run, before the clients are built', async () => {
    gateOn();
    const read = jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement');
    const org = await insertOrg('pro');
    const order: string[] = [];
    read.mockImplementation(async () => { order.push('plan'); return true; });
    stubOtherDetectors();
    jest.spyOn(AWSClientFactory, 'createClients').mockImplementation(async (_org, options) => { order.push('clients'); return scanClients(options); });
    service.rightsizingConnectionFor = () => ({ awsAccountRowId: '00000000-0000-4000-8000-0000000000a1', identity: 'connection-a1', roleArn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, awsAccountId: ACCOUNT });
    await costOptimizationService.analyzeAllResources(org);
    expect(order).toEqual(['plan', 'clients']);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('gate off: a Pro organization gets no client and no call, and the plan is never read', async () => {
    const read = jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement');
    const org = await insertOrg('pro');
    const { createClients, issues } = await analyze(org);
    expect(createClients.mock.calls).toEqual([[org]]);
    expectNoRightsizing();
    expect(read).not.toHaveBeenCalled();
    expect(issues).not.toContain(ISSUE_EC2_RIGHTSIZING);
  });

  it('a Starter organization\'s other findings (low-activity EC2, S3, EBS, every other check) are identical with the gate on and off', async () => {
    const org = await insertOrg('starter');
    const normalize = (value: unknown) => JSON.parse(JSON.stringify(value), (_key, v) =>
      typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(v) ? '<time>' : v);
    const off = await analyze(org);
    jest.restoreAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'log').mockImplementation(() => {});
    gateOn();
    const on = await analyze(org);
    expect(normalize(on.analysis)).toEqual(normalize(off.analysis));
    expect(on.issues).toEqual(expect.arrayContaining([ISSUE_EC2_IDLE_INSTANCE, 'S3 Lifecycle Optimization', 'Unattached EBS Volume']));
    expect(on.analysis.observations.find((o) => o.issue === 'Unattached EBS Volume')!.recommendations).toHaveLength(1);
    expect(on.analysis.observations.find((o) => o.issue === 'S3 Lifecycle Optimization')!.recommendations).toHaveLength(1);
    expect(on.analysis.observations.find((o) => o.issue === ISSUE_EC2_IDLE_INSTANCE)!.recommendations.map((r) => r.resource_id)).toEqual([QUIET]);
    expectNoRightsizing();
  });
});

// ---------------------------------------------------------------------------------------------
describe('the discovery scan: asked once before forOrg; the context carries the answer to the cost pass', () => {
  /** One real discovery scan of `org` over fake clients (the other discovery phases fail on them, as in cost-run-record). */
  async function discover(org: string) {
    stubScanSource();
    stubOtherDetectors();
    const forOrg = ScanContext.forOrg as jest.MockedFunction<typeof ScanContext.forOrg>;
    const createClients = jest.spyOn(AWSClientFactory, 'createClients').mockImplementation(async (_org, options) => scanClients(options));
    const analyzeSpy = jest.spyOn(costOptimizationService, 'analyzeAllResources');
    await new AWSResourceDiscoveryService(pool).discoverAllResources(org);
    expect(analyzeSpy).toHaveBeenCalledTimes(1);
    const analysis = await analyzeSpy.mock.results[0].value;
    const { rows } = await pool.query(`SELECT checks FROM cost_analysis_runs WHERE organization_id = $1 ORDER BY created_at DESC LIMIT 1`, [org]);
    return { forOrg, createClients, analysis, runChecks: ((rows[0]?.checks ?? []) as Array<{ issue: string }>).map((c) => c.issue) };
  }

  it.each(['free', 'starter', 'held-pro', 'unreadable'] as const)(
    'gate on, %s: the context is built without a Compute Optimizer client; no call, no readiness, no EC2 rightsizing check on the run',
    async (who) => {
      gateOn();
      if (who === 'unreadable') planUnreadable();
      const org = await insertOrg(who === 'unreadable' ? 'pro' : who, true);
      const { forOrg, createClients, analysis, runChecks } = await discover(org);
      expect(forOrg.mock.calls).toEqual([[org, { rightsizingEligible: false }]]);
      expect(createClients.mock.calls).toEqual([[org]]);
      expectNoRightsizing();
      expect(analysis.observations.map((o: { issue: string }) => o.issue)).not.toContain(ISSUE_EC2_RIGHTSIZING);
      expect(runChecks).not.toContain(ISSUE_EC2_RIGHTSIZING);
      expect(runChecks).toContain(ISSUE_EC2_IDLE_INSTANCE);
    }
  );

  it('gate on, Pro (condition 3): the context gets the Compute Optimizer client and the exact same calls as today; the plan is read once, before forOrg', async () => {
    gateOn();
    const org = await insertOrg('pro', true);
    const read = jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement');
    const getStats = jest.spyOn(CostRecommendationsRepository.prototype, 'getStats');
    const { forOrg, createClients, analysis, runChecks } = await discover(org);
    // The scan asks once. The only later reads are the run's own figures: ON-2's plan predicate, once per getStats.
    const firstStats = Math.min(...getStats.mock.invocationCallOrder);
    expect(read.mock.invocationCallOrder.filter((order) => order < firstStats)).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(1 + getStats.mock.calls.length);
    expect(read.mock.invocationCallOrder[0]).toBeLessThan(forOrg.mock.invocationCallOrder[0]);
    expect(forOrg.mock.calls).toEqual([[org, { rightsizingEligible: true }]]);
    expect(createClients.mock.calls).toEqual([[org, { computeOptimizer: true }]]);
    expect(mockClientBuilt).toHaveBeenCalledTimes(1);
    expect(sentCommands()).toEqual(['GetEnrollmentStatusCommand', 'GetEC2InstanceRecommendationsCommand', 'GetIdleRecommendationsCommand']);
    expect(store.saveReadiness).toHaveBeenCalled();
    expect(analysis.observations.find((o: { issue: string }) => o.issue === ISSUE_EC2_RIGHTSIZING).recommendations.map((r: { resource_id: string }) => r.resource_id)).toEqual([BUSY]);
    expect(runChecks).toContain(ISSUE_EC2_RIGHTSIZING);
  });

  it('gate off: a Pro organization\'s scan reads no plan, builds no client and calls nothing', async () => {
    const org = await insertOrg('pro', true);
    const read = jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement');
    const { forOrg, createClients, runChecks } = await discover(org);
    expect(read).not.toHaveBeenCalled();
    expect(forOrg.mock.calls).toEqual([[org, { rightsizingEligible: false }]]);
    expect(createClients.mock.calls).toEqual([[org]]);
    expectNoRightsizing();
    expect(runChecks).not.toContain(ISSUE_EC2_RIGHTSIZING);
  });

  it('the cost pass never asks again: with a context it uses the context\'s answer, even if the plan would now say yes', async () => {
    gateOn();
    const read = jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement').mockResolvedValue(true);
    stubOtherDetectors();
    const context = { organizationId: 'org-on1-context', region: 'us-east-1', awsAccountId: ACCOUNT, awsAccountRowId: '00000000-0000-4000-8000-0000000000a1',
      connectionIdentity: 'connection-a1', roleArn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, rightsizingEligible: false, clientsFor: () => scanClients() } as unknown as ScanContext;
    const analysis = await costOptimizationService.analyzeAllResources('org-on1-context', context);
    expect(read).not.toHaveBeenCalled();
    expectNoRightsizing();
    expect(analysis.observations.map((o) => o.issue)).not.toContain(ISSUE_EC2_RIGHTSIZING);
  });

  /**
   * L-1 (ON-1 review): a scan's context as discovery builds it, from the organization's real eligibility
   * answer through the REAL forOrg, createClients, clientsFor and buildClients. Only the edges are
   * replaced: the account row, the AssumeRole call and the connection-health record.
   */
  async function contextOf(org: string): Promise<ScanContext> {
    jest.spyOn(accountsRepository, 'requireEligibleAwsAccount').mockResolvedValue({
      id: '00000000-0000-4000-8000-0000000000a1', org_id: org, account_id: ACCOUNT, role_arn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`,
      external_id: 'placeholder-external-id', region: 'us-east-1', nickname: null, status: 'active', connected_at: null,
    } as any);
    jest.spyOn(AWSClientFactory, 'assumeAccountRole').mockResolvedValue({ credentials: CREDS, expiration: new Date(Date.now() + 3_600_000), attemptedAt: new Date(), roleUniqueId: null });
    jest.spyOn(healthRecorder, 'recordScanAssumeSuccess').mockResolvedValue({ roleReplacedNow: false });
    return ScanContext.forOrg(org, { rightsizingEligible: await isComputeOptimizerEligible(org) });
  }
  const OTHER_REGIONS = ['eu-west-1', 'ap-southeast-2'];
  /**
   * No network: these sets hold real SDK clients, so every `send` but the recorded Compute Optimizer
   * one is replaced. Auto Scaling (the rightsizing pass's membership read) answers "in no group";
   * any other send is refused and returned here, so a test can assert there was none.
   */
  function seal(clients: AWSClients): jest.SpyInstance[] {
    const refused: jest.SpyInstance[] = [];
    for (const [name, client] of Object.entries(clients)) {
      if (name === 'computeOptimizer' || typeof (client as { send?: unknown } | null)?.send !== 'function') continue;
      const send: jest.SpyInstance = jest.spyOn(client as { send: () => Promise<unknown> }, 'send');
      if (name === 'autoScaling') send.mockResolvedValue({ AutoScalingInstances: [] });
      else refused.push(send.mockRejectedValue(new Error(`${name}: no AWS call in this test`)));
    }
    return refused;
  }

  it.each(['free', 'starter', 'held-pro', 'unreadable'] as const)(
    'gate on, %s: no Compute Optimizer client is built for any other region the scan covers (nor the home region)',
    async (who) => {
      gateOn();
      if (who === 'unreadable') planUnreadable();
      const context = await contextOf(await insertOrg(who === 'unreadable' ? 'pro' : who));
      context.allowRegions(OTHER_REGIONS);
      for (const region of OTHER_REGIONS) {
        const clients = context.clientsFor(region);
        seal(clients);
        expect(clients.region).toBe(region);
        expect(clients.ec2).toBeDefined();
        expect(clients).not.toHaveProperty('computeOptimizer');
      }
      expect(context.clientsFor('us-east-1')).not.toHaveProperty('computeOptimizer');
      expectNoRightsizing();
    }
  );

  it.each(['pro', 'enterprise'] as const)(
    'gate on, %s: unchanged: each other region\'s set has its Compute Optimizer client, and the cost pass never calls it (home region only)',
    async (plan) => {
      gateOn();
      const org = await insertOrg(plan);
      const context = await contextOf(org);
      context.allowRegions(OTHER_REGIONS);
      const otherRegionSends = OTHER_REGIONS.map((region) => jest.spyOn(context.clientsFor(region).computeOptimizer!, 'send'));
      const refused = ['us-east-1', ...OTHER_REGIONS].flatMap((region) => seal(context.clientsFor(region)));
      expect(refused.length).toBeGreaterThan(30);
      expect(mockClientBuilt.mock.calls.map(([config]) => config.region)).toEqual(['us-east-1', ...OTHER_REGIONS]);

      stubOtherDetectors();
      jest.spyOn(service, 'detectLowActivityEC2Instances').mockResolvedValue({ success: true, issues: [], ec2Inventory: [ec2Instance(BUSY)], lowActivityOutcomes: new Map([[BUSY, { kind: 'not_low_activity', reason: 'cpu_peak' }]]) });
      const analysis = await costOptimizationService.analyzeAllResources(org, context);
      expect(analysis.observations.find((o) => o.issue === ISSUE_EC2_RIGHTSIZING)!.recommendations.map((r) => r.resource_id)).toEqual([BUSY]);
      expect(sentCommands()).toEqual(['GetEnrollmentStatusCommand', 'GetEC2InstanceRecommendationsCommand', 'GetIdleRecommendationsCommand']);
      for (const send of [...otherRegionSends, ...refused]) expect(send).not.toHaveBeenCalled();
      expect(mockClientBuilt).toHaveBeenCalledTimes(3);
    }
  );

  it('static: discovery asks once, before forOrg, and passes the answer to it', () => {
    const source = readFileSync(join(__dirname, '..', 'awsResourceDiscovery.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    expect(source.match(/isComputeOptimizerEligible\(/g)).toHaveLength(1);
    expect(source.match(/ScanContext\.forOrg\([^\n]*/g)).toEqual(['ScanContext.forOrg(organizationId, { rightsizingEligible });']);
    const asked = source.indexOf('const rightsizingEligible = await isComputeOptimizerEligible(organizationId);');
    expect(asked).toBeGreaterThan(-1);
    expect(asked).toBeLessThan(source.indexOf('ScanContext.forOrg('));
    expect(source).not.toMatch(/organizationHasEntitlement|ec2RightsizingPlanIncludes/);
  });
});
