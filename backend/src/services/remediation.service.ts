/**
 * Remediation Service
 * Executes approved remediation actions against real AWS resources.
 *
 * IMPORTANT: This service only runs after explicit human approval.
 * No AWS resource is ever touched without status === 'approved'.
 */

import { Pool } from 'pg';
import { assumeRoleAsPlatform } from './platform-sts';
import { AwsConnectionIncompleteError } from './aws-connection-failure';
import { activeWorkspaceGuard } from '../organizations/active-workspace';
import { countEligibleAwsAccounts, findEligibleAwsAccount, type AwsAccountRow } from '../repositories/aws-accounts.repository';
import { stampAwsAccount } from '../config/aws-account-scope';
import { withOrgTransaction } from './github-app/db';
import { regionFromLocationConstraint } from './s3-bucket-tags.util';
import { createAuditEventWriter, type AuditEvent, type AuditRequestContext } from './auditEvents.service';
import { auditErrorCode, executionFailedNote } from './audit-privacy';
import { reportError, storedError } from './error-reference';
import {
  STOP_NOT_ELIGIBLE_PREFIX,
  STOP_NOT_ELIGIBLE_PUBLIC_MESSAGE,
  isStopRefusal,
  judgeStopEligibility,
  readStopFinding,
  type StopFindingRow,
} from './stop-instance-eligibility';
import {
  EC2Client,
  StopInstancesCommand,
  StartInstancesCommand,
  ModifyInstanceAttributeCommand,
  DeleteSnapshotCommand,
  DeleteVolumeCommand,
  CreateSnapshotCommand,
  ReleaseAddressCommand,
  DescribeInstancesCommand,
  DescribeVolumesCommand,
} from '@aws-sdk/client-ec2';
import {
  S3Client,
  PutBucketLifecycleConfigurationCommand,
} from '@aws-sdk/client-s3';
import {
  RDSClient,
  ModifyDBInstanceCommand,
} from '@aws-sdk/client-rds';

export type ActionType =
  | 'stop_instance'
  | 'rightsize_instance'
  | 'delete_snapshot'
  | 'delete_unattached_volume'
  | 'enable_s3_lifecycle'
  | 'downgrade_rds_instance'
  | 'delete_unused_elasticip';

export type WorkflowStatus =
  | 'pending_approval'
  | 'approved'
  | 'rejected'
  | 'executing'
  | 'completed'
  | 'failed'
  | 'rolled_back';

interface WorkflowRow {
  id: string;
  organization_id: string;
  recommendation_id: string | null;
  resource_id: string;
  resource_type: string;
  action_type: ActionType;
  action_params: Record<string, any>;
  estimated_savings: number;
  risk_level: string;
  status: WorkflowStatus;
  approved_by: string | null;
  approved_at: Date | null;
  executed_by: string | null;
  executed_at: Date | null;
  completed_at: Date | null;
  execution_log: string | null;
  rollback_available: boolean;
  rollback_snapshot_id: string | null;
  created_at: Date;
  updated_at: Date;
}

// The actions DevControl may create, approve, execute or roll back: an
// allow-list, so an action not named here -- including one added to ActionType
// later, or a string that is not an action at all -- is refused. Founder ruling
// (2026-12-01): stopping an idle EC2 instance is the only action allowed first.
//
// Every other action is refused at create, approve, execute, dispatch and
// rollback, before any status change, credential fetch or AWS call. Their
// implementations are kept, unreachable, for the later PRs that may enable
// them with their own checks (stage-a.md §4, §24):
// - rightsize_instance changes an instance type to a caller-supplied target;
//   DevControl has no validated rightsizing recommendation to base it on.
// - downgrade_rds_instance: its only source, the oversized-RDS detector, was
//   retired for having no utilisation data.
// - delete_snapshot and delete_unused_elasticip cannot be undone.
// - delete_unattached_volume needs a completed, retained snapshot first.
// - enable_s3_lifecycle replaces a bucket's lifecycle rules and expires its
//   objects, with no finding behind it.
export const ACTION_UNAVAILABLE_PREFIX = 'ACTION_UNAVAILABLE:';
export const ALLOWED_ACTIONS: readonly ActionType[] = ['stop_instance'];
const UNAVAILABLE_ACTIONS: Readonly<Record<string, string>> = {
  rightsize_instance:
    'EC2 rightsizing remediation is currently unavailable. DevControl does not yet have a validated rightsizing recommendation to base an instance-type change on.',
  downgrade_rds_instance:
    'RDS instance downgrade remediation is currently unavailable. DevControl does not yet have a validated, utilisation-based RDS sizing recommendation to base an instance-class change on.',
  delete_snapshot:
    "Deleting snapshots isn't available from DevControl. It can't be undone, so it stays a step you take yourself in AWS.",
  delete_unattached_volume:
    "Deleting volumes isn't available from DevControl yet.",
  enable_s3_lifecycle:
    "S3 lifecycle changes aren't available from DevControl. This action would replace the bucket's lifecycle rules and expire its objects.",
  delete_unused_elasticip:
    "Releasing Elastic IPs isn't available from DevControl. It can't be undone, so it stays a step you take yourself in AWS.",
};
const UNKNOWN_ACTION_REASON = "This remediation action isn't available.";

export function isActionAllowed(actionType: unknown): actionType is ActionType {
  return typeof actionType === 'string' && (ALLOWED_ACTIONS as readonly string[]).includes(actionType);
}

export function assertActionAvailable(actionType: string): void {
  if (isActionAllowed(actionType)) return;
  const reason = Object.prototype.hasOwnProperty.call(UNAVAILABLE_ACTIONS, actionType)
    ? UNAVAILABLE_ACTIONS[actionType]
    : UNKNOWN_ACTION_REASON;
  throw new Error(`${ACTION_UNAVAILABLE_PREFIX} ${reason}`);
}

// Rows written before PR-0 (remediation containment) never reach AWS through
// this code. A workflow this code creates carries action_params.workflow_generation
// = CURRENT_WORKFLOW_GENERATION, set by the server only: createWorkflow() first
// strips every marker the caller sent (any spelling, at any depth of
// actionParams), then stamps its own as the last step. approve, execute,
// rollback and every AWS write refuse a row without it. A later PR that changes
// what a workflow must carry raises the number, which retires this PR's rows
// the same way. (PR-1 moves the marker to a server-only column.)
export const WORKFLOW_GENERATION_KEY = 'workflow_generation';
export const CURRENT_WORKFLOW_GENERATION = 1;
export const LEGACY_WORKFLOW_MESSAGE =
  "REMEDIATION_BLOCKED: This workflow was created before DevControl's current safety checks, so it can't be approved, executed or rolled back. No change was made in AWS.";

/** A key that names the marker, whatever its case or separators (workflow_generation, workflowGeneration, WORKFLOW-GENERATION...). */
function isWorkflowGenerationKey(key: string): boolean {
  return key.replace(/[^a-z0-9]/gi, '').toLowerCase() === 'workflowgeneration';
}

/**
 * Keys never copied from the caller: assigning `__proto__` sets the copy's
 * prototype instead of a key, and `constructor`/`prototype` name the same
 * machinery. A request body parsed from JSON can carry them as own keys.
 */
const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** The caller's value with every marker-like key (and every unsafe key) removed, at any depth. */
export function stripWorkflowGenerationMarkers(value: unknown): any {
  if (Array.isArray(value)) return value.map(stripWorkflowGenerationMarkers);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (isWorkflowGenerationKey(key) || UNSAFE_OBJECT_KEYS.has(key)) continue;
    out[key] = stripWorkflowGenerationMarkers(inner);
  }
  return out;
}

export function stampWorkflowGeneration(actionParams: Record<string, any>): Record<string, any> {
  return { ...actionParams, [WORKFLOW_GENERATION_KEY]: CURRENT_WORKFLOW_GENERATION };
}

export function isCurrentGenerationWorkflow(workflow: { action_params?: unknown }): boolean {
  const params = workflow?.action_params;
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return false;
  // Own property only: a marker inherited through the prototype chain is not the row's.
  if (!Object.prototype.hasOwnProperty.call(params, WORKFLOW_GENERATION_KEY)) return false;
  return (params as Record<string, unknown>)[WORKFLOW_GENERATION_KEY] === CURRENT_WORKFLOW_GENERATION;
}

function assertCurrentGeneration(workflow: { action_params?: unknown }): void {
  if (!isCurrentGenerationWorkflow(workflow)) throw new Error(LEGACY_WORKFLOW_MESSAGE);
}

/**
 * D4 (M8 V1-B): the workflow's finding, its resource and the AWS account in use do not
 * agree. Refused before any status change or AWS call. Its message is the answer's text.
 */
export const REMEDIATION_ACCOUNT_MISMATCH_CODE = 'REMEDIATION_ACCOUNT_MISMATCH';
export const REMEDIATION_ACCOUNT_MISMATCH_MESSAGE =
  "This finding isn't in the AWS account DevControl would act in. No change was made in AWS.";

export class RemediationAccountMismatchError extends Error {
  readonly code = REMEDIATION_ACCOUNT_MISMATCH_CODE;

  constructor() {
    super(REMEDIATION_ACCOUNT_MISMATCH_MESSAGE);
    this.name = 'RemediationAccountMismatchError';
  }
}

// DevControl never changes a customer's AWS resources with the read/connection
// role it scans with (founder ruling, 2026-12-01). Execution and rollback need
// a separate execution role configured for the organization. Nothing configures
// one yet (PR-1 builds the role and its per-organization record), so every
// execute and rollback is refused, whatever ENABLE_AUTOMATED_REMEDIATION says.
export const EXECUTION_ROLE_MISSING_MESSAGE =
  "REMEDIATION_BLOCKED: No dedicated remediation execution role is configured for this organization. DevControl doesn't make changes with your read-only connection role, so no change was made in AWS.";

/**
 * Whether the global kill-switch allows real AWS execution: only the exact
 * string 'true'. Read at call time. The one definition of the setting --
 * the execution guard below and anything that reports it both use this.
 */
export function isAutomatedRemediationEnabled(): boolean {
  return process.env.ENABLE_AUTOMATED_REMEDIATION === 'true';
}

// A workflow has one target: resource_id. Every action handler reads its
// target from action_params.resource_id, while the self-protection guards,
// the rollback and the UI read the workflow's resource_id, so the two must
// never differ. bindActionTarget() makes them equal when a workflow is
// created; assertTargetBound() refuses to act on a stored row where they are
// not (rows written before creation enforced this).
export const TARGET_MISMATCH_PREFIX = 'TARGET_MISMATCH:';

export function bindActionTarget(
  resourceId: string,
  actionParams: Record<string, any>
): Record<string, any> {
  if (actionParams.resource_id !== undefined && actionParams.resource_id !== resourceId) {
    throw new Error(`${TARGET_MISMATCH_PREFIX} actionParams.resource_id must match resourceId`);
  }
  return { ...actionParams, resource_id: resourceId };
}

function assertTargetBound(workflow: { resource_id: string; action_params: Record<string, any> }): void {
  if (workflow.action_params?.resource_id !== workflow.resource_id) {
    throw new Error(
      'REMEDIATION_BLOCKED: Workflow action target does not match its resource_id. No AWS action was taken.'
    );
  }
}

// A workflow acts in its resource's region: action_params.region, taken at
// creation from the discovered resource (or, when the resource is not in the
// inventory, its recommendation). Never the platform's environment region, and
// never a region the caller supplied with nothing to confirm it.
// RemediationService.bindTargetRegion() binds it when a workflow is created and
// refuses a region that contradicts the inventory; resolveTargetRegion() refuses,
// before any AWS call, a stored workflow whose region cannot be established.
export const REGION_MISMATCH_PREFIX = 'REGION_MISMATCH:';

// Execute and rollback refusals for region reasons. The routes answer them with
// 409: the request is valid, the workflow's state does not allow it.
export const REGION_UNKNOWN_MESSAGE =
  "REMEDIATION_BLOCKED: The workflow's resource region is unknown. No AWS action was taken.";
export const REGION_AMBIGUOUS_MESSAGE =
  "REMEDIATION_BLOCKED: The inventory holds the workflow's resource in more than one region. No AWS action was taken.";
export const REGION_INVENTORY_MISMATCH_MESSAGE =
  "REMEDIATION_BLOCKED: The workflow's region does not match the resource's region in the inventory. No AWS action was taken.";

export const REGION_BINDING_CONFLICT_MESSAGE =
  "REMEDIATION_BLOCKED: The workflow's region was bound to a different region by another request. No AWS action was taken.";

export function isRegionBlocked(message: unknown): boolean {
  return (
    message === REGION_UNKNOWN_MESSAGE ||
    message === REGION_BINDING_CONFLICT_MESSAGE ||
    message === REGION_AMBIGUOUS_MESSAGE ||
    message === REGION_INVENTORY_MISMATCH_MESSAGE
  );
}

// Self-protection refusals (see the guards in RemediationService). Their text
// names the check that matched, which is for the server log only: the routes
// answer them with SELF_PROTECTION_PUBLIC_MESSAGE.
export const SELF_PROTECTION_BLOCKED_PREFIX =
  'REMEDIATION_BLOCKED: Cannot execute automated actions against DevControl operational infrastructure';
export const SELF_PROTECTION_UNVERIFIED_PREFIX = 'REMEDIATION_BLOCKED: Unable to verify';
export const SELF_PROTECTION_PUBLIC_MESSAGE = "This action isn't allowed on this resource.";

export function isSelfProtectionRefusal(message: unknown): boolean {
  return (
    typeof message === 'string' &&
    (message.startsWith(SELF_PROTECTION_BLOCKED_PREFIX) || message.startsWith(SELF_PROTECTION_UNVERIFIED_PREFIX))
  );
}

// A customer's own opt-out: a resource tagged devcontrol:protect, with any value
// (an empty one included), is never changed (founder ruling, 2026-12-01). The key
// is matched without regard to case or surrounding spaces, so a near-miss
// spelling protects too. Checked live, immediately before any AWS write.
export const PROTECT_TAG_KEY = 'devcontrol:protect';
export const PROTECTED_RESOURCE_MESSAGE =
  'REMEDIATION_BLOCKED: This resource is tagged devcontrol:protect. DevControl made no change.';

export function isProtectTag(tag: { Key?: string } | null | undefined): boolean {
  return typeof tag?.Key === 'string' && tag.Key.trim().toLowerCase() === PROTECT_TAG_KEY;
}

/** The variables layer 1 compares against. Unset or blank means the guard cannot run. */
const SELF_PROTECTION_ENV_VARS = ['DEVCONTROL_PROD_INSTANCE_ID', 'DEVCONTROL_OPERATIONAL_ORG_ID'] as const;

function selfProtectionValue(name: (typeof SELF_PROTECTION_ENV_VARS)[number]): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Self-protection must be configured before anything can reach AWS: with either
 * variable unset or blank, layer 1 could not tell DevControl's own
 * infrastructure from a customer's, so execution is refused (fail closed).
 */
export function assertSelfProtectionConfigured(): void {
  const missing = SELF_PROTECTION_ENV_VARS.filter((name) => !selfProtectionValue(name));
  if (missing.length > 0) {
    throw new Error(
      `${SELF_PROTECTION_UNVERIFIED_PREFIX} the target is not DevControl operational infrastructure (${missing.join(', ')} not set)`
    );
  }
}

/** An AWS region name, such as us-east-1 or us-gov-west-1. */
const AWS_REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d+$/;

export function isAwsRegion(value: unknown): value is string {
  return typeof value === 'string' && AWS_REGION_PATTERN.test(value);
}

/** Where a request came from, for the audit record of a refused stop. */
export interface RemediationRequestContext {
  path?: 'execute_remediation' | 'remediation_workflow';
  request?: AuditRequestContext | null;
}

type StopStage = 'create' | 'approve' | 'execute' | 'dispatch';

/** The two operations that can write to AWS. */
type WriteOperation = 'execute' | 'rollback';

/** The workflow fields the execution gate reads. */
type WriteGateWorkflow = Pick<WorkflowRow, 'id' | 'organization_id' | 'resource_id' | 'action_type' | 'action_params'>;

/** What sendWrite() needs to re-check before a mutating call. */
interface WriteGuard {
  workflow: WriteGateWorkflow;
  operation: WriteOperation;
}


/**
 * Every mutating AWS command this service may send, by action and operation.
 * sendWrite() refuses any other. Only allowed actions (ALLOWED_ACTIONS) are
 * listed; the handlers of the others still route their writes through
 * sendWrite(), so they stay refused even if one were reached.
 * stop_instance keeps today's pre-stop root-volume snapshot (dropping it is
 * a Stop-flow change for a later PR, stage-a.md §8 / R19).
 * Listed by class name, not by class: the static SDK scans
 * (helpers/aws-sdk-scan.ts) model a command class only where it is
 * constructed, and every write here is a command literal (`new` + class) passed
 * straight to sendWrite() (pinned by remediation-containment.static.test.ts).
 */
export const ALLOWED_WRITE_COMMANDS: Readonly<Partial<Record<ActionType, Readonly<Record<WriteOperation, readonly string[]>>>>> = {
  stop_instance: {
    execute: ['CreateSnapshotCommand', 'StopInstancesCommand'],
    rollback: ['StartInstancesCommand'],
  },
};

export const VOLUME_SNAPSHOT_FAILED_MESSAGE =
  'REMEDIATION_BLOCKED: The safety snapshot of this volume could not be created, so the volume was not deleted.';

export const WRITE_NOT_ALLOWED_MESSAGE =
  "REMEDIATION_BLOCKED: This AWS change isn't allowed for this workflow. No AWS action was taken.";

/** The kill-switch refusal. */
const DRY_RUN_MESSAGE = 'DRY_RUN_MODE: Automated remediation is disabled. No AWS action was taken.';

/**
 * This service's own fixed refusals, the only error texts an execution log keeps as
 * written: each says what DevControl did, and none carries AWS text or an ID.
 */
export const FIXED_LOG_REFUSALS: ReadonlySet<string> = new Set([
  DRY_RUN_MESSAGE,
  LEGACY_WORKFLOW_MESSAGE,
  EXECUTION_ROLE_MISSING_MESSAGE,
  PROTECTED_RESOURCE_MESSAGE,
  VOLUME_SNAPSHOT_FAILED_MESSAGE,
  WRITE_NOT_ALLOWED_MESSAGE,
]);

/** What dispatchAction needs to judge a stop again immediately before the AWS call. */
interface StopGuard {
  organizationId: string;
  workflow: Pick<WorkflowRow, 'id' | 'resource_id' | 'recommendation_id'>;
  actorId: string | null;
  ipAddress?: string;
  context?: RemediationRequestContext;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The marker as seen, for the audit record: its type and value, never other metadata. */
function describeMarker(finding: StopFindingRow | null): string {
  if (!finding) return 'no_finding';
  const metadata = finding.metadata;
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return 'missing';
  if (!Object.prototype.hasOwnProperty.call(metadata, 'rule_version')) return 'missing';
  const version = (metadata as Record<string, unknown>).rule_version;
  if (version === undefined || version === null) return 'missing';
  if (typeof version === 'number') return `number:${version}`;
  return typeof version;
}

/** The id of the rule that wrote the finding, for the audit record: the id only, and only when it reads like one. */
function describeRuleId(finding: StopFindingRow | null): string {
  if (!finding) return 'no_finding';
  const id = (finding.metadata as { rule?: { id?: unknown } | null } | null)?.rule?.id;
  if (id === undefined || id === null) return 'missing';
  return typeof id === 'string' && /^[a-z0-9_]{1,64}$/.test(id) ? id : 'unrecognized';
}

export class RemediationService {
  private audit: Pick<ReturnType<typeof createAuditEventWriter>, 'record'>;

  constructor(
    private pool: Pool,
    auditWriter?: Pick<ReturnType<typeof createAuditEventWriter>, 'record'>
  ) {
    this.audit = auditWriter ?? createAuditEventWriter(pool);
  }

  // ─── Stop eligibility ─────────────────────────────────────────────────────
  // stop_instance runs only for a workflow backed by an eligible finding (see
  // stop-instance-eligibility.ts). Checked at create, approve and execute --
  // before the kill-switch, so the refusal holds whatever it says -- and again
  // in dispatchAction immediately before the AWS call. Each check reads the
  // finding from the database at that moment. A refusal is audited with the
  // actor; the refusal never depends on the audit write succeeding.
  private async assertStopEligible(input: {
    organizationId: string;
    resourceId: string;
    recommendationId: string | null | undefined;
    workflowId?: string;
    stage: StopStage;
    actorId: string | null;
    ipAddress?: string;
    context?: RemediationRequestContext;
  }): Promise<void> {
    const { organizationId, resourceId, recommendationId } = input;
    const hasReference = recommendationId !== null && recommendationId !== undefined && recommendationId !== '';
    const finding = hasReference ? await readStopFinding(this.pool, organizationId, recommendationId) : null;
    const verdict = judgeStopEligibility({ resourceId, recommendationId, finding });
    if (verdict.eligible) return;

    const event: AuditEvent = {
      organizationId,
      actorId: input.actorId,
      action: 'remediation.stop_refused',
      resourceType: input.workflowId ? 'remediation_workflow' : hasReference ? 'cost_recommendation' : 'remediation_workflow',
      resourceId: input.workflowId ?? (hasReference && UUID_PATTERN.test(recommendationId) ? recommendationId : null),
      metadata: {
        stage: input.stage,
        path: input.context?.path ?? 'remediation_workflow',
        reason: verdict.reason,
        workflow_id: input.workflowId ?? null,
        recommendation_id: hasReference ? recommendationId : null,
        instance_id: resourceId,
        rule_version_seen: describeMarker(finding),
        rule_id_seen: describeRuleId(finding),
      },
      request: input.context?.request ?? { ipAddress: input.ipAddress ?? null, userAgent: null },
    };
    try {
      await this.audit.record(event);
    } catch {
      // record() already logs and swallows; this is only a second net.
      console.error('[Remediation] stop refusal audit failed:', { stage: input.stage });
    }

    throw new Error(`${STOP_NOT_ELIGIBLE_PREFIX} ${verdict.reason}`);
  }

  // ─── Self-protection guard ──────────────────────────────────────────────
  // DevControl's own operational AWS infrastructure must never be a valid
  // target for automated execution. Checked unconditionally at the top of
  // execute(), independent of and in addition to the ENABLE_AUTOMATED_REMEDIATION
  // kill-switch — a match blocks execution even if the kill-switch is enabled.
  //
  // Layer 1 (below, no AWS call): resource_id and organization_id are compared
  // against env vars rather than hardcoded strings, so the guard survives the
  // instance being redeployed/recreated as long as the var is kept current.
  //
  // Layer 2 (assertNotDevControlInfrastructureByTag, called separately from
  // execute() after credentials are obtained — see there for why): a live
  // tag lookup, since
  // cost_recommendations.metadata does not capture tags and a stale value
  // would be unsafe to trust for a destructive action.
  private assertNotDevControlInfrastructureByIdentifiers(
    organizationId: string,
    resourceId: string
  ): void {
    const reasons: string[] = [];

    // A match blocks even with the kill-switch off. An unset variable cannot
    // match; assertExecutionGate() refuses that case before any AWS call.
    const protectedInstanceId = selfProtectionValue('DEVCONTROL_PROD_INSTANCE_ID');
    if (protectedInstanceId && resourceId.trim() === protectedInstanceId) {
      reasons.push('resource_id matches DEVCONTROL_PROD_INSTANCE_ID');
    }

    const protectedOrgId = selfProtectionValue('DEVCONTROL_OPERATIONAL_ORG_ID');
    if (protectedOrgId && organizationId.trim() === protectedOrgId) {
      reasons.push('organization_id matches DEVCONTROL_OPERATIONAL_ORG_ID');
    }

    if (reasons.length > 0) {
      throw new Error(
        `${SELF_PROTECTION_BLOCKED_PREFIX} (${reasons.join('; ')})`
      );
    }
  }

  /**
   * Live tag check, immediately before any AWS write: refuses DevControl's own
   * infrastructure (App=DevControl) and any resource the customer tagged
   * devcontrol:protect. Fails closed: a target that is not an EC2 instance ID
   * (the only allowed action stops instances), an instance the lookup does not
   * return, or a lookup that fails all block, because the tags could not be read.
   */
  private async assertNotDevControlInfrastructureByTag(
    ec2: EC2Client,
    resourceId: string
  ): Promise<void> {
    if (!/^i-[0-9a-f]+$/i.test(resourceId)) {
      throw new Error(
        `${SELF_PROTECTION_UNVERIFIED_PREFIX} the target is not DevControl operational infrastructure or protected (not an EC2 instance ID)`
      );
    }

    let tags: Array<{ Key?: string; Value?: string }>;
    try {
      const desc = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [resourceId] }));
      const instance = desc.Reservations?.[0]?.Instances?.[0];
      if (!instance) {
        throw new Error('instance not returned');
      }
      tags = instance.Tags ?? [];
    } catch (err: any) {
      throw new Error(
        `${SELF_PROTECTION_UNVERIFIED_PREFIX} ${resourceId} is not DevControl operational infrastructure (tag lookup failed: ${err.message})`
      );
    }

    const isProtected = tags.some((t) => t.Key === 'App' && t.Value === 'DevControl');
    if (isProtected) {
      throw new Error(
        `${SELF_PROTECTION_BLOCKED_PREFIX} (resource tag App=DevControl present)`
      );
    }

    if (tags.some(isProtectTag)) {
      throw new Error(PROTECTED_RESOURCE_MESSAGE);
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  // Scoped to the caller's organization in the query itself, and again on the
  // row it returns; another organization's workflow is answered exactly like
  // one that does not exist.
  private async getWorkflow(id: string, organizationId: string): Promise<WorkflowRow> {
    const result = await this.pool.query(
      'SELECT * FROM remediation_workflows WHERE id = $1 AND organization_id = $2',
      [id, organizationId]
    );
    const workflow = result.rows[0];
    if (!workflow || workflow.organization_id !== organizationId) throw new Error('Workflow not found');
    return workflow;
  }

  // The global kill-switch. Off by default so real AWS execution ships inert
  // until explicitly enabled; applies to rollback as much as to execution.
  private assertAutomatedRemediationEnabled(workflow: WriteGateWorkflow, operation: string): void {
    if (!isAutomatedRemediationEnabled()) {
      console.log(
        `[REMEDIATION BLOCKED] Dry-run mode enabled — workflow ${workflow.id} ` +
        `(${operation} ${workflow.action_type} on ${workflow.resource_id}) not executed. ` +
        `Set ENABLE_AUTOMATED_REMEDIATION=true to enable real AWS execution.`
      );
      throw new Error(DRY_RUN_MESSAGE);
    }
  }

  /**
   * Whether the workflow's organization has a dedicated remediation execution
   * role configured. No such configuration exists yet: PR-1 builds the role,
   * its per-organization record and the credential path that uses it, and
   * replaces this body. Until then it is false for every organization, so the
   * execution gate refuses every execute and rollback. (Tests that exercise the
   * code behind the gate stand in for PR-1 by stubbing this method; see
   * routes/__tests__/remediation-test-env.ts. Pinned to `return false;` by
   * remediation-containment.static.test.ts.)
   */
  private hasDedicatedExecutionRole(_workflow: WriteGateWorkflow): boolean {
    return false;
  }

  /**
   * Everything that must hold before DevControl may fetch credentials for, or
   * send a write to, a workflow's AWS account -- all checks that need no AWS
   * call, in a fixed order: the kill-switch, self-protection configured and not
   * matched, the action allowed, one target, a row written by this code, and a
   * dedicated execution role for the organization (never the read role).
   * execute() and rollback() run it before anything reaches AWS;
   * getAWSCredentials() and sendWrite() run it again, so no future caller can
   * reach credentials or a write without it.
   */
  private assertExecutionGate(workflow: WriteGateWorkflow, operation: WriteOperation): void {
    this.assertAutomatedRemediationEnabled(workflow, operation);
    assertSelfProtectionConfigured();
    this.assertNotDevControlInfrastructureByIdentifiers(workflow.organization_id, workflow.resource_id);
    assertActionAvailable(workflow.action_type);
    assertTargetBound(workflow);
    assertCurrentGeneration(workflow);
    if (this.hasDedicatedExecutionRole(workflow) !== true) throw new Error(EXECUTION_ROLE_MISSING_MESSAGE);
  }

  /** Whether assertExecutionGate would let an execute through; says nothing (the gate itself logs its refusal). */
  private executionGateOpen(workflow: WriteGateWorkflow): boolean {
    if (!isAutomatedRemediationEnabled()) return false;
    try {
      this.assertExecutionGate(workflow, 'execute');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The only way this service sends a mutating AWS command. It re-runs the
   * execution gate and then allows only the commands listed for the
   * workflow's action and operation in ALLOWED_WRITE_COMMANDS; anything else is
   * refused without being sent. Reads (Describe*) go to the client directly.
   */
  private async sendWrite(
    guard: WriteGuard,
    client: { send: (command: any) => Promise<any> },
    command: object
  ): Promise<any> {
    this.assertExecutionGate(guard.workflow, guard.operation);
    const allowed = Object.prototype.hasOwnProperty.call(ALLOWED_WRITE_COMMANDS, guard.workflow.action_type)
      ? ALLOWED_WRITE_COMMANDS[guard.workflow.action_type]?.[guard.operation] ?? []
      : [];
    const commandName = Object.getPrototypeOf(command)?.constructor?.name;
    if (typeof commandName !== 'string' || !allowed.includes(commandName)) {
      console.error('[Remediation] write refused:', {
        workflowId: guard.workflow.id,
        actionType: guard.workflow.action_type,
        operation: guard.operation,
        command: typeof commandName === 'string' ? commandName : 'unknown',
      });
      throw new Error(WRITE_NOT_ALLOWED_MESSAGE);
    }
    return client.send(command);
  }

  private async updateStatus(
    workflowId: string,
    organizationId: string,
    newStatus: WorkflowStatus,
    extras: Record<string, any> = {},
    auditNote?: string,
    changedBy?: string,
    ipAddress?: string
  ): Promise<void> {
    const workflow = await this.getWorkflow(workflowId, organizationId);
    const setFields = ['status = $1', 'updated_at = NOW()'];
    const values: any[] = [newStatus];
    let idx = 2;

    for (const [key, val] of Object.entries(extras)) {
      setFields.push(`${key} = $${idx++}`);
      values.push(val);
    }
    values.push(workflowId, organizationId);

    await this.pool.query(
      `UPDATE remediation_workflows SET ${setFields.join(', ')} WHERE id = $${idx} AND organization_id = $${idx + 1}`,
      values
    );

    await this.pool.query(
      `INSERT INTO remediation_audit_log
         (workflow_id, old_status, new_status, changed_by, ip_address, note)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [workflowId, workflow.status, newStatus, changedBy ?? null, ipAddress ?? null, auditNote ?? null]
    );
  }

  private appendLog(existing: string | null, line: string): string {
    const ts = new Date().toISOString();
    return `${existing ? existing + '\n' : ''}[${ts}] ${line}`;
  }

  /**
   * The log's line for a failure: a code and a reference, never the error's text
   * (PR-P2). DevControl's own fixed refusals are kept as written. The shapes are
   * read back by remediation-log.ts.
   */
  private failureLine(what: string, error: unknown, workflow: Pick<WorkflowRow, 'id' | 'organization_id'>): string {
    const message = error instanceof Error ? error.message : '';
    if (what === 'ERROR' && FIXED_LOG_REFUSALS.has(message)) return `ERROR: ${message}`;
    const failure = reportError('remediation.execution', error, { context: { org: workflow.organization_id, workflow: workflow.id } });
    return `${what} [${storedError(failure)}]`;
  }

  /**
   * The org's one eligible account, resolved before a workflow's status
   * changes: none is refused, and more than one throws
   * AwsAccountAmbiguousError, before any AWS call.
   */
  private async resolveAccount(organizationId: string): Promise<AwsAccountRow> {
    const account = await findEligibleAwsAccount(this.pool, organizationId);

    if (!account) {
      throw new Error('No active AWS account configured. Connect an AWS account first.');
    }
    return account;
  }

  /**
   * D4 (M8 V1-B): the AWS account in use, once the workflow's finding and resource agree
   * with it. Refuses when none is connected, as resolveAccount does. Read on a
   * connection of its own, scoped to that account, so the database shows only that
   * account's rows. Runs before anything is written, recorded or sent, and before a stop's
   * own eligibility check, which would take another account's finding for a missing one.
   *
   *   - a finding that is not visible in the account is refused when the workspace has, or
   *     had, another account. When it never had one the finding was deleted (nothing ties a
   *     workflow to its row), as a scan does once the instance is stopped: that is not a
   *     mismatch, and stays as it was;
   *   - with two or more accounts the finding must also be the workflow's resource's, that
   *     resource must be in the account's inventory, and a workflow with no finding is
   *     refused: nothing says which account it means. With one account all three stay as
   *     they were.
   */
  private async accountAgreeingWith(workflow: WorkflowRow): Promise<AwsAccountRow> {
    const { organization_id: organizationId, recommendation_id: recommendationId, resource_id: resourceId } = workflow;
    const account = await this.resolveAccount(organizationId);
    const agrees = await withOrgTransaction(this.pool, organizationId, async (client) => {
      const several = (await countEligibleAwsAccounts(client, organizationId)) > 1;
      if (!recommendationId) return !several;
      const { rows: others } = await client.query(
        'SELECT 1 FROM aws_accounts WHERE org_id = $1 AND account_id IS DISTINCT FROM $2 LIMIT 1',
        [organizationId, account.account_id]
      );
      await stampAwsAccount(client, account.account_id);
      const { rows: [finding] } = await client.query<{ resource_id: string }>(
        'SELECT resource_id FROM cost_recommendations WHERE id = $1 AND organization_id = $2',
        [recommendationId, organizationId]
      );
      if (!finding) return others.length === 0;
      if (!several) return true;
      if (finding.resource_id !== resourceId) return false;
      const resource = await client.query(
        `SELECT 1 FROM aws_resources WHERE organization_id = $1 AND resource_id = $2 AND status != 'terminated' LIMIT 1`,
        [organizationId, resourceId]
      );
      return resource.rows.length > 0;
    });
    if (!agrees) throw new RemediationAccountMismatchError();
    return account;
  }

  /**
   * Assume the account's AWS role (the org's one eligible account unless
   * given) and return temporary credentials for one workflow's operation.
   * The execution gate runs first, so with the kill-switch off (or any other
   * gate failing) no account is read and no STS call is made.
   */
  private async getAWSCredentials(
    workflow: WriteGateWorkflow,
    operation: WriteOperation,
    resolved?: AwsAccountRow
  ): Promise<{
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
  }> {
    this.assertExecutionGate(workflow, operation);
    const organizationId = workflow.organization_id;
    const account = resolved ?? (await this.resolveAccount(organizationId));
    const { role_arn: roleArn, external_id: externalId } = account;

    if (!externalId) {
      throw new AwsConnectionIncompleteError(organizationId);
    }

    // The platform's own identity, from the SDK's default credential chain. The
    // STS endpoint only issues the credentials; every action client is built for
    // the workflow's own region.
    const assumed = await assumeRoleAsPlatform('us-east-1', {
      RoleArn: roleArn,
      RoleSessionName: `devcontrol-remediation-${Date.now()}`,
      ExternalId: externalId,
      DurationSeconds: 900, // 15 minutes — enough for any single action
    }, `RemediationService org ${organizationId}`, { assertWorkspaceActive: activeWorkspaceGuard(this.pool, organizationId) });

    const creds = assumed.Credentials;
    if (!creds?.AccessKeyId || !creds.SecretAccessKey || !creds.SessionToken) {
      throw new Error('Failed to obtain temporary AWS credentials');
    }

    return {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
    };
  }

  private makeEC2Client(creds: Awaited<ReturnType<typeof this.getAWSCredentials>>, region: string) {
    return new EC2Client({
      region,
      credentials: {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
      },
    });
  }

  private makeS3Client(creds: Awaited<ReturnType<typeof this.getAWSCredentials>>, region: string) {
    return new S3Client({
      region,
      credentials: {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
      },
    });
  }

  private makeRDSClient(creds: Awaited<ReturnType<typeof this.getAWSCredentials>>, region: string) {
    return new RDSClient({
      region,
      credentials: {
        accessKeyId: creds.accessKeyId,
        secretAccessKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
      },
    });
  }

  // ─── Target region ────────────────────────────────────────────────────────

  /**
   * The regions the inventory holds for this resource id (not terminated). More
   * than one means the id alone does not say which resource is meant.
   */
  private async inventoryRegions(organizationId: string, resourceId: string): Promise<string[]> {
    const result = await this.pool.query(
      `SELECT DISTINCT region FROM aws_resources
       WHERE organization_id = $1 AND resource_id = $2 AND status != 'terminated'`,
      [organizationId, resourceId]
    );
    const regions = result.rows
      .map((row) => row.region)
      .filter((region): region is string => typeof region === 'string')
      .map((region) => regionFromLocationConstraint(region))
      .filter(isAwsRegion);
    return Array.from(new Set(regions));
  }

  /**
   * Sets action_params.region from the resource: the inventory's region for it,
   * or, when the inventory does not hold it, its recommendation's region. A
   * supplied region that contradicts that source, or an inventory that holds
   * the id in more than one region, is refused. A supplied region with no source
   * to confirm it is not stored: the workflow is created without a region, and
   * execute/rollback look it up again (resolveTargetRegion). A recommendation
   * must be this organization's and for this resource.
   */
  private async bindTargetRegion(
    organizationId: string,
    resourceId: string,
    recommendationId: string | undefined,
    actionParams: Record<string, any>
  ): Promise<Record<string, any>> {
    // null is no region supplied (a recommendation with no region passes its own aws_region).
    const { region, ...rest } = actionParams;
    const supplied = region ?? undefined;
    if (supplied !== undefined && !isAwsRegion(supplied)) {
      throw new Error(`${REGION_MISMATCH_PREFIX} actionParams.region must be an AWS region`);
    }

    const inventory = await this.inventoryRegions(organizationId, resourceId);
    if (inventory.length > 1) {
      throw new Error(`${REGION_MISMATCH_PREFIX} the resource is in more than one region; its region cannot be chosen`);
    }

    let known: string | undefined = inventory[0];
    if (recommendationId) {
      const result = await this.pool.query(
        `SELECT resource_id, aws_region FROM cost_recommendations WHERE id = $1 AND organization_id = $2`,
        [recommendationId, organizationId]
      );
      const recommendation = result.rows[0];
      if (!recommendation || recommendation.resource_id !== resourceId) {
        throw new Error(`${TARGET_MISMATCH_PREFIX} recommendationId must be a recommendation for resourceId`);
      }
      if (!known && isAwsRegion(recommendation.aws_region)) known = recommendation.aws_region;
    }

    if (known && supplied !== undefined && supplied !== known) {
      throw new Error(`${REGION_MISMATCH_PREFIX} actionParams.region must be the resource's region (${known})`);
    }
    return known ? { ...rest, region: known } : rest;
  }

  /**
   * Stores `region` on a workflow that has none. The write only applies while
   * the stored region is still missing, so a concurrent request cannot have
   * its binding overwritten. When it applies to no row, the stored region is
   * read back: the same region is accepted, anything else is refused before
   * any AWS call. Success is never reported without a verified write.
   */
  private async bindRegion(workflow: WorkflowRow, organizationId: string, region: string): Promise<void> {
    const result = await this.pool.query(
      `UPDATE remediation_workflows
          SET action_params = jsonb_set(action_params, '{region}', to_jsonb($1::text)), updated_at = NOW()
        WHERE id = $2 AND organization_id = $3
          AND ((action_params->>'region') IS NULL OR (action_params->>'region') = '')`,
      [region, workflow.id, organizationId]
    );

    if (result.rowCount !== 1) {
      const { rows } = await this.pool.query(
        `SELECT action_params->>'region' AS region FROM remediation_workflows WHERE id = $1 AND organization_id = $2`,
        [workflow.id, organizationId]
      );
      const stored = rows[0]?.region;
      if (stored !== region) {
        throw new Error(stored ? REGION_BINDING_CONFLICT_MESSAGE : REGION_UNKNOWN_MESSAGE);
      }
    }

    workflow.action_params = { ...workflow.action_params, region };
  }

  /**
   * The region execute and rollback act in, established before any AWS call:
   *
   *   - a stored region must be a region the inventory does not contradict;
   *   - with no stored region, the inventory's one region for the resource is
   *     bound and stored on the workflow; none or more than one is refused.
   *
   * Sets action_params.region on `workflow` so the action handlers use it.
   */
  private async resolveTargetRegion(workflow: WorkflowRow, organizationId: string): Promise<string> {
    const stored = workflow.action_params?.region;
    const inventory = await this.inventoryRegions(organizationId, workflow.resource_id);

    if (stored === undefined || stored === null || stored === '') {
      if (inventory.length === 0) throw new Error(REGION_UNKNOWN_MESSAGE);
      if (inventory.length > 1) throw new Error(REGION_AMBIGUOUS_MESSAGE);
      const region = inventory[0];
      await this.bindRegion(workflow, organizationId, region);
      return region;
    }

    if (!isAwsRegion(stored)) throw new Error(REGION_UNKNOWN_MESSAGE);
    // A workflow created before regions were bound may carry another region.
    if (inventory.length > 0 && (inventory.length > 1 || inventory[0] !== stored)) {
      throw new Error(REGION_INVENTORY_MISMATCH_MESSAGE);
    }
    return stored;
  }

  // ─── CRUD ─────────────────────────────────────────────────────────────────

  async listWorkflows(organizationId: string, status?: string) {
    const where = status ? `AND status = $2` : '';
    const params: any[] = [organizationId];
    if (status) params.push(status);

    const result = await this.pool.query(
      `SELECT rw.*,
              u_approved.email AS approved_by_email,
              u_executed.email  AS executed_by_email
       FROM remediation_workflows rw
       LEFT JOIN users u_approved ON u_approved.id = rw.approved_by
       LEFT JOIN users u_executed  ON u_executed.id  = rw.executed_by
       WHERE rw.organization_id = $1 ${where}
       ORDER BY rw.created_at DESC`,
      params
    );
    return result.rows;
  }

  async getWorkflowWithAudit(id: string, organizationId: string) {
    const [workflowResult, auditResult] = await Promise.all([
      this.pool.query(
        `SELECT rw.*,
                u_approved.email AS approved_by_email,
                u_approved.full_name AS approved_by_name,
                u_executed.email   AS executed_by_email,
                u_executed.full_name AS executed_by_name
         FROM remediation_workflows rw
         LEFT JOIN users u_approved ON u_approved.id = rw.approved_by
         LEFT JOIN users u_executed  ON u_executed.id  = rw.executed_by
         WHERE rw.id = $1 AND rw.organization_id = $2`,
        [id, organizationId]
      ),
      this.pool.query(
        `SELECT al.*, u.email AS changed_by_email, u.full_name AS changed_by_name
         FROM remediation_audit_log al
         LEFT JOIN users u ON u.id = al.changed_by
         WHERE al.workflow_id = $1
         ORDER BY al.changed_at ASC`,
        [id]
      ),
    ]);

    if (workflowResult.rows.length === 0) return null;
    return {
      ...workflowResult.rows[0],
      auditLog: auditResult.rows,
    };
  }

  async createWorkflow(
    organizationId: string,
    data: {
      recommendationId?: string;
      resourceId: string;
      resourceType: string;
      actionType: ActionType;
      actionParams: Record<string, any>;
      estimatedSavings: number;
      riskLevel: 'low' | 'medium' | 'high';
    },
    createdBy?: string,
    context?: RemediationRequestContext
  ) {
    assertActionAvailable(data.actionType);
    // The marker is the server's alone: whatever the caller sent is stripped
    // first, and the current one is stamped last.
    const actionParams = stampWorkflowGeneration(
      await this.bindTargetRegion(
        organizationId,
        data.resourceId,
        data.recommendationId,
        bindActionTarget(data.resourceId, stripWorkflowGenerationMarkers(data.actionParams ?? {}))
      )
    );

    // Before anything is written: no draft for a stop that could never run.
    if (data.actionType === 'stop_instance') {
      await this.assertStopEligible({
        organizationId,
        resourceId: data.resourceId,
        recommendationId: data.recommendationId,
        stage: 'create',
        actorId: createdBy ?? null,
        context,
      });
    }

    const result = await this.pool.query(
      `INSERT INTO remediation_workflows
         (organization_id, recommendation_id, resource_id, resource_type,
          action_type, action_params, estimated_savings, risk_level)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        organizationId,
        data.recommendationId ?? null,
        data.resourceId,
        data.resourceType,
        data.actionType,
        JSON.stringify(actionParams),
        data.estimatedSavings,
        data.riskLevel,
      ]
    );

    const workflow = result.rows[0];

    // Write initial audit entry
    await this.pool.query(
      `INSERT INTO remediation_audit_log (workflow_id, old_status, new_status, changed_by, note)
       VALUES ($1, NULL, 'pending_approval', $2, 'Workflow created')`,
      [workflow.id, createdBy ?? null]
    );

    return workflow;
  }

  async approve(
    workflowId: string,
    organizationId: string,
    approvedBy: string,
    ipAddress?: string,
    context?: RemediationRequestContext
  ) {
    const workflow = await this.getWorkflow(workflowId, organizationId);
    assertActionAvailable(workflow.action_type);
    if (workflow.status !== 'pending_approval') throw new Error(`Cannot approve workflow in status: ${workflow.status}`);
    // A row written before this code is never approved: it would become executable.
    assertCurrentGeneration(workflow);
    if (workflow.action_type === 'stop_instance') {
      await this.assertStopEligible({
        organizationId,
        resourceId: workflow.resource_id,
        recommendationId: workflow.recommendation_id,
        workflowId,
        stage: 'approve',
        actorId: approvedBy,
        ipAddress,
        context,
      });
    }

    await this.updateStatus(
      workflowId,
      organizationId,
      'approved',
      { approved_by: approvedBy, approved_at: new Date() },
      'Workflow approved',
      approvedBy,
      ipAddress
    );

    return this.getWorkflow(workflowId, organizationId);
  }

  async reject(
    workflowId: string,
    organizationId: string,
    rejectedBy: string,
    reason: string,
    ipAddress?: string
  ) {
    const workflow = await this.getWorkflow(workflowId, organizationId);
    if (workflow.status !== 'pending_approval') throw new Error(`Cannot reject workflow in status: ${workflow.status}`);

    await this.updateStatus(
      workflowId,
      organizationId,
      'rejected',
      { rejected_at: new Date(), rejection_reason: reason },
      `Rejected: ${reason}`,
      rejectedBy,
      ipAddress
    );

    return this.getWorkflow(workflowId, organizationId);
  }

  /**
   * Close an approved workflow whose execution was refused before anything
   * ran, so it does not stay approved and executable. 'failed' is the state
   * execute() already gives an attempt that did not complete; executed_by
   * and executed_at stay unset because nothing was executed.
   *
   * The update applies only while the workflow is still approved. If it has
   * already left that state (closed by a repeated call, or moved on by
   * another request), nothing is changed or audited: it is no longer
   * executable either way.
   */
  async closeUnexecuted(
    workflowId: string,
    organizationId: string,
    closedBy: string,
    reason: string,
    ipAddress?: string
  ) {
    const workflow = await this.getWorkflow(workflowId, organizationId);
    const note = `Not executed: ${reason}`;

    const closed = await this.pool.query(
      `UPDATE remediation_workflows SET status = 'failed', execution_log = $1, updated_at = NOW()
        WHERE id = $2 AND organization_id = $3 AND status = 'approved'`,
      [this.appendLog(workflow.execution_log, note), workflowId, organizationId]
    );

    if (closed.rowCount === 1) {
      await this.pool.query(
        `INSERT INTO remediation_audit_log
           (workflow_id, old_status, new_status, changed_by, ip_address, note)
         VALUES ($1, 'approved', 'failed', $2, $3, $4)`,
        [workflowId, closedBy, ipAddress ?? null, note]
      );
    }

    return this.getWorkflow(workflowId, organizationId);
  }

  // ─── Execute ──────────────────────────────────────────────────────────────

  async execute(
    workflowId: string,
    organizationId: string,
    executedBy: string,
    ipAddress?: string,
    context?: RemediationRequestContext
  ) {
    const workflow = await this.getWorkflow(workflowId, organizationId);
    // Before any status change, credential fetch, or AWS call. dispatchAction()
    // repeats the check immediately before the handler (defense in depth).
    assertActionAvailable(workflow.action_type);
    if (workflow.status !== 'approved') {
      throw new Error(`Workflow must be approved before executing. Current status: ${workflow.status}`);
    }

    // Self-protection guard, layer 1 — no AWS call, always runs first, blocks
    // regardless of kill-switch state (see comment on the guard methods above).
    this.assertNotDevControlInfrastructureByIdentifiers(workflow.organization_id, workflow.resource_id);

    // The handlers act on action_params.resource_id; the guards inspect
    // resource_id. Refuse unless they are the same resource.
    assertTargetBound(workflow);

    // The finding, the resource and the AWS account in use must agree (D4). Read before a
    // stop's eligibility, which would call another account's finding a missing one. Only when
    // the execution gate below is open: a closed one refuses before any account is read.
    const agreed = this.executionGateOpen(workflow) ? await this.accountAgreeingWith(workflow) : null;

    // A stop needs an eligible finding, read now -- before the kill-switch, so
    // the refusal holds whatever it says.
    if (workflow.action_type === 'stop_instance') {
      await this.assertStopEligible({
        organizationId,
        resourceId: workflow.resource_id,
        recommendationId: workflow.recommendation_id,
        workflowId,
        stage: 'execute',
        actorId: executedBy,
        ipAddress,
        context,
      });
    }

    // Global kill-switch first, then the rest of the execution gate (self-
    // protection configured, allowed action, one target, a current row, a
    // dedicated execution role for the organization) --
    // before the region binding, the account read, any status change, the
    // credential fetch or any AWS call.
    this.assertExecutionGate(workflow, 'execute');

    // The account to act in: agreed above, before anything is written.
    const account = agreed ?? (await this.accountAgreeingWith(workflow));

    // ...and act in that resource's region, which must be established.
    const region = await this.resolveTargetRegion(workflow, organizationId);

    // Mark as executing
    await this.updateStatus(
      workflowId,
      organizationId,
      'executing',
      { executed_by: executedBy, executed_at: new Date(), execution_log: '[Starting execution...]' },
      'Execution started',
      executedBy,
      ipAddress
    );

    let log = this.appendLog(null, `Execution started by ${executedBy}`);
    let rollbackSnapshotId: string | undefined;
    let rollbackAvailable = false;

    try {
      const creds = await this.getAWSCredentials(workflow, 'execute', account);
      const params = workflow.action_params as Record<string, any>;

      log = this.appendLog(log, `AWS credentials obtained via STS AssumeRole`);

      // Self-protection guard, layer 2 — live tag check (App=DevControl and
      // devcontrol:protect). Runs after credentials are obtained (it needs an
      // EC2 client) but strictly before any mutating command below, so a tag
      // match still blocks even though the kill-switch was enabled to get this far.
      await this.assertNotDevControlInfrastructureByTag(this.makeEC2Client(creds, region), workflow.resource_id);

      const result = await this.dispatchAction(
        workflow.action_type,
        creds,
        params,
        log,
        workflowId,
        { workflow, operation: 'execute' },
        {
          organizationId,
          workflow,
          actorId: executedBy,
          ipAddress,
          context,
        }
      );
      log = result.log;
      rollbackSnapshotId = result.rollbackSnapshotId;
      rollbackAvailable = result.rollbackAvailable ?? false;

      log = this.appendLog(log, 'Execution completed successfully');

      await this.updateStatus(
        workflowId,
        organizationId,
        'completed',
        {
          completed_at: new Date(),
          execution_log: log,
          rollback_available: rollbackAvailable,
          rollback_snapshot_id: rollbackSnapshotId ?? null,
        },
        'Execution completed',
        executedBy,
        ipAddress
      );
    } catch (err: any) {
      // A stop refused immediately before the AWS call: nothing was changed in
      // AWS. The record says so in the public wording, not the internal reason.
      const line = isStopRefusal(err?.message)
        ? `Not executed: ${STOP_NOT_ELIGIBLE_PUBLIC_MESSAGE}`
        : this.failureLine('ERROR', err, workflow);
      log = this.appendLog(log, line);
      await this.updateStatus(
        workflowId,
        organizationId,
        'failed',
        { execution_log: log },
        // The audit trail takes a code, never the error's text (PR-P).
        isStopRefusal(err?.message) ? line : executionFailedNote(auditErrorCode(err)),
        executedBy,
        ipAddress
      );
      throw err;
    }

    return this.getWorkflow(workflowId, organizationId);
  }

  /**
   * The action dispatcher: the single place an approved workflow's action_type
   * becomes a mutating AWS call. Every execution path goes through here.
   */
  private async dispatchAction(
    actionType: ActionType,
    creds: Awaited<ReturnType<typeof this.getAWSCredentials>>,
    params: Record<string, any>,
    log: string,
    workflowId: string,
    writeGuard: WriteGuard,
    stopGuard?: StopGuard
  ): Promise<{ log: string; rollbackSnapshotId?: string; rollbackAvailable?: boolean }> {
    // Defense in depth: the action must be allowed, and the same gate execute()
    // ran must pass for this exact workflow and action, before any handler.
    // Every handler's writes go through sendWrite() too.
    assertActionAvailable(actionType);
    if (!writeGuard?.workflow || writeGuard.workflow.action_type !== actionType) {
      throw new Error(WRITE_NOT_ALLOWED_MESSAGE);
    }
    this.assertExecutionGate(writeGuard.workflow, writeGuard.operation);
    switch (actionType) {
      case 'stop_instance':
        // Judged again immediately before the AWS call, from a fresh read of
        // the finding: it can change between approval and execution.
        if (!stopGuard) throw new Error(`${STOP_NOT_ELIGIBLE_PREFIX} no stop context`);
        await this.assertStopEligible({
          organizationId: stopGuard.organizationId,
          resourceId: stopGuard.workflow.resource_id,
          recommendationId: stopGuard.workflow.recommendation_id,
          workflowId: stopGuard.workflow.id,
          stage: 'dispatch',
          actorId: stopGuard.actorId,
          ipAddress: stopGuard.ipAddress,
          context: stopGuard.context,
        });
        return this.stopInstance(creds, params, log, workflowId, writeGuard);
      // The cases below are refused by the gate above while their actions are
      // not in ALLOWED_ACTIONS; each repeats the check so a handler is never
      // the first place a refusal could happen.
      case 'rightsize_instance':
        assertActionAvailable(actionType);
        return this.rightsizeInstance(creds, params, log, workflowId, writeGuard);
      case 'delete_snapshot':
        assertActionAvailable(actionType);
        return this.deleteSnapshot(creds, params, log, writeGuard);
      case 'delete_unattached_volume':
        assertActionAvailable(actionType);
        return this.deleteUnattachedVolume(creds, params, log, workflowId, writeGuard);
      case 'enable_s3_lifecycle':
        assertActionAvailable(actionType);
        return this.enableS3Lifecycle(creds, params, log, writeGuard);
      case 'downgrade_rds_instance':
        assertActionAvailable(actionType);
        return this.downgradeRDSInstance(creds, params, log, writeGuard);
      case 'delete_unused_elasticip':
        assertActionAvailable(actionType);
        return this.deleteUnusedElasticIP(creds, params, log, writeGuard);
      default:
        throw new Error(`Unknown action type: ${actionType}`);
    }
  }

  // ─── Rollback ─────────────────────────────────────────────────────────────

  async rollback(workflowId: string, organizationId: string, executedBy: string, ipAddress?: string) {
    const workflow = await this.getWorkflow(workflowId, organizationId);
    assertActionAvailable(workflow.action_type);
    // Only a stop has a real undo (start the instance again). Nothing else is
    // ever marked rolled back: a deleted volume used to be marked "rolled_back"
    // while nothing in AWS was restored (stage-a.md §9, R8).
    if (workflow.action_type !== 'stop_instance') throw new Error('Rollback is not available for this workflow');
    if (!workflow.rollback_available) throw new Error('Rollback is not available for this workflow');
    if (workflow.status !== 'completed') throw new Error('Can only rollback completed workflows');

    // The same safety boundary as execute(): self-protection layer 1 and one
    // target, then the execution gate (kill-switch first) -- all before the
    // region binding, the credential fetch or any AWS call.
    this.assertNotDevControlInfrastructureByIdentifiers(workflow.organization_id, workflow.resource_id);
    assertTargetBound(workflow);
    this.assertExecutionGate(workflow, 'rollback');
    // The account must agree with the finding and the resource (D4), before the binding writes.
    const account = await this.accountAgreeingWith(workflow);
    const region = await this.resolveTargetRegion(workflow, organizationId);

    const creds = await this.getAWSCredentials(workflow, 'rollback', account);
    let log = this.appendLog(workflow.execution_log, `Rollback initiated by ${executedBy}`);

    try {
      // Self-protection layer 2 — live tag check (App=DevControl and
      // devcontrol:protect), before any mutating command.
      await this.assertNotDevControlInfrastructureByTag(
        this.makeEC2Client(creds, region),
        workflow.resource_id
      );

      // Rollback: restart the instance
      const ec2 = this.makeEC2Client(creds, region);
      await this.sendWrite(
        { workflow, operation: 'rollback' },
        ec2,
        new StartInstancesCommand({ InstanceIds: [workflow.resource_id] })
      );
      log = this.appendLog(log, `Instance ${workflow.resource_id} start command issued`);

      await this.updateStatus(
        workflowId,
        organizationId,
        'rolled_back',
        { execution_log: log },
        'Rollback completed',
        executedBy,
        ipAddress
      );
    } catch (err: any) {
      log = this.appendLog(log, this.failureLine('Rollback ERROR', err, workflow));
      await this.pool.query(
        'UPDATE remediation_workflows SET execution_log = $1, updated_at = NOW() WHERE id = $2 AND organization_id = $3',
        [log, workflowId, organizationId]
      );
      throw err;
    }

    return this.getWorkflow(workflowId, organizationId);
  }

  // ─── Action Implementations ───────────────────────────────────────────────

  private async stopInstance(
    creds: Awaited<ReturnType<typeof this.getAWSCredentials>>,
    params: Record<string, any>,
    log: string,
    workflowId: string,
    guard: WriteGuard
  ) {
    const ec2 = this.makeEC2Client(creds, params.region);
    const instanceId = params.resource_id;

    // Find root volume for snapshot
    let rollbackSnapshotId: string | undefined;
    let rollbackAvailable = false;

    try {
      const descResult = await ec2.send(new DescribeInstancesCommand({
        InstanceIds: [instanceId],
      }));
      const instance = descResult.Reservations?.[0]?.Instances?.[0];
      const rootVolume = instance?.BlockDeviceMappings?.find(
        (b) => b.DeviceName === instance.RootDeviceName
      );

      if (rootVolume?.Ebs?.VolumeId) {
        log = this.appendLog(log, `Creating pre-stop snapshot of root volume ${rootVolume.Ebs.VolumeId}...`);
        const snapResult = await this.sendWrite(guard, ec2, new CreateSnapshotCommand({
          VolumeId: rootVolume.Ebs.VolumeId,
          Description: `DevControl pre-stop snapshot — ${workflowId}`,
          TagSpecifications: [{
            ResourceType: 'snapshot',
            Tags: [
              { Key: 'CreatedBy', Value: 'DevControl-Remediation' },
              { Key: 'WorkflowId', Value: workflowId },
            ],
          }],
        }));
        rollbackSnapshotId = snapResult.SnapshotId;
        rollbackAvailable = true;
        log = this.appendLog(log, `Snapshot created: ${rollbackSnapshotId} (rollback available)`);
      }
    } catch (snapErr: any) {
      log = this.appendLog(log, this.failureLine('Warning: could not create rollback snapshot', snapErr, guard.workflow));
    }

    // Stop the instance
    await this.sendWrite(guard, ec2, new StopInstancesCommand({ InstanceIds: [instanceId] }));
    log = this.appendLog(log, `StopInstances command issued for ${instanceId}`);

    return { log, rollbackSnapshotId, rollbackAvailable };
  }

  private async rightsizeInstance(
    creds: Awaited<ReturnType<typeof this.getAWSCredentials>>,
    params: Record<string, any>,
    log: string,
    workflowId: string,
    guard: WriteGuard
  ) {
    const ec2 = this.makeEC2Client(creds, params.region);
    const instanceId = params.resource_id;
    const targetType = params.target_instance_type;

    if (!targetType) throw new Error('action_params.target_instance_type is required');

    // Step 1: Stop
    log = this.appendLog(log, `Stopping ${instanceId} before resize...`);
    await this.sendWrite(guard, ec2, new StopInstancesCommand({ InstanceIds: [instanceId] }));

    // Step 2: Modify instance type
    // Wait a moment for the stop to propagate (production would use waiters)
    await new Promise((r) => setTimeout(r, 5000));
    log = this.appendLog(log, `Changing instance type to ${targetType}...`);
    await this.sendWrite(guard, ec2, new ModifyInstanceAttributeCommand({
      InstanceId: instanceId,
      InstanceType: { Value: targetType },
    }));

    // Step 3: Start
    log = this.appendLog(log, `Starting ${instanceId} with new instance type...`);
    await this.sendWrite(guard, ec2, new StartInstancesCommand({ InstanceIds: [instanceId] }));
    log = this.appendLog(log, `Instance ${instanceId} restarted as ${targetType}`);

    return { log };
  }

  private async deleteSnapshot(
    creds: Awaited<ReturnType<typeof this.getAWSCredentials>>,
    params: Record<string, any>,
    log: string,
    guard: WriteGuard
  ) {
    const ec2 = this.makeEC2Client(creds, params.region);
    const snapshotId = params.resource_id;

    log = this.appendLog(log, `Deleting snapshot ${snapshotId}...`);
    await this.sendWrite(guard, ec2, new DeleteSnapshotCommand({ SnapshotId: snapshotId }));
    log = this.appendLog(log, `Snapshot ${snapshotId} deleted successfully`);

    return { log };
  }

  private async deleteUnattachedVolume(
    creds: Awaited<ReturnType<typeof this.getAWSCredentials>>,
    params: Record<string, any>,
    log: string,
    workflowId: string,
    guard: WriteGuard
  ) {
    const ec2 = this.makeEC2Client(creds, params.region);
    const volumeId = params.resource_id;

    // Verify volume is truly unattached before deleting
    const descResult = await ec2.send(new DescribeVolumesCommand({ VolumeIds: [volumeId] }));
    const vol = descResult.Volumes?.[0];
    if (!vol) throw new Error(`Volume ${volumeId} not found`);
    if (vol.Attachments && vol.Attachments.length > 0) {
      throw new Error(`Volume ${volumeId} is attached — refusing to delete`);
    }

    // Create snapshot for rollback
    let rollbackSnapshotId: string | undefined;
    let rollbackAvailable = false;

    log = this.appendLog(log, `Creating pre-deletion snapshot of ${volumeId}...`);
    try {
      const snapResult = await this.sendWrite(guard, ec2, new CreateSnapshotCommand({
        VolumeId: volumeId,
        Description: `DevControl pre-deletion snapshot — ${workflowId}`,
        TagSpecifications: [{
          ResourceType: 'snapshot',
          Tags: [
            { Key: 'CreatedBy', Value: 'DevControl-Remediation' },
            { Key: 'WorkflowId', Value: workflowId },
          ],
        }],
      }));
      rollbackSnapshotId = snapResult.SnapshotId;
      rollbackAvailable = true;
      log = this.appendLog(log, `Rollback snapshot created: ${rollbackSnapshotId}`);
    } catch (snapErr: any) {
      // No safety copy, no deletion (stage-a.md R2): the volume is kept.
      log = this.appendLog(log, this.failureLine('Snapshot creation failed', snapErr, guard.workflow));
      throw new Error(VOLUME_SNAPSHOT_FAILED_MESSAGE);
    }
    if (!rollbackSnapshotId) {
      throw new Error(VOLUME_SNAPSHOT_FAILED_MESSAGE);
    }

    log = this.appendLog(log, `Deleting volume ${volumeId}...`);
    await this.sendWrite(guard, ec2, new DeleteVolumeCommand({ VolumeId: volumeId }));
    log = this.appendLog(log, `Volume ${volumeId} deleted successfully`);

    return { log, rollbackSnapshotId, rollbackAvailable };
  }

  private async enableS3Lifecycle(
    creds: Awaited<ReturnType<typeof this.getAWSCredentials>>,
    params: Record<string, any>,
    log: string,
    guard: WriteGuard
  ) {
    const s3 = this.makeS3Client(creds, params.region);
    const bucket = params.resource_id;

    log = this.appendLog(log, `Applying lifecycle policy to bucket ${bucket}...`);
    await this.sendWrite(guard, s3, new PutBucketLifecycleConfigurationCommand({
      Bucket: bucket,
      LifecycleConfiguration: {
        Rules: [{
          ID: 'devcontrol-cost-optimization',
          Status: 'Enabled',
          Filter: { Prefix: '' },
          Transitions: [
            { Days: 90, StorageClass: 'GLACIER' },
          ],
          Expiration: { Days: 365 },
        }],
      },
    }));
    log = this.appendLog(log, `Lifecycle policy applied: Glacier transition at 90 days, expiration at 365 days`);

    return { log };
  }

  private async downgradeRDSInstance(
    creds: Awaited<ReturnType<typeof this.getAWSCredentials>>,
    params: Record<string, any>,
    log: string,
    guard: WriteGuard
  ) {
    const rds = this.makeRDSClient(creds, params.region);
    const dbIdentifier = params.resource_id;
    const targetClass = params.target_instance_class;

    if (!targetClass) throw new Error('action_params.target_instance_class is required');

    log = this.appendLog(log, `Modifying RDS instance ${dbIdentifier} to ${targetClass}...`);
    await this.sendWrite(guard, rds, new ModifyDBInstanceCommand({
      DBInstanceIdentifier: dbIdentifier,
      DBInstanceClass: targetClass,
      ApplyImmediately: false, // Apply during maintenance window
    }));
    log = this.appendLog(
      log,
      `RDS modification queued for ${dbIdentifier} → ${targetClass} (applies at next maintenance window)`
    );

    return { log };
  }

  private async deleteUnusedElasticIP(
    creds: Awaited<ReturnType<typeof this.getAWSCredentials>>,
    params: Record<string, any>,
    log: string,
    guard: WriteGuard
  ) {
    const ec2 = this.makeEC2Client(creds, params.region);
    const allocationId = params.resource_id;

    log = this.appendLog(log, `Releasing Elastic IP allocation ${allocationId}...`);
    await this.sendWrite(guard, ec2, new ReleaseAddressCommand({ AllocationId: allocationId }));
    log = this.appendLog(log, `Elastic IP ${allocationId} released successfully`);

    return { log };
  }
}

/**
 * Whether execute and rollback could run for an organization right now: the
 * kill-switch is on AND the organization has a dedicated execution role -- the
 * execution gate's own two answers, read from the same places. Anything that
 * reports "execution enabled" (services intelligence) reports this, never the
 * kill-switch alone. False for every organization until PR-1 configures
 * execution roles. (PR-1: when the role lookup needs the pool or becomes
 * async, this changes with it.)
 */
export function isRemediationExecutionEffective(organizationId: string): boolean {
  if (!isAutomatedRemediationEnabled()) return false;
  // The gate's role check is private so that only the gate decides; this report reads the same method.
  return RemediationService.prototype['hasDedicatedExecutionRole']({ organization_id: organizationId } as WriteGateWorkflow) === true;
}
