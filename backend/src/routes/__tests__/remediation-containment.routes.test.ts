/**
 * Remediation containment (PR-0) over HTTP: every entry point that can lead to
 * an AWS write, through the real routers, real authentication (role-gate
 * harness) and live Postgres. Stubbed: STS, EC2, S3 and RDS clients and the
 * platform's assumeRoleAsPlatform -- nothing reaches AWS.
 *
 * Entry points (the static inventory in
 * services/__tests__/remediation-containment.static.test.ts proves there are
 * no others):
 *   POST /api/remediation                         create (draft; never AWS)
 *   POST /api/remediation/:id/approve             (never AWS)
 *   POST /api/remediation/:id/reject              (never AWS)
 *   POST /api/remediation/:id/execute             AWS write path
 *   POST /api/remediation/:id/rollback            AWS write path
 *   POST /api/cost-recommendations/:id/execute-remediation   AWS write path
 *
 * Both execute endpoints share one in-process limiter (10 requests an hour per
 * caller address). It is not under test here and this file sends more than
 * that, so only that limiter is replaced with a pass-through; every other
 * middleware is the real one.
 */
jest.mock('../../middleware/rateLimiter', () => ({
  ...jest.requireActual('../../middleware/rateLimiter'),
  remediationExecuteRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { STSClient } from '@aws-sdk/client-sts';
import { EC2Client, DescribeInstancesCommand, StopInstancesCommand, StartInstancesCommand, CreateSnapshotCommand } from '@aws-sdk/client-ec2';
import { S3Client } from '@aws-sdk/client-s3';
import { RDSClient } from '@aws-sdk/client-rds';
import costRecommendationsRoutes from '../cost-recommendations.routes';
import { createRemediationRoutes } from '../remediation.routes';
import * as platformSts from '../../services/platform-sts';
import { EXECUTION_ROLE_MISSING_MESSAGE, LEGACY_WORKFLOW_MESSAGE, PROTECTED_RESOURCE_MESSAGE } from '../../services/remediation.service';
import { pool as appPool } from '../../config/database';
import { RoleGateOrg, createRoleGateHarness } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import { insertEligibleStopFinding } from './eligible-stop-finding';
import { configureSelfProtectionPlaceholders, currentWorkflowParams, standInForExecutionRole } from './remediation-test-env';

const harness = createRoleGateHarness('remediation-containment');
const { pool, sendAs } = harness;
const ORIGINAL_ENV = { ...process.env };

let org: RoleGateOrg;
let executionRole: jest.SpyInstance;
let assumeRole: jest.SpyInstance;
let stsSend: jest.SpyInstance;
let ec2Send: jest.SpyInstance;
let s3Send: jest.SpyInstance;
let rdsSend: jest.SpyInstance;
let instanceTags: Array<{ Key: string; Value: string }>;

function instanceId(): string {
  return `i-${Math.random().toString(16).slice(2, 12).padEnd(10, '0')}`;
}

/** A stop workflow, written directly in `status`, backed by an eligible finding; stamped unless `legacy`. */
async function insertWorkflow(status: string, options: { legacy?: boolean; rollbackAvailable?: boolean } = {}) {
  const resourceId = instanceId();
  await pool.query(
    `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status)
     VALUES ($1, $2, $3, 'ec2', 'us-east-1', 'running')`,
    [org.orgId, `arn:aws:ec2:us-east-1:123456789012:instance/${resourceId}`, resourceId]
  );
  const recommendationId = await insertEligibleStopFinding(pool, org.orgId, resourceId, { awsRegion: 'us-east-1' });
  const params = { resource_id: resourceId, region: 'us-east-1' };
  const { rows } = await pool.query(
    `INSERT INTO remediation_workflows
       (organization_id, recommendation_id, resource_id, resource_type, action_type, action_params, risk_level, status, rollback_available)
     VALUES ($1, $2, $3, 'EC2', 'stop_instance', $4, 'low', $5, $6) RETURNING id`,
    [org.orgId, recommendationId, resourceId, JSON.stringify(options.legacy ? params : currentWorkflowParams(params)), status, options.rollbackAvailable ?? true]
  );
  return { id: rows[0].id as string, resourceId, recommendationId };
}

async function workflowRow(id: string) {
  const { rows } = await pool.query('SELECT * FROM remediation_workflows WHERE id = $1', [id]);
  if (rows.length !== 1) throw new Error(`expected one remediation_workflows row for ${id}, found ${rows.length}`);
  return rows[0];
}

async function recommendationStatus(id: string): Promise<string> {
  const { rows } = await pool.query('SELECT status FROM cost_recommendations WHERE id = $1', [id]);
  return rows[0].status;
}

async function workflowCount(): Promise<number> {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM remediation_workflows WHERE organization_id = $1', [org.orgId]);
  return rows[0].n;
}

const act = (id: string, action: 'approve' | 'reject' | 'execute' | 'rollback', body: unknown = action === 'reject' ? { reason: 'test' } : {}) =>
  sendAs(org.orgId, org.owner, 'POST', `/remediation/${id}/${action}`, body);
const executeRemediation = (recommendationId: string) =>
  sendAs(org.orgId, org.owner, 'POST', `/cost-recommendations/${recommendationId}/execute-remediation`);

const ec2Commands = <T>(type: new (...args: any[]) => T): T[] =>
  ec2Send.mock.calls.map(([command]) => command).filter((command) => command instanceof type);

function expectNoCredentialsAndNoAws() {
  expect(assumeRole).not.toHaveBeenCalled();
  expect(stsSend).not.toHaveBeenCalled();
  expect(ec2Send).not.toHaveBeenCalled();
  expect(s3Send).not.toHaveBeenCalled();
  expect(rdsSend).not.toHaveBeenCalled();
}

function expectNoAwsWrite() {
  expect(ec2Commands(StopInstancesCommand)).toHaveLength(0);
  expect(ec2Commands(StartInstancesCommand)).toHaveLength(0);
  expect(ec2Commands(CreateSnapshotCommand)).toHaveLength(0);
  expect(ec2Send.mock.calls.every(([command]) => command instanceof DescribeInstancesCommand)).toBe(true);
  expect(s3Send).not.toHaveBeenCalled();
  expect(rdsSend).not.toHaveBeenCalled();
}

function setFlag(value: string | undefined) {
  if (value === undefined) delete process.env.ENABLE_AUTOMATED_REMEDIATION;
  else process.env.ENABLE_AUTOMATED_REMEDIATION = value;
}

beforeAll(async () => {
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await ensureSharedFixtureTable(pool, 'remediation_workflows');
  await ensureSharedFixtureTable(pool, 'remediation_audit_log');
  org = await harness.buildOrg();
  await pool.query(
    `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, status)
     VALUES ($1, 'arn:aws:iam::000000000000:role/remediation-containment', $2, 'containment-external-id', 'active')`,
    [org.orgId, `${Date.now()}`.slice(-12)]
  );
  await harness.listen((app) => {
    app.use('/api/cost-recommendations', costRecommendationsRoutes);
    app.use('/api/remediation', createRemediationRoutes(appPool));
  });
});

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  delete process.env.ENABLE_AUTOMATED_REMEDIATION;
  configureSelfProtectionPlaceholders();
  // Stands in for PR-1's execution role, so the tests below reach the gates behind it;
  // the 'no dedicated execution role' block removes it and runs the real check.
  executionRole = standInForExecutionRole();
  instanceTags = [];

  assumeRole = jest.spyOn(platformSts, 'assumeRoleAsPlatform').mockResolvedValue({
    Credentials: { AccessKeyId: 'ASIATEST', SecretAccessKey: 'test-secret', SessionToken: 'test-token' },
  } as any);
  stsSend = jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({}) as any);
  ec2Send = jest.spyOn(EC2Client.prototype, 'send').mockImplementation(async (command: unknown) =>
    (command instanceof DescribeInstancesCommand ? { Reservations: [{ Instances: [{ Tags: instanceTags }] }] } : {}) as any
  );
  s3Send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({}) as any);
  rdsSend = jest.spyOn(RDSClient.prototype, 'send').mockImplementation(async () => ({}) as any);
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  jest.restoreAllMocks();
});

afterAll(async () => {
  await harness.close(async (orgIds) => {
    await pool.query('DELETE FROM remediation_workflows WHERE organization_id = ANY($1)', [orgIds]);
    await pool.query('DELETE FROM cost_recommendations WHERE organization_id = ANY($1)', [orgIds]);
    await pool.query('DELETE FROM aws_resources WHERE organization_id = ANY($1)', [orgIds]);
    await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]);
  });
});

const FLAG_OFF: Array<[string, string | undefined]> = [
  ['unset', undefined],
  ["'false'", 'false'],
  ["'TRUE'", 'TRUE'],
  ["'1'", '1'],
  ["' true'", ' true'],
];

describe('kill-switch off or malformed: no entry point fetches credentials or calls AWS', () => {
  it.each(FLAG_OFF)('POST /:id/execute with the flag %s: 400 DRY_RUN_MODE, workflow still approved', async (_label, value) => {
    setFlag(value);
    const { id } = await insertWorkflow('approved');

    const response = await act(id, 'execute');

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/^DRY_RUN_MODE:/);
    expect((await workflowRow(id)).status).toBe('approved');
    expectNoCredentialsAndNoAws();
  });

  it.each(FLAG_OFF)('POST /:id/rollback with the flag %s: 400 DRY_RUN_MODE, workflow still completed', async (_label, value) => {
    setFlag(value);
    const { id } = await insertWorkflow('completed');

    const response = await act(id, 'rollback');

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/^DRY_RUN_MODE:/);
    expect((await workflowRow(id)).status).toBe('completed');
    expectNoCredentialsAndNoAws();
  });

  it.each(FLAG_OFF)('POST /cost-recommendations/:id/execute-remediation with the flag %s: 400, recommendation ACTIVE', async (_label, value) => {
    setFlag(value);
    const resourceId = instanceId();
    const recommendationId = await insertEligibleStopFinding(pool, org.orgId, resourceId, { awsRegion: 'us-east-1' });

    const response = await executeRemediation(recommendationId);

    expect(response.status).toBe(400);
    expect(await recommendationStatus(recommendationId)).toBe('ACTIVE');
    expectNoCredentialsAndNoAws();
  });

  it('create, approve and reject never reach AWS, even with the kill-switch ON', async () => {
    setFlag('true');
    const resourceId = instanceId();
    const recommendationId = await insertEligibleStopFinding(pool, org.orgId, resourceId, { awsRegion: 'us-east-1' });

    const created = await sendAs(org.orgId, org.member, 'POST', '/remediation', {
      recommendationId, resourceId, resourceType: 'EC2', actionType: 'stop_instance', riskLevel: 'low', estimatedSavings: 1,
    }, 'member');
    expect(created.status).toBe(201);
    const { id, action_params } = (await created.json()).data;
    expect(action_params.workflow_generation).toBe(1);
    expect((await act(id, 'approve')).status).toBe(200);
    const other = await insertWorkflow('pending_approval');
    expect((await act(other.id, 'reject')).status).toBe(200);

    expectNoCredentialsAndNoAws();
  });
});

describe('the workflow marker is set by the server only', () => {
  it('a create request that supplies the marker (anywhere) stores only the server-set one', async () => {
    const resourceId = instanceId();
    const recommendationId = await insertEligibleStopFinding(pool, org.orgId, resourceId, { awsRegion: 'us-east-1' });

    const created = await sendAs(org.orgId, org.member, 'POST', '/remediation', {
      recommendationId, resourceId, resourceType: 'EC2', actionType: 'stop_instance', riskLevel: 'low', estimatedSavings: 1,
      workflow_generation: 1,
      workflowGeneration: 1,
      actionParams: { workflow_generation: 99, workflowGeneration: 1, WORKFLOW_GENERATION: 1, meta: { workflow_generation: 1 } },
    }, 'member');

    expect(created.status).toBe(201);
    const { id } = (await created.json()).data;
    const row = await workflowRow(id);
    expect(row.action_params).toEqual({ resource_id: resourceId, region: 'us-east-1', meta: {}, workflow_generation: 1 });
    expect(Object.keys(row).filter((key) => key.replace(/[^a-z0-9]/gi, '').toLowerCase() === 'workflowgeneration')).toEqual([]);
    expectNoCredentialsAndNoAws();
  });

  it.each([
    ['no marker', { }],
    ['only a caller-style near-miss marker', { workflowGeneration: 1 }],
  ])('a stored row with %s is refused at execute (409), row unchanged', async (_label, extra) => {
    setFlag('true');
    const { id, resourceId } = await insertWorkflow('approved', { legacy: true });
    await pool.query('UPDATE remediation_workflows SET action_params = $1 WHERE id = $2', [
      JSON.stringify({ resource_id: resourceId, region: 'us-east-1', ...extra }), id,
    ]);
    const before = await workflowRow(id);

    const response = await act(id, 'execute');

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ success: false, error: LEGACY_WORKFLOW_MESSAGE });
    expect(await workflowRow(id)).toEqual(before);
    expectNoCredentialsAndNoAws();
  });
});

describe('only stop_instance can be created (kill-switch ON)', () => {
  it.each(['rightsize_instance', 'delete_snapshot', 'delete_unattached_volume', 'enable_s3_lifecycle', 'downgrade_rds_instance', 'delete_unused_elasticip', 'terminate_instance'])(
    'POST /api/remediation %s: 400 ACTION_UNAVAILABLE, nothing written',
    async (actionType) => {
      setFlag('true');
      const before = await workflowCount();

      const response = await sendAs(org.orgId, org.member, 'POST', '/remediation', {
        resourceId: 'containment-target', resourceType: 'EC2', actionType, riskLevel: 'low', actionParams: {},
      }, 'member');

      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/^ACTION_UNAVAILABLE: /);
      expect(await workflowCount()).toBe(before);
      expectNoCredentialsAndNoAws();
    }
  );
});

describe('rows written before PR-0 (kill-switch ON)', () => {
  beforeEach(() => setFlag('true'));

  it.each([
    ['approve', 'pending_approval'],
    ['execute', 'approved'],
    ['rollback', 'completed'],
  ] as const)('%s: 409 with the fixed sentence, row unchanged, no AWS', async (action, status) => {
    const { id } = await insertWorkflow(status, { legacy: true });
    const before = await workflowRow(id);

    const response = await act(id, action);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ success: false, error: LEGACY_WORKFLOW_MESSAGE });
    expect(await workflowRow(id)).toEqual(before);
    expectNoCredentialsAndNoAws();
  });

  it('reject still closes a legacy pending row', async () => {
    const { id } = await insertWorkflow('pending_approval', { legacy: true });

    const response = await act(id, 'reject');

    expect(response.status).toBe(200);
    expect((await workflowRow(id)).status).toBe('rejected');
    expectNoCredentialsAndNoAws();
  });
});

describe('devcontrol:protect (kill-switch ON)', () => {
  beforeEach(() => {
    setFlag('true');
    instanceTags = [{ Key: 'devcontrol:protect', Value: '' }];
  });

  it('POST /:id/execute: 403 with the fixed sentence, no snapshot, no stop', async () => {
    const { id, resourceId } = await insertWorkflow('approved');

    const response = await act(id, 'execute');

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: PROTECTED_RESOURCE_MESSAGE });
    expect(ec2Commands(DescribeInstancesCommand)[0].input.InstanceIds).toEqual([resourceId]);
    expectNoAwsWrite();
    expect((await workflowRow(id)).status).toBe('failed');
  });

  it('POST /:id/rollback: 403, no start, still completed', async () => {
    const { id } = await insertWorkflow('completed');

    const response = await act(id, 'rollback');

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(PROTECTED_RESOURCE_MESSAGE);
    expectNoAwsWrite();
    expect((await workflowRow(id)).status).toBe('completed');
  });

  it('POST /cost-recommendations/:id/execute-remediation: 403, no stop, recommendation ACTIVE', async () => {
    const resourceId = instanceId();
    await pool.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, status)
       VALUES ($1, $2, $3, 'ec2', 'us-east-1', 'running')`,
      [org.orgId, `arn:aws:ec2:us-east-1:123456789012:instance/${resourceId}`, resourceId]
    );
    const recommendationId = await insertEligibleStopFinding(pool, org.orgId, resourceId, { awsRegion: 'us-east-1' });

    const response = await executeRemediation(recommendationId);

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(PROTECTED_RESOURCE_MESSAGE);
    expectNoAwsWrite();
    expect(await recommendationStatus(recommendationId)).toBe('ACTIVE');
  });
});

describe('self-protection unset (kill-switch ON)', () => {
  it.each(['execute', 'rollback'] as const)('POST /:id/%s: refused with the fixed sentence, no credentials, no AWS', async (action) => {
    setFlag('true');
    delete process.env.DEVCONTROL_PROD_INSTANCE_ID;
    const { id } = await insertWorkflow(action === 'execute' ? 'approved' : 'completed');

    const response = await act(id, action);

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe("This action isn't allowed on this resource.");
    expectNoCredentialsAndNoAws();
  });
});

describe('no dedicated execution role (kill-switch ON, every other gate satisfied): nothing runs', () => {
  // The real check, without the stand-in: no organization has an execution role until PR-1.
  beforeEach(() => {
    setFlag('true');
    executionRole.mockRestore();
  });

  it('POST /:id/execute: 403 naming the missing execution role, workflow still approved, no credentials, no AWS', async () => {
    const { id } = await insertWorkflow('approved');

    const response = await act(id, 'execute');

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: EXECUTION_ROLE_MISSING_MESSAGE });
    expect((await workflowRow(id)).status).toBe('approved');
    expectNoCredentialsAndNoAws();
  });

  it('POST /:id/rollback: 403 naming the missing execution role, workflow still completed, no credentials, no AWS', async () => {
    const { id } = await insertWorkflow('completed');

    const response = await act(id, 'rollback');

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: EXECUTION_ROLE_MISSING_MESSAGE });
    expect((await workflowRow(id)).status).toBe('completed');
    expectNoCredentialsAndNoAws();
  });

  it('POST /cost-recommendations/:id/execute-remediation: 403, recommendation ACTIVE, no credentials, no AWS', async () => {
    const resourceId = instanceId();
    const recommendationId = await insertEligibleStopFinding(pool, org.orgId, resourceId, { awsRegion: 'us-east-1' });

    const response = await executeRemediation(recommendationId);

    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(EXECUTION_ROLE_MISSING_MESSAGE);
    expect(await recommendationStatus(recommendationId)).toBe('ACTIVE');
    expectNoCredentialsAndNoAws();
  });
});
