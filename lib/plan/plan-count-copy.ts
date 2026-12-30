/**
 * Multi-region PR-6 (plan counts, default VPCs, rows kept after a downgrade or a billing hold):
 * every new string, copied verbatim from the locked mock (pr6-mock-locked/render.tsx, `P`, round 2.2,
 * locked 2026-12-14). Same keys as the mock. No rewording: change a string only with a new lock.
 * regionsCounted is not from the mock: L7, founder ruling F1 (2026-12-27).
 *
 * Where each one is shown:
 *   rowDefaultVpc / rowNotOnPlan / rowHold   All resources row note (Issue cell) and the row details panel
 *   listNotOnPlan / holdLine                 All resources line under the header (unfiltered)
 *   filteredNotOnPlan / filteredHold         All resources header suffix (filtered)
 *   regionsCounted                           Billing usage (plans with a limit) and Connect AWS, before connecting (L7, F2)
 *   billingDefaultVpc / billingNotOnPlan / holdLine / billingOverLimit / billingOverLimitHold   Billing usage
 *   updateBilling                            action after the hold lines (Customer Portal; owners/admins, billable)
 *   upgradeKeepCurrent                       link after the not-on-plan lines (actions.showUpgrade, not held)
 *   freeBannerRetained                       Infrastructure V2 Free banner (G-7)
 *   servicesOverLimitA / B                   Services 402 prompt (G-2), the tier key in <strong> between them
 *   infraOverLimit / infraOverLimitHold      Infrastructure limit prompt, V2 and legacy (G-2, FD-R3, R21-M1)
 */
export const PLAN_COUNT_COPY = {
  rowDefaultVpc: 'Default VPC · not counted toward your plan\'s resource limit',
  billingDefaultVpc: 'Default VPCs aren\'t counted toward your plan\'s resource limit.',
  rowNotOnPlan: 'Not on your current plan',
  listNotOnPlan: (k: number) => `${k} ${k === 1 ? 'resource' : 'resources'} from an earlier plan ${k === 1 ? 'is' : 'are'} listed but not counted here or toward your plan's resource limit. Their types aren't on your current plan, so they aren't updated.`,
  billingNotOnPlan: 'Resources of types your current plan doesn\'t include are listed from an earlier plan. They aren\'t updated and aren\'t counted toward your plan\'s resource limit.',
  filteredNotOnPlan: (k: number) => ` · ${k} not on your current plan`,
  rowHold: 'Not updated while billing needs attention',
  holdLine: (k: number) => `${k} ${k === 1 ? 'resource isn\'t' : 'resources aren\'t'} updated or counted while your payment needs attention.`,
  updateBilling: 'Update billing',
  billingOverLimitHold: 'You\'re over your plan\'s resource limit, so Scan now is paused while your payment needs attention.',
  filteredHold: (k: number) => ` · ${k} not updated while billing needs attention`,
  upgradeKeepCurrent: 'Upgrade to keep them current',
  freeBannerRetained: 'Other types from your earlier plan stay listed but aren\'t updated.',
  servicesOverLimitA: "You've reached the AWS resource limit on the ",
  servicesOverLimitB: ' plan, so Scan now is paused. Scheduled scans still discover new resources.',
  servicesOverLimit: (tier: string) => `You've reached the AWS resource limit on the ${tier} plan, so Scan now is paused. Scheduled scans still discover new resources.`,
  infraOverLimit: 'You\'ve reached your plan\'s resource limit. Scheduled scans continue; upgrade your plan to scan on demand again.',
  infraOverLimitHold: 'You\'ve reached your plan\'s resource limit. Scheduled scans continue; on-demand scans are paused while your payment needs attention.',
  billingOverLimit: 'You\'re over your plan\'s resource limit, so Scan now is paused. Upgrade your plan to scan on demand again.',
  regionsCounted: 'Your plan\'s resource limit counts resources in every AWS Region DevControl scans, not only your home Region.',
} as const

export type NotCountedReason = 'default_vpc' | 'not_on_plan' | 'billing_hold'

/** The row note for a server-marked reason (one reason per row, D9); null for no reason or a value the client doesn't know. */
export function notCountedNote(reason: unknown): string | null {
  if (reason === 'default_vpc') return PLAN_COUNT_COPY.rowDefaultVpc
  if (reason === 'billing_hold') return PLAN_COUNT_COPY.rowHold
  if (reason === 'not_on_plan') return PLAN_COUNT_COPY.rowNotOnPlan
  return null
}

/** A workspace is on a billing hold: the server's entitlementHold, never inferred (R22-N2). */
export function isBillingHold(hold: unknown): boolean {
  return hold === 'payment' || hold === 'subscription_inactive'
}
