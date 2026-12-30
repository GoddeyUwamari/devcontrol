/**
 * Remediation containment (PR-0): every gate in front of an AWS write, at the
 * service level. Mock-only: a fake Pool, spied STS/EC2/S3/RDS clients and a
 * spied assumeRoleAsPlatform -- nothing reaches AWS or a database.
 *
 *   A. Kill-switch: only the exact string 'true' enables execution. Unset,
 *      'false', any other casing, padding or truthy-looking value refuses
 *      execute and rollback, for every action, before credentials are fetched,
 *      before any AWS call and before any database write.
 *   B. Allowed actions: only stop_instance. Every other action -- and any
 *      string that is not an action -- is refused at create, approve, execute
 *      and rollback with the kill-switch ON, before credentials or AWS.
 *   C. Self-protection fails closed: with DEVCONTROL_PROD_INSTANCE_ID or
 *      DEVCONTROL_OPERATIONAL_ORG_ID unset or blank, execute and rollback refuse
 *      before credentials; a matching value blocks whatever its padding.
 *   D. devcontrol:protect (any value, the key in any case or padding) and
 *      App=DevControl block the write after the live tag read; so do an
 *      instance the read does not return and a target that is not an instance.
 *   E. Rows written before PR-0 (no current workflow_generation) are never
 *      approved, executed or rolled back; they can still be rejected. A caller
 *      cannot forge the marker at creation.
 *   F. The chokepoints: sendWrite() and getAWSCredentials() re-run the gate on
 *      their own, sendWrite() sends only the commands listed for the action,
 *      and the kill-switch turned off mid-execution stops the write.
 *   G. Volume deletion (still refused as an action) never deletes when its
 *      safety snapshot fails; a non-stop workflow is never "rolled back".
 *   H. Positive control: with every gate satisfied, a stop and its rollback do
 *      reach the (stubbed) EC2 API -- so the refusals above are not vacuous.
 *   I. No dedicated execution role, no execution (founder ruling 2026-12-01):
 *      the read/connection role is never used to change anything. No
 *      organization has an execution role until PR-1, so with the kill-switch
 *      ON and every other gate satisfied, execute and rollback are still
 *      refused, before credentials, and every chokepoint refuses on its own.
 *
 * Sections A-H test the code behind that last gate step, so their beforeEach
 * stands in for PR-1's execution role (standInForExecutionRole()); section I
 * removes the stand-in and runs the real check.
 */
import { STSClient } from '@aws-sdk/client-sts';
import {
  EC2Client,
  CreateSnapshotCommand,
  DeleteVolumeCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
} from '@aws-sdk/client-ec2';
import { S3Client } from '@aws-sdk/client-s3';
import { RDSClient } from '@aws-sdk/client-rds';
import * as platformSts from '../platform-sts';
import {
  RemediationService,
  ActionType,
  CURRENT_WORKFLOW_GENERATION,
  EXECUTION_ROLE_MISSING_MESSAGE,
  LEGACY_WORKFLOW_MESSAGE,
  PROTECTED_RESOURCE_MESSAGE,
  SELF_PROTECTION_PUBLIC_MESSAGE,
  VOLUME_SNAPSHOT_FAILED_MESSAGE,
  WORKFLOW_GENERATION_KEY,
  WRITE_NOT_ALLOWED_MESSAGE,
  assertActionAvailable,
  isAutomatedRemediationEnabled,
  isCurrentGenerationWorkflow,
  stampWorkflowGeneration,
  stripWorkflowGenerationMarkers,
} from '../remediation.service';
import { publicRemediationMessage } from '../remediation-public-message';
import { eligibleStopFindingRow, isStopFindingRead } from '../../routes/__tests__/eligible-stop-finding';
import {
  PLACEHOLDER_OPERATIONAL_ORG_ID,
  PLACEHOLDER_PROTECTED_INSTANCE_ID,
  configureSelfProtectionPlaceholders,
  currentWorkflowParams,
  standInForExecutionRole,
} from '../../routes/__tests__/remediation-test-env';

const ORG = 'org-containment';
const USER = 'user-containment';
const INSTANCE = 'i-0aaaaaaaaaaaaaaaa';

const ALL_ACTIONS: ActionType[] = [
  'stop_instance',
  'rightsize_instance',
  'delete_snapshot',
  'delete_unattached_volume',
  'enable_s3_lifecycle',
  'downgrade_rds_instance',
  'delete_unused_elasticip',
];
const REFUSED_ACTIONS = ALL_ACTIONS.filter((action) => action !== 'stop_instance');

/** A workflow row as createWorkflow() would store it (stamped), approved, for a stop of INSTANCE. */
function workflowRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'wf-containment',
    organization_id: ORG,
    recommendation_id: 'rec-containment',
    resource_id: INSTANCE,
    resource_type: 'EC2',
    action_type: 'stop_instance',
    action_params: currentWorkflowParams({ resource_id: INSTANCE, region: 'us-east-1' }),
    estimated_savings: 5,
    risk_level: 'low',
    status: 'approved',
    rollback_available: true,
    rollback_snapshot_id: null,
    execution_log: null,
    ...overrides,
  };
}

/** The status a workflow must be in for `operation` to proceed past its status check. */
const statusFor = (operation: 'execute' | 'rollback' | 'approve') =>
  operation === 'execute' ? 'approved' : operation === 'rollback' ? 'completed' : 'pending_approval';

/** A Pool answering every read the service makes; records every query. */
function fakePool(row: Record<string, unknown>) {
  const query = jest.fn(async (sql: string, values: unknown[] = []) => {
    if (isStopFindingRead(sql)) return { rows: [eligibleStopFindingRow(values[0] as string, row.resource_id as string)] };
    if (/FROM aws_resources/.test(sql)) return { rows: [{ region: 'us-east-1' }] };
    if (/FROM aws_accounts/.test(sql)) {
      return { rows: [{ role_arn: 'arn:aws:iam::111122223333:role/devcontrol-test', account_id: '111122223333', external_id: 'external-id-test', status: 'active' }] };
    }
    if (/SELECT resource_id, aws_region FROM cost_recommendations/.test(sql)) return { rows: [{ resource_id: row.resource_id, aws_region: null }] };
    if (/INSERT INTO remediation_workflows/.test(sql)) return { rows: [{ ...row, id: 'wf-new', status: 'pending_approval' }], rowCount: 1 };
    return { rows: [row], rowCount: 1 };
  });
  return { query, connect: async () => ({ query, release: () => undefined }) } as any; // connect: the account check's own connection (M8 V1-B)
}

const dbWrites = (pool: { query: jest.Mock }) =>
  pool.query.mock.calls.filter(([sql]: [string]) => /^\s*(INSERT|UPDATE|DELETE)/.test(sql)).map(([sql]: [string]) => sql.trim().split(/\s+/).slice(0, 3).join(' '));

let executionRole: jest.SpyInstance;
let assumeRole: jest.SpyInstance;
let stsSend: jest.SpyInstance;
let ec2Send: jest.SpyInstance;
let s3Send: jest.SpyInstance;
let rdsSend: jest.SpyInstance;
/** Tags the stubbed DescribeInstances reports; `null` = the instance is not returned. */
let instanceTags: Array<{ Key?: string; Value?: string }> | null;
/** Called on each DescribeInstances (for mid-flight changes). */
let onDescribe: (count: number) => void;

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
  const writes = ec2Send.mock.calls
    .map(([command]) => command)
    .filter((command) => !(command instanceof DescribeInstancesCommand) && !(command instanceof DescribeVolumesCommand));
  expect(writes).toEqual([]);
  expect(s3Send).not.toHaveBeenCalled();
  expect(rdsSend).not.toHaveBeenCalled();
}

const ENV_BEFORE = { ...process.env };

beforeEach(() => {
  process.env.ENABLE_AUTOMATED_REMEDIATION = 'true';
  configureSelfProtectionPlaceholders();
  executionRole = standInForExecutionRole();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});

  instanceTags = [];
  onDescribe = () => {};
  let describes = 0;
  assumeRole = jest.spyOn(platformSts, 'assumeRoleAsPlatform').mockResolvedValue({
    Credentials: { AccessKeyId: 'ASIATEST', SecretAccessKey: 'test-secret', SessionToken: 'test-token' },
  } as any);
  stsSend = jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({}) as any);
  ec2Send = jest.spyOn(EC2Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    if (command instanceof DescribeInstancesCommand) {
      describes += 1;
      onDescribe(describes);
      return (instanceTags === null ? { Reservations: [] } : { Reservations: [{ Instances: [{ Tags: instanceTags }] }] }) as any;
    }
    return {} as any;
  });
  s3Send = jest.spyOn(S3Client.prototype, 'send').mockImplementation(async () => ({}) as any);
  rdsSend = jest.spyOn(RDSClient.prototype, 'send').mockImplementation(async () => ({}) as any);
});

afterEach(() => {
  process.env = { ...ENV_BEFORE };
  jest.restoreAllMocks();
});

// ─── A ───────────────────────────────────────────────────────────────────────

describe('A. kill-switch: only the exact string "true" executes', () => {
  const OFF_VALUES: Array<[string, string | undefined]> = [
    ['unset', undefined],
    ["''", ''],
    ["'false'", 'false'],
    ["'FALSE'", 'FALSE'],
    ["'TRUE'", 'TRUE'],
    ["'True'", 'True'],
    ["' true'", ' true'],
    ["'true '", 'true '],
    ["'true\\n'", 'true\n'],
    ["'1'", '1'],
    ["'yes'", 'yes'],
    ["'on'", 'on'],
    ["'enabled'", 'enabled'],
  ];

  it.each(OFF_VALUES)('isAutomatedRemediationEnabled() is false for %s', (_label, value) => {
    if (value === undefined) delete process.env.ENABLE_AUTOMATED_REMEDIATION;
    else process.env.ENABLE_AUTOMATED_REMEDIATION = value;
    expect(isAutomatedRemediationEnabled()).toBe(false);
  });

  const cases = OFF_VALUES.flatMap(([label, value]) =>
    (['execute', 'rollback'] as const).flatMap((operation) => ALL_ACTIONS.map((action) => [label, value, operation, action] as const))
  );

  it.each(cases)('flag %s: %s of %s is refused with no credentials, no AWS call and no database write', async (_label, value, operation, action) => {
    if (value === undefined) delete process.env.ENABLE_AUTOMATED_REMEDIATION;
    else process.env.ENABLE_AUTOMATED_REMEDIATION = value;
    const pool = fakePool(workflowRow({ action_type: action, status: statusFor(operation) }));
    const service = new RemediationService(pool, { record: jest.fn() });

    await expect(service[operation]('wf-containment', ORG, USER)).rejects.toThrow(
      action === 'stop_instance' ? /^DRY_RUN_MODE:/ : /^ACTION_UNAVAILABLE:/
    );

    expectNoCredentialsAndNoAws();
    expect(dbWrites(pool)).toEqual([]);
  });
});

// ─── B ───────────────────────────────────────────────────────────────────────

describe('B. only stop_instance is allowed (kill-switch ON)', () => {
  it.each(REFUSED_ACTIONS)('create %s: refused before any database or AWS call', async (action) => {
    const pool = fakePool(workflowRow({ action_type: action }));
    await expect(
      new RemediationService(pool, { record: jest.fn() }).createWorkflow(ORG, {
        resourceId: INSTANCE, resourceType: 'EC2', actionType: action, actionParams: {}, estimatedSavings: 1, riskLevel: 'low',
      })
    ).rejects.toThrow(/^ACTION_UNAVAILABLE:/);
    expect(pool.query).not.toHaveBeenCalled();
    expectNoCredentialsAndNoAws();
  });

  it.each(['terminate_instance', 'delete_bucket', '__proto__', 'constructor', 'toString', 'STOP_INSTANCE', ' stop_instance', ''])(
    'an unknown action %p is refused, never treated as allowed',
    (action) => {
      expect(() => assertActionAvailable(action)).toThrow(/^ACTION_UNAVAILABLE: This remediation action isn't available\.$/);
    }
  );

  it.each(
    REFUSED_ACTIONS.flatMap((action) => (['approve', 'execute', 'rollback'] as const).map((operation) => [operation, action] as const))
  )('%s of a stored %s workflow: refused with no credentials, no AWS call and no database write', async (operation, action) => {
    const pool = fakePool(workflowRow({ action_type: action, status: statusFor(operation) }));

    await expect(new RemediationService(pool, { record: jest.fn() })[operation]('wf-containment', ORG, USER)).rejects.toThrow(/^ACTION_UNAVAILABLE:/);

    expectNoCredentialsAndNoAws();
    expect(dbWrites(pool)).toEqual([]);
  });

  it('every refusal is a fixed sentence the routes may show', () => {
    for (const action of REFUSED_ACTIONS) {
      let message = '';
      try {
        assertActionAvailable(action);
      } catch (err: any) {
        message = err.message;
      }
      expect(message).toMatch(/^ACTION_UNAVAILABLE: /);
      expect(publicRemediationMessage(new Error(message), 'fallback')).toBe(message);
    }
  });
});

// ─── C ───────────────────────────────────────────────────────────────────────

describe('C. self-protection fails closed', () => {
  const MISSING: Array<[string, Record<string, string | undefined>]> = [
    ['both unset', { DEVCONTROL_PROD_INSTANCE_ID: undefined, DEVCONTROL_OPERATIONAL_ORG_ID: undefined }],
    ['instance id unset', { DEVCONTROL_PROD_INSTANCE_ID: undefined }],
    ['org id unset', { DEVCONTROL_OPERATIONAL_ORG_ID: undefined }],
    ['instance id blank', { DEVCONTROL_PROD_INSTANCE_ID: '' }],
    ['org id whitespace', { DEVCONTROL_OPERATIONAL_ORG_ID: '   ' }],
  ];

  it.each(
    MISSING.flatMap(([label, env]) => (['execute', 'rollback'] as const).map((operation) => [label, env, operation] as const))
  )('%s: %s refused before credentials, AWS or any write; the caller sees only the fixed sentence', async (_label, env, operation) => {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    const pool = fakePool(workflowRow({ status: statusFor(operation) }));

    const attempt = new RemediationService(pool, { record: jest.fn() })[operation]('wf-containment', ORG, USER);

    await expect(attempt).rejects.toThrow(/^REMEDIATION_BLOCKED: Unable to verify the target is not DevControl operational infrastructure \(.*not set\)$/);
    await attempt.catch((err) => expect(publicRemediationMessage(err, 'fallback')).toBe(SELF_PROTECTION_PUBLIC_MESSAGE));
    expectNoCredentialsAndNoAws();
    expect(dbWrites(pool)).toEqual([]);
  });

  it.each(['execute', 'rollback'] as const)('%s: a padded variable still matches the protected instance, even with the kill-switch off', async (operation) => {
    delete process.env.ENABLE_AUTOMATED_REMEDIATION;
    process.env.DEVCONTROL_PROD_INSTANCE_ID = `  ${INSTANCE}\n`;
    const pool = fakePool(workflowRow({ status: statusFor(operation) }));

    await expect(new RemediationService(pool, { record: jest.fn() })[operation]('wf-containment', ORG, USER)).rejects.toThrow(
      /^REMEDIATION_BLOCKED: Cannot execute automated actions against DevControl operational infrastructure \(resource_id matches DEVCONTROL_PROD_INSTANCE_ID\)/
    );
    expectNoCredentialsAndNoAws();
  });

  it('a padded variable still matches the operational organization', async () => {
    process.env.DEVCONTROL_OPERATIONAL_ORG_ID = ` ${ORG} `;
    const pool = fakePool(workflowRow());

    await expect(new RemediationService(pool, { record: jest.fn() }).execute('wf-containment', ORG, USER)).rejects.toThrow(
      /organization_id matches DEVCONTROL_OPERATIONAL_ORG_ID/
    );
    expectNoCredentialsAndNoAws();
  });

  it('the placeholders used across the suite match neither the test instance nor the test organization', () => {
    expect(PLACEHOLDER_PROTECTED_INSTANCE_ID).not.toBe(INSTANCE);
    expect(PLACEHOLDER_OPERATIONAL_ORG_ID).not.toBe(ORG);
  });
});

// ─── D ───────────────────────────────────────────────────────────────────────

describe('D. the live tag guard: devcontrol:protect, App=DevControl, unreadable targets', () => {
  const PROTECT_TAGS: Array<[string, Array<{ Key?: string; Value?: string }>]> = [
    ['devcontrol:protect=true', [{ Key: 'devcontrol:protect', Value: 'true' }]],
    ['devcontrol:protect=false (any value protects)', [{ Key: 'devcontrol:protect', Value: 'false' }]],
    ['devcontrol:protect with an empty value', [{ Key: 'devcontrol:protect', Value: '' }]],
    ['devcontrol:protect with no value', [{ Key: 'devcontrol:protect' }]],
    ['DevControl:Protect (key case)', [{ Key: 'DevControl:Protect', Value: 'yes' }]],
    [' devcontrol:protect  (key padding)', [{ Key: ' devcontrol:protect ', Value: 'x' }]],
    ['among other tags', [{ Key: 'Name', Value: 'web' }, { Key: 'devcontrol:protect', Value: '1' }, { Key: 'env', Value: 'prod' }]],
  ];

  it.each(PROTECT_TAGS)('execute: %s -> refused after the tag read, no snapshot, no stop', async (_label, tags) => {
    instanceTags = tags;
    const pool = fakePool(workflowRow());

    const attempt = new RemediationService(pool, { record: jest.fn() }).execute('wf-containment', ORG, USER);

    await expect(attempt).rejects.toThrow(PROTECTED_RESOURCE_MESSAGE);
    await attempt.catch((err) => expect(publicRemediationMessage(err, 'fallback')).toBe(PROTECTED_RESOURCE_MESSAGE));
    expect(ec2Commands(DescribeInstancesCommand)).toHaveLength(1);
    expect(ec2Commands(DescribeInstancesCommand)[0].input.InstanceIds).toEqual([INSTANCE]);
    expectNoAwsWrite();
  });

  it.each(PROTECT_TAGS)('rollback: %s -> refused after the tag read, no start', async (_label, tags) => {
    instanceTags = tags;
    const pool = fakePool(workflowRow({ status: 'completed' }));

    await expect(new RemediationService(pool, { record: jest.fn() }).rollback('wf-containment', ORG, USER)).rejects.toThrow(PROTECTED_RESOURCE_MESSAGE);
    expectNoAwsWrite();
    expect(dbWrites(pool).some((sql) => /rolled_back/.test(sql))).toBe(false);
  });

  it.each(['execute', 'rollback'] as const)('%s: App=DevControl still blocks', async (operation) => {
    instanceTags = [{ Key: 'App', Value: 'DevControl' }];
    const pool = fakePool(workflowRow({ status: statusFor(operation) }));

    await expect(new RemediationService(pool, { record: jest.fn() })[operation]('wf-containment', ORG, USER)).rejects.toThrow(/App=DevControl present/);
    expectNoAwsWrite();
  });

  it.each(['execute', 'rollback'] as const)('%s: an instance the lookup does not return is refused (tags unreadable)', async (operation) => {
    instanceTags = null;
    const pool = fakePool(workflowRow({ status: statusFor(operation) }));

    await expect(new RemediationService(pool, { record: jest.fn() })[operation]('wf-containment', ORG, USER)).rejects.toThrow(
      /^REMEDIATION_BLOCKED: Unable to verify .*tag lookup failed: instance not returned/
    );
    expectNoAwsWrite();
  });

  it('the tag guard refuses a target that is not an EC2 instance ID', async () => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });
    await expect((service as any).assertNotDevControlInfrastructureByTag(new EC2Client({ region: 'us-east-1' }), 'vol-0aaaaaaaaaaaaaaaa')).rejects.toThrow(
      /^REMEDIATION_BLOCKED: Unable to verify .*not an EC2 instance ID/
    );
    expect(ec2Send).not.toHaveBeenCalled();
  });

  it.each([
    ['a different key', [{ Key: 'devcontrol:protected', Value: 'true' }]],
    ['the words as a value', [{ Key: 'Name', Value: 'devcontrol:protect' }]],
  ])('negative control: %s does not protect (the stop is sent)', async (_label, tags) => {
    instanceTags = tags;
    const pool = fakePool(workflowRow());

    await new RemediationService(pool, { record: jest.fn() }).execute('wf-containment', ORG, USER);

    expect(ec2Commands(StopInstancesCommand)).toHaveLength(1);
  });
});

// ─── E ───────────────────────────────────────────────────────────────────────

describe('E. rows written before PR-0 are never approved, executed or rolled back', () => {
  const LEGACY_PARAMS: Array<[string, Record<string, unknown> | null]> = [
    ['no marker', { resource_id: INSTANCE, region: 'us-east-1' }],
    ['marker 0', { resource_id: INSTANCE, region: 'us-east-1', [WORKFLOW_GENERATION_KEY]: 0 }],
    ["marker '1' (a string)", { resource_id: INSTANCE, region: 'us-east-1', [WORKFLOW_GENERATION_KEY]: String(CURRENT_WORKFLOW_GENERATION) }],
    ['a later generation', { resource_id: INSTANCE, region: 'us-east-1', [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION + 1 }],
    ['only a near-miss spelling (workflowGeneration: 1)', { resource_id: INSTANCE, region: 'us-east-1', workflowGeneration: CURRENT_WORKFLOW_GENERATION }],
    ['the marker nested, not at the top', { resource_id: INSTANCE, region: 'us-east-1', meta: { [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION } }],
    ['no action_params at all', null],
  ];

  it.each(
    LEGACY_PARAMS.flatMap(([label, params]) => (['approve', 'execute', 'rollback'] as const).map((operation) => [label, params, operation] as const))
  )('%s: %s refused, no credentials, no AWS call, no database write', async (_label, params, operation) => {
    const pool = fakePool(workflowRow({ action_params: params, status: statusFor(operation) }));

    const attempt = new RemediationService(pool, { record: jest.fn() })[operation]('wf-containment', ORG, USER);

    // A row with no action_params at all is refused by the target check first; either way nothing runs.
    await expect(attempt).rejects.toThrow(params === null ? /^REMEDIATION_BLOCKED:/ : LEGACY_WORKFLOW_MESSAGE);
    expectNoCredentialsAndNoAws();
    expect(dbWrites(pool)).toEqual([]);
  });

  it('the legacy refusal is a fixed sentence the caller may see', () => {
    expect(publicRemediationMessage(new Error(LEGACY_WORKFLOW_MESSAGE), 'fallback')).toBe(LEGACY_WORKFLOW_MESSAGE);
  });

  it('a legacy pending row can still be rejected (closing it is always safe)', async () => {
    const pool = fakePool(workflowRow({ action_params: { resource_id: INSTANCE, region: 'us-east-1' }, status: 'pending_approval' }));

    await new RemediationService(pool, { record: jest.fn() }).reject('wf-containment', ORG, USER, 'old row');

    expect(dbWrites(pool)).toEqual(['UPDATE remediation_workflows SET', 'INSERT INTO remediation_audit_log']);
    expectNoCredentialsAndNoAws();
  });

  it.each([{}, { [WORKFLOW_GENERATION_KEY]: 99 }, { [WORKFLOW_GENERATION_KEY]: 0 }, { [WORKFLOW_GENERATION_KEY]: 'x' }])(
    'createWorkflow stamps the current generation whatever the caller sent (%p)',
    async (actionParams) => {
      const pool = fakePool(workflowRow({ status: 'pending_approval' }));

      await new RemediationService(pool, { record: jest.fn() }).createWorkflow(ORG, {
        recommendationId: 'rec-containment', resourceId: INSTANCE, resourceType: 'EC2', actionType: 'stop_instance',
        actionParams, estimatedSavings: 1, riskLevel: 'low',
      });

      const insert = pool.query.mock.calls.find(([sql]: [string]) => /INSERT INTO remediation_workflows/.test(sql));
      expect(JSON.parse(insert[1][5])[WORKFLOW_GENERATION_KEY]).toBe(CURRENT_WORKFLOW_GENERATION);
    }
  );
});

// ─── F ───────────────────────────────────────────────────────────────────────

describe('F. the chokepoints re-check on their own', () => {
  const guard = (overrides: Record<string, unknown> = {}, operation: 'execute' | 'rollback' = 'execute') => ({
    workflow: workflowRow(overrides),
    operation,
  });

  it.each([undefined, 'false', 'TRUE'])('sendWrite() with the kill-switch %p sends nothing', async (value) => {
    if (value === undefined) delete process.env.ENABLE_AUTOMATED_REMEDIATION;
    else process.env.ENABLE_AUTOMATED_REMEDIATION = value;
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });
    const client = { send: jest.fn() };

    await expect((service as any).sendWrite(guard(), client, new StopInstancesCommand({ InstanceIds: [INSTANCE] }))).rejects.toThrow(/^DRY_RUN_MODE:/);
    expect(client.send).not.toHaveBeenCalled();
  });

  it.each([
    ['TerminateInstances for a stop', guard(), new TerminateInstancesCommand({ InstanceIds: [INSTANCE] })],
    ['DeleteVolume for a stop', guard(), new DeleteVolumeCommand({ VolumeId: 'vol-0aaaaaaaaaaaaaaaa' })],
    ['StartInstances to execute a stop', guard(), new StartInstancesCommand({ InstanceIds: [INSTANCE] })],
    ['StopInstances to roll back a stop', guard({}, 'rollback'), new StopInstancesCommand({ InstanceIds: [INSTANCE] })],
    ['CreateSnapshot to roll back a stop', guard({}, 'rollback'), new CreateSnapshotCommand({ VolumeId: 'vol-0aaaaaaaaaaaaaaaa' })],
  ])('sendWrite() refuses %s without sending it', async (_label, writeGuard, command) => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });
    const client = { send: jest.fn() };

    await expect((service as any).sendWrite(writeGuard, client, command)).rejects.toThrow(WRITE_NOT_ALLOWED_MESSAGE);
    expect(client.send).not.toHaveBeenCalled();
  });

  it.each([
    ['a plain object', {}],
    ['an object with no prototype', Object.create(null)],
    ['a look-alike with a name property', { name: 'StopInstancesCommand', input: { InstanceIds: [INSTANCE] } }],
  ])('sendWrite() refuses %s in place of a command', async (_label, command) => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });
    const client = { send: jest.fn() };

    await expect((service as any).sendWrite(guard(), client, command)).rejects.toThrow(WRITE_NOT_ALLOWED_MESSAGE);
    expect(client.send).not.toHaveBeenCalled();
  });

  it.each(REFUSED_ACTIONS)('sendWrite() refuses any write for a %s workflow', async (action) => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });
    const client = { send: jest.fn() };

    await expect((service as any).sendWrite(guard({ action_type: action }), client, new StopInstancesCommand({ InstanceIds: [INSTANCE] }))).rejects.toThrow(/^ACTION_UNAVAILABLE:/);
    expect(client.send).not.toHaveBeenCalled();
  });

  it('sendWrite() refuses a legacy row and an unconfigured self-protection', async () => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });
    const client = { send: jest.fn() };
    const stop = () => new StopInstancesCommand({ InstanceIds: [INSTANCE] });

    await expect((service as any).sendWrite(guard({ action_params: { resource_id: INSTANCE, region: 'us-east-1' } }), client, stop())).rejects.toThrow(LEGACY_WORKFLOW_MESSAGE);
    delete process.env.DEVCONTROL_OPERATIONAL_ORG_ID;
    await expect((service as any).sendWrite(guard(), client, stop())).rejects.toThrow(/^REMEDIATION_BLOCKED: Unable to verify/);
    expect(client.send).not.toHaveBeenCalled();
  });

  it.each([undefined, 'false'])('getAWSCredentials() with the kill-switch %p reads no account and calls no STS', async (value) => {
    if (value === undefined) delete process.env.ENABLE_AUTOMATED_REMEDIATION;
    else process.env.ENABLE_AUTOMATED_REMEDIATION = value;
    const pool = fakePool(workflowRow());
    const service = new RemediationService(pool, { record: jest.fn() });

    await expect((service as any).getAWSCredentials(workflowRow(), 'execute')).rejects.toThrow(/^DRY_RUN_MODE:/);
    expect(pool.query).not.toHaveBeenCalled();
    expectNoCredentialsAndNoAws();
  });

  it('getAWSCredentials() refuses a non-allowed action and a legacy row before STS', async () => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });

    await expect((service as any).getAWSCredentials(workflowRow({ action_type: 'delete_snapshot' }), 'execute')).rejects.toThrow(/^ACTION_UNAVAILABLE:/);
    await expect((service as any).getAWSCredentials(workflowRow({ action_params: { resource_id: INSTANCE } }), 'rollback')).rejects.toThrow(LEGACY_WORKFLOW_MESSAGE);
    expectNoCredentialsAndNoAws();
  });

  it('dispatchAction() refuses without a write guard, or with one for another action', async () => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });
    const stop = jest.spyOn(service as any, 'stopInstance');
    const creds = { accessKeyId: 'x', secretAccessKey: 'y', sessionToken: 'z' };
    const params = workflowRow().action_params;

    await expect((service as any).dispatchAction('stop_instance', creds, params, '', 'wf-containment')).rejects.toThrow(WRITE_NOT_ALLOWED_MESSAGE);
    await expect(
      (service as any).dispatchAction('stop_instance', creds, params, '', 'wf-containment', guard({ action_type: 'delete_snapshot' }))
    ).rejects.toThrow(WRITE_NOT_ALLOWED_MESSAGE);
    expect(stop).not.toHaveBeenCalled();
    expectNoCredentialsAndNoAws();
  });

  it('execute: the kill-switch turned off after the gate passed (during the handler’s read) stops the write', async () => {
    // Describe #1 is the tag guard; #2 is stopInstance's root-volume read, after dispatch's own gate.
    onDescribe = (count) => {
      if (count === 2) process.env.ENABLE_AUTOMATED_REMEDIATION = 'false';
    };
    const pool = fakePool(workflowRow());

    await expect(new RemediationService(pool, { record: jest.fn() }).execute('wf-containment', ORG, USER)).rejects.toThrow(/^DRY_RUN_MODE:/);

    expect(ec2Commands(DescribeInstancesCommand)).toHaveLength(2);
    expectNoAwsWrite();
  });

  it('execute: the execution role withdrawn after the gate passed (during the handler’s read) stops the write', async () => {
    onDescribe = (count) => {
      if (count === 2) executionRole.mockReturnValue(false);
    };
    const pool = fakePool(workflowRow());

    await expect(new RemediationService(pool, { record: jest.fn() }).execute('wf-containment', ORG, USER)).rejects.toThrow(EXECUTION_ROLE_MISSING_MESSAGE);

    expect(ec2Commands(DescribeInstancesCommand)).toHaveLength(2);
    expectNoAwsWrite();
  });

  it('rollback: the kill-switch turned off during the tag read stops the start', async () => {
    onDescribe = () => {
      process.env.ENABLE_AUTOMATED_REMEDIATION = 'false';
    };
    const pool = fakePool(workflowRow({ status: 'completed' }));

    await expect(new RemediationService(pool, { record: jest.fn() }).rollback('wf-containment', ORG, USER)).rejects.toThrow(/^DRY_RUN_MODE:/);
    expectNoAwsWrite();
  });
});

// ─── G ───────────────────────────────────────────────────────────────────────

describe('G. volume deletion and false rollback (stage-a.md R2, R8)', () => {
  /** Calls the (refused) volume handler directly, with sendWrite passing straight to the client, to test its own logic. */
  function volumeHandler(snapshot: () => Promise<unknown>) {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });
    jest.spyOn(service as any, 'sendWrite').mockImplementation(async (_guard: any, client: any, command: any) => client.send(command));
    ec2Send.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeVolumesCommand) return { Volumes: [{ VolumeId: 'vol-0aaaaaaaaaaaaaaaa', Attachments: [] }] } as any;
      if (command instanceof CreateSnapshotCommand) return snapshot() as any;
      return {} as any;
    });
    const params = { resource_id: 'vol-0aaaaaaaaaaaaaaaa', region: 'us-east-1' };
    const writeGuard = { workflow: workflowRow({ action_type: 'delete_unattached_volume' }), operation: 'execute' };
    return (service as any).deleteUnattachedVolume({ accessKeyId: 'x', secretAccessKey: 'y', sessionToken: 'z' }, params, '', 'wf-containment', writeGuard);
  }

  it('a failed safety snapshot: the volume is not deleted', async () => {
    await expect(volumeHandler(async () => { throw new Error('snapshot quota'); })).rejects.toThrow(VOLUME_SNAPSHOT_FAILED_MESSAGE);
    expect(ec2Commands(CreateSnapshotCommand)).toHaveLength(1);
    expect(ec2Commands(DeleteVolumeCommand)).toHaveLength(0);
  });

  it('a snapshot call that returns no snapshot id: the volume is not deleted', async () => {
    await expect(volumeHandler(async () => ({}))).rejects.toThrow(VOLUME_SNAPSHOT_FAILED_MESSAGE);
    expect(ec2Commands(DeleteVolumeCommand)).toHaveLength(0);
  });

  it('negative control: with a snapshot, the handler would delete (it is only reachable once the action is allowed)', async () => {
    await volumeHandler(async () => ({ SnapshotId: 'snap-0aaaaaaaaaaaaaaaa' }));
    expect(ec2Commands(DeleteVolumeCommand)).toHaveLength(1);
  });

  it('the volume handler’s own writes are refused by the chokepoint while the action is not allowed', async () => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() });
    ec2Send.mockImplementation(async (command: unknown) =>
      (command instanceof DescribeVolumesCommand ? { Volumes: [{ VolumeId: 'vol-0aaaaaaaaaaaaaaaa', Attachments: [] }] } : {}) as any
    );
    const writeGuard = { workflow: workflowRow({ action_type: 'delete_unattached_volume' }), operation: 'execute' };

    await expect(
      (service as any).deleteUnattachedVolume({ accessKeyId: 'x', secretAccessKey: 'y', sessionToken: 'z' }, { resource_id: 'vol-0aaaaaaaaaaaaaaaa', region: 'us-east-1' }, '', 'wf-containment', writeGuard)
    ).rejects.toThrow(VOLUME_SNAPSHOT_FAILED_MESSAGE);
    expectNoAwsWrite();
  });

  it.each(REFUSED_ACTIONS)('a completed %s workflow is never "rolled back"', async (action) => {
    const pool = fakePool(workflowRow({ action_type: action, status: 'completed', rollback_available: true, rollback_snapshot_id: 'snap-0aaaaaaaaaaaaaaaa' }));

    await expect(new RemediationService(pool, { record: jest.fn() }).rollback('wf-containment', ORG, USER)).rejects.toThrow(/^ACTION_UNAVAILABLE:/);
    expect(dbWrites(pool)).toEqual([]);
    expectNoCredentialsAndNoAws();
  });
});

// ─── H ───────────────────────────────────────────────────────────────────────

describe('H. positive control: every gate satisfied', () => {
  it('execute stops the instance once, through STS, and completes', async () => {
    const pool = fakePool(workflowRow());

    await new RemediationService(pool, { record: jest.fn() }).execute('wf-containment', ORG, USER);

    expect(assumeRole).toHaveBeenCalledTimes(1);
    const stops = ec2Commands(StopInstancesCommand);
    expect(stops).toHaveLength(1);
    expect(stops[0].input.InstanceIds).toEqual([INSTANCE]);
    expect(pool.query.mock.calls.some(([sql, values]: [string, unknown[]]) => /UPDATE remediation_workflows/.test(sql) && values[0] === 'completed')).toBe(true);
  });

  it('rollback starts the instance once and records rolled_back', async () => {
    const pool = fakePool(workflowRow({ status: 'completed' }));

    await new RemediationService(pool, { record: jest.fn() }).rollback('wf-containment', ORG, USER);

    const starts = ec2Commands(StartInstancesCommand);
    expect(starts).toHaveLength(1);
    expect(starts[0].input.InstanceIds).toEqual([INSTANCE]);
    expect(pool.query.mock.calls.some(([sql, values]: [string, unknown[]]) => /UPDATE remediation_workflows/.test(sql) && values[0] === 'rolled_back')).toBe(true);
  });

  it('a stop AWS refuses: the audit trail takes a code, never the AWS text (PR-P)', async () => {
    const text = 'User: arn:aws:sts::111122223333:assumed-role/x/s is not authorized to perform: ec2:StopInstances';
    ec2Send.mockImplementation(async (command: unknown) => {
      if (command instanceof StopInstancesCommand) throw Object.assign(new Error(text), { name: 'UnauthorizedOperation', $metadata: { httpStatusCode: 403 } });
      return command instanceof DescribeInstancesCommand ? { Reservations: [{ Instances: [{ Tags: [] }] }] } : {};
    });
    const pool = fakePool(workflowRow());

    await expect(new RemediationService(pool, { record: jest.fn() }).execute('wf-containment', ORG, USER)).rejects.toThrow(text);

    const trail = pool.query.mock.calls.filter(([sql]: [string]) => /INSERT INTO remediation_audit_log/.test(sql));
    expect(trail[trail.length - 1][1]).toContain('Execution failed [access_denied]');
    expect(JSON.stringify(trail)).not.toContain('not authorized');
  });
});

// ─── I ───────────────────────────────────────────────────────────────────────

describe('I. no dedicated execution role, no execution (the read role is never used to write)', () => {
  // The real check: no stand-in. The kill-switch is ON (beforeEach), self-protection is
  // configured, the action is allowed, the target bound and the row current -- the same
  // workflow section H executes once the stand-in is in place.
  beforeEach(() => executionRole.mockRestore());

  it('no organization has a dedicated execution role yet', () => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() }) as any;
    for (const organization_id of [ORG, PLACEHOLDER_OPERATIONAL_ORG_ID, '00000000-0000-4000-8000-00000000000a', '']) {
      expect(service.hasDedicatedExecutionRole(workflowRow({ organization_id }))).toBe(false);
    }
  });

  it.each(['execute', 'rollback'] as const)(
    'flag true and every other gate satisfied: %s is still refused, with no credentials, no AWS call and no database write',
    async (operation) => {
      expect(process.env.ENABLE_AUTOMATED_REMEDIATION).toBe('true');
      const pool = fakePool(workflowRow({ status: statusFor(operation) }));

      await expect(new RemediationService(pool, { record: jest.fn() })[operation]('wf-containment', ORG, USER)).rejects.toThrow(
        EXECUTION_ROLE_MISSING_MESSAGE
      );

      expectNoCredentialsAndNoAws();
      expect(dbWrites(pool)).toEqual([]);
      expect(pool.query.mock.calls.some(([sql]: [string]) => /FROM aws_accounts/.test(sql))).toBe(false);
    }
  );

  it.each(['execute', 'rollback'] as const)('getAWSCredentials() for %s refuses before reading the account or calling STS', async (operation) => {
    const pool = fakePool(workflowRow());

    await expect((new RemediationService(pool, { record: jest.fn() }) as any).getAWSCredentials(workflowRow(), operation)).rejects.toThrow(
      EXECUTION_ROLE_MISSING_MESSAGE
    );
    expect(pool.query).not.toHaveBeenCalled();
    expectNoCredentialsAndNoAws();
  });

  it.each([
    ['execute', new StopInstancesCommand({ InstanceIds: [INSTANCE] })],
    ['execute', new CreateSnapshotCommand({ VolumeId: 'vol-0aaaaaaaaaaaaaaaa' })],
    ['rollback', new StartInstancesCommand({ InstanceIds: [INSTANCE] })],
  ] as const)('sendWrite() refuses an allow-listed %s write and sends nothing', async (operation, command) => {
    const client = { send: jest.fn() };

    await expect(
      (new RemediationService(fakePool(workflowRow()), { record: jest.fn() }) as any).sendWrite({ workflow: workflowRow(), operation }, client, command)
    ).rejects.toThrow(EXECUTION_ROLE_MISSING_MESSAGE);
    expect(client.send).not.toHaveBeenCalled();
  });

  it('dispatchAction() refuses before the stop handler', async () => {
    const service = new RemediationService(fakePool(workflowRow()), { record: jest.fn() }) as any;
    const stop = jest.spyOn(service, 'stopInstance');
    const creds = { accessKeyId: 'x', secretAccessKey: 'y', sessionToken: 'z' };

    await expect(
      service.dispatchAction('stop_instance', creds, workflowRow().action_params, '', 'wf-containment', { workflow: workflowRow(), operation: 'execute' })
    ).rejects.toThrow(EXECUTION_ROLE_MISSING_MESSAGE);
    expect(stop).not.toHaveBeenCalled();
    expectNoCredentialsAndNoAws();
  });

  it('it is the last gate step: the more specific refusals (legacy row, self-protection unset) still answer first', async () => {
    const legacy = fakePool(workflowRow({ action_params: { resource_id: INSTANCE, region: 'us-east-1' } }));
    await expect(new RemediationService(legacy, { record: jest.fn() }).execute('wf-containment', ORG, USER)).rejects.toThrow(LEGACY_WORKFLOW_MESSAGE);

    delete process.env.DEVCONTROL_PROD_INSTANCE_ID;
    const unconfigured = fakePool(workflowRow());
    await expect(new RemediationService(unconfigured, { record: jest.fn() }).execute('wf-containment', ORG, USER)).rejects.toThrow(
      /^REMEDIATION_BLOCKED: Unable to verify/
    );
    expectNoCredentialsAndNoAws();
  });

  it('the refusal is a fixed sentence the caller may see, naming the missing execution role', () => {
    expect(EXECUTION_ROLE_MISSING_MESSAGE).toMatch(/^REMEDIATION_BLOCKED: No dedicated remediation execution role is configured/);
    expect(publicRemediationMessage(new Error(EXECUTION_ROLE_MISSING_MESSAGE), 'fallback')).toBe(EXECUTION_ROLE_MISSING_MESSAGE);
  });
});

describe('E2. the marker is set by the server only (ruling 2): whatever the caller sends is stripped', () => {
  const insertedParams = (pool: { query: jest.Mock }) => {
    const insert = pool.query.mock.calls.find(([sql]: [string]) => /INSERT INTO remediation_workflows/.test(sql));
    return JSON.parse(insert[1][5]);
  };
  const create = (pool: any, actionParams: Record<string, unknown>) =>
    new RemediationService(pool, { record: jest.fn() }).createWorkflow(ORG, {
      recommendationId: 'rec-containment', resourceId: INSTANCE, resourceType: 'EC2', actionType: 'stop_instance',
      actionParams, estimatedSavings: 1, riskLevel: 'low',
    });

  it.each([
    ['the marker itself, current value', { [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION }],
    ['camelCase', { workflowGeneration: 1 }],
    ['upper case', { WORKFLOW_GENERATION: 1 }],
    ['kebab case', { 'workflow-generation': 1 }],
    ['padded', { ' workflow_generation ': 1 }],
    ['nested in an object', { meta: { workflow_generation: 1, keep: 'x' } }],
    ['nested in an array', { list: [{ workflowGeneration: 1, keep: 'y' }] }],
  ])('%s: stored params carry only the server-set marker', async (_label, supplied) => {
    const pool = fakePool(workflowRow({ status: 'pending_approval' }));

    await create(pool, supplied as Record<string, unknown>);

    const stored = insertedParams(pool);
    expect(stored[WORKFLOW_GENERATION_KEY]).toBe(CURRENT_WORKFLOW_GENERATION);
    const markerKeys: string[] = [];
    const walk = (value: unknown, at: string) => {
      if (Array.isArray(value)) value.forEach((inner, i) => walk(inner, `${at}[${i}]`));
      else if (value && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value)) {
          if (key.replace(/[^a-z0-9]/gi, '').toLowerCase() === 'workflowgeneration') markerKeys.push(`${at}.${key}`);
          walk(inner, `${at}.${key}`);
        }
      }
    };
    walk(stored, '$');
    expect(markerKeys).toEqual([`$.${WORKFLOW_GENERATION_KEY}`]);
  });

  // Second layer, on its own: createWorkflow strips first, so the stamp never sees a
  // caller marker there; if the strip were ever lost, the stamp must still win.
  it.each([99, 0, '1', null])('the stamp alone overwrites a marker already present (%p)', (value) => {
    expect(stampWorkflowGeneration({ [WORKFLOW_GENERATION_KEY]: value, keep: 'x' })).toEqual({
      keep: 'x', [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION,
    });
  });

  it('other caller fields are kept (only marker keys are stripped)', async () => {
    const pool = fakePool(workflowRow({ status: 'pending_approval' }));

    await create(pool, { note: 'kept', meta: { workflow_generation: 1, keep: 'x' }, list: [{ keep: 'y', workflowGeneration: 1 }] });

    expect(insertedParams(pool)).toEqual({
      note: 'kept', meta: { keep: 'x' }, list: [{ keep: 'y' }],
      resource_id: INSTANCE, region: 'us-east-1', [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION,
    });
  });
});

// ─── E3 ──────────────────────────────────────────────────────────────────────

describe('E3. own properties only (review N-2): no inherited marker, no prototype keys from the caller', () => {
  const inheritedMarker = () => {
    const params = Object.create({ [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION });
    params.resource_id = INSTANCE;
    params.region = 'us-east-1';
    return params as Record<string, unknown>;
  };

  it('a marker inherited through the prototype chain is not the row\'s marker', () => {
    expect(inheritedMarker()[WORKFLOW_GENERATION_KEY]).toBe(CURRENT_WORKFLOW_GENERATION); // readable, but not own
    expect(isCurrentGenerationWorkflow({ action_params: inheritedMarker() })).toBe(false);
    expect(isCurrentGenerationWorkflow({ action_params: Object.create({ [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION }) })).toBe(false);
  });

  it('an own marker is current, also on an object with no prototype', () => {
    expect(isCurrentGenerationWorkflow({ action_params: { [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION } })).toBe(true);
    const bare = Object.create(null);
    bare[WORKFLOW_GENERATION_KEY] = CURRENT_WORKFLOW_GENERATION;
    expect(isCurrentGenerationWorkflow({ action_params: bare })).toBe(true);
  });

  it.each(['approve', 'execute', 'rollback'] as const)('a row whose marker is only inherited: %s refused as legacy, no credentials, no AWS call, no database write', async (operation) => {
    const pool = fakePool(workflowRow({ action_params: inheritedMarker(), status: statusFor(operation) }));

    const attempt = new RemediationService(pool, { record: jest.fn() })[operation]('wf-containment', ORG, USER);

    await expect(attempt).rejects.toThrow(LEGACY_WORKFLOW_MESSAGE);
    expectNoCredentialsAndNoAws();
    expect(dbWrites(pool)).toEqual([]);
  });

  // JSON.parse makes "__proto__" an own key; assigning it would set the copy's prototype instead.
  const CALLER_JSON =
    '{"__proto__":{"workflow_generation":1,"region":"us-west-2"},"constructor":{"prototype":{"workflow_generation":1}},' +
    '"prototype":{"workflow_generation":1},"keep":"x","meta":{"__proto__":{"z":1},"keep":"y"},"list":[{"constructor":1,"keep":"z"}]}';

  it('the strip drops "__proto__", "constructor" and "prototype" keys at any depth instead of assigning through them', () => {
    const parsed = JSON.parse(CALLER_JSON);
    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true); // the input really has the own key

    const out = stripWorkflowGenerationMarkers(parsed);

    expect(out).toEqual({ keep: 'x', meta: { keep: 'y' }, list: [{ keep: 'z' }] });
    expect(Object.keys(out)).toEqual(['keep', 'meta', 'list']);
    for (const object of [out, out.meta, out.list[0]]) {
      expect(Object.getPrototypeOf(object)).toBe(Object.prototype);
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        expect(Object.prototype.hasOwnProperty.call(object, key)).toBe(false);
      }
    }
    expect(out[WORKFLOW_GENERATION_KEY]).toBeUndefined(); // nothing inherited either
    expect(out.region).toBeUndefined();
    expect(({} as Record<string, unknown>)[WORKFLOW_GENERATION_KEY]).toBeUndefined(); // no global pollution
  });

  it('createWorkflow with those keys stores only the caller\'s plain fields, the server target/region and the server marker', async () => {
    const pool = fakePool(workflowRow({ status: 'pending_approval' }));

    await new RemediationService(pool, { record: jest.fn() }).createWorkflow(ORG, {
      recommendationId: 'rec-containment', resourceId: INSTANCE, resourceType: 'EC2', actionType: 'stop_instance',
      actionParams: JSON.parse(CALLER_JSON), estimatedSavings: 1, riskLevel: 'low',
    });

    const insert = pool.query.mock.calls.find(([sql]: [string]) => /INSERT INTO remediation_workflows/.test(sql));
    expect(JSON.parse(insert[1][5])).toEqual({
      keep: 'x', meta: { keep: 'y' }, list: [{ keep: 'z' }],
      resource_id: INSTANCE, region: 'us-east-1', [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION,
    });
  });
});
