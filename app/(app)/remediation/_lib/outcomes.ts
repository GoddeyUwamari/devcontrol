import { PLAN_DISPLAY_NAME } from '@/lib/plan/plan-names'
import type { ListedApproval } from '@/lib/services/remediation-approvals.service'

/**
 * THE ONE TABLE: what each run outcome code is to a person (mock v3.5, MV-1).
 * Codes: backend services/remediation-execution/outcomes.ts and
 * services/remediation-approvals/prechecks.ts.
 *
 * Only `stopped_by_devcontrol` may say "Stopped by DevControl". A code that is
 * not listed is "Couldn't confirm", never "Stopped" and never "Not stopped".
 */

export type Tab = 'awaiting' | 'approved' | 'applying' | 'stopped' | 'not_stopped' | 'couldnt_confirm' | 'ended'
export type Tone = 'success' | 'neutral' | 'warning' | 'danger' | 'active' | 'muted'

export interface Outcome {
  /** The mock's board. */
  board: string
  tab: Extract<Tab, 'stopped' | 'not_stopped' | 'couldnt_confirm'>
  tone: Tone
  title: string
  /** The title carries the time it ended (R1). */
  timed?: true
  /** Fixed text around the snapshot line, or the backend's run.message word for word. */
  body: 'backend' | { before: string; snapshot: 'kept' | 'kept_billed'; after?: string }
  action?: 'aws_console' | 'review_again'
}

const COULDNT_CONFIRM: Outcome = {
  board: 'R4', tab: 'couldnt_confirm', tone: 'warning', title: "Couldn't confirm: check this instance in AWS",
  body: {
    before: "DevControl sent the stop but couldn't confirm the instance stopped within the confirmation window. It may be stopped, stopping or still running.",
    snapshot: 'kept',
  },
  action: 'aws_console',
}
const NOT_STOPPED: Outcome = { board: 'R5', tab: 'not_stopped', tone: 'danger', title: 'Not stopped', body: 'backend', action: 'review_again' }

export const OUTCOMES: Readonly<Record<string, Outcome>> = {
  stopped_by_devcontrol: {
    board: 'R1', tab: 'stopped', tone: 'success', title: 'Stopped by DevControl', timed: true,
    body: {
      before: 'AWS reports the instance as stopped. This checks its state, not your bill.',
      snapshot: 'kept', after: 'Undo: start it again in the AWS console.',
    },
    action: 'aws_console',
  },
  already_stopped: {
    board: 'R2', tab: 'stopped', tone: 'neutral', title: 'Already stopped',
    body: { before: "The instance was already stopped when DevControl checked, so DevControl didn't stop it.", snapshot: 'kept_billed' },
  },
  reply_lost_stopped: {
    board: 'R3', tab: 'stopped', tone: 'neutral', title: 'Instance is stopped',
    body: {
      before: "AWS's reply to the stop request was lost, so DevControl can't say whether its request did it. AWS now reports the instance as stopped.",
      snapshot: 'kept',
    },
  },

  not_confirmed: COULDNT_CONFIRM,
  could_not_confirm: COULDNT_CONFIRM,
  reply_lost_not_confirmed: COULDNT_CONFIRM,
  reply_lost_could_not_confirm: COULDNT_CONFIRM,
  instance_gone: {
    board: 'S-1d', tab: 'couldnt_confirm', tone: 'warning', title: "Couldn't confirm: this instance was terminated or is gone",
    body: { before: 'The stop was sent, then the instance was terminated or could no longer be found.', snapshot: 'kept' },
    action: 'aws_console',
  },
  disconnected_after_stop: {
    board: 'S-1e', tab: 'couldnt_confirm', tone: 'warning',
    title: "Couldn't confirm: the AWS connection or the workspace was closed after the stop was sent",
    body: { before: "DevControl can't check the instance any more. Check it in AWS.", snapshot: 'kept' },
    action: 'aws_console',
  },

  became_active: {
    ...NOT_STOPPED, title: 'Not stopped: busier since DevControl checked it',
    body: { before: "It has been busier (CPU or network) since DevControl checked it, so it wasn't stopped.", snapshot: 'kept' },
  },
  paused: { board: 'R6', tab: 'not_stopped', tone: 'neutral', title: 'Cancelled: remediation was paused', body: 'backend' },
  disconnected_before_stop: {
    board: 'R6', tab: 'not_stopped', tone: 'neutral', title: 'Cancelled: the AWS connection or the workspace was closed', body: 'backend',
  },

  // Everything else a run ends with before a stop: "Not stopped" and the backend's sentence.
  ...Object.fromEntries([
    'snapshot_timeout', 'snapshot_error', 'snapshot_gone', 'snapshot_not_confirmed', 'checks_not_completed',
    'approvals_disabled', 'execution_disabled', 'plan_not_eligible', 'not_allowlisted', 'approval_not_usable', 'approval_expired',
    'approver_not_allowed', 'role_not_ready', 'platform_unavailable', 'evidence_too_old', 'not_allowed', 'finding_not_eligible',
    'finding_changed', 'region_not_supported', 'instance_not_found', 'instance_unreadable', 'protected', 'not_running',
    'instance_changed', 'managed_instance', 'behind_load_balancer', 'topology_unreadable', 'not_stoppable', 'instance_store',
    'instance_store_unreadable', 'no_root_volume', 'root_volume_unreadable', 'activity_unreadable', 'risk_changed',
    'workspace_closed', 'connection_changed',
  ].map((code) => [code, NOT_STOPPED])),
}

/** AWS refused the snapshot or the stop: the code ends with AWS's reason. */
const REFUSED_BY_AWS = /^(snapshot|stop)_refused_[a-z_]+$/

const UNKNOWN_CODE: Outcome = { ...COULDNT_CONFIRM, board: 'unlisted', body: 'backend' }

export function outcomeOf(code: string | null): Outcome {
  if (code !== null && Object.hasOwn(OUTCOMES, code)) return OUTCOMES[code]
  return code !== null && REFUSED_BY_AWS.test(code) ? NOT_STOPPED : UNKNOWN_CODE
}

/** The snapshot to call "kept". The list has no snapshot state, so a run AWS reported a snapshot error for keeps none. */
export function keptSnapshot(run: { code: string | null; snapshotId: string | null }): string | null {
  return run.code === 'snapshot_error' ? null : run.snapshotId
}

/** Outcomes the backend reaches only after AWS reported the snapshot completed (runner.ts, repeatChecksAndStop and later). */
const AFTER_SNAPSHOT: ReadonlySet<string> = new Set([
  'stopped_by_devcontrol', 'already_stopped', 'reply_lost_stopped', 'not_confirmed', 'could_not_confirm', 'reply_lost_not_confirmed',
  'reply_lost_could_not_confirm', 'instance_gone', 'disconnected_after_stop', 'became_active',
])

/**
 * The snapshot to say was "taken first", or null while nothing proves it finished (L-1). The list
 * sends the ID as soon as AWS starts making it, so only a stop AWS accepted or an outcome that comes after it counts.
 */
export function finishedSnapshot({ status, code, snapshotId }: { status: string; code: string | null; snapshotId: string | null }): string | null {
  const finished = status === 'stop_accepted' || (code !== null && (AFTER_SNAPSHOT.has(code) || code.startsWith('stop_refused_')))
  return finished ? snapshotId : null
}

/** The body of an outcome with fixed text; null when the backend's sentence is the body. */
export function fixedBody(outcome: Outcome, snapshotId: string | null): string | null {
  if (outcome.body === 'backend') return null
  const { before, snapshot, after } = outcome.body
  const line = snapshotId && `Snapshot ${snapshotId} kept${snapshot === 'kept_billed' ? ', billed until you delete it' : ''}.`
  return [before, line, after].filter(Boolean).join(' ')
}

/** backend prechecks.ts SENTENCES.plan_not_eligible: it has the internal plan name. */
const BACKEND_PLAN_SENTENCE = 'Applying needs the Enterprise plan.'
/** The plan card's own line (M-6, U-1). */
export const PLAN_SENTENCE = `Auto-Remediation is part of the ${PLAN_DISPLAY_NAME.enterprise} plan.`

/** The backend's sentence word for word, except that the plan has its customer-facing name (P3-1). */
export const inPlanName = (sentence: string) => sentence.replace(BACKEND_PLAN_SENTENCE, PLAN_SENTENCE)

/** Approvals that ended without a run (MV-4), by board. */
export type EndedKind = 'expired' | 'revoked' | 'role_removed' | 'paused'

export type Placed =
  | { tab: 'approved' }
  | { tab: 'applying' }
  | { tab: 'ended'; ended: EndedKind }
  | { tab: Outcome['tab']; outcome: Outcome }

/** Where an approval belongs, from its status and its run. */
export function place(approval: Pick<ListedApproval, 'status' | 'closedReason' | 'run'>): Placed {
  const { status, run } = approval
  if (run ? run.state === 'running' : status === 'executing') return { tab: 'applying' }
  if (run) return withOutcome(run.code)
  switch (status) {
    case 'approved': return { tab: 'approved' }
    case 'expired': return { tab: 'ended', ended: 'expired' }
    case 'revoked': return { tab: 'ended', ended: 'revoked' }
    case 'voided': return { tab: 'ended', ended: approval.closedReason === 'role_removed' ? 'role_removed' : 'paused' }
    default: return withOutcome(approval.closedReason)
  }
}

function withOutcome(code: string | null): Placed {
  const outcome = outcomeOf(code)
  return { tab: outcome.tab, outcome }
}
