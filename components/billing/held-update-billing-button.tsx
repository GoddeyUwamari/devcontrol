'use client'

import { useAuth } from '@/lib/contexts/auth-context'
import { useHeldBillingAction } from '@/lib/hooks/use-held-billing-action'
import { PLAN_COUNT_COPY } from '@/lib/plan/plan-count-copy'

/**
 * D11: "Update billing" (Customer Portal) for a held placement, rendered only inside that placement's held
 * branch, so nothing here runs, and no billing summary is read, while the workspace is not held. Shows for
 * an owner/admin with a Stripe subscription only (locked mock `canUpdate`); nothing for anyone else.
 */
export function HeldUpdateBillingButton({ className }: { className: string }) {
  const { organization } = useAuth()
  const action = useHeldBillingAction(organization?.id, true)
  if (!action.canUpdateBilling) return null
  return (
    <button type="button" data-action="open-customer-portal" onClick={action.onUpdateBilling} disabled={action.busy} className={className}>
      {PLAN_COUNT_COPY.updateBilling}
    </button>
  )
}
