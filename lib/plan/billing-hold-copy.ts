/**
 * D11 billing-hold truth: the new client strings, copied verbatim from the locked mock
 * (review-logs/multi-region/d11-mock-r2.1, src/render.tsx `P`, locked Dec 17). Same keys as the mock.
 * No rewording: change a string only with a new lock. Everything else D11 shows is existing approved
 * copy (PLAN_COUNT_COPY, billingHoldText, GO_TO_BILLING, ASK_BILLING_ADMIN, SERVICE_LIMIT_COPY).
 *
 * q9 and teamHeld are the server's (details.message of a held 402, subscription.middleware.ts
 * BILLING_HOLD_LIMIT_MESSAGE); deployHeld is also drawn by the Deployments prompt from the 402's numbers.
 */
import { planNoticeOf, type PlanNotice, type TierRequiredReason } from '@/lib/plan/tier-required'

const HOLD_TAIL = "Your payment needs attention, so the Visibility plan's limits apply until it's resolved."

export const BILLING_HOLD_COPY = {
  deployHeld: (used: number | string, max: number | string) => `You've reached your monthly deployment limit (${used}/${max}). ${HOLD_TAIL}`,
  /** FD-3: the disabled higher-plan and "Switch to …" buttons on the upgrade page while held. */
  unavailable: 'Unavailable while billing needs attention',
  /** Q6: Billing usage, 80–100 % while held (no upgrade instruction). */
  approaching: "You're approaching your resource limit.",
} as const

/**
 * The hold reason a refused request carries (details.reason of a 402), from an axios error
 * (response.status/data), a fetch-style error (status/body) or a response body itself. Only a 402
 * whose details.reason is BILLING_RESTRICTED or SUBSCRIPTION_INACTIVE counts (FD-8): any other
 * failure, any other 402 included, is null.
 */
export function holdReasonOf402(error: unknown): TierRequiredReason | null {
  if (!error || typeof error !== 'object') return null
  const e = error as { response?: { status?: unknown; data?: unknown }; status?: unknown; body?: unknown }
  const status = e.response ? e.response.status : e.status
  if (status !== 402) return null
  return holdReasonOfBody(e.response ? e.response.data : e.body)
}

/** details.reason of a 402 body, when it is a billing hold; else null. */
export function holdReasonOfBody(body: unknown): TierRequiredReason | null {
  const reason = (body as { details?: { reason?: unknown } } | null | undefined)?.details?.reason
  return reason === 'BILLING_RESTRICTED' || reason === 'SUBSCRIPTION_INACTIVE' ? reason : null
}

/** details.message of a held 402 body (the server's exact sentence), when it is a non-empty string. */
export function heldMessageOfBody(body: unknown): string | null {
  const message = (body as { details?: { message?: unknown } } | null | undefined)?.details?.message
  return typeof message === 'string' && message.length > 0 ? message : null
}

/**
 * D11 (A5/A6, locked mock HOLD_ENT): the notice for an Enterprise feature refused by a billing hold: the billing
 * sentence (the organization's Revenue Protection plan, the only plan with the feature), then "Go to billing" for an
 * owner/admin or "Ask an organization owner or admin to update billing." for anyone else. Never "See plans".
 */
export function enterpriseHoldNotice(reason: TierRequiredReason, canManageBilling: boolean): PlanNotice {
  return planNoticeOf({ requiredTier: 'enterprise', reason }, { planTier: 'enterprise', canManageBilling })
}
