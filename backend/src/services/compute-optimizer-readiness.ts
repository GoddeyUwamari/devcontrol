/**
 * AWS Compute Optimizer readiness for EC2 rightsizing (Compute Optimizer PR-2, plumbing).
 * Founder rulings Dec 14 (D1-D8) on pr2-stage-a.md are binding. Pure: no AWS call, no
 * database, no clock (callers pass `now`).
 *
 * Two producers, one model (Stage A §2.2): the scan (compute-optimizer-scan-read.ts) and the
 * post-connect check at Connect and Check again (connect-permission-check.ts). Both run only
 * while the EC2 rightsizing gate is on (isEc2RightsizingEnabled); the gate is off, so in
 * production nothing here produces or stores anything. The served view
 * (computeOptimizerView) is computed from the saved compare at read time and is served with
 * `deliverable: false`; no page renders it until C4b-on.
 *
 * Permission readiness is kept apart from enrollment (D4):
 *   permission   from the compare only (computeOptimizerCallDecision, D2): v2_ready,
 *                update_required, not_capable or unknown_role. Only v2_ready is ever called.
 *   enrollment   what GetEnrollmentStatus said (active, active_not_ready, inactive, pending,
 *                failed, unrecognized), not_checked when no call was made, couldnt_check when
 *                the call failed.
 *
 * Holds (D5), stored with the readiness and honoured by the scan:
 *   not_enrolled    24 hours;
 *   access_denied   until the role changes (computeOptimizerRoleKey) or 24 hours;
 *   transient       30 minutes, for any other failure (throttling, timeout, 5xx, unknown).
 * Check again bypasses every hold except one left by AWS throttling (D5: "still respects
 * AWS throttling"); Connect is a new connection and has none.
 *
 * Wording (D7): unknown_role, and an AccessDenied on any role, read "Couldn't check"; only a
 * known v1 role (update_required, decided from the compare without a call) reads "update
 * your connection". The keys are in READINESS_MESSAGE_KEY; the words are C4b-on's.
 */
import type { CheckFailureReason } from './cost-analysis-outcome';
import { computeOptimizerAvailableIn, type EnrollmentValue } from './compute-optimizer-ec2-source';
import {
  computeOptimizerCallDecision,
  computeOptimizerRoleKey,
  type ComputeOptimizerCallDecision,
  type PolicyCompareResult,
} from './connect-policy-compare';
import type { RoleContract } from './customer-role-template';
import type { TemplateV2Links } from './launch-stack';
import type { RightsizingSourceRead } from './rightsizing-source';

export type PermissionReadiness = 'v2_ready' | 'update_required' | 'not_capable' | 'unknown_role';
export const PERMISSION_READINESS: readonly PermissionReadiness[] = ['v2_ready', 'update_required', 'not_capable', 'unknown_role'];

export function permissionReadinessOf(decision: ComputeOptimizerCallDecision): PermissionReadiness {
  return decision === 'call' ? 'v2_ready' : decision;
}

export type EnrollmentReadiness = EnrollmentValue | 'not_checked' | 'couldnt_check';
export const ENROLLMENT_READINESS: readonly EnrollmentReadiness[] = [
  'active', 'active_not_ready', 'inactive', 'pending', 'failed', 'unrecognized', 'not_checked', 'couldnt_check',
];

export type ComputeOptimizerReadiness =
  | 'not_available_in_region'
  | 'update_required'
  | 'not_capable'
  | 'unknown_role'
  | 'not_enrolled'
  | 'enrollment_pending'
  | 'enrollment_failed'
  | 'active_not_ready'
  | 'available'
  | 'couldnt_check';
export const COMPUTE_OPTIMIZER_READINESS: readonly ComputeOptimizerReadiness[] = [
  'not_available_in_region', 'update_required', 'not_capable', 'unknown_role', 'not_enrolled',
  'enrollment_pending', 'enrollment_failed', 'active_not_ready', 'available', 'couldnt_check',
];

/**
 * The message each readiness maps to (D7). C4b-on owns the words; these keys fix which family
 * each state is in. Only update_required says "update your connection".
 */
export type ReadinessMessageKey =
  | 'not_available_in_region'
  | 'update_connection'
  | 'policies_incomplete'
  | 'couldnt_check'
  | 'turn_on_compute_optimizer'
  | 'turning_on'
  | 'enrollment_failed'
  | 'still_analysing'
  | 'available';
export const READINESS_MESSAGE_KEY: Readonly<Record<ComputeOptimizerReadiness, ReadinessMessageKey>> = Object.freeze({
  not_available_in_region: 'not_available_in_region',
  update_required: 'update_connection',
  not_capable: 'policies_incomplete',
  unknown_role: 'couldnt_check',
  not_enrolled: 'turn_on_compute_optimizer',
  enrollment_pending: 'turning_on',
  enrollment_failed: 'enrollment_failed',
  active_not_ready: 'still_analysing',
  available: 'available',
  couldnt_check: 'couldnt_check',
});

export type CallOutcome = 'none' | 'succeeded' | 'access_denied' | 'failed';
const CALL_OUTCOMES: readonly CallOutcome[] = ['none', 'succeeded', 'access_denied', 'failed'];
export type ReadinessFailure = 'access_denied' | Exclude<CheckFailureReason, 'permissions'>;
const FAILURES: readonly ReadinessFailure[] = ['access_denied', 'rate_limited', 'timeout', 'too_many_resources', 'error'];
export type ReadinessTrigger = 'connect' | 'check_again' | 'scan';
const TRIGGERS: readonly ReadinessTrigger[] = ['connect', 'check_again', 'scan'];

export type HoldReason = 'not_enrolled' | 'access_denied' | 'transient';
const HOLD_REASONS: readonly HoldReason[] = ['not_enrolled', 'access_denied', 'transient'];
/** D5. */
export const HOLD_MS: Readonly<Record<HoldReason, number>> = Object.freeze({
  not_enrolled: 24 * 60 * 60 * 1000,
  access_denied: 24 * 60 * 60 * 1000,
  transient: 30 * 60 * 1000,
});

/** What is stored in aws_connection_checks.compute_optimizer_readiness (version 1). Fixed words and dates only. */
export interface StoredComputeOptimizerReadiness {
  v: 1;
  checked_at: string;
  trigger: ReadinessTrigger;
  permission: PermissionReadiness;
  /** computeOptimizerRoleKey of the compare the decision used. */
  role_key: string;
  call: CallOutcome;
  enrollment: EnrollmentReadiness;
  readiness: ComputeOptimizerReadiness;
  failure: ReadinessFailure | null;
  hold: { reason: HoldReason; until: string } | null;
}

/** The outcome of one decision (and, for v2_ready, one read), before it is stored. */
export interface ReadinessOutcome {
  call: CallOutcome;
  enrollment: EnrollmentReadiness;
  readiness: ComputeOptimizerReadiness;
  failure: ReadinessFailure | null;
}

/** A role that is not called (D2/D3): nothing was asked of AWS. */
export function outcomeWithoutCall(decision: Exclude<ComputeOptimizerCallDecision, 'call'>): ReadinessOutcome {
  return { call: 'none', enrollment: 'not_checked', readiness: decision, failure: null };
}

/** A home region with no Compute Optimizer endpoint: no call. */
export const NOT_AVAILABLE_IN_REGION: ReadinessOutcome = Object.freeze({
  call: 'none', enrollment: 'not_checked', readiness: 'not_available_in_region', failure: null,
}) as ReadinessOutcome;

/** What a GetEnrollmentStatus that answered means (the post-connect check: enrollment only, no listing). */
export function outcomeOfEnrollment(enrollment: EnrollmentValue): ReadinessOutcome {
  const readiness: Record<EnrollmentValue, ComputeOptimizerReadiness> = {
    active: 'available',
    active_not_ready: 'active_not_ready',
    inactive: 'not_enrolled',
    pending: 'enrollment_pending',
    failed: 'enrollment_failed',
    unrecognized: 'couldnt_check',
  };
  return {
    call: 'succeeded',
    enrollment,
    readiness: readiness[enrollment],
    failure: enrollment === 'unrecognized' ? 'error' : null,
  };
}

/** What a source read made by the scan (or a classified call failure) means. */
export function outcomeOfRead(read: RightsizingSourceRead): ReadinessOutcome {
  switch (read.state) {
    case 'available':
      return outcomeOfEnrollment(read.enrollment ?? 'active');
    case 'not_enrolled':
      return { call: 'succeeded', enrollment: 'inactive', readiness: 'not_enrolled', failure: null };
    case 'enrollment_pending':
      return outcomeOfEnrollment('pending');
    case 'enrollment_failed':
      return outcomeOfEnrollment('failed');
    case 'not_available_in_region':
      return NOT_AVAILABLE_IN_REGION;
    case 'update_connection':
      return outcomeWithoutCall('update_required');
    case 'not_capable':
      return outcomeWithoutCall('not_capable');
    case 'couldnt_check':
      return read.accessDenied
        ? { call: 'access_denied', enrollment: 'couldnt_check', readiness: 'couldnt_check', failure: 'access_denied' }
        : { call: 'failed', enrollment: 'couldnt_check', readiness: 'couldnt_check', failure: read.reason };
  }
}

/** The hold an outcome leaves (D5), or null. */
export function holdFor(outcome: ReadinessOutcome, at: Date): StoredComputeOptimizerReadiness['hold'] {
  let reason: HoldReason | null = null;
  if (outcome.readiness === 'not_enrolled') reason = 'not_enrolled';
  else if (outcome.call === 'access_denied') reason = 'access_denied';
  else if (outcome.readiness === 'couldnt_check' && outcome.call !== 'none') reason = 'transient';
  return reason ? { reason, until: new Date(at.getTime() + HOLD_MS[reason]).toISOString() } : null;
}

export function storedReadiness(params: {
  outcome: ReadinessOutcome;
  decision: ComputeOptimizerCallDecision;
  roleKey: string;
  at: Date;
  trigger: ReadinessTrigger;
}): StoredComputeOptimizerReadiness {
  return {
    v: 1,
    checked_at: params.at.toISOString(),
    trigger: params.trigger,
    permission: permissionReadinessOf(params.decision),
    role_key: params.roleKey,
    call: params.outcome.call,
    enrollment: params.outcome.enrollment,
    readiness: params.outcome.readiness,
    failure: params.outcome.failure,
    hold: holdFor(params.outcome, params.at),
  };
}

const isIso = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => typeof value === 'string' && (values as readonly string[]).includes(value);

/** A stored value read back, field by field; null unless every field is known (never a guess). */
export function parseStoredReadiness(value: unknown): StoredComputeOptimizerReadiness | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (r.v !== 1 || !isIso(r.checked_at) || !oneOf(TRIGGERS, r.trigger) || !oneOf(PERMISSION_READINESS, r.permission)) return null;
  if (typeof r.role_key !== 'string' || r.role_key.length > 128 || !oneOf(CALL_OUTCOMES, r.call)) return null;
  if (!oneOf(ENROLLMENT_READINESS, r.enrollment) || !oneOf(COMPUTE_OPTIMIZER_READINESS, r.readiness)) return null;
  if (r.failure !== null && !oneOf(FAILURES, r.failure)) return null;
  let hold: StoredComputeOptimizerReadiness['hold'] = null;
  if (r.hold !== null) {
    const h = (r.hold ?? {}) as Record<string, unknown>;
    if (!oneOf(HOLD_REASONS, h.reason) || !isIso(h.until)) return null;
    hold = { reason: h.reason, until: h.until };
  }
  return {
    v: 1, checked_at: r.checked_at, trigger: r.trigger, permission: r.permission, role_key: r.role_key,
    call: r.call, enrollment: r.enrollment, readiness: r.readiness, failure: r.failure as ReadinessFailure | null, hold,
  };
}

/**
 * The hold in force for a call DevControl is about to make, or null (D5).
 *   - expired holds, and an access_denied hold left for another role (computeOptimizerRoleKey), are not in force;
 *   - 'scan': every hold in force applies;
 *   - 'check_again': application holds are bypassed; only a hold left by AWS throttling applies.
 */
export function holdInForce(
  stored: StoredComputeOptimizerReadiness | null,
  now: Date,
  roleKey: string,
  caller: 'scan' | 'check_again'
): StoredComputeOptimizerReadiness['hold'] {
  const hold = stored?.hold;
  if (!stored || !hold || now.getTime() >= Date.parse(hold.until)) return null;
  if (hold.reason === 'access_denied' && stored.role_key !== roleKey) return null;
  if (caller === 'check_again') return hold.reason === 'transient' && stored.failure === 'rate_limited' ? hold : null;
  return hold;
}

/** What a held scan reads instead of calling (no call): the held state as it was stored. */
export function heldRead(stored: StoredComputeOptimizerReadiness, hold: NonNullable<StoredComputeOptimizerReadiness['hold']>): RightsizingSourceRead {
  if (hold.reason === 'not_enrolled') return { state: 'not_enrolled' };
  if (hold.reason === 'access_denied') return { state: 'couldnt_check', reason: 'error', accessDenied: true };
  const reason = stored.failure && stored.failure !== 'access_denied' ? stored.failure : 'error';
  return { state: 'couldnt_check', reason };
}

/** The scan's read for a role that is not called (D2/D3/D7): never a call, and unknown is "Couldn't check". */
export function readWithoutCall(decision: Exclude<ComputeOptimizerCallDecision, 'call'>): RightsizingSourceRead {
  if (decision === 'update_required') return { state: 'update_connection' };
  if (decision === 'not_capable') return { state: 'not_capable' };
  return { state: 'couldnt_check', reason: 'error' };
}

/** What GET /api/aws/accounts/checks serves (D1): data only, rendered by nothing until C4b-on. */
export interface ComputeOptimizerView {
  /** Rightsizing can be delivered at all: the gate is on AND role contract v2 is offered. False in production. */
  deliverable: boolean;
  /** From the saved compare, recomputed at read time (computeOptimizerCallDecision; never the stored scalar). */
  permission: PermissionReadiness;
  /** The home region has a Compute Optimizer endpoint. */
  regionAvailable: boolean;
  /** The v1 -> v2 update prompt (Option B, Stage A §3): deliverable, a known v1 role, and an endpoint. */
  updatePrompt: boolean;
  /** The latest readiness for this role, or null when none is known. */
  readiness: ComputeOptimizerReadiness | null;
  /** Enrollment as last checked for this role (null: not checked). */
  enrollment: EnrollmentReadiness | null;
  messageKey: ReadinessMessageKey | null;
  /** When the stored readiness was checked (null: none stored for this role). */
  checkedAt: string | null;
  /** C4b-on ON-7: the Connect section's links. Absent while the gate is off; null URLs until template v2 is offered and hosted. */
  connect?: TemplateV2Links;
}

/** The stored readiness while it applies: the region has an endpoint, the role is v2-ready, and it is as it was then. */
function storedForRole(
  stored: StoredComputeOptimizerReadiness | null,
  policyResult: PolicyCompareResult | null | undefined,
  region: string
): StoredComputeOptimizerReadiness | null {
  if (!stored || !computeOptimizerAvailableIn(region) || computeOptimizerCallDecision(policyResult) !== 'call') return null;
  return stored.role_key === computeOptimizerRoleKey(policyResult) ? stored : null;
}

/**
 * The one message for the account now (FD-10: the locked mock's order, resolved here once): plan,
 * region, update, policies, access-denied hold, transient hold, couldn't check, not enrolled, pending,
 * failed, still analysing, never checked, available. Keys only; the words are the page's.
 */
export type AccountMessageKey = ReadinessMessageKey | 'plan' | 'access_denied_hold' | 'transient_hold' | 'not_checked';

/** What applies to the account now besides the view: the hold while it runs, and why the last check failed. */
export interface ComputeOptimizerAccountState {
  hold: { reason: HoldReason; until: string } | null;
  failure: ReadinessFailure | null;
  messageKey: AccountMessageKey;
}

export function computeOptimizerAccountState(params: {
  policyResult: PolicyCompareResult | null | undefined;
  stored: StoredComputeOptimizerReadiness | null;
  region: string;
  readiness: ComputeOptimizerReadiness | null;
  entitled: boolean;
  now: Date;
}): ComputeOptimizerAccountState {
  if (!params.entitled) return { hold: null, failure: null, messageKey: 'plan' };
  const stored = storedForRole(params.stored, params.policyResult, params.region);
  const hold = holdInForce(stored, params.now, computeOptimizerRoleKey(params.policyResult), 'scan');
  const messageKey: AccountMessageKey =
    hold?.reason === 'access_denied' ? 'access_denied_hold'
      : hold?.reason === 'transient' ? 'transient_hold'
        : params.readiness ? READINESS_MESSAGE_KEY[params.readiness] : 'not_checked';
  return { hold, failure: stored?.failure ?? null, messageKey };
}

export function computeOptimizerView(params: {
  policyResult: PolicyCompareResult | null | undefined;
  stored: StoredComputeOptimizerReadiness | null;
  region: string;
  gateOn: boolean;
  offered: RoleContract;
}): ComputeOptimizerView {
  const decision = computeOptimizerCallDecision(params.policyResult);
  const permission = permissionReadinessOf(decision);
  const regionAvailable = computeOptimizerAvailableIn(params.region);
  const deliverable = params.gateOn && params.offered === 2;
  const stored = storedForRole(params.stored, params.policyResult, params.region);
  let readiness: ComputeOptimizerReadiness | null;
  if (!regionAvailable) readiness = 'not_available_in_region';
  else if (decision !== 'call') readiness = decision;
  else readiness = stored ? stored.readiness : null;
  return {
    deliverable,
    permission,
    regionAvailable,
    updatePrompt: deliverable && regionAvailable && permission === 'update_required',
    readiness,
    enrollment: stored?.enrollment ?? null,
    messageKey: readiness ? READINESS_MESSAGE_KEY[readiness] : null,
    checkedAt: stored?.checked_at ?? null,
  };
}
