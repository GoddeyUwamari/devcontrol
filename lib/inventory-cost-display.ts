/**
 * How a page shows an inventory resource's monthly cost (placeholder-costs PR 2).
 *
 * There is no pricing here. The backend's one rule (backend/src/services/inventory-cost.ts,
 * inventoryCost) decides every resource's cost and sends its result; GET /api/infrastructure
 * and GET /api/services carry it as `cost`. The stored estimated_monthly_cost (mostly flat
 * placeholders) never reaches the browser. This module only words that result and adds results
 * up the way the backend does (aggregateInventoryCosts): parity is pinned by
 * lib/__tests__/inventory-cost-display-parity.test.ts.
 *
 * Governing principle: a resource cost is either supported by a defensible pricing basis or it
 * is not presented as a dollar figure. "No price" is never $0, and a genuine zero keeps its own
 * words ("Not running: no instance-hour charge", "No direct charge", "No billable usage
 * recorded"). A total sums priced figures only and always says "K of N priced".
 */
import { formatUsdCents } from '@/lib/utils'
import type { InventoryCostKind, InventoryCostView } from '@/lib/types'

export type { InventoryCostKind, InventoryCostView }

export const INVENTORY_PRICE_BASIS = 'us-east-1 list-price estimate'
export const LAMBDA_PRICE_BASIS = 'us-east-1 list price, before free tier'
export const NO_PRICE_TEXT = 'No price'
export const NOT_RUNNING_TEXT = 'Not running: no instance-hour charge'
export const NO_DIRECT_CHARGE_TEXT = 'No direct charge'
export const NO_BILLABLE_USAGE_TEXT = 'No billable usage recorded'
export const VPC_SEPARATE_CHARGES_LINE = 'NAT gateways, endpoints and data transfer are charged separately.'
export const LAMBDA_TOTAL_QUALIFIER = 'Lambda before free tier'
export const INVENTORY_TOTAL_BASIS_WITH_LAMBDA = `${INVENTORY_PRICE_BASIS}s; ${LAMBDA_TOTAL_QUALIFIER}`
export const EXCLUDED_GROUP_TEXT = 'not running, with no direct charge, or with no billable usage'

const NON_PRICED_KINDS: ReadonlySet<string> = new Set(['not_running', 'no_direct_charge', 'no_billable_usage', 'no_price'])

/** The view of anything that is not a well-formed rule result (an old payload, a legacy row): "No price". */
export const NO_PRICE_VIEW: InventoryCostView = { kind: 'no_price', reason: 'no price from the pricing rule' }

/**
 * Reads the API's `cost` field. Only a well-formed result is kept: a priced figure must be a
 * finite amount of at least $0 with its basis. Anything else is "No price" -- never $0.
 */
export function toInventoryCostView(raw: unknown): InventoryCostView {
  if (raw === null || typeof raw !== 'object') return NO_PRICE_VIEW
  const r = raw as Record<string, unknown>
  if (r.kind === 'priced') {
    const amount = typeof r.amount === 'number' ? r.amount : Number.NaN
    if (!Number.isFinite(amount) || amount < 0 || typeof r.basis !== 'string' || r.basis === '') return NO_PRICE_VIEW
    return { kind: 'priced', amount, basis: r.basis, detail: typeof r.detail === 'string' ? r.detail : '' }
  }
  if (typeof r.kind === 'string' && NON_PRICED_KINDS.has(r.kind)) {
    return { kind: r.kind as Exclude<InventoryCostKind, 'priced'>, ...(typeof r.reason === 'string' ? { reason: r.reason } : {}) }
  }
  return NO_PRICE_VIEW
}

/** A resource whose `cost` is re-read through toInventoryCostView: whatever arrived, the page sees a well-formed result. */
export function withInventoryCost<T extends object>(r: T): T & { cost: InventoryCostView } {
  return { ...r, cost: toInventoryCostView((r as { cost?: unknown }).cost) }
}

/** The priced amount, or null for every other kind (never 0 for "no figure"). */
export function pricedAmount(view: InventoryCostView): number | null {
  return view.kind === 'priced' ? view.amount : null
}

/** USD with cents; a positive amount under a cent is "<$0.01", never "$0.00" (backend formatInventoryUsd). */
export function formatInventoryUsd(amount: number): string {
  if (amount > 0 && amount < 0.005) return '<$0.01'
  return formatUsdCents(amount)
}

/** A non-priced kind's words. */
export function inventoryCostWords(kind: Exclude<InventoryCostKind, 'priced'>): string {
  switch (kind) {
    case 'not_running': return NOT_RUNNING_TEXT
    case 'no_direct_charge': return NO_DIRECT_CHARGE_TEXT
    case 'no_billable_usage': return NO_BILLABLE_USAGE_TEXT
    default: return NO_PRICE_TEXT
  }
}

/** The short cell text: "$12.41" for a priced figure, otherwise the kind's words. */
export function inventoryCostText(view: InventoryCostView): string {
  return view.kind === 'priced' ? formatInventoryUsd(view.amount) : inventoryCostWords(view.kind)
}

/** The explanation that goes with the cell (a tooltip or a second line): the basis, or why there is no figure. */
export function inventoryCostExplanation(view: InventoryCostView): string {
  switch (view.kind) {
    case 'priced': return view.detail ? `${view.basis}; ${view.detail}` : view.basis
    case 'no_direct_charge': return `${NO_DIRECT_CHARGE_TEXT}. ${VPC_SEPARATE_CHARGES_LINE}`
    case 'not_running': return 'Stopped: no instance-hour charge. Storage is still charged.'
    case 'no_billable_usage': return 'No invocations in the 30 days read and no provisioned concurrency: no request or duration charge.'
    default: return 'DevControl has no defensible price for this resource, so no figure is shown; it is not a zero cost.'
  }
}

export interface InventoryCostTotal {
  /** K: priced resources. */
  pricedResources: number
  /** N: priced + no price. */
  totalResources: number
  /** M: not running, with no direct charge, or with no billable usage (outside N). */
  excludedResources: number
  /** Sum of priced amounts; null when nothing is priced. */
  amount: number | null
  pricedLambdaResources: number
  notRunning: number
  noDirectCharge: number
  noBillableUsage: number
  noPrice: number
}

/** The backend's aggregateInventoryCosts over views: sums priced amounts only, K of N. */
export function aggregateInventoryCostViews(views: readonly InventoryCostView[]): InventoryCostTotal {
  let amount = 0
  const t: InventoryCostTotal = {
    pricedResources: 0, totalResources: 0, excludedResources: 0, amount: null, pricedLambdaResources: 0,
    notRunning: 0, noDirectCharge: 0, noBillableUsage: 0, noPrice: 0,
  }
  for (const v of views) {
    if (v.kind === 'priced') {
      t.pricedResources++
      amount += v.amount
      if (v.basis === LAMBDA_PRICE_BASIS) t.pricedLambdaResources++
    } else if (v.kind === 'not_running') t.notRunning++
    else if (v.kind === 'no_direct_charge') t.noDirectCharge++
    else if (v.kind === 'no_billable_usage') t.noBillableUsage++
    else t.noPrice++
  }
  t.totalResources = t.pricedResources + t.noPrice
  t.excludedResources = t.notRunning + t.noDirectCharge + t.noBillableUsage
  t.amount = t.pricedResources > 0 ? amount : null
  return t
}

/** "K of N priced[ · M not running, with no direct charge, or with no billable usage]" (backend inventoryCoverageText). */
export function inventoryCoverageText(total: Pick<InventoryCostTotal, 'pricedResources' | 'totalResources' | 'excludedResources'>): string {
  const m = total.excludedResources
  return `${total.pricedResources} of ${total.totalResources} priced${m > 0 ? ` · ${m} ${EXCLUDED_GROUP_TEXT}` : ''}`
}

/** A total's basis label (backend inventoryTotalBasis): the Lambda qualification when a Lambda figure is in it. */
export function inventoryTotalBasis(total: Pick<InventoryCostTotal, 'pricedLambdaResources'>): string {
  return total.pricedLambdaResources > 0 ? INVENTORY_TOTAL_BASIS_WITH_LAMBDA : INVENTORY_PRICE_BASIS
}

export interface InventoryTotalDisplay {
  /** "$X", "No price", or a genuine zero's words; "—" when there are no resources at all. */
  value: string
  /** The basis and "K of N priced", or why there is no figure. */
  note: string
  /** The figure shown, only when there is one. */
  amount: number | null
  total: InventoryCostTotal
}

/**
 * A tile's figure over a set of resources. 'sum' adds the priced figures; 'average' divides them
 * by K (the priced resources), never by N, so an unpriced resource never counts as $0.
 */
export function describeInventoryTotal(views: readonly InventoryCostView[], mode: 'sum' | 'average' = 'sum'): InventoryTotalDisplay {
  const total = aggregateInventoryCostViews(views)
  const coverage = inventoryCoverageText(total)
  if (views.length === 0) return { value: '—', note: 'No discovered resources', amount: null, total }
  if (total.amount !== null) {
    const amount = mode === 'average' ? total.amount / total.pricedResources : total.amount
    const prefix = mode === 'average' ? 'Average of the priced resources · ' : ''
    return { value: formatInventoryUsd(amount), note: `${prefix}${inventoryTotalBasis(total)} · ${coverage}`, amount, total }
  }
  if (total.totalResources === 0) {
    // Nothing is expected to have a price: every resource is a genuine zero in words. One kind
    // keeps its own words; a mix is described by the coverage line.
    const kinds = new Set(views.map((v) => v.kind))
    const only = kinds.size === 1 ? [...kinds][0] : null
    const value = only && only !== 'priced' ? inventoryCostWords(only) : NO_PRICE_TEXT
    return { value, note: `${total.excludedResources} ${EXCLUDED_GROUP_TEXT}`, amount: null, total }
  }
  return { value: NO_PRICE_TEXT, note: coverage, amount: null, total }
}

/** Sort comparator: priced figures first, largest first; everything else after, never as $0. */
export function byPricedAmountDesc(a: InventoryCostView, b: InventoryCostView): number {
  const x = pricedAmount(a)
  const y = pricedAmount(b)
  if (x !== null && y !== null) return y - x
  if (x === null && y === null) return 0
  return x === null ? 1 : -1
}
