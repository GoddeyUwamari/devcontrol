import type { InfrastructureResource, ResourceType } from '@/lib/types'
import {
  byPricedAmountDesc,
  describeInventoryTotal,
  INVENTORY_PRICE_BASIS,
  LAMBDA_PRICE_BASIS,
  NO_PRICE_VIEW,
  type InventoryCostView,
  type InventoryTotalDisplay,
} from '@/lib/inventory-cost-display'
import { isNotRunning } from './idle'
import { lifecycleStateLabel } from '../../infrastructure/stateLabel'

/**
 * The Cost Efficiency page's resource sections (placeholder-costs PR 2, D4 and F-8).
 *
 * Every cost comes from the backend's one pricing rule (resource.cost): a priced figure with its
 * basis, or the rule's words. Nothing here reads a stored figure, and no unpriced resource is
 * ever counted, averaged, plotted or listed as $0.
 */

/**
 * F-8: the efficiency score no longer uses cost. Its inputs were the lifecycle state and five
 * cost buckets (25/40/55/70/85, from the inventory's stored figures). With cost removed the
 * lifecycle state is the only factor left, so it carries the full weight: stopped 15 and
 * starting (pending) 35 as before, and a running resource (or one with no lifecycle state)
 * 100 -- no state penalty -- instead of a cost bucket.
 */
export const EFFICIENCY_SCORE_BY_STATE = { stopped: 15, pending: 35, other: 100 } as const

export function deriveEfficiencyScore(r: Pick<InfrastructureResource, 'status'>): number {
  if (r.status === 'stopped') return EFFICIENCY_SCORE_BY_STATE.stopped
  if (r.status === 'pending') return EFFICIENCY_SCORE_BY_STATE.pending
  return EFFICIENCY_SCORE_BY_STATE.other
}

/**
 * PR 2 follow-up: the score is never presented. It only places resources; the page shows the
 * running state it stands for. Each band's name, by score: Stopped, Starting, Running. "Running"
 * is the band for any resource not reported stopped or starting (as the score's "other").
 */
export const RUNNING_STATE_BAND = {
  [EFFICIENCY_SCORE_BY_STATE.stopped]: 'Stopped',
  [EFFICIENCY_SCORE_BY_STATE.pending]: 'Starting',
  [EFFICIENCY_SCORE_BY_STATE.other]: 'Running',
} as Readonly<Record<number, string>>

/** The scatter's running-state axis ticks, lowest first. */
export const RUNNING_STATE_TICKS = [EFFICIENCY_SCORE_BY_STATE.stopped, EFFICIENCY_SCORE_BY_STATE.pending, EFFICIENCY_SCORE_BY_STATE.other]

export function runningStateBandLabel(score: number): string {
  return RUNNING_STATE_BAND[score] ?? ''
}

/**
 * One resource's running state as shown: Running, Starting or Stopped; any other lifecycle state
 * as discovered (an attached volume's "in-use", an RDS instance's "available"), and "—" when
 * there is none -- never "Running" for a state DevControl did not read (stateLabel.ts).
 */
export function runningStateLabel(r: Pick<InfrastructureResource, 'status' | 'resourceType'>): string {
  if (r.status === 'stopped') return 'Stopped'
  if (r.status === 'pending') return 'Starting'
  if (r.status === 'running') return 'Running'
  return lifecycleStateLabel(r.resourceType as string, r.status)
}

/** The column, axis and section label where the score used to be. */
export const RUNNING_STATE_HEADING = 'Running state'

/** The info note: no utilization data, so no efficiency figure. */
export const UTILIZATION_NOTE = 'Utilization-based efficiency returns when CPU and network usage are available.'

/** Where the running state is explained (the "i" badge next to it). */
export const RUNNING_STATE_EXPLANATION =
  "Running state is the resource's lifecycle state: Running, Starting or Stopped. Running covers any resource not reported " +
  'stopped or starting. It is not a utilization measure, and cost is not part of it. ' + UTILIZATION_NOTE

/** A resource below this score is listed as wasteful: today, exactly the stopped and starting ones. */
export const WASTEFUL_SCORE_BELOW = 50

export function deriveQuadrant(cost: number, efficiency: number): string {
  const highCost = cost > 15000
  const highEff = efficiency > 65
  if (highCost && highEff) return 'strategic'
  if (!highCost && highEff) return 'efficient'
  if (highCost && !highEff) return 'low-roi'
  return 'at-risk'
}

export interface ScatterPoint {
  /** The priced figure (unrounded: a $0.40 resource is never plotted at $0). */
  x: number
  y: number
  name: string
  q: string
  cost: InventoryCostView & { kind: 'priced' }
  /** The resource's running state as shown (runningStateLabel). */
  state: string
}

export interface WastefulRow {
  name: string
  type: string
  region: string
  cost: InventoryCostView
  /** Running state as shown: Stopped or Starting (only those are listed). */
  state: string
  issue: string
  savings: number | null
}

export interface ServiceEfficiencyRow {
  name: string
  /** Orders the list only; never shown. */
  score: number
  /** How many of the service's resources are stopped or starting, in words. */
  state: string
  cost: InventoryTotalDisplay
}

/** A service's running state in words: "1 stopped · 2 starting of 5", or "None stopped or starting of 5". */
export function serviceRunningStateText(scores: readonly number[]): string {
  const stopped = scores.filter((s) => s === EFFICIENCY_SCORE_BY_STATE.stopped).length
  const starting = scores.filter((s) => s === EFFICIENCY_SCORE_BY_STATE.pending).length
  const parts = [stopped > 0 ? `${stopped} stopped` : '', starting > 0 ? `${starting} starting` : ''].filter(Boolean)
  return `${parts.length > 0 ? parts.join(' · ') : 'None stopped or starting'} of ${scores.length}`
}

/**
 * The "Stopped or Starting Resources" tile (review N-1). With no resources at all it keeps
 * describeInventoryTotal's "No discovered resources". When there are resources but none is
 * stopped or starting it says so ("None stopped or starting of N", the service rows' wording),
 * never "No discovered resources". Otherwise the priced sum with its basis and K of N.
 */
export function describeNotRunning(resources: readonly InfrastructureResource[]): InventoryTotalDisplay {
  const display = describeInventoryTotal(resources.filter(isNotRunning).map((r) => r.cost))
  if (resources.length > 0 && !resources.some(isNotRunning)) {
    return { ...display, value: 'None', note: serviceRunningStateText(resources.map(deriveEfficiencyScore)) }
  }
  return display
}

export interface EfficiencyModel {
  costPerResource: InventoryTotalDisplay
  notRunning: InventoryTotalDisplay
  scatter: ScatterPoint[]
  /** Resources the scatter could not plot because they have no priced figure. */
  unplotted: number
  wasteful: WastefulRow[]
  services: ServiceEfficiencyRow[]
}

const nameOf = (r: InfrastructureResource, len: number) => (r as { serviceName?: string }).serviceName || r.serviceId?.slice(0, len) || 'Unknown'

/** Everything the page derives from the resource inventory. `savingsByName` is the demo's own savings constants. */
export function buildEfficiencyModel(resources: InfrastructureResource[], savingsByName: Readonly<Record<string, number>> = {}): EfficiencyModel {
  const scatter = resources.flatMap((r): ScatterPoint[] => {
    if (r.cost.kind !== 'priced') return []
    const eff = deriveEfficiencyScore(r)
    return [{ x: r.cost.amount, y: eff, name: nameOf(r, 12), q: deriveQuadrant(r.cost.amount, eff), cost: r.cost, state: runningStateLabel(r) }]
  })

  const wasteful = resources
    .filter((r) => deriveEfficiencyScore(r) < WASTEFUL_SCORE_BELOW)
    .sort((a, b) => byPricedAmountDesc(a.cost, b.cost))
    .slice(0, 5)
    .map((r) => {
      const name = nameOf(r, 16)
      return {
        name,
        type: (r.resourceType as string)?.toUpperCase() ?? '—',
        region: r.awsRegion || '—',
        cost: r.cost,
        state: runningStateLabel(r),
        issue: isNotRunning(r) ? 'Resource not running' : 'Efficiency analysis not available',
        // No per-resource cost_recommendations data is fetched on this page: null in real mode.
        savings: Object.prototype.hasOwnProperty.call(savingsByName, name) ? savingsByName[name] : null,
      }
    })

  const groups = new Map<string, { costs: InventoryCostView[]; scores: number[] }>()
  for (const r of resources) {
    const key = (r as { serviceName?: string }).serviceName || r.resourceType || 'Unknown'
    const g = groups.get(key) ?? { costs: [], scores: [] }
    g.costs.push(r.cost)
    g.scores.push(deriveEfficiencyScore(r))
    groups.set(key, g)
  }
  const services = [...groups.entries()]
    .map(([name, { costs, scores }]) => ({
      name,
      score: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length),
      state: serviceRunningStateText(scores),
      cost: describeInventoryTotal(costs),
    }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, 11)

  return {
    costPerResource: describeInventoryTotal(resources.map((r) => r.cost), 'average'),
    notRunning: describeNotRunning(resources),
    scatter,
    unplotted: resources.length - scatter.length,
    wasteful,
    services,
  }
}

// ── Demo inventory ─────────────────────────────────────────────────────────────
// Costs are what the backend pricing rule could produce for each row (item 3): a us-east-1
// MySQL RDS instance at list price x 730 h, a us-east-1 gp2 volume at its GB rate, a us-east-1
// x86_64 Lambda function before the free tier; EKS, CloudFront, PostgreSQL, other regions and
// EC2 have no price; a stopped instance is not running; a VPC has no direct charge.

const RDS_HOURS_ONLY = 'instance hours only; excludes storage, I/O and backups'
const priced = (amount: number, basis: string, detail: string): InventoryCostView => ({ kind: 'priced', amount, basis, detail })
const NOT_RUNNING: InventoryCostView = { kind: 'not_running' }
const NO_DIRECT_CHARGE: InventoryCostView = { kind: 'no_direct_charge' }
const DEMO_TIME = '2026-01-01T00:00:00.000Z'

const demo = (id: string, serviceName: string, resourceType: string, awsRegion: string, status: InfrastructureResource['status'], cost: InventoryCostView): InfrastructureResource => ({
  id, serviceId: `svc-${id}`, serviceName, resourceType: resourceType as ResourceType, awsId: id, awsRegion, status, cost, createdAt: DEMO_TIME, updatedAt: DEMO_TIME,
})

export const DEMO_EFFICIENCY_RESOURCES: InfrastructureResource[] = [
  demo('d1', 'rds-primary', 'rds', 'us-east-1', 'running', priced(350.40, INVENTORY_PRICE_BASIS, RDS_HOURS_ONLY)),
  demo('d2', 'rds-replica', 'rds', 'us-east-1', 'running', priced(124.83, INVENTORY_PRICE_BASIS, RDS_HOURS_ONLY)),
  demo('d3', 'lambda-api', 'lambda', 'us-east-1', 'running', priced(86.12, LAMBDA_PRICE_BASIS, 'requests and duration from 30 days of CloudWatch usage')),
  demo('d4', 'ebs-data-volume', 'ebs', 'us-east-1', 'in-use', priced(50.00, INVENTORY_PRICE_BASIS, 'volume storage only')),
  demo('d5', 'analytics-warehouse', 'rds', 'us-west-2', 'running', NO_PRICE_VIEW),
  demo('d6', 'production-postgres-primary', 'rds', 'us-east-1', 'running', NO_PRICE_VIEW),
  demo('d7', 'production-kubernetes', 'eks', 'us-east-1', 'running', NO_PRICE_VIEW),
  demo('d8', 'cdn-cluster', 'cloudfront', 'global', null, NO_PRICE_VIEW),
  demo('d9', 'payment-processor', 'ec2', 'us-east-1', 'stopped', NOT_RUNNING),
  demo('d10', 'staging-rds', 'rds', 'us-east-1', 'stopped', NOT_RUNNING),
  demo('d11', 'dev-ec2', 'ec2', 'us-east-1', 'pending', NO_PRICE_VIEW),
  demo('d12', 'prod-vpc', 'vpc', 'us-east-1', null, NO_DIRECT_CHARGE),
]

/** The demo's savings constants for its wasteful rows (positive, savings domain). */
export const DEMO_WASTEFUL_SAVINGS: Readonly<Record<string, number>> = { 'payment-processor': 497, 'staging-rds': 375 }
