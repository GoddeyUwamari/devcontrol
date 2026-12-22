/**
 * Resource checks: the shared client for GET /api/cloudwatch/metrics, used by
 * /admin/monitoring and the Dashboard's Resource checks section. The backend
 * (CloudWatchService.getMetrics) is the only source of check results and
 * caches them for 45s per (organization, range); nothing here caches, and
 * nothing here re-derives a resource's status.
 */

import { STATE_LABEL } from '@/app/(app)/admin/monitoring/operational-health/operationalHealthCopy'
import { ecsAllNeutralLine, ecsNeutralCountParts, ecsViewFromMetricsRow, type EcsView } from './ecs-service-state'

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080'

/** The range /admin/monitoring opens with. Callers that share it share the backend's cache entry. */
export const RESOURCE_CHECKS_DEFAULT_RANGE = '1h'

export interface ServiceMetric {
  label: string
  value: number
  unit?: string
}

export type ResourceCheckStatus = 'healthy' | 'degraded' | 'critical' | 'down' | 'unknown'

export interface ServiceHealth {
  name: string; description?: string; status: ResourceCheckStatus
  uptime: string; responseTime: string; errorRate: number | null; critical?: boolean
  recentIncidents?: number; uptimeHistory?: number[]; monitored?: boolean
  // Phase B additions, passed through from the backend response below.
  resourceType?: string; metrics?: ServiceMetric[]
  /** The AWS-side identifier (e.g. an EC2 instance id). */
  resourceId?: string
  /** ECS rows only: the service's state and launch type (lib/ecs-service-state.ts), when the backend sent one this page recognises. */
  ecs?: EcsView
  /**
   * EKS health truth R6, every type since multi-region PR-5a (FD-2/FD-H): false for a row outside
   * the home region (or with no recorded region; CloudFront and S3 are always counted). It is
   * listed by the API but is in none of healthSummary's counts (FD-7), so the Dashboard's
   * per-type caption leaves it out too (board 0 row 19).
   */
  countedOnDashboard?: boolean
  /**
   * Multi-region PR-5b (lock record N-2, review M-3): the region the row was recorded in (null: none recorded),
   * as the backend sent it. The Monitoring table words a not-checked row from it.
   */
  region?: string | null
  /** PR-5b: present (true) on a not-checked row listed from an earlier scan (the backend's from_earlier_scan); never inferred. */
  from_earlier_scan?: true
  /**
   * PR-5b: the row's explicit check outcome as the backend sent it (CloudWatchServiceHealth.checkOutcome):
   * 'check_failed' a required query failed (counted, undetermined); 'not_checked' PR-5a's regional gate left it
   * unchecked (listed, never counted). Absent: the check answered. Never inferred from status or monitored.
   */
  checkOutcome?: CheckOutcome
  /** PR-5b, check_failed rows only: how the required query failed (Operational Health's reason, worst first). */
  checkFailure?: CheckFailure
}

export type CheckOutcome = 'check_failed' | 'not_checked'
export type CheckFailure = 'access_denied' | 'throttled' | 'query_failed'
const CHECK_OUTCOMES: ReadonlySet<string> = new Set<CheckOutcome>(['check_failed', 'not_checked'])
const CHECK_FAILURES: ReadonlySet<string> = new Set<CheckFailure>(['access_denied', 'throttled', 'query_failed'])

// CloudWatch Scalability Phase 2D: complete-fleet aggregate health, computed server-side
// from every evaluated resource (see cloudwatch.service.ts's computeMetrics()) -- never
// derived client-side from `services` anymore, since that's now only a bounded page.
export interface HealthSummary {
  total: number; healthy: number; degraded: number; critical: number; down: number; monitored: number
  /** ECS UI follow-up (D5a): monitored ECS services in each neutral state; in `monitored`, in no status bucket. */
  ecs?: { scaledToZero: number; deleting: number; inactive: number }
  /**
   * EKS health truth (additive; present only when one is non-zero): counted EKS clusters per
   * neutral lifecycle, and outsideHomeRegion, the clusters outside the counting scope (in no
   * other field). Fix round 5 (G3), the Dashboard's explicit counts from the whole fleet, never
   * the page: creatingWithoutHealthData (home, being created, no health data), deletingOrDeleted
   * (home, being deleted + deleted) and outsideHomeRegionExisting (other regions, not deleted).
   * Read through eksDashboardCountsFrom.
   */
  eks?: {
    creating: number; updating: number; deleting: number; notFound: number; outsideHomeRegion: number
    creatingWithoutHealthData?: number; deletingOrDeleted?: number; outsideHomeRegionExisting?: number
  }
}

/**
 * The Dashboard's EKS parts (board 0 rows 17, 18, 20), from healthSummary.eks's round-5 counts as sent; 0 when absent.
 * otherRegionsNotChecked (multi-region PR-5a, board 0 row 13): present only when /api/cloudwatch/metrics says
 * multi-region is effectively OFF (multiRegionEffective false) and clusters in other regions exist.
 */
export interface EksDashboardCounts { beingCreated: number; deleted: number; otherRegions: number; otherRegionsNotChecked?: true }
export function eksDashboardCountsFrom(summary: HealthSummary, multiRegionEffective?: unknown): EksDashboardCounts {
  const counts: EksDashboardCounts = {
    beingCreated: countOf(summary.eks?.creatingWithoutHealthData),
    deleted: countOf(summary.eks?.deletingOrDeleted),
    otherRegions: countOf(summary.eks?.outsideHomeRegionExisting),
  }
  return multiRegionEffective === false && counts.otherRegions > 0 ? { ...counts, otherRegionsNotChecked: true } : counts
}
export type SystemStatus = 'healthy' | 'degraded' | 'critical' | 'down'
export interface PaginationMeta { shown: number; total: number; hasMore: boolean; cursor: string | null }

// Resource check counts among resources reporting telemetry, from the
// server's healthSummary as-is. Each type runs its own check (status checks
// for EC2/EBS, thresholds for ALB/Lambda/Aurora...), so a mixed fleet is
// reported as "N of M with no issues detected" -- never as a health
// percentage. A resource whose check produced no result ('unknown') is
// counted as undetermined, never as passing. An ECS service scaled to zero or
// deleted (being deleted + deleted) is counted on its own (ECS UI follow-up, D2),
// never as undetermined, passing or an issue; a missing or unreadable count is 0, so
// those services stay undetermined rather than vanish.
export interface CheckCounts { reporting: number; noIssues: number; withIssues: number; undetermined: number; scaledToZero: number; deleted: number; discovered: number }
const countOf = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : 0)
export function checkCountsFrom(summary: HealthSummary): CheckCounts {
  const withIssues = summary.degraded + summary.critical + summary.down
  const scaledToZero = countOf(summary.ecs?.scaledToZero)
  const deleted = countOf(summary.ecs?.deleting) + countOf(summary.ecs?.inactive)
  return {
    reporting: summary.monitored,
    noIssues: summary.healthy,
    withIssues,
    undetermined: Math.max(0, summary.monitored - summary.healthy - withIssues - scaledToZero - deleted),
    scaledToZero,
    deleted,
    discovered: summary.total,
  }
}

/**
 * The reporting resources in neither count, as /admin/monitoring words them: "1 undetermined",
 * then "1 scaled to zero" and "1 deleted" (ECS UI follow-up, D2); each only when > 0.
 */
export function notCountedParts(counts: CheckCounts): string[] {
  return [...(counts.undetermined > 0 ? [`${counts.undetermined} undetermined`] : []), ...ecsNeutralCountParts(counts)]
}

/**
 * The founder-approved line (Dec 4) for a fleet whose every reporting resource is an ECS service
 * scaled to zero or deleted: no passing or failing result, and none undetermined. Null otherwise,
 * so the caller keeps its own wording ("No check results yet" when something has no result).
 * One rule for the Dashboard and /admin/monitoring.
 */
export function allNeutralLine(counts: CheckCounts): string | null {
  const neutral = counts.scaledToZero + counts.deleted
  return counts.noIssues + counts.withIssues === 0 && neutral > 0 && neutral === counts.reporting ? ecsAllNeutralLine(neutral) : null
}

/**
 * Board 0 row 18: "· 2 EKS clusters in other regions not counted" (1: "EKS cluster in another region"). While
 * multi-region is effectively OFF (PR-5a board 0 row 13) they aren't checked at all: "… not checked right now".
 */
export function eksOtherRegionsPart(n: number, notChecked = false): string {
  const tail = notChecked ? 'not checked right now' : 'not counted'
  return n === 1 ? `1 EKS cluster in another region ${tail}` : `${n.toLocaleString()} EKS clusters in other regions ${tail}`
}
const otherRegionsPartOf = (eks: EksDashboardCounts) => eksOtherRegionsPart(eks.otherRegions, eks.otherRegionsNotChecked === true)

/**
 * The Dashboard's Monitoring row parts for EKS clusters that aren't counted (board 0 rows 17-18), after ECS's:
 * "{n} scaled to zero" (ECS), "{n} being created" (EKS, no health data), "{n} deleted" (ECS being deleted + deleted,
 * and EKS being deleted + deleted: the ECS precedent), then the other-region part. Each only when > 0.
 */
export function dashboardNeutralParts(counts: { scaledToZero: number; deleted: number }, eks: EksDashboardCounts): string[] {
  const parts: string[] = []
  if (counts.scaledToZero > 0) parts.push(`${counts.scaledToZero} scaled to zero`)
  if (eks.beingCreated > 0) parts.push(`${eks.beingCreated} being created`)
  if (counts.deleted + eks.deleted > 0) parts.push(`${counts.deleted + eks.deleted} deleted`)
  if (eks.otherRegions > 0) parts.push(otherRegionsPartOf(eks))
  return parts
}

/**
 * Founder ruling Dec 9 (review L-2): the Dashboard's "No check results yet" also names the EKS clusters in other
 * regions (row 18's part), so a fleet whose only EKS clusters are elsewhere never reads as if it had none:
 * "No check results yet · 2 EKS clusters in other regions not counted". healthSummary.eks's whole-fleet count.
 */
export function noCheckResultsLine(eks: EksDashboardCounts): 'No check results yet' | `No check results yet · ${string}` {
  return eks.otherRegions > 0 ? `No check results yet · ${otherRegionsPartOf(eks)}` : 'No check results yet'
}

/**
 * Whether a response row is one DevControl couldn't check: the backend's isCouldntCheckRow rule
 * (couldnt-check-row.ts), from its explicit outcomes only, never from `status: 'unknown'`. An EKS cluster
 * being deleted is left out whatever its health data says, as eksCountOf (eks-cluster-health.ts) does: it
 * is counted as deleted.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isCouldntCheckServiceRow(s: any): boolean {
  if (s?.checkOutcome === 'check_failed') return true
  if (s?.resourceType === 'ecs') return s.ecs?.state === 'couldnt_check'
  return s?.resourceType === 'eks' && s.eks?.health === 'couldnt_check' && s.eks.lifecycle !== 'deleting'
}

/**
 * The whole fleet's counted results when the page holds only part of it, one row per tally with its count
 * (backend check-results-by-type.ts), shaped as the endpoint's rows so mapServiceRow and checkResultLabel
 * read them as usual. Null when absent: nothing couldn't be checked, every row is on the page, or an older backend.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function fleetCheckResultRows(checkResults: unknown): Array<{ row: any; count: number }> | null {
  if (!Array.isArray(checkResults)) return null
  return checkResults.filter((t) => t && typeof t === 'object' && countOf(t.count) > 0).map((t) => ({
    row: {
      resourceType: t.resourceType,
      status: t.status,
      monitored: t.monitored,
      uptime: t.hasUptime === true ? 100 : null,
      ...(t.ecs ? { ecs: { state: t.ecs.state, stateReason: t.ecs.stateReason, launchType: 'unknown' } } : {}),
      ...(t.couldntCheck === true ? { checkOutcome: 'check_failed' } : {}),
    },
    count: t.count,
  }))
}

/**
 * No resource has a result and at least one couldn't be checked: Operational Health's "Couldn't check", with
 * the EKS part noCheckResultsLine adds. "No check results yet" stays for a fleet where nothing failed.
 */
export function couldntCheckLine(eks: EksDashboardCounts): typeof STATE_LABEL.couldnt_check | `${typeof STATE_LABEL.couldnt_check} · ${string}` {
  return eks.otherRegions > 0 ? `${STATE_LABEL.couldnt_check} · ${otherRegionsPartOf(eks)}` : STATE_LABEL.couldnt_check
}

/**
 * Board 0 row 20, case C (founder, Dec 8), no chip: nothing is counted (no result, nothing undetermined, no ECS
 * service) and EKS clusters are being created or deleted. "No active clusters to check · 1 EKS cluster being
 * created · 1 deleted", only the parts that apply, then the other-region part. Null otherwise.
 */
export function eksNeutralOnlyLine(counts: CheckCounts, eks: EksDashboardCounts): string | null {
  if (counts.reporting !== 0 || counts.noIssues + counts.withIssues !== 0 || eks.beingCreated + eks.deleted === 0) return null
  return [
    'No active clusters to check',
    eks.beingCreated > 0 ? `${eks.beingCreated} EKS ${eks.beingCreated === 1 ? 'cluster' : 'clusters'} being created` : null,
    eks.deleted > 0 ? `${eks.deleted} deleted` : null,
    eks.otherRegions > 0 ? otherRegionsPartOf(eks) : null,
  ].filter(Boolean).join(' · ')
}

// CloudWatch Scalability Phase 2D: shared mapper so the first page and subsequent pages
// map a raw API service row to the display shape identically.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const mapServiceRow = (s: any): ServiceHealth => ({
  name: s.name,
  description: s.description,
  status: s.status,
  uptime: s.uptime !== null && s.uptime !== undefined ? `${s.uptime}%` : 'N/A',
  responseTime: s.responseTimeMs !== null && s.responseTimeMs !== undefined ? `${s.responseTimeMs}ms` : 'N/A',
  errorRate: s.errorRate ?? null,
  critical: s.critical,
  monitored: s.monitored,
  // Phase B: pass through resourceType and metrics — previously dropped here even
  // though the backend already returned resourceType, which is why filter tabs and
  // per-resource metrics couldn't be built without this fix.
  resourceType: s.resourceType,
  metrics: Array.isArray(s.metrics) ? s.metrics : undefined,
  resourceId: typeof s.resourceId === 'string' ? s.resourceId : undefined,
  ...(s.resourceType === 'ecs' ? { ecs: ecsViewFromMetricsRow(s.ecs) } : {}),
  // Every type since multi-region PR-5a (FD-2/FD-H); the backend sends it on a non-EKS row only when false.
  ...(typeof s.countedOnDashboard === 'boolean' ? { countedOnDashboard: s.countedOnDashboard } : {}),
  // Multi-region PR-5b (lock record N-2): kept, never dropped and never inferred, so the table words a
  // not-checked row with Operational Health's rule and a failed row with its reason.
  ...(typeof s.region === 'string' || s.region === null ? { region: s.region } : {}),
  ...(s.from_earlier_scan === true ? { from_earlier_scan: true as const } : {}),
  ...(typeof s.checkOutcome === 'string' && CHECK_OUTCOMES.has(s.checkOutcome) ? { checkOutcome: s.checkOutcome as CheckOutcome } : {}),
  ...(s.checkOutcome === 'check_failed' && typeof s.checkFailure === 'string' && CHECK_FAILURES.has(s.checkFailure) ? { checkFailure: s.checkFailure as CheckFailure } : {}),
})

function authToken(): string | null | undefined {
  return document.cookie.split(';').find(c => c.trim().startsWith('auth-token='))?.split('=')[1] || localStorage.getItem('accessToken')
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type CloudWatchMetricsData = any

/**
 * 'ok': the endpoint returned check results. 'not_connected': it answered
 * `data: null` (no AWS account for this organization). 'connection_failed': it
 * answered `data: null` with that reason (an account whose connection couldn't be
 * used, e.g. AWS refused the role). 'failed': the request failed or returned no
 * success flag.
 */
export type CloudWatchMetricsResult =
  | { kind: 'ok'; data: CloudWatchMetricsData }
  | { kind: 'not_connected' }
  | { kind: 'connection_failed' }
  | { kind: 'failed' }

/**
 * One GET /api/cloudwatch/metrics. `forceRefresh` maps to `?refresh=true`, the backend's
 * explicit cache-bypass signal -- only a user asking for fresh data passes it.
 */
export async function requestCloudWatchMetrics(opts: { range?: string; forceRefresh?: boolean; cursor?: string } = {}): Promise<CloudWatchMetricsResult> {
  try {
    const params = new URLSearchParams()
    if (opts.range) params.set('range', opts.range)
    if (opts.forceRefresh) params.set('refresh', 'true')
    if (opts.cursor) params.set('cursor', opts.cursor)
    const query = params.toString()
    const res = await fetch(`${API_URL}/api/cloudwatch/metrics${query ? `?${query}` : ''}`, { headers: { 'Authorization': `Bearer ${authToken()}` } })
    const data = await res.json()
    if (data.success && data.data) return { kind: 'ok', data: data.data }
    if (data.success && data.data === null) return { kind: data.reason === 'connection_failed' ? 'connection_failed' : 'not_connected' }
    return { kind: 'failed' }
  } catch {
    return { kind: 'failed' }
  }
}
