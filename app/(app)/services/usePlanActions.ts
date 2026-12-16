'use client'

import type { AWSServicesPage } from '@/lib/services/aws-services.service'
import { useBillingSummary } from '@/lib/hooks/use-billing-summary'
import { usePlan } from '@/lib/hooks/use-plan'
import { useCurrentRole } from '@/lib/hooks/use-current-role'
import { useCustomerPortal } from '@/lib/hooks/use-customer-portal'
import { hasPlanMarks } from './allResources'

/** What the All resources lines may offer (MK-3, MK-4). */
export interface PlanActions {
  /** A billing hold (organization.entitlementHold, R22-N2): no upgrade instruction (FD-R1, FD-R2). */
  held: boolean
  /** "Upgrade to keep them current": Billing offers an upgrade (actions.showUpgrade) and the workspace is not held. */
  showUpgradeLink: boolean
  /** "Update billing": an owner or admin, and Billing would show Manage Billing (actions.manageSubscription). */
  canUpdateBilling: boolean
  onUpdateBilling: () => void
  portalBusy: boolean
}

/**
 * The billing summary, for the All resources lines only (founder Q4): read only while the list reports
 * rows a hold keeps out or that are not on the plan, so a workspace with nothing marked makes no new
 * request. A failed or pending read offers nothing: no "Update billing" and no "Upgrade to keep them
 * current"; the sentences stay (they come from the list).
 */
export function usePlanActions(orgId: string | null, page: AWSServicesPage | null | undefined, realMode: boolean): PlanActions | undefined {
  const marked = hasPlanMarks(page)
  const summary = useBillingSummary(orgId, realMode && marked)
  const { billingHold } = usePlan()
  // The same rule as useIsBillingAdmin (owner or admin; unknown role = no action).
  const role = useCurrentRole()
  const isBillingAdmin = role === 'owner' || role === 'admin'
  const portal = useCustomerPortal()
  if (!marked) return undefined
  const actions = summary.isSuccess ? summary.data.actions : undefined
  return {
    held: billingHold,
    showUpgradeLink: !billingHold && actions?.showUpgrade === true,
    canUpdateBilling: isBillingAdmin && actions?.manageSubscription === true,
    onUpdateBilling: portal.open,
    portalBusy: portal.busy,
  }
}
