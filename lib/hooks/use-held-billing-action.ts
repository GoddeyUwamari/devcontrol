'use client'

import { useBillingSummary } from '@/lib/hooks/use-billing-summary'
import { useCurrentRole } from '@/lib/hooks/use-current-role'
import { useCustomerPortal } from '@/lib/hooks/use-customer-portal'
import type { Subscription } from '@/types/billing'

export interface HeldBillingAction {
  /**
   * D11 (locked mock r2.1 `canUpdate`): "Update billing" is offered only to an owner/admin whose plan has a
   * Stripe subscription (the billing summary's actions.manageSubscription). A member, an unknown role, a
   * plan our team manages, or a summary not (yet) read: nothing.
   */
  canUpdateBilling: boolean
  /** Opens the Stripe Customer Portal (the same action as Billing's Manage Billing). */
  onUpdateBilling: () => void
  busy: boolean
  /** The billing summary once read (only while held); undefined while pending, after a failed read, or not held. */
  summary: Subscription | undefined
}

/**
 * The "Update billing" action of D11's held placements outside Billing (Services, Infrastructure,
 * Deployments, GitHub repositories). The billing summary is read only while `held`, so a workspace that
 * is not held makes no new request (inventory keep-nonheld).
 */
export function useHeldBillingAction(orgId: string | null | undefined, held: boolean): HeldBillingAction {
  const summary = useBillingSummary(orgId, held)
  // The same rule as useIsBillingAdmin (owner or admin; unknown role = no action).
  const role = useCurrentRole()
  const portal = useCustomerPortal()
  const canUpdateBilling =
    held && (role === 'owner' || role === 'admin') && summary.isSuccess && summary.data.actions?.manageSubscription === true
  return { canUpdateBilling, onUpdateBilling: portal.open, busy: portal.busy, summary: held && summary.isSuccess ? summary.data : undefined }
}
