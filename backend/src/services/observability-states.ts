/**
 * Observability states (OB2): the explicit per-resource states GET
 * /api/observability/resources reports, derived from one CloudWatchService
 * evaluation plus the evidence that evaluation collected about how each query
 * ended. Pure: no AWS, no database.
 *
 * The page shows the status sent here and never infers health from a missing
 * value, so every state is explicit:
 *
 *   check_status    passing | needs_attention | failing | stopped | not_measured | unknown
 *   unknown_reason  set exactly when check_status is unknown:
 *                   access_denied | throttled | query_failed      a query did not complete
 *                   outside_region | outside_account              not in the queried scope
 *                   not_supported                                 a check exists, this resource can't be evaluated by it
 *                   no_activity                                   the activity query completed with zero (idle)
 *                   no_telemetry                                  every query completed with no datapoints
 *                                                                 (RDS: any of its core queries did)
 *                   not_enough_traffic                            a load balancer served fewer than 100
 *                                                                 requests and fewer than 100 5xx in the range
 *   telemetry       reporting     a query completed with at least one datapoint
 *                                 (point-in-time types: the describe call returned a status)
 *                   no_telemetry  every query completed and returned nothing
 *                   unknown       otherwise, including not queried at all
 *   activity        active | no_activity, only for Lambda (Invocations) and ALB
 *                   (RequestCount, or any 5xx), and only from a completed query; null otherwise
 *   status_detail   the AWS-reported state behind check_status when that state decided
 *                   it (RDS: failing, transitional or unrecognised); null otherwise
 *
 * Precedence (first match wins):
 *   1. outside_account, then outside_region;
 *   2. not measured (stopped, for a stopped Aurora member RDS instance);
 *   3. an RDS status from discovery: stopped/stopping -> stopped, the failing list ->
 *      failing, the transitional list -> needs_attention (with status_detail) -- even
 *      when its metric queries or the whole RDS block failed or returned nothing;
 *   4. a failed type block (unknown/query_failed);
 *   5. no evaluated row or evidence, or no query could be built (not_supported);
 *   6. a load balancer whose 5xx rule says needs_attention or failing (stands even
 *      when the latency query failed or returned nothing);
 *   7. a query that did not complete (unknown with its reason);
 *   8. a deliberate stop (evidence says stopped; EC2 stopped/stopping/shutting-down);
 *   9. a resource the check can't evaluate (not_supported);
 *  10. RDS: an unrecognised status (not_supported), else available /
 *      storage-optimization judged by its core metrics (no_telemetry if any is
 *      empty; storage and CPU);
 *  11. load balancer: no_activity, not_enough_traffic, then the worse of the 5xx and
 *      latency results (no_telemetry when latency has no data);
 *  12. Lambda: throttles > 0 -> needs_attention (before idle; not for a Failed function
 *      or a critical verdict);
 *  13. an Inactive Lambda function (no_activity);
 *  14. a completed activity query at zero (no_activity, unless the evaluator found a
 *      real failure);
 *  15. the evaluator's own verdict.
 *
 * The legacy CloudWatchServiceHealth rows are read, never changed: this module
 * adds states beside them.
 */
import type { QueryOutcome } from './cloudwatch-metric-batch.util'
import { eksLifecycleSplitOf, type EksClusterHealthDetail, type EksCouldntCheckReason, type EksHealthResult, type EksIssueCode, type EksIssueSeverity, type EksLifecycle } from './eks-cluster-health'
import { ecsPlacingKinds, type EcsCapacityProviderKind, type EcsLaunchType, type EcsServiceHealthDetail, type EcsServiceState, type EcsStateReason } from './ecs-service-health'

export type CheckStatus = 'passing' | 'needs_attention' | 'failing' | 'stopped' | 'not_measured' | 'unknown'
export type UnknownReason =
  | 'access_denied'
  | 'throttled'
  | 'query_failed'
  | 'outside_region'
  | 'outside_account'
  | 'not_supported'
  | 'no_activity'
  | 'no_telemetry'
  | 'not_enough_traffic'
export type TelemetryState = 'reporting' | 'no_telemetry' | 'unknown'
export type ActivityState = 'active' | 'no_activity'
export type MetricStatistic = 'Average' | 'Sum' | 'Maximum' | 'Minimum'

export interface ObservabilityMetric {
  label: string
  value: number
  unit?: string
  statistic: MetricStatistic | null
  // The range (e.g. "1h") for a value computed over the window; "current" for a point-in-time value.
  window: string
}

export interface ObservabilityRow {
  resource_id: string
  resource_type: string
  name: string
  region: string | null
  check_status: CheckStatus
  unknown_reason: UnknownReason | null
  telemetry: TelemetryState
  activity: ActivityState | null
  status_detail: string | null
  last_seen: string | null
  last_seen_source: 'datapoint' | 'observation' | null
  metrics: ObservabilityMetric[]
  // ECS rows only (ECS UI follow-up, founder-approved D5b, 2026-12-04; additive): the
  // service's state and launch type from the same evaluation, codes only (no AWS text).
  // The page words the row from it; check_status above is unchanged by it.
  ecs?: ObservabilityEcs
  // EKS rows only (EKS health truth FD-1, additive): the cluster's lifecycle, control-plane
  // health result, issue codes and couldn't-check reason from the same evaluation, codes only.
  // check_status above is unchanged by it; the page will word the row from it (mock pending).
  eks?: ObservabilityEks
  // EKS rows only, in or out of scope (fix round 1 R6, additive): whether the cluster counts in
  // the Dashboard's totals (home region only, FD-7; the same rule as the sweep's countedOnDashboard).
  counted_on_dashboard?: boolean
  // EKS rows outside the home region only (fix round 5 G1, additive): the cluster's REAL result,
  // computed exactly as a home-region cluster's is (same verdict, Last seen and metrics), from the
  // sweep's own DescribeCluster in the cluster's region. Present only when the sweep described the
  // cluster (an `eks` block is sent beside it). The row's own check_status / unknown_reason
  // (unknown / outside_region), last_seen and metrics are unchanged, so every home-region total
  // (type_summary, type_breakdown's existing keys, fleet_summary, collection, the table's filters
  // and order) is exactly what it was; counted_on_dashboard is false. Other resource types
  // outside the home region never carry it.
  own_region_result?: ObservabilityOwnRegionResult
  // Multi-region PR-5a (board 0 row 4, FD-F), additive: present (true) only on an outside_region
  // row while multi-region is effectively OFF and the row is outside PR-1's discovery scope
  // (resourceInScope): it is listed from an earlier scan of a region that isn't scanned or checked now.
  // Never on an outside_account row, a no-region row or a regionless type.
  from_earlier_scan?: true
}

/** G1: an other-region EKS cluster's result, the fields a home-region row carries at top level. */
export interface ObservabilityOwnRegionResult {
  /** The region the cluster was checked in (the row's own region). */
  region: string
  check_status: CheckStatus
  unknown_reason: UnknownReason | null
  telemetry: TelemetryState
  activity: ActivityState | null
  status_detail: string | null
  last_seen: string | null
  last_seen_source: 'datapoint' | 'observation' | null
  metrics: ObservabilityMetric[]
}

export interface ObservabilityEks {
  lifecycle: EksLifecycle | null
  health: EksHealthResult
  severity: 'failing' | 'needs_attention' | null
  couldnt_check_reason: EksCouldntCheckReason | null
  issues: Array<{ code: EksIssueCode; severity: EksIssueSeverity }>
  version: string | null
}

export interface ObservabilityEcs {
  state: EcsServiceState
  state_reason: EcsStateReason
  launch_type: EcsLaunchType
  /** The kinds of the capacity providers that place tasks (ecsPlacingKinds); never provider names. */
  capacity_kinds: EcsCapacityProviderKind[]
}

export interface TypeSummary {
  count: number
  passing: number
  needs_attention: number
  failing: number
  other: number
}

/**
 * OB2.1: the explicit split behind TypeSummary.other, for a type and for the fleet.
 *
 *   count       = measured + neutral + not_measured + outside_scope
 *   measured    = passing + needs_attention + failing + check_unknown
 *                 (check_unknown: unknown for any reason that isn't neutral or out of scope)
 *   check_failed: the check_unknown rows whose query failed, was denied or throttled
 *   neutral     = stopped + no_activity + not_enough_traffic (never failing, never passing)
 *   outside_scope: unknown/outside_region or unknown/outside_account (not checked here)
 *   reporting + no_telemetry + unknown = measured (telemetry of the measured rows only)
 */
export interface ObservabilityBreakdown {
  count: number
  measured: number
  passing: number
  needs_attention: number
  failing: number
  check_unknown: number
  check_failed: number
  neutral: number
  stopped: number
  no_activity: number
  not_enough_traffic: number
  not_measured: number
  outside_scope: number
  reporting: number
  no_telemetry: number
  unknown: number
  // Fix round 5 (G2), additive, on the EKS type's breakdown only (never another type's, never
  // fleet_summary): the split behind EKS `stopped` (which keeps its value, so
  // creating_no_health_data + being_deleted + deleted = stopped), and the EKS clusters in
  // other regions that the sweep checked (G1's own_region_result rows; each is also, as before,
  // in outside_scope). Rule: eksLifecycleSplitOf in eks-cluster-health.ts.
  /** Home region, CREATING with no health data from AWS (a creating cluster judged on its health data is not here). */
  creating_no_health_data?: number
  /** Home region, DELETING. */
  being_deleted?: number
  /** Home region, deleted (DescribeCluster: not found). */
  deleted?: number
  /** Other regions, checked (carry own_region_result): listed, not counted in any home total. */
  outside_region_checked?: number
  /**
   * Multi-region PR-5a (RC-1), additive, on a type's breakdown only (never fleet_summary), present
   * only when > 0: the outside_scope rows that are outside the REGION (unknown/outside_region); the
   * rest of outside_scope is outside the account. "What we monitor" says "Found only outside {home}"
   * only when the two are equal.
   */
  outside_region?: number
}

/** The EKS-only keys of ObservabilityBreakdown (G2). */
const EKS_BREAKDOWN_KEYS = ['creating_no_health_data', 'being_deleted', 'deleted', 'outside_region_checked'] as const

/** How one resource's queries ended, recorded by the evaluator that ran them. */
export interface ResourceEvidence {
  // cloudwatch: GetMetricData queries (Aurora also records its describe call as 'describe').
  // point_in_time: one describe call, recorded as 'describe'.
  kind: 'cloudwatch' | 'point_in_time'
  // Every query the resource's check needs, by metric key.
  queries: Record<string, QueryOutcome>
  // The sparse activity query, for Lambda and ALB.
  activity?: { key: string; value: number | null }
  // Each current-window query's value over the window, by metric key (null: no datapoints).
  values?: Record<string, number | null>
  newestDatapointAt: Date | null
  // The check exists but this resource can't be evaluated by it (not found, unrecognized state...).
  unsupported?: boolean
  // AWS reports a deliberate stop (Aurora stopped/stopping, CloudFront disabled).
  stopped?: boolean
}

export type EvidenceSink = Map<string, ResourceEvidence>

/** The fields of a legacy evaluated row this module reads. */
export interface EvaluatedRowView {
  status: 'healthy' | 'degraded' | 'critical' | 'down' | 'unknown'
  responseTimeMs: number | null
  metrics?: Array<{ label: string; value: number; unit?: string }>
  ecs?: Pick<EcsServiceHealthDetail, 'state' | 'stateReason' | 'launchType' | 'capacityProviders'>
  eks?: EksClusterHealthDetail
}

export interface InventoryView {
  id: string
  resource_id: string
  resource_name: string | null
  resource_type: string
  resource_arn: string
  region?: string | null
  status: string | null
  metadata: Record<string, any> | null
}

export interface StoredObservation {
  lastDatapointAt: Date | null
  lastSuccessfulCheckAt: Date | null
}

export interface RowContext {
  // The connected account (12 digits) and the region every client queried; null when unknown.
  accountId: string | null
  region: string
  rangeLabel: string
  sweepAt: Date
  blockFailed: boolean
  stored: StoredObservation | undefined
}

/** An RDS instance that is a member of an Aurora cluster: its cluster's aurora row measures it. */
export function isAuroraMemberInstance(resource: Pick<InventoryView, 'resource_type' | 'metadata'>): boolean {
  return resource.resource_type === 'rds' && typeof resource.metadata?.engine === 'string' && resource.metadata.engine.startsWith('aurora')
}

/** Types with no check wired today: listed as not_measured, never as missing telemetry. */
export function isNotMeasured(resource: Pick<InventoryView, 'resource_type' | 'metadata'>): boolean {
  if (isAuroraMemberInstance(resource) || resource.resource_type === 'api-gateway' || resource.resource_type === 's3') return true
  return resource.resource_type === 'load-balancer' && resource.metadata?.type !== 'application'
}

// Global services, whose rows are not stored under a region the clients query.
const REGIONLESS_TYPES = new Set(['cloudfront', 's3'])

/** A global type (CloudFront, S3): judged and counted whatever region its row records. */
export function isRegionlessType(resourceType: string): boolean {
  return REGIONLESS_TYPES.has(resourceType)
}

/**
 * Multi-region PR-5a (founder ruling FD-H / FD-2): whether a row counts in the home-region totals,
 * for EVERY type: a regionless type (CloudFront 'global', S3), or a row recorded in the home region.
 * A row with a missing or empty region is not counted. Exactly verdictFor's in-scope rule below
 * (a row whose region isn't the queried one is outside it, regionless types exempt), so the
 * Dashboard counts and Operational Health's agree; for EKS it is isEksCountedOnDashboard.
 */
export function isCountedInHomeScope(resourceType: string, region: string | null | undefined, homeRegion: string): boolean {
  return REGIONLESS_TYPES.has(resourceType) || (typeof region === 'string' && region !== '' && region === homeRegion)
}

/**
 * Operational Health's outside_account rule (verdictFor, first), the ONE definition every count path
 * reuses (PR-5a fix round 1, founder decision 2, Option A): true only when the connected account is
 * known AND the resource's own stored ARN names a concrete account (exactly 12 digits) AND they
 * differ. An ARN whose account field is a wildcard (EC2/EBS as discovery writes them, RDS's
 * fallback), empty, or absent from its shape (S3) is unknown, never "another account": the row is
 * treated as in the connected account, exactly as Operational Health has always treated it.
 * LIMITATION (accepted risk, founder 2026-12-10): this does NOT identify every other-account row. A row
 * whose ARN carries no concrete account (EC2, EBS, S3, RDS fallback) cannot be told apart and stays
 * counted and in scope on both surfaces until the MA-D19 account-identity work ships.
 */
export function isKnownOutsideAccount(resourceArn: string | null | undefined, connectedAccountId: string | null | undefined): boolean {
  const arnAccount = accountIdOfResourceArn(resourceArn)
  return typeof connectedAccountId === 'string' && connectedAccountId !== '' && arnAccount !== null && arnAccount !== connectedAccountId
}

/**
 * PR-5a FD-H + decision 2 (Option A): whether a row counts on the Dashboard, for EVERY type, EKS
 * included: in the home scope (isCountedInHomeScope) AND not known to be in another AWS account
 * (isKnownOutsideAccount). Exactly Operational Health's in-scope rule (neither outside_account nor
 * outside_region), so a row Operational Health leaves out of scope is never counted as monitored.
 */
export function isCountedOnDashboard(
  resource: { resource_type: string; region?: string | null; resource_arn?: string | null },
  homeRegion: string,
  connectedAccountId: string | null | undefined
): boolean {
  return isCountedInHomeScope(resource.resource_type, resource.region, homeRegion) && !isKnownOutsideAccount(resource.resource_arn, connectedAccountId)
}

const EC2_STOPPED = new Set(['stopped', 'stopping', 'shutting-down'])
const RDS_STOPPED = new Set(['stopped', 'stopping'])

// RDS DBInstanceStatus values (founder decision R1). 'available' is judged by its metrics.
const RDS_FAILING = (status: string) =>
  status === 'failed' ||
  status === 'storage-full' ||
  status === 'restore-error' ||
  status.startsWith('incompatible-') ||
  status.startsWith('inaccessible-encryption-credentials')
// Serving states judged by their metrics: storage-optimization keeps the instance fully
// available (R1 amendment).
const RDS_JUDGED_BY_METRICS = new Set(['available', 'storage-optimization'])
const RDS_TRANSITIONAL = (status: string) =>
  ['modifying', 'rebooting', 'backing-up', 'upgrading', 'maintenance', 'starting'].includes(status) || status.startsWith('configuring-')

/** Below this share of allocated storage left free, an RDS instance needs attention (R5). */
export const RDS_FREE_STORAGE_MIN_RATIO = 0.1
/** Average CPU at or above this, over the range, needs attention (R2; EC2's threshold). */
export const RDS_CPU_ATTENTION_PERCENT = 80
/** Load balancer 5xx: fewer requests and fewer 5xx than this in the range is not enough traffic to judge. */
export const LB_MIN_REQUESTS = 100
// errors x RATIO <= requests: at most 1% passes; at most 5% needs attention; more fails.
const LB_5XX_PASS_RATIO = 100
const LB_5XX_ATTENTION_RATIO = 20
const BYTES_PER_GIB = 1024 ** 3

/** The 12-digit account in a resource ARN (arn:partition:service:region:account:...); null when it has none. */
export function accountIdOfResourceArn(arn: string | null | undefined): string | null {
  const match = arn?.match(/^arn:aws[a-z-]*:[^:]*:[^:]*:(\d{12}):/)
  return match ? match[1] : null
}

const FAILURE_ORDER: QueryOutcome[] = ['access_denied', 'throttled', 'query_failed']

/**
 * The worst failure among the outcomes; else 'empty' when every one is empty; else
 * 'complete'. No outcomes at all is query_failed: a check that ran no query measured
 * nothing, so it can never count as a completed collection.
 */
export function aggregateOutcome(outcomes: QueryOutcome[]): QueryOutcome {
  if (outcomes.length === 0) return 'query_failed'
  for (const failure of FAILURE_ORDER) if (outcomes.includes(failure)) return failure
  if (outcomes.length > 0 && outcomes.every((o) => o === 'empty')) return 'empty'
  return 'complete'
}

function isFailure(outcome: QueryOutcome): outcome is 'access_denied' | 'throttled' | 'query_failed' {
  return FAILURE_ORDER.includes(outcome)
}

// Statistic per legacy metric label, per type. A label not listed is shown without one.
const STATISTICS: Record<string, Record<string, MetricStatistic>> = {
  ec2: { CPU: 'Average' },
  'load-balancer': { 'Requests/min': 'Sum', 'Error rate': 'Sum' },
  lambda: { Invocations: 'Sum', Errors: 'Sum' },
  dynamodb: { 'System errors': 'Sum', Throttled: 'Sum' },
  cloudfront: { '4xx rate': 'Average', '5xx rate': 'Average' },
  aurora: { CPU: 'Average', 'Replica lag': 'Maximum' },
}

const POINT_IN_TIME_TYPES = new Set(['ecs', 'eks', 'ebs'])

function labelledMetrics(
  resourceType: string,
  row: EvaluatedRowView,
  evidence: ResourceEvidence | undefined,
  rangeLabel: string,
  metadata: Record<string, any> | null,
  rateJudged: boolean
): ObservabilityMetric[] {
  const pointInTime = POINT_IN_TIME_TYPES.has(resourceType)
  const window = pointInTime ? 'current' : rangeLabel
  const metrics: ObservabilityMetric[] = []
  if ((resourceType === 'load-balancer' || resourceType === 'lambda') && row.responseTimeMs !== null) {
    metrics.push({
      label: resourceType === 'lambda' ? 'Avg duration' : 'Avg latency',
      value: row.responseTimeMs,
      unit: 'ms',
      statistic: 'Average',
      window,
    })
  }
  for (const m of row.metrics ?? []) {
    // The legacy ALB error rate counts target 5xx only and is 0 when that query returned
    // nothing for any reason; the 5xx metrics below replace it here.
    if (resourceType === 'load-balancer' && m.label === 'Error rate') continue
    metrics.push({
      label: m.label,
      value: m.value,
      ...(m.unit ? { unit: m.unit } : {}),
      statistic: pointInTime ? null : (STATISTICS[resourceType]?.[m.label] ?? null),
      window,
    })
  }
  if (evidence) metrics.push(...ob3Metrics(resourceType, evidence, metadata, window, rateJudged))
  return metrics
}

const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places

/**
 * OB3's metrics, read from the evidence's values: each only when its query completed
 * (a completed count query with no datapoints is 0; any other completed query with no
 * datapoints has no value to show).
 */
function ob3Metrics(resourceType: string, evidence: ResourceEvidence, metadata: Record<string, any> | null, window: string, rateJudged: boolean): ObservabilityMetric[] {
  const completed = (key: string) => evidence.queries[key] === 'complete' || evidence.queries[key] === 'empty'
  const value = (key: string) => (evidence.queries[key] === 'complete' ? (evidence.values?.[key] ?? null) : null)
  const metrics: ObservabilityMetric[] = []
  if (resourceType === 'load-balancer' && completed('errorSum') && completed('elb5xxSum')) {
    const errors = (value('errorSum') ?? 0) + (value('elb5xxSum') ?? 0)
    metrics.push({ label: '5xx errors', value: errors, statistic: 'Sum', window })
    const requests = completed('requestSum') ? (value('requestSum') ?? 0) : null
    // Only a rate the row's verdict was judged on (review fix 2).
    if (rateJudged && requests !== null && requests > 0) {
      metrics.push({ label: '5xx rate', value: round((errors / requests) * 100, 2), unit: '%', statistic: 'Sum', window })
    }
  }
  if (resourceType === 'lambda' && completed('throttles')) {
    metrics.push({ label: 'Throttles', value: value('throttles') ?? 0, statistic: 'Sum', window })
  }
  if (resourceType === 'rds') {
    const cpu = value('cpu')
    const connections = value('connections')
    const connectionsMax = value('connectionsMax')
    const freeBytes = value('freeStorageMin')
    if (cpu !== null) metrics.push({ label: 'CPU', value: round(cpu, 1), unit: '%', statistic: 'Average', window })
    if (connections !== null) metrics.push({ label: 'Connections', value: round(connections, 1), statistic: 'Average', window })
    if (connectionsMax !== null) metrics.push({ label: 'Connections (max)', value: connectionsMax, statistic: 'Maximum', window })
    if (freeBytes !== null) {
      metrics.push({ label: 'Free storage', value: round(freeBytes / BYTES_PER_GIB, 2), unit: 'GiB', statistic: 'Minimum', window })
      const allocatedGiB = Number(metadata?.allocated_storage)
      if (allocatedGiB > 0) {
        metrics.push({ label: 'Free storage', value: round((freeBytes / (allocatedGiB * BYTES_PER_GIB)) * 100, 1), unit: '% of allocated', statistic: 'Minimum', window })
      }
    }
  }
  return metrics
}

function latest(a: Date | null | undefined, b: Date | null | undefined): Date | null {
  if (!a) return b ?? null
  if (!b) return a
  return a > b ? a : b
}

interface Verdict {
  check_status: CheckStatus
  unknown_reason: UnknownReason | null
  telemetry: TelemetryState
  activity: ActivityState | null
  status_detail: string | null
}

const unknown = (reason: UnknownReason, telemetry: TelemetryState = 'unknown', activity: ActivityState | null = null, statusDetail: string | null = null): Verdict => ({
  check_status: 'unknown',
  unknown_reason: reason,
  telemetry,
  activity,
  status_detail: statusDetail,
})

const judged = (check_status: CheckStatus, telemetry: TelemetryState, activity: ActivityState | null, statusDetail: string | null = null): Verdict => ({
  check_status,
  unknown_reason: null,
  telemetry,
  activity,
  status_detail: statusDetail,
})

const SEVERITY: Record<'passing' | 'needs_attention' | 'failing', number> = { passing: 0, needs_attention: 1, failing: 2 }
const worse = (a: 'passing' | 'needs_attention' | 'failing', b: 'passing' | 'needs_attention' | 'failing') => (SEVERITY[a] >= SEVERITY[b] ? a : b)

/** A completed query's value over the window; a completed query with no datapoints is 0. */
function completedCount(evidence: ResourceEvidence, key: string): number {
  return evidence.queries[key] === 'complete' ? (evidence.values?.[key] ?? 0) : 0
}

/**
 * RDS instance (R1-R5): an unrecognised status is unknown (stopped, failing and
 * transitional were decided before any query outcome); an available instance -- or one in storage-optimization, which is fully
 * available meanwhile (R1 amendment; its status_detail names it) -- is judged by its core
 * metrics, all of which must have data. Query failures and stops were handled before this.
 */
function rdsVerdict(resource: InventoryView, evidence: ResourceEvidence, telemetry: TelemetryState): Verdict {
  const status = resource.status ?? ''
  if (!RDS_JUDGED_BY_METRICS.has(status)) return unknown('not_supported', telemetry, null, status || null)
  const detail = status === 'available' ? null : status

  if (Object.values(evidence.queries).some((o) => o !== 'complete')) return unknown('no_telemetry', telemetry, null, detail)
  const cpu = evidence.values?.cpu ?? null
  const freeBytes = evidence.values?.freeStorageMin ?? null
  if (cpu === null || freeBytes === null) return unknown('no_telemetry', telemetry, null, detail)
  const allocatedGiB = Number(resource.metadata?.allocated_storage)
  if (!(allocatedGiB > 0)) return unknown('not_supported', telemetry, null, detail)

  const lowStorage = freeBytes < RDS_FREE_STORAGE_MIN_RATIO * allocatedGiB * BYTES_PER_GIB
  const busyCpu = cpu >= RDS_CPU_ATTENTION_PERCENT
  return judged(lowStorage || busyCpu ? 'needs_attention' : 'passing', telemetry, null, detail)
}

/**
 * Application load balancer (L1/L2): the 5xx rate (ELB + target 5xx over RequestCount,
 * one LoadBalancer dimension, the selected range) and the existing average-latency
 * verdict, the worse of the two. Nothing served and nothing failed is no_activity; fewer
 * than 100 requests and fewer than 100 5xx is not enough traffic to judge.
 */
function albVerdict(row: EvaluatedRowView, evidence: ResourceEvidence, telemetry: TelemetryState): Verdict {
  const fivexx = fiveXxResult(evidence)
  if (fivexx === 'no_activity') return unknown('no_activity', telemetry, 'no_activity')
  const activity: ActivityState = 'active'
  // A required 5xx query with no recorded outcome measured nothing (failures returned earlier).
  if (fivexx === null) return unknown('query_failed', telemetry, activity)
  if (fivexx === 'not_enough_traffic') return unknown('not_enough_traffic', telemetry, activity)
  // A 5xx problem stands whatever the latency (review fix 1); it was returned before this.
  if (fivexx !== 'passing') return judged(fivexx, telemetry, activity)
  const latency = row.status === 'healthy' ? 'passing' : row.status === 'degraded' ? 'needs_attention' : null
  if (latency === null) return unknown('no_telemetry', telemetry, activity)
  return judged(worse(fivexx, latency), telemetry, activity)
}

const LB_5XX_RULE_KEYS = ['requestSum', 'errorSum', 'elb5xxSum']

/**
 * The 5xx rule on its own: nothing served and nothing failed (no_activity), too little
 * traffic to judge, or the rate's result. Null unless all three of its queries completed.
 */
export function fiveXxResult(evidence: ResourceEvidence): 'no_activity' | 'not_enough_traffic' | 'passing' | 'needs_attention' | 'failing' | null {
  if (!LB_5XX_RULE_KEYS.every((key) => evidence.queries[key] === 'complete' || evidence.queries[key] === 'empty')) return null
  const requests = completedCount(evidence, 'requestSum')
  const errors = completedCount(evidence, 'errorSum') + completedCount(evidence, 'elb5xxSum')
  if (requests === 0 && errors === 0) return 'no_activity'
  if (requests < LB_MIN_REQUESTS && errors < LB_MIN_REQUESTS) return 'not_enough_traffic'
  return errors * LB_5XX_PASS_RATIO <= requests ? 'passing' : errors * LB_5XX_ATTENTION_RATIO <= requests ? 'needs_attention' : 'failing'
}

/** reporting / no_telemetry / unknown from how the datapoint queries ended. */
function telemetryOf(evidence: ResourceEvidence): TelemetryState {
  const datapointOutcomes = Object.entries(evidence.queries)
    .filter(([key]) => evidence.kind === 'point_in_time' || key !== 'describe')
    .map(([, outcome]) => outcome)
  const telemetryOutcome = aggregateOutcome(datapointOutcomes)
  // No datapoint query at all is no telemetry evidence either way: unknown.
  return evidence.unsupported || isFailure(telemetryOutcome) ? 'unknown' : telemetryOutcome === 'empty' ? 'no_telemetry' : 'reporting'
}

function verdictFor(
  resource: InventoryView,
  row: EvaluatedRowView | undefined,
  evidence: ResourceEvidence | undefined,
  ctx: RowContext
): Verdict {
  if (isKnownOutsideAccount(resource.resource_arn, ctx.accountId)) return unknown('outside_account')
  // A row with no recorded region can't be shown to be in the queried one.
  if (!REGIONLESS_TYPES.has(resource.resource_type) && resource.region !== ctx.region) return unknown('outside_region')
  if (isNotMeasured(resource)) {
    if (resource.resource_type === 'rds' && resource.status === 'stopped') return judged('stopped', 'unknown', null)
    return judged('not_measured', 'unknown', null)
  }
  // Founder decisions (Oct 29): an RDS status from discovery that means stopped, failing or
  // transitional stands even when a metric query (or the whole RDS block) failed or returned nothing;
  // metrics decide only the instances that are serving.
  if (resource.resource_type === 'rds') {
    const status = resource.status ?? ''
    const telemetry = ctx.blockFailed || !evidence ? 'unknown' : telemetryOf(evidence)
    if (RDS_STOPPED.has(status)) return judged('stopped', telemetry, null)
    if (RDS_FAILING(status)) return judged('failing', telemetry, null, status)
    // Transitional states stand the same way (founder decision, Oct 29).
    if (RDS_TRANSITIONAL(status)) return judged('needs_attention', telemetry, null, status)
  }
  if (ctx.blockFailed) return unknown('query_failed')
  // Evaluated type, but no row: its dimension could not be resolved.
  if (!row || !evidence) return unknown('not_supported')

  // A resource the check can't evaluate at all (no query could be built for it) is
  // not_supported, not a failed collection.
  if (evidence.unsupported && Object.keys(evidence.queries).length === 0) return unknown('not_supported')
  const all = aggregateOutcome(Object.values(evidence.queries))

  const telemetry = telemetryOf(evidence)
  // A known 5xx problem beats missing or failed latency data (review fix 1).
  if (resource.resource_type === 'load-balancer') {
    const fivexx = fiveXxResult(evidence)
    if (fivexx === 'needs_attention' || fivexx === 'failing') return judged(fivexx, telemetry, 'active')
  }
  if (isFailure(all)) return unknown(all)

  let activity: ActivityState | null = null
  if (evidence.activity) {
    const outcome = evidence.queries[evidence.activity.key]
    if (outcome === 'empty' || (outcome === 'complete' && (evidence.activity.value ?? 0) === 0)) activity = 'no_activity'
    else if (outcome === 'complete') activity = 'active'
  }

  if (
    evidence.stopped ||
    (resource.resource_type === 'ec2' && EC2_STOPPED.has(resource.status ?? ''))
  ) {
    return judged('stopped', telemetry, activity)
  }
  if (evidence.unsupported) return unknown('not_supported', telemetry, activity)

  if (resource.resource_type === 'rds') return rdsVerdict(resource, evidence, telemetry)
  if (resource.resource_type === 'load-balancer') return albVerdict(row, evidence, telemetry)
  // T1: a throttled function needs attention, checked before idle -- throttled calls are
  // not counted as invocations, so a fully throttled function looks idle (Inactive
  // included: the legacy rule calls it down). A Failed function stays failing below.
  if (resource.resource_type === 'lambda' && completedCount(evidence, 'throttles') > 0 && resource.status !== 'Failed' && row.status !== 'critical') {
    return judged('needs_attention', telemetry, activity)
  }

  // An Inactive function is one AWS reclaimed for being idle (invoking it reactivates it):
  // idle, not failing. Failed stays failing below.
  if (resource.resource_type === 'lambda' && resource.status === 'Inactive') return unknown('no_activity', telemetry, activity)
  // D3: a completed activity query at zero (nothing ran, no traffic) is never passing,
  // whatever the evaluator concluded from it; only a real failure verdict stays failing.
  if (activity === 'no_activity' && row.status !== 'critical' && row.status !== 'down') {
    return unknown('no_activity', telemetry, activity)
  }

  switch (row.status) {
    case 'healthy':
      return judged('passing', telemetry, activity)
    case 'degraded':
      return judged('needs_attention', telemetry, activity)
    case 'critical':
    case 'down':
      return judged('failing', telemetry, activity)
    default:
      if (activity === 'no_activity') return unknown('no_activity', telemetry, activity)
      if (telemetry === 'no_telemetry') return unknown('no_telemetry', telemetry, activity)
      return unknown('not_supported', telemetry, activity)
  }
}

/**
 * Whether the row's verdict used the 5xx rate: a 5xx problem always decides it; a passing
 * rate only when the row was judged (not unknown, e.g. because the latency query failed).
 */
function rateJudgedFor(resource: InventoryView, evidence: ResourceEvidence | undefined, verdict: Verdict): boolean {
  if (resource.resource_type !== 'load-balancer' || !evidence) return false
  const fivexx = fiveXxResult(evidence)
  if (fivexx === 'needs_attention' || fivexx === 'failing') return true
  return fivexx === 'passing' && verdict.check_status !== 'unknown'
}

/** One resource's observability row. */
export function observabilityRowFor(
  resource: InventoryView,
  row: EvaluatedRowView | undefined,
  evidence: ResourceEvidence | undefined,
  ctx: RowContext
): ObservabilityRow {
  const result = resultFor(resource, row, evidence, ctx)
  const { verdict, inScope } = result
  // G1: an EKS cluster outside the home region that the sweep described (in its own region) gets
  // its real result beside the unchanged outside-region row.
  const ownRegion = isCheckedOtherRegionEks(resource, row, verdict) ? resultFor(resource, row, evidence, { ...ctx, region: resource.region as string }) : null

  return {
    resource_id: resource.resource_id,
    resource_type: resource.resource_type,
    name: resource.resource_name || resource.resource_id,
    region: resource.region ?? null,
    ...verdict,
    last_seen: result.last_seen,
    last_seen_source: result.last_seen_source,
    metrics: result.metrics,
    ...(resource.resource_type === 'ecs' && row?.ecs && inScope ? { ecs: observabilityEcsOf(row.ecs) } : {}),
    ...(resource.resource_type === 'eks' && row?.eks && (inScope || ownRegion) ? { eks: observabilityEksOf(row.eks) } : {}),
    // PR-5a fix round 1 (decision 2): the Dashboard's own rule, so an EKS cluster in another account says not counted.
    ...(resource.resource_type === 'eks' ? { counted_on_dashboard: isCountedOnDashboard(resource, ctx.region, ctx.accountId) } : {}),
    ...(ownRegion ? { own_region_result: { region: resource.region as string, ...ownRegion.verdict, last_seen: ownRegion.last_seen, last_seen_source: ownRegion.last_seen_source, metrics: ownRegion.metrics } } : {}),
  }
}

/**
 * G1: an EKS cluster recorded in another region (not another account: verdictFor decides the
 * account first) whose DescribeCluster the sweep made in that region (an evaluated row with an
 * `eks` block). Only EKS: every other type outside the home region is not checked.
 */
function isCheckedOtherRegionEks(resource: InventoryView, row: EvaluatedRowView | undefined, verdict: Verdict): boolean {
  return resource.resource_type === 'eks' && verdict.unknown_reason === 'outside_region' && !!row?.eks && typeof resource.region === 'string' && resource.region !== ''
}

/** One resource's verdict, Last seen and metrics in the given context (the region it is judged in). */
function resultFor(resource: InventoryView, row: EvaluatedRowView | undefined, evidence: ResourceEvidence | undefined, ctx: RowContext) {
  const verdict = verdictFor(resource, row, evidence, ctx)
  const inScope = verdict.unknown_reason !== 'outside_account' && verdict.unknown_reason !== 'outside_region'

  let lastSeen: Date | null = null
  let lastSeenSource: ObservabilityRow['last_seen_source'] = null
  if (inScope && !isNotMeasured(resource)) {
    if (evidence?.kind === 'point_in_time') {
      lastSeen = latest(ctx.stored?.lastSuccessfulCheckAt, checkObserved(evidence, ctx) ? ctx.sweepAt : null)
      lastSeenSource = lastSeen ? 'observation' : null
    } else {
      lastSeen = latest(ctx.stored?.lastDatapointAt, evidence?.newestDatapointAt)
      lastSeenSource = lastSeen ? 'datapoint' : null
    }
  }
  return {
    verdict,
    inScope,
    last_seen: lastSeen ? lastSeen.toISOString() : null,
    last_seen_source: lastSeenSource,
    metrics: row && inScope ? labelledMetrics(resource.resource_type, row, evidence, ctx.rangeLabel, resource.metadata, rateJudgedFor(resource, evidence, verdict)) : [],
  }
}

/** The OH row's eks block: codes from the evaluation, built field by field (no AWS text). */
function observabilityEksOf(eks: EksClusterHealthDetail): ObservabilityEks {
  return {
    lifecycle: eks.lifecycle,
    health: eks.health,
    severity: eks.severity,
    couldnt_check_reason: eks.couldntCheckReason,
    issues: eks.issues.map((issue) => ({ code: issue.code, severity: issue.severity })),
    version: eks.version,
  }
}

/** The OH row's ecs block: codes from the evaluation, built field by field (no AWS text). */
function observabilityEcsOf(ecs: NonNullable<EvaluatedRowView['ecs']>): ObservabilityEcs {
  return {
    state: ecs.state,
    state_reason: ecs.stateReason,
    launch_type: ecs.launchType,
    capacity_kinds: ecsPlacingKinds(ecs.capacityProviders),
  }
}

/**
 * Whether this sweep observed the resource: for a CloudWatch check, every query it needs
 * completed (empty counts); for a point-in-time check, the describe call returned a
 * verdict -- a completed call that returned nothing for the resource (EBS
 * insufficient-data, or no entry) is no observation, so Last seen never becomes "now"
 * for a resource AWS said nothing about.
 */
export function checkObserved(evidence: ResourceEvidence | undefined, ctx: Pick<RowContext, 'blockFailed'>): boolean {
  if (!checkCompleted(evidence, ctx)) return false
  return evidence!.kind !== 'point_in_time' || Object.values(evidence!.queries).every((o) => o === 'complete')
}

/** Whether a query the resource's check needs did not complete this sweep (or its whole type block failed). */
export function queryFailed(evidence: ResourceEvidence | undefined, ctx: Pick<RowContext, 'blockFailed'>): boolean {
  if (ctx.blockFailed) return true
  if (!evidence) return false
  // No query could be built for it (not_supported): nothing failed.
  if (evidence.unsupported && Object.keys(evidence.queries).length === 0) return false
  return isFailure(aggregateOutcome(Object.values(evidence.queries)))
}

/** Whether every query the resource's check needs completed this sweep (empty counts as completed). */
export function checkCompleted(evidence: ResourceEvidence | undefined, ctx: Pick<RowContext, 'blockFailed'>): boolean {
  if (!evidence || ctx.blockFailed || evidence.unsupported) return false
  return !isFailure(aggregateOutcome(Object.values(evidence.queries)))
}

/** Per-type counts over every row: count = passing + needs_attention + failing + other. */
export function typeSummaryOf(rows: Array<Pick<ObservabilityRow, 'resource_type' | 'check_status'>>): Record<string, TypeSummary> {
  const summary: Record<string, TypeSummary> = {}
  for (const row of rows) {
    const s = (summary[row.resource_type] ??= { count: 0, passing: 0, needs_attention: 0, failing: 0, other: 0 })
    s.count += 1
    if (row.check_status === 'passing') s.passing += 1
    else if (row.check_status === 'needs_attention') s.needs_attention += 1
    else if (row.check_status === 'failing') s.failing += 1
    else s.other += 1
  }
  return summary
}

const emptyBreakdown = (): ObservabilityBreakdown => ({
  count: 0,
  measured: 0,
  passing: 0,
  needs_attention: 0,
  failing: 0,
  check_unknown: 0,
  check_failed: 0,
  neutral: 0,
  stopped: 0,
  no_activity: 0,
  not_enough_traffic: 0,
  not_measured: 0,
  outside_scope: 0,
  reporting: 0,
  no_telemetry: 0,
  unknown: 0,
})

type BreakdownRow = Pick<ObservabilityRow, 'resource_type' | 'check_status' | 'unknown_reason' | 'telemetry' | 'eks' | 'own_region_result'>

function addToBreakdown(b: ObservabilityBreakdown, row: BreakdownRow): void {
  b.count += 1
  if (row.check_status === 'not_measured') {
    b.not_measured += 1
    return
  }
  if (row.check_status === 'stopped') {
    b.neutral += 1
    b.stopped += 1
    return
  }
  if (row.check_status === 'unknown') {
    if (row.unknown_reason === 'outside_region' || row.unknown_reason === 'outside_account') {
      b.outside_scope += 1
      return
    }
    if (row.unknown_reason === 'no_activity' || row.unknown_reason === 'not_enough_traffic') {
      b.neutral += 1
      b[row.unknown_reason] += 1
      return
    }
    b.check_unknown += 1
    if (row.unknown_reason === 'access_denied' || row.unknown_reason === 'throttled' || row.unknown_reason === 'query_failed') b.check_failed += 1
  } else {
    b[row.check_status] += 1
  }
  b.measured += 1
  b[row.telemetry] += 1
}

/**
 * G2: an EKS row's place in the EKS-only split. The lifecycle keys split `stopped` (only rows
 * whose check_status is stopped, so they always add up to it); outside_region_checked counts
 * the other-region rows that carry their real result. Every existing key is counted by
 * addToBreakdown alone, exactly as before.
 */
function addToEksSplit(b: ObservabilityBreakdown, row: BreakdownRow): void {
  if (row.check_status === 'stopped') {
    const split = eksLifecycleSplitOf(row.eks)
    if (split) b[split] = (b[split] ?? 0) + 1
  } else if (row.unknown_reason === 'outside_region' && row.own_region_result) {
    b.outside_region_checked = (b.outside_region_checked ?? 0) + 1
  }
}

/** Per-type and fleet-wide breakdowns over every row (OB2.1); the EKS type also gets G2's split. */
export function breakdownOf(rows: BreakdownRow[]): {
  byType: Record<string, ObservabilityBreakdown>
  fleet: ObservabilityBreakdown
} {
  const byType: Record<string, ObservabilityBreakdown> = {}
  const fleet = emptyBreakdown()
  for (const row of rows) {
    const b = (byType[row.resource_type] ??= emptyBreakdown())
    addToBreakdown(b, row)
    addToBreakdown(fleet, row)
    // RC-1: the type's rows outside the region, apart from those outside the account (type breakdown only).
    if (row.check_status === 'unknown' && row.unknown_reason === 'outside_region') b.outside_region = (b.outside_region ?? 0) + 1
    if (row.resource_type === 'eks') {
      for (const key of EKS_BREAKDOWN_KEYS) b[key] ??= 0
      addToEksSplit(b, row)
    }
  }
  return { byType, fleet }
}
