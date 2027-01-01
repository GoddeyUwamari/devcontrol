import type { Ec2RightsizingAccountState } from '../types'

/** Every value the page may receive; anything else drops the whole block (never a guessed state). */
const PLAN_HOLDS = ['payment', 'subscription_inactive'] as const
const READINESS = [
  'not_available_in_region', 'update_required', 'not_capable', 'unknown_role', 'not_enrolled',
  'enrollment_pending', 'enrollment_failed', 'active_not_ready', 'available', 'couldnt_check',
] as const
const MESSAGE_KEYS = [
  'plan', 'not_available_in_region', 'update_connection', 'policies_incomplete', 'access_denied_hold', 'transient_hold',
  'couldnt_check', 'turn_on_compute_optimizer', 'turning_on', 'enrollment_failed', 'still_analysing', 'not_checked', 'available',
] as const
const HOLD_REASONS = ['not_enrolled', 'access_denied', 'transient'] as const
const FAILURES = ['access_denied', 'rate_limited', 'timeout', 'too_many_resources', 'error'] as const

const isOneOf = <T extends string>(values: readonly T[], value: unknown): value is T => (values as readonly unknown[]).includes(value)
const isDate = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value))

/** `ec2_rightsizing` of a /stats body, every field checked; null when absent or not fully recognized. */
export function parseEc2RightsizingAccountState(value: unknown): Ec2RightsizingAccountState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const v = value as Record<string, unknown>
  const { entitled, regionAvailable, updatePrompt, owner, hiddenFindings, planHold, readiness, messageKey, failure, checkedAt, policyCheckedAt, findingsEvaluatedAt } = v
  if (typeof entitled !== 'boolean' || typeof regionAvailable !== 'boolean' || typeof updatePrompt !== 'boolean' || typeof owner !== 'boolean' || typeof hiddenFindings !== 'boolean') return null
  if (planHold !== null && !isOneOf(PLAN_HOLDS, planHold)) return null
  if (readiness !== null && !isOneOf(READINESS, readiness)) return null
  if (!isOneOf(MESSAGE_KEYS, messageKey)) return null
  if (failure !== null && !isOneOf(FAILURES, failure)) return null
  if (checkedAt !== null && !isDate(checkedAt)) return null
  if (policyCheckedAt !== null && !isDate(policyCheckedAt)) return null
  if (findingsEvaluatedAt !== null && !isDate(findingsEvaluatedAt)) return null
  let hold: Ec2RightsizingAccountState['hold'] = null
  if (v.hold !== null) {
    const { reason, until } = (v.hold ?? {}) as Record<string, unknown>
    if (!isOneOf(HOLD_REASONS, reason) || !isDate(until)) return null
    hold = { reason, until }
  }
  return { entitled, planHold, regionAvailable, updatePrompt, readiness, messageKey, hold, failure, checkedAt, policyCheckedAt, owner, findingsEvaluatedAt, hiddenFindings }
}
