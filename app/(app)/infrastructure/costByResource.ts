import type { InfrastructureResource } from '@/lib/types'
import { aggregateInventoryCostViews, inventoryCoverageText, inventoryTotalBasis, type InventoryCostTotal } from '@/lib/inventory-cost-display'

export interface EstimatedCostRow {
  id: string
  name: string
  cost: number
  /** The figure's own basis ("us-east-1 list-price estimate", or Lambda's). */
  basis: string
  /** What the figure covers ("instance hours only; ..."). */
  detail: string
  /** Bar length relative to the largest row shown (0-100). A visual, not a share of anything. */
  barWidth: number
}

/**
 * The resources with the largest priced monthly cost, one row per resource (placeholder-costs
 * PR 2, C2).
 *
 * Only a priced figure from the backend's one pricing rule (resource.cost, kind 'priced') is
 * listed, with its basis. A resource with no price, a stopped instance, a VPC or a zero-usage
 * function is left out, never counted as $0; so is a $0 figure, which is not a "largest cost".
 * No percentage is given: the only denominator here is the resources this page loaded, which is
 * not the account's bill.
 */
export function largestEstimatedCosts(
  resources: Pick<InfrastructureResource, 'id' | 'serviceName' | 'awsId' | 'cost'>[],
  limit = 5,
): EstimatedCostRow[] {
  const top = resources
    .flatMap((r) => (r.cost.kind === 'priced' && r.cost.amount > 0
      ? [{ id: r.id, name: r.serviceName || r.awsId || 'Unknown', cost: r.cost.amount, basis: r.cost.basis, detail: r.cost.detail }]
      : []))
    .sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .slice(0, limit)
  const max = top[0]?.cost ?? 0
  return top.map((r) => ({ ...r, barWidth: Math.round((r.cost / max) * 100) }))
}

/** The card's header line: the basis of what is listed and "K of N priced" over the resources loaded. */
export function largestEstimatedCostsCoverage(resources: Pick<InfrastructureResource, 'cost'>[]): { basis: string; coverage: string; total: InventoryCostTotal } {
  const total = aggregateInventoryCostViews(resources.map((r) => r.cost))
  return { basis: inventoryTotalBasis(total), coverage: inventoryCoverageText(total), total }
}
