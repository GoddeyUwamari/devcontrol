import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch'
import { ECSClient, DescribeServicesCommand } from '@aws-sdk/client-ecs'
import { ecsCouldntCheck, evaluateEcsServiceState, isEcsNeutralState, legacyEcsReasonOf, legacyEcsStatusOf, type EcsServiceHealthDetail, type EcsNeutralState } from './ecs-service-health'
import { EKSClient, DescribeClusterCommand } from '@aws-sdk/client-eks'
import { EKS_NEUTRAL_LIFECYCLES, eksClusterStillExists, eksCountOf, eksLifecycleSplitOf, eksDetailForError, evaluateEksClusterState, isEksCountedOnDashboard, legacyEksReasonOf, legacyEksStatusOf, type EksClusterHealthDetail, type EksNeutralLifecycle } from './eks-cluster-health'
import { isCouldntCheckRow } from './couldnt-check-row'
import { EC2Client, paginateDescribeVolumeStatus, VolumeStatusItem } from '@aws-sdk/client-ec2'
import { RDSClient } from '@aws-sdk/client-rds'
import { AWSClientFactory, type CreateClientsOptions } from './aws-client-factory.service'
import { isPlatformAwsCredentialsUnavailable } from './platform-sts'
import { classifyAwsFailure } from './aws-connection-failure'
import { pool } from '../config/database'
import awsCostService from './aws-cost.service'
import { awsConnectionIdentity, awsConnectionIdOfIdentity, findEligibleAwsAccount, hasEligibleAwsAccount } from '../repositories/aws-accounts.repository'
import { connectionIdentityOfClients } from './aws-connection-fence'
import { fetchMetricDataBatchWithStatus, isQueryFailure, reduceSeriesToScalar, BatchMetricQuery, BatchSeriesResult, BatchQueryStatuses, QueryFailureOutcome, QueryOutcome } from './cloudwatch-metric-batch.util'
import { describeAuroraClusters, AuroraClusterInfo } from './aurora-cluster.util'
import { isAccessDeniedError, isThrottlingError, mapWithConcurrency } from '../utils/awsCallPolicy'
import { parseAwsAccountId } from '../utils/awsAccountId'
import {
  EvidenceSink,
  ObservabilityMetric,
  ObservabilityRow,
  ResourceEvidence,
  TypeSummary,
  ObservabilityBreakdown,
  aggregateOutcome,
  breakdownOf,
  checkObserved,
  isAuroraMemberInstance,
  isCountedOnDashboard,
  queryFailed,
  isNotMeasured,
  observabilityRowFor,
  typeSummaryOf,
} from './observability-states'
import { recordObservations, readInventoryCapped, ObservationWrite } from '../repositories/observability-observations.repository'
import { buildLbResponseTime, failedLbResponseTime, LbResponseTimeBlock, requestsTableMetric } from './observability-lb-response-time'
import { awsErrorForLog } from '../utils/aws-error-log'
import { CloudWatchCallMeter, currentCallMeter, metered } from './cloudwatch-call-meter'
import { resolveMultiRegionDiscovery, resourceInScope, scopeForHome, type DiscoveryScope, type MultiRegionDiscoverySetting } from '../repositories/multi-region-switch.repository'

export type MonitoringRange = '5m' | '15m' | '1h' | '3h' | '24h' | '7d'

/**
 * PR-5b (founder D14): the Operational Health sweep and the SLO checks build their own clients with
 * this option: their CloudWatch clients (home region and every other region's) make ONE attempt per
 * request, so a throttled or failed query reads as couldn't check at once instead of being retried.
 * Only these two call sites pass it; every other createClients() caller (discovery, cost, alarms,
 * readiness...) keeps the SDK's retries. No application-level retry wraps these calls either.
 */
export const MONITORING_CLIENT_OPTIONS: CreateClientsOptions = Object.freeze({ cloudWatchUse: 'monitoring' as const })

interface RangeConfig {
  lookbackSeconds: number
  periodSeconds: number
}

// Period must be a multiple of 60s (CloudWatch's granularity floor) and stay under the
// 1440-datapoint-per-request ceiling for the chosen lookback window.
const RANGE_CONFIG: Record<MonitoringRange, RangeConfig> = {
  '5m': { lookbackSeconds: 5 * 60, periodSeconds: 60 },
  '15m': { lookbackSeconds: 15 * 60, periodSeconds: 60 },
  '1h': { lookbackSeconds: 60 * 60, periodSeconds: 5 * 60 },
  '3h': { lookbackSeconds: 3 * 60 * 60, periodSeconds: 5 * 60 },
  '24h': { lookbackSeconds: 24 * 60 * 60, periodSeconds: 60 * 60 },
  '7d': { lookbackSeconds: 7 * 24 * 60 * 60, periodSeconds: 4 * 60 * 60 },
}

const DEFAULT_RANGE: MonitoringRange = '1h'

function resolveRange(range?: string): MonitoringRange {
  return range && range in RANGE_CONFIG ? (range as MonitoringRange) : DEFAULT_RANGE
}

export interface ResponseTimePoint {
  timestamp: number
  value: number
}

// Phase B: generic, typed per-resource metric — backend supplies raw numbers only, never
// pre-formatted strings, so the frontend controls display (thousands separators, rounding,
// unit suffixes, future threshold-based coloring) without ever parsing a string back apart.
export interface ServiceMetric {
  label: string
  value: number
  unit?: string
}

export interface CloudWatchServiceHealth {
  resourceId: string
  name: string
  description: string
  resourceType: 'ec2' | 'rds' | 'load-balancer' | 'lambda' | 'dynamodb' | 'ecs' | 'eks' | 'ebs' | 'cloudfront' | 'aurora'
  status: 'healthy' | 'degraded' | 'critical' | 'down' | 'unknown'
  // null means CloudWatch genuinely has no data for this metric right now — never
  // fabricate a plausible-looking number in its place.
  uptime: number | null
  responseTimeMs: number | null
  errorRate: number | null
  critical: boolean
  // Whether any real metric backs this row at all, vs. inventory-only (e.g. RDS today).
  monitored: boolean
  // Optional explainability fields — populated by capabilities with a richer, multi-signal
  // health rule (currently DynamoDB and ECS). Deliberately optional rather than backfilled
  // across every existing capability in this same change; EC2/RDS/ALB/Lambda omit them.
  reason?: string | null
  signals?: Record<string, number | null> | null
  // Phase B: generic per-resource-type display metrics. Each capability decides what's
  // meaningful for its type (CPU for EC2, invocations for Lambda, throttling for DynamoDB)
  // and returns typed values here — the shared engine and any UI consuming this never need
  // per-type branching. Omitted or empty when nothing meaningful is available yet.
  metrics?: ServiceMetric[]
  // Phase 2D: raw DB identity threaded through from InventoryRow, used only to build the
  // deterministic keyset-pagination cursor (type -> resourceSortName -> resourceDbId) --
  // never a display field, resourceId/name above already serve that purpose. Populated by
  // every capability's healthRule() and by evaluateEcsService()/evaluateEksService().
  resourceDbId: string
  resourceSortName: string | null
  // ECS rows only (additive): the service's explicit state, launch type and the evidence
  // behind them, codes only -- see ecs-service-health.ts. `status`, `reason`, `signals`
  // and `metrics` above are still populated from it for existing consumers.
  ecs?: EcsServiceHealthDetail
  // EKS rows only (additive, EKS health truth FD-1): the cluster's lifecycle, health result,
  // issue codes and couldn't-check reason, codes only -- see eks-cluster-health.ts. `status`,
  // `monitored`, `reason`, `signals` and `metrics` above are derived from it.
  eks?: EksClusterHealthDetail
  // EKS rows only (additive, fix round 1 R6): the region the cluster was recorded in, and
  // whether it counts in the Dashboard's totals (home region only, FD-7). Every EKS cluster is
  // still described and listed; one with countedOnDashboard false is left out of
  // healthSummary's buckets and systemStatus, and counted in healthSummary.eks.outsideHomeRegion.
  region?: string | null
  // Multi-region PR-5a (FD-2 / FD-H): every type. EKS rows carry it as before (true or false);
  // any other row carries it only when false: a row outside the home region (another region, or
  // no recorded region), which is listed and in no healthSummary count. A row of another region
  // that the sweep's gate did not check is a placeholder (notEvaluatedRow): status unknown,
  // monitored false, countedOnDashboard false, its `region`, no check of any kind.
  countedOnDashboard?: boolean
  // Multi-region PR-5b (locked mock board 0 rows 2, 9, 10): the row's check outcome, explicit, so no
  // consumer infers a failure from `status: 'unknown'` or `monitored` (PR-5a placeholders are unknown too):
  //   'check_failed'  a REQUIRED current-window CloudWatch query of the type's health rule failed
  //                   (REQUIRED_METRICS), or the type's whole block did (failedBlockRow): status
  //                   'unknown', monitored true (counted, FD-7: undetermined, never healthy, 0 or
  //                   "No telemetry received"), no figure from the failed query.
  //                   checkFailure says how, worst first: access_denied, then throttled, then query_failed.
  //   'not_checked'   PR-5a's regional gate left the row unchecked (notEvaluatedRow): listed, never counted.
  // Absent: every required query answered (with datapoints, or with none: monitored false, "no telemetry").
  checkOutcome?: 'check_failed' | 'not_checked'
  checkFailure?: CheckFailure
  // PR-5b (lock record N-2), placeholders only: present (true) while multi-region is effectively OFF and the
  // row is outside PR-1's discovery scope: listed from an earlier scan of a region not scanned now. The same
  // rule (isFromEarlierScan) as the observability snapshot's from_earlier_scan; never on a no-region row.
  from_earlier_scan?: true
}

/** PR-5b: how a failed required query ended (Operational Health's reasons, operationalHealthCopy.ts ROW_REASON). */
export type CheckFailure = QueryFailureOutcome

/**
 * PR-5b (founder decision 3, lock record "Required-metric contract"): the metrics a type's health rule
 * reads to decide its primary status. A failure of any of them makes the row check_failed. Not required:
 * sweep-only metrics (Lambda Throttles, ELB 5xx, every RDS metric), previous-window (trend) metrics and
 * display-only ones (Lambda Duration). Aurora's replica lag is required only when the cluster has a reader
 * (evaluateAuroraClusters); CloudFront's only required metric is TotalErrorRate (its 4xx and 5xx rates are
 * display-only). Exported for the contract test.
 */
export const REQUIRED_METRICS = {
  ec2: ['statusCheckFailed', 'cpu'],
  'load-balancer': ['latencySec', 'requestSum', 'errorSum'],
  lambda: ['invocations', 'errors'],
  dynamodb: ['systemErrors', 'throttledRequests'],
  rds: [],
  cloudfront: ['totalErrorRate'],
  aurora: ['cpu'],
  auroraWithReader: ['cpu', 'lag'],
} as const satisfies Record<string, readonly string[]>

/**
 * PR-5b: the failure among `keys`' outcomes, or null when every one answered (complete or empty). A
 * key with no recorded outcome measured nothing: a failure. Several failures: aggregateOutcome's order
 * (observability-states.ts), access_denied, then throttled, then query_failed (lock record N-3).
 */
export function requiredFailureOf(outcomes: Readonly<Record<string, QueryOutcome | undefined>>, keys: readonly string[]): CheckFailure | null {
  const failed = keys.map((key) => outcomes[key]).filter(isQueryFailure).map((outcome) => outcome ?? 'query_failed')
  return failed.length === 0 ? null : (aggregateOutcome(failed) as CheckFailure)
}

/**
 * PR-5b final truth fix: the one required non-CloudWatch lookup behind an EBS row (DescribeVolumeStatus) or
 * an Aurora row (DescribeDBClusters). Its failure decides the row through requiredFailureOf, as a failed
 * required CloudWatch query does.
 */
export const CONTROL_PLANE_LOOKUP: readonly string[] = Object.freeze(['describe'])

/**
 * PR-5b: the row as a failed required check: undetermined and counted (FD-7). Every figure it still
 * carries came from an answered query (a failed query's value was never read); its status, and any
 * reason text written for a "no data" or computed verdict, are not kept.
 */
export function asCheckFailed(service: CloudWatchServiceHealth, failure: CheckFailure): CloudWatchServiceHealth {
  return {
    ...service,
    status: 'unknown',
    monitored: true,
    ...(service.reason !== undefined ? { reason: null } : {}),
    checkOutcome: 'check_failed',
    checkFailure: failure,
  }
}

export interface CloudWatchMetrics {
  accountId: string
  nickname: string | null
  region: string
  uptime: number | null
  avgResponseTimeMs: number | null
  requestsPerMinute: number | null
  errorRate: number | null
  monthlyCost: number | null
  trendPercent: number | null
  responseTimeHistory: ResponseTimePoint[]
  // What this account topology actually lets us measure — drives the page's coverage
  // claim instead of a hardcoded "EC2, RDS, Lambda" string.
  // Service Health Coverage Expansion: adds ebs/cloudfront, and fixes a pre-existing
  // drift where `lambda` was never included here (lambda has always been evaluated —
  // see computeMetrics()'s lambdaTask — this field just never reflected it).
  coverage: { ec2: boolean; loadBalancer: boolean; rds: boolean; lambda: boolean; dynamodb: boolean; ecs: boolean; eks: boolean; ebs: boolean; cloudfront: boolean; aurora: boolean }
  // Monitoring Truthfulness Phase 1: shown-vs-total per resource type, so the UI can
  // honestly disclose when the per-scan cap below (ec2Instances.slice(0, 15), etc.) has
  // silently omitted resources, instead of presenting a partial list as if it were
  // complete. Built from the same pre-slice inventory arrays already fetched for
  // `coverage` above — no additional AWS/CloudWatch calls.
  resourceCounts: {
    ec2: ResourceCoverageCount
    loadBalancer: ResourceCoverageCount
    rds: ResourceCoverageCount
    lambda: ResourceCoverageCount
    dynamodb: ResourceCoverageCount
    ecs: ResourceCoverageCount
    eks: ResourceCoverageCount
    ebs: ResourceCoverageCount
    cloudfront: ResourceCoverageCount
    aurora: ResourceCoverageCount
  }
  // Phase 2D: complete-fleet-derived aggregate health -- computed from every evaluated
  // resource across all seven types, never from the (now paginated) `services` page
  // below. See computeMetrics()'s healthSummary/systemStatus construction, which mirrors
  // the health-status precedence the frontend used to derive client-side from a
  // (formerly capped, now would-be-paginated) services[] array -- moved server-side
  // because that derivation is no longer correct once services[] is only a page.
  healthSummary: CloudWatchHealthSummary
  systemStatus: CloudWatchSystemStatus
  services: CloudWatchServiceHealth[]
  // Phase 2D: present only on the paginated HTTP response (added by the route layer
  // after getMetrics() returns) -- absent on the cached CloudWatchMetrics object itself,
  // since pagination is not part of what Phase 2A caches. See cloudwatch.routes.ts.
  pagination?: { shown: number; total: number; hasMore: boolean; cursor: string | null }
  capturedAt: string
  // Multi-region PR-5a (FD-D, board 0 rows 13 and 15): whether multi-region discovery was
  // effectively on for THIS sweep: the one resolver read getMetrics() made before its cache
  // lookup, passed into computeMetrics() and cached with the rows it gated. Always sent; the
  // Operational Health caption and the Dashboard's EKS part read it from this same entry.
  multiRegionEffective: boolean
  // OB2: explicit per-resource states for GET /api/observability/resources, computed in
  // the same sweep. Never part of the /api/cloudwatch/metrics response: that route
  // removes it, so its payload is unchanged.
  observability?: ObservabilitySnapshot
}

/** One resource's observability row, with the keys the new route pages by (never serialized). */
export interface ObservabilitySnapshotRow {
  row: ObservabilityRow
  sortName: string | null
  dbId: string
  // O3b: metrics shown only in the table block (a load balancer's request total), so
  // every other response stays as it was.
  tableMetrics?: ObservabilityMetric[]
}

export interface ObservabilitySnapshot {
  region: string
  // PR-5a fix round 1 (decision 2): the connected account every verdict and countedOnDashboard in this
  // sweep was judged against, so the AI's inventory filter applies the same rule to the same account.
  // INTERNAL: never serialised (GET /api/observability/resources names its fields; /metrics drops
  // `observability`).
  connectedAccountId: string | null
  range: MonitoringRange
  // complete: every in-scope query completed; partial: at least one did not, or a type block failed.
  collection: 'complete' | 'partial'
  // The scope's last fully successful collection (this one when complete); null when unknown.
  checkedAt: string | null
  inventoryCapped: boolean | null
  inventoryCappedReasons: string[]
  typeSummary: Record<string, TypeSummary>
  // OB2.1: the explicit split behind typeSummary's "other", per type and fleet-wide.
  typeBreakdown: Record<string, ObservabilityBreakdown>
  fleetSummary: ObservabilityBreakdown
  // Complete fleet, in the order the route pages it.
  rows: ObservabilitySnapshotRow[]
  // O3b: the load balancer response-time chart, sent only with lb_response_time=1.
  lbResponseTime: LbResponseTimeBlock
}

export interface ResourceCoverageCount {
  shown: number
  total: number
}

// Phase 2D: complete-fleet aggregate health counts. `total` is every evaluated resource
// regardless of monitored status (e.g. includes RDS, which is always monitored: false
// today); `monitored` is the subset with a live CloudWatch/control-plane signal;
// healthy/degraded/critical/down are computed only among monitored resources, matching
// the pre-2D client-side derivation's own precedent (an unmonitored resource's `status`
// is inventory-derived, not a live health verdict, so it was never counted in these
// buckets and still isn't).
export interface CloudWatchHealthSummary {
  total: number
  healthy: number
  degraded: number
  critical: number
  down: number
  monitored: number
  // ECS UI follow-up (founder-approved D5a, 2026-12-04): the monitored ECS services in each
  // neutral state (ECS_NEUTRAL_STATES). They are monitored and in no status bucket, so the
  // Dashboard shows them on their own instead of as undetermined. Additive.
  ecs: { scaledToZero: number; deleting: number; inactive: number }
  // EKS health truth (additive; present only when at least one is non-zero, so a fleet with no
  // EKS cluster in a neutral lifecycle or outside the home region keeps its response
  // byte-identical): the counted EKS clusters in each neutral lifecycle (EKS_NEUTRAL_LIFECYCLES).
  // creating / updating are ALSO in their health bucket when AWS returned health data (FD-2: the
  // lifecycle is no verdict, the health result is); creating with no health data (R2), deleting
  // and notFound are in no bucket and not in `monitored` (left out of the health counts).
  // outsideHomeRegion (R6): EKS clusters outside the Dashboard's counting scope, in no other
  // field here (not in total, monitored or any bucket); the scope signal, so a fleet that has
  // them is never summarized as fully healthy without it.
  // Fix round 5 (G3), additive, inside the same block (so present under the same rule: every one
  // of them is non-zero only when an existing key is), the explicit counts the Dashboard words,
  // from the complete evaluated list (never a page). Each existing key keeps its meaning.
  eks?: Record<EksSummaryKey, number> & EksDashboardCounts
}

type EksSummaryKey = 'creating' | 'updating' | 'deleting' | 'notFound' | 'outsideHomeRegion'

/** G3: the Dashboard's explicit EKS counts (rule: eksLifecycleSplitOf / eksClusterStillExists in eks-cluster-health.ts). */
export interface EksDashboardCounts {
  /**
   * (a) Home-region clusters being created with NO health data from AWS yet (R2): in no health
   * bucket and not in `monitored`. A creating cluster judged on its health data is NOT here (it
   * is in its bucket); `creating` still counts both.
   */
  creatingWithoutHealthData: number
  /** (b) Home-region clusters being deleted plus deleted (not found): `deleting` + `notFound`. */
  deletingOrDeleted: number
  /**
   * (c) Clusters outside the home region (recorded in a concrete other region, as in
   * outsideHomeRegion; fix round 1) that still exist: creating, deleting, passing, failing and couldn't check;
   * never a deleted (not found) one. outsideHomeRegion counts those too.
   */
  outsideHomeRegionExisting: number
}
const EKS_SUMMARY_KEY: Record<EksNeutralLifecycle, EksSummaryKey> = { creating: 'creating', updating: 'updating', deleting: 'deleting', not_found: 'notFound' }

/**
 * At most this many DescribeCluster calls in flight per sweep (EKS-14). Small on purpose:
 * the sweep runs every 45 s per (organization, range) while someone is looking, beside the
 * cost scan's own EKS calls in the same account and region (its resource pool, 8 by
 * default); 5 leaves a typical home region (a handful of clusters) as fast as before and
 * spreads a large one over rounds instead of a burst that throttles itself into
 * couldn't check. No retries are added: each call is still made once, as before.
 */
export const EKS_DESCRIBE_CONCURRENCY = 5

// Phase 2D: same precedence the frontend used to compute client-side from `services`
// (down > critical > degraded > healthy), now computed server-side from the complete
// evaluated fleet's monitored resources -- see computeMetrics().
export type CloudWatchSystemStatus = 'healthy' | 'degraded' | 'critical' | 'down'

// healthSummary.ecs's count for each neutral state. Typed on the one list (ECS_NEUTRAL_STATES), so a
// state added there doesn't compile until it has a count here.
const ECS_SUMMARY_KEY: Record<EcsNeutralState, keyof CloudWatchHealthSummary['ecs']> = { scaled_to_zero: 'scaledToZero', deleting: 'deleting', inactive: 'inactive' }

/** healthSummary.ecs: the ECS rows in each neutral state, by the shared rule (isEcsNeutralState). */
function ecsNeutralCountsOf(rows: Pick<CloudWatchServiceHealth, 'resourceType' | 'ecs'>[]): CloudWatchHealthSummary['ecs'] {
  const counts: CloudWatchHealthSummary['ecs'] = { scaledToZero: 0, deleting: 0, inactive: 0 }
  for (const row of rows) {
    const state = row.ecs?.state
    if (row.resourceType === 'ecs' && isEcsNeutralState(state)) counts[ECS_SUMMARY_KEY[state]] += 1
  }
  return counts
}

/**
 * The complete-fleet healthSummary / systemStatus (see computeMetrics()). Only monitored
 * rows contribute a status; precedence down > critical > degraded > healthy. An ECS row
 * in couldn't check also counts as monitored (isCouldntCheckRow, couldnt-check-row.ts); its status is
 * 'unknown', so it falls in no bucket and never changes systemStatus. Exported so the
 * counts a row produces can be tested directly.
 */
export function fleetHealthOf(
  allServices: Array<Pick<CloudWatchServiceHealth, 'status' | 'monitored' | 'resourceType' | 'ecs' | 'eks' | 'countedOnDashboard' | 'checkOutcome'> & { region?: string | null }>,
  homeRegion?: string,
  // The eligible inventory's size, known before any check ran (computeMetrics): how a check ended
  // can never change it. Absent (a direct call with rows only): the counted rows.
  eligibleTotal?: number
): {
  healthSummary: CloudWatchHealthSummary
  systemStatus: CloudWatchSystemStatus
} {
  // R6 (FD-7): only rows counted on the Dashboard; an EKS cluster outside the home region is
  // listed but counted only in healthSummary.eks.outsideHomeRegion.
  const countedServices = allServices.filter((s) => s.countedOnDashboard !== false)
  // A couldn't-check ECS service or EKS cluster, or (PR-5b) a row whose required CloudWatch query failed
  // (checkOutcome check_failed), is counted (undetermined), never dropped. A PR-5a placeholder is not
  // counted at all (countedOnDashboard false, above).
  const monitoredServices = countedServices.filter((s) => s.monitored || isCouldntCheckRow(s))
  // PR-5a fix round 1: with the home region known, the "in another region" clusters are only those
  // recorded in a concrete other region; a cluster not counted only because it is in another AWS
  // account (home region), or one with no recorded region, is never called "in another region".
  const inOtherRegion = (s: { region?: string | null }) =>
    homeRegion === undefined || (typeof s.region === 'string' && s.region !== '' && s.region !== homeRegion)
  const eksNeutral = eksNeutralCountsOf(countedServices, allServices.filter((s) => s.resourceType === 'eks' && s.countedOnDashboard === false && inOtherRegion(s)))
  const healthSummary: CloudWatchHealthSummary = {
    total: eligibleTotal ?? countedServices.length,
    healthy: monitoredServices.filter((s) => s.status === 'healthy').length,
    degraded: monitoredServices.filter((s) => s.status === 'degraded').length,
    critical: monitoredServices.filter((s) => s.status === 'critical').length,
    down: monitoredServices.filter((s) => s.status === 'down').length,
    monitored: monitoredServices.length,
    ecs: ecsNeutralCountsOf(monitoredServices),
    ...(eksNeutral ? { eks: eksNeutral } : {}),
  }
  const systemStatus: CloudWatchSystemStatus = monitoredServices.some((s) => s.status === 'down')
    ? 'down'
    : monitoredServices.some((s) => s.status === 'critical')
      ? 'critical'
      : monitoredServices.some((s) => s.status === 'degraded')
        ? 'degraded'
        : 'healthy'
  return { healthSummary, systemStatus }
}

/**
 * healthSummary.eks: the counted rows per neutral lifecycle, from the one list, and the EKS
 * clusters outside the counting scope (R6); null when every count is 0.
 */
function eksNeutralCountsOf(
  rows: Pick<CloudWatchServiceHealth, 'resourceType' | 'eks'>[],
  outsideRows: Pick<CloudWatchServiceHealth, 'resourceType' | 'eks'>[]
): (Record<EksSummaryKey, number> & EksDashboardCounts) | null {
  const outsideHomeRegion = outsideRows.length
  const counts = {
    ...(Object.fromEntries(Object.values(EKS_SUMMARY_KEY).map((key) => [key, 0])) as Record<EksSummaryKey, number>),
    outsideHomeRegion,
    creatingWithoutHealthData: 0,
    deletingOrDeleted: 0,
    // G3 (c): every out-of-scope cluster except a confirmed deletion.
    outsideHomeRegionExisting: outsideRows.filter((row) => eksClusterStillExists(row.eks)).length,
  }
  let any = outsideHomeRegion > 0
  for (const row of rows) {
    const lifecycle = row.resourceType === 'eks' ? row.eks?.lifecycle : null
    if (!lifecycle || !Object.prototype.hasOwnProperty.call(EKS_NEUTRAL_LIFECYCLES, lifecycle)) continue
    counts[EKS_SUMMARY_KEY[lifecycle as EksNeutralLifecycle]] += 1
    any = true
    // G3 (a) and (b), from the same counted rows.
    const split = eksLifecycleSplitOf(row.eks)
    if (split === 'creating_no_health_data') counts.creatingWithoutHealthData += 1
    else if (split === 'being_deleted' || split === 'deleted') counts.deletingOrDeleted += 1
  }
  return any ? counts : null
}

interface InventoryRow {
  // Phase 2D: the raw aws_resources.id UUID primary key -- distinct from resource_id
  // (the AWS-side identifier, e.g. an EC2 instance id). Used only as the deterministic
  // keyset-pagination tiebreaker (see getResourceInventory()'s ORDER BY and
  // cloudwatch-pagination.util.ts); never displayed. NOT populated on the separate,
  // unmodified evaluateResourceForSlo() query path -- that path never reads it.
  id: string
  resource_id: string
  resource_name: string | null
  // OB2: api-gateway and s3 are read only to be listed as not measured.
  resource_type: 'ec2' | 'rds' | 'load-balancer' | 'lambda' | 'dynamodb' | 'ecs' | 'eks' | 'ebs' | 'cloudfront' | 'aurora' | 'api-gateway' | 's3'
  resource_arn: string
  // OB2: the region discovery recorded (RR-M1: each resource is read in it; the SLO path reads it too).
  region?: string | null
  status: string | null
  metadata: Record<string, any> | null
}

type Dimension = { Name: string; Value: string }

type MetricDefinition = {
  // Key this metric's fetched value is stored under in the `values` map passed to healthRule.
  key: string
  metricName: string
  // 'previous' fetches the same metric for the prior lookback window (used for trend
  // comparisons). Defaults to 'current'.
  window?: 'current' | 'previous'
} & (
  | { statistic: 'Average' | 'Sum'; sweepOnly?: false }
  // OB3: fetched only by the full-account sweep (evaluateCapabilityBatch), for the
  // observability states; never by evaluateResource() (the SLO path), and never read by
  // a healthRule, so neither SLO evaluation nor the legacy rows change.
  | { statistic: 'Average' | 'Sum' | 'Minimum' | 'Maximum'; sweepOnly: true }
)

/** A metric evaluateResource() (the SLO path) fetches: every metric except OB3's sweep-only ones. */
function isSloPathMetric(metric: MetricDefinition): metric is Extract<MetricDefinition, { statistic: 'Average' | 'Sum'; sweepOnly?: false }> {
  return metric.sweepOnly !== true
}

/**
 * PR-5b: a capability's evaluation with its required queries' outcomes applied: any failed required
 * query (capability.requiredMetrics) makes the row check_failed (asCheckFailed). `extra` is unchanged:
 * it was computed from the same values, in which a failed query's value is already null.
 */
function withRequiredOutcome<TExtra>(
  evaluation: { service: CloudWatchServiceHealth; extra: TExtra },
  requiredMetrics: readonly string[],
  outcomes: Readonly<Record<string, QueryOutcome>>
): { service: CloudWatchServiceHealth; extra: TExtra } {
  const failure = requiredFailureOf(outcomes, requiredMetrics)
  return failure ? { ...evaluation, service: asCheckFailed(evaluation.service, failure) } : evaluation
}

interface HealthRuleContext {
  lookbackSeconds: number
  dims: Dimension[]
  // PR-5b: how each fetched metric's query ended, by metric key (current and previous window). A
  // failed query's value is already null in `values`; a rule reads this only to never turn that null
  // into a 0 (an answered query with no datapoints may still mean 0, as before). Empty when nothing
  // was queried.
  outcomes: Readonly<Record<string, QueryOutcome>>
}

/** PR-5b: a metric whose query failed (a missing outcome is not one: a rule called with no queries). */
const failedIn = (outcomes: Readonly<Record<string, QueryOutcome>>, key: string) => key in outcomes && isQueryFailure(outcomes[key])

/**
 * A capability definition describes how to fetch CloudWatch data for one resource type
 * and how to turn that data (plus the resource's own inventory row) into a
 * CloudWatchServiceHealth row. `extra` is an optional bag of additional derived values
 * a capability needs to expose to callers beyond the per-resource health row — today
 * only the load-balancer capability uses this, to feed the account-wide response-time/
 * request-rate KPI rollups in getMetrics().
 *
 * This contract is CloudWatch-specific by design (cloudwatchNamespace/dimensionKey are
 * CloudWatch concepts). ECS deliberately does NOT implement this interface — its health
 * source is the ECS control plane (DescribeServices), not CloudWatch, and is evaluated by
 * a separate dedicated function below rather than being forced through evaluateResource().
 * Both still produce the same universal CloudWatchServiceHealth shape, unified in
 * getMetrics() — see the architecture note on evaluateEcsService() for why this is the
 * minimal honest version of "provider-agnostic" rather than a premature formal interface.
 */
interface ResourceCapability<TExtra = void> {
  resourceType: CloudWatchServiceHealth['resourceType']
  // Null namespace/dimensionKey means this resource type has no CloudWatch metrics wired
  // up — the engine skips the CloudWatch fetch entirely and calls
  // healthRule with an empty values map.
  cloudwatchNamespace: string | null
  dimensionKey: string | null
  // Returns null when the resource can't be mapped to a CloudWatch dimension value
  // (e.g. a malformed ALB ARN) — the engine treats that resource as unfetchable.
  getDimensionValue: (resource: InventoryRow) => string | null
  // OB3: a resource the sweep evaluates without querying (its healthRule runs with no
  // values and no evidence is recorded), e.g. an Aurora member instance among RDS rows.
  skipQueries?: (resource: InventoryRow) => boolean
  metrics: MetricDefinition[]
  // PR-5b: the metric keys the health rule reads to decide the primary status (REQUIRED_METRICS).
  requiredMetrics: readonly string[]
  healthRule: (
    resource: InventoryRow,
    values: Record<string, number | null>,
    context: HealthRuleContext
  ) => { service: CloudWatchServiceHealth; extra: TExtra }
}

/**
 * ALB's LoadBalancer dimension value is the ARN suffix after "loadbalancer/"
 * (e.g. "app/my-alb/50dc6c495c0c9188"), not the full ARN.
 */
function albDimensionValue(resourceArn: string): string | null {
  const match = resourceArn.match(/loadbalancer\/(.+)$/)
  return match ? match[1] : null
}

/**
 * ECS service ARNs look like arn:aws:ecs:region:account:service/cluster-name/service-name.
 * Discovery's generic extractResourceId() (lastIndexOf('/') vs lastIndexOf(':')) would
 * collapse this to just "service-name", silently dropping the cluster — which
 * DescribeServices requires alongside the service name. So ECS parses resource_arn
 * directly here rather than relying on resource_id, unlike every other generic type.
 */
function parseEcsClusterAndService(resourceArn: string): { cluster: string; service: string } | null {
  const match = resourceArn.match(/:service\/([^/]+)\/([^/]+)$/)
  if (!match) return null
  return { cluster: match[1], service: match[2] }
}

/**
 * CloudWatch Scalability Phase 2C: converts a raw batched TargetResponseTime series into
 * the same ResponseTimePoint[] shape the pre-2C getResponseTimeSeries() produced (Average
 * seconds -> rounded milliseconds, ascending by timestamp). Used to fold the primary ALB's
 * chart series out of its already-fetched current-window latencySec query result, instead
 * of issuing a second, duplicate GetMetricStatistics/GetMetricData call for the same
 * namespace/metric/dimensions/window the aggregate value was already computed from.
 */
function seriesToResponseTimePoints(series: BatchSeriesResult | null): ResponseTimePoint[] {
  if (!series) return []
  const points: ResponseTimePoint[] = []
  for (let i = 0; i < series.timestamps.length; i++) {
    const ts = series.timestamps[i]
    const v = series.values[i]
    if (ts === undefined || v === undefined) continue
    points.push({ timestamp: ts.getTime(), value: Math.round(v * 1000) })
  }
  return points.sort((a, b) => a.timestamp - b.timestamp)
}

interface AlbExtra {
  avgResponseTimeMs: number | null
  previousAvgResponseTimeMs: number | null
  requestsPerMinute: number | null
  errorRate: number | null
  requestSum: number
  dims: Dimension[]
}

const ec2Capability: ResourceCapability = {
  resourceType: 'ec2',
  cloudwatchNamespace: 'AWS/EC2',
  dimensionKey: 'InstanceId',
  getDimensionValue: (instance) => instance.resource_id,
  metrics: [
    { key: 'statusCheckFailed', metricName: 'StatusCheckFailed', statistic: 'Average' },
    { key: 'cpu', metricName: 'CPUUtilization', statistic: 'Average' },
  ],
  requiredMetrics: REQUIRED_METRICS.ec2,
  healthRule: (instance, values) => {
    const statusCheckFailed = values.statusCheckFailed
    const cpu = values.cpu

    const uptime = statusCheckFailed !== null ? Math.max(0, Math.min(100, Math.round((1 - statusCheckFailed) * 10000) / 100)) : null

    let status: CloudWatchServiceHealth['status']
    if (instance.status === 'stopped' || instance.status === 'stopping' || instance.status === 'shutting-down') {
      status = 'down'
    } else if (uptime !== null) {
      status = uptime >= 99.9 ? 'healthy' : 'degraded'
    } else if (cpu !== null) {
      status = cpu < 80 ? 'healthy' : 'degraded'
    } else {
      status = 'unknown'
    }

    return {
      service: {
        resourceId: instance.resource_id,
        resourceDbId: instance.id,
        resourceSortName: instance.resource_name,
        name: instance.resource_name || instance.resource_id,
        description: `EC2 · ${instance.resource_id}`,
        resourceType: 'ec2',
        status,
        uptime,
        responseTimeMs: null,
        errorRate: null,
        critical: true,
        monitored: uptime !== null || cpu !== null,
        // CPU was already being computed above for status evaluation — previously
        // discarded after use, now also surfaced as a display metric.
        metrics: cpu !== null ? [{ label: 'CPU', value: Math.round(cpu * 10) / 10, unit: '%' }] : undefined,
      },
      extra: undefined,
    }
  },
}

const rdsCapability: ResourceCapability = {
  resourceType: 'rds',
  // OB3: CloudWatch metrics are fetched for the observability states only (sweepOnly);
  // the legacy row below stays inventory-only (monitored: false), unchanged.
  cloudwatchNamespace: 'AWS/RDS',
  dimensionKey: 'DBInstanceIdentifier',
  // Discovery stores DBInstanceIdentifier as resource_id.
  getDimensionValue: (r) => r.resource_id,
  // An Aurora member instance is measured by its cluster's aurora row (founder decision R4).
  skipQueries: (r) => isAuroraMemberInstance(r),
  metrics: [
    { key: 'cpu', metricName: 'CPUUtilization', statistic: 'Average', sweepOnly: true },
    { key: 'connections', metricName: 'DatabaseConnections', statistic: 'Average', sweepOnly: true },
    { key: 'connectionsMax', metricName: 'DatabaseConnections', statistic: 'Maximum', sweepOnly: true },
    // The lowest free space in the window.
    { key: 'freeStorageMin', metricName: 'FreeStorageSpace', statistic: 'Minimum', sweepOnly: true },
  ],
  // Sweep-only metrics: the legacy row is inventory-only, so no query decides its status.
  requiredMetrics: REQUIRED_METRICS.rds,
  healthRule: (r) => ({
    service: {
      resourceId: r.resource_id,
      resourceDbId: r.id,
      resourceSortName: r.resource_name,
      name: r.resource_name || r.resource_id,
      description: `RDS · ${r.metadata?.engine ?? 'database'}`,
      resourceType: 'rds',
      status: r.status === 'available' ? 'healthy' : r.status === 'stopped' ? 'down' : 'unknown',
      uptime: null,
      responseTimeMs: null,
      errorRate: null,
      critical: true,
      monitored: false,
      // No CloudWatch data source yet — metrics intentionally omitted, not fabricated.
    },
    extra: undefined,
  }),
}

const loadBalancerCapability: ResourceCapability<AlbExtra> = {
  resourceType: 'load-balancer',
  cloudwatchNamespace: 'AWS/ApplicationELB',
  dimensionKey: 'LoadBalancer',
  getDimensionValue: (alb) => albDimensionValue(alb.resource_arn),
  metrics: [
    { key: 'latencySec', metricName: 'TargetResponseTime', statistic: 'Average', window: 'current' },
    { key: 'requestSum', metricName: 'RequestCount', statistic: 'Sum', window: 'current' },
    { key: 'errorSum', metricName: 'HTTPCode_Target_5XX_Count', statistic: 'Sum', window: 'current' },
    { key: 'previousLatencySec', metricName: 'TargetResponseTime', statistic: 'Average', window: 'previous' },
    // OB3: 5xx the load balancer itself returned, on the same LoadBalancer dimension and
    // window as RequestCount and the target 5xx above (appended, so earlier query Ids keep
    // their indices).
    { key: 'elb5xxSum', metricName: 'HTTPCode_ELB_5XX_Count', statistic: 'Sum', window: 'current', sweepOnly: true },
  ],
  requiredMetrics: REQUIRED_METRICS['load-balancer'],
  healthRule: (alb, values, { lookbackSeconds, dims, outcomes }) => {
    const latencySec = values.latencySec
    const requestSum = values.requestSum
    const errorSum = values.errorSum
    const previousLatencySec = values.previousLatencySec

    const avgResponseTimeMs = latencySec !== null ? Math.round(latencySec * 1000) : null
    const previousAvgResponseTimeMs = previousLatencySec !== null ? Math.round(previousLatencySec * 1000) : null
    const requestsPerMinute = requestSum !== null ? Math.round(requestSum / (lookbackSeconds / 60)) : null
    // PR-5b (ex 2, H-1): a target 5xx query that FAILED gives no error rate, never 0; one answered
    // with no datapoints still means no 5xx, as before.
    const errorRate =
      errorSum !== null && requestSum !== null && requestSum > 0
        ? Math.round((errorSum / requestSum) * 10000) / 100
        : requestSum !== null && !failedIn(outcomes, 'errorSum')
          ? 0
          : null

    const service: CloudWatchServiceHealth = {
      resourceId: alb.resource_id,
      resourceDbId: alb.id,
      resourceSortName: alb.resource_name,
      name: alb.resource_name || alb.resource_id,
      description: 'Application Load Balancer',
      resourceType: 'load-balancer',
      status: avgResponseTimeMs !== null ? (avgResponseTimeMs < 500 ? 'healthy' : 'degraded') : 'unknown',
      uptime: null,
      responseTimeMs: avgResponseTimeMs,
      errorRate,
      critical: false,
      monitored: avgResponseTimeMs !== null,
      metrics: [
        ...(requestsPerMinute !== null ? [{ label: 'Requests/min', value: requestsPerMinute }] : []),
        ...(errorRate !== null ? [{ label: 'Error rate', value: errorRate, unit: '%' }] : []),
      ],
    }

    return {
      service,
      extra: { avgResponseTimeMs, previousAvgResponseTimeMs, requestsPerMinute, errorRate, requestSum: requestSum ?? 0, dims },
    }
  },
}

const lambdaCapability: ResourceCapability = {
  resourceType: 'lambda',
  cloudwatchNamespace: 'AWS/Lambda',
  dimensionKey: 'FunctionName',
  // Discovery stores the function name (not the ARN) as resource_id — same value
  // CloudWatch's FunctionName dimension expects, so no ARN parsing needed here.
  getDimensionValue: (fn) => fn.resource_id,
  metrics: [
    { key: 'invocations', metricName: 'Invocations', statistic: 'Sum' },
    { key: 'errors', metricName: 'Errors', statistic: 'Sum' },
    { key: 'duration', metricName: 'Duration', statistic: 'Average' },
    // OB3: throttled invocations (not counted in Invocations).
    { key: 'throttles', metricName: 'Throttles', statistic: 'Sum', sweepOnly: true },
  ],
  // Duration is display-only (responseTimeMs); Throttles is sweep-only.
  requiredMetrics: REQUIRED_METRICS.lambda,
  healthRule: (fn, values, { outcomes }) => {
    const invocations = values.invocations
    const errors = values.errors
    const duration = values.duration

    const responseTimeMs = duration !== null ? Math.round(duration) : null
    // PR-5b (F3): an Errors query that FAILED gives no error rate, never 0 (`invocations !== null ? 0`
    // made a failed check read healthy); one answered with no datapoints still means no errors.
    const errorRate =
      invocations !== null && invocations > 0 && errors !== null
        ? Math.round((errors / invocations) * 10000) / 100
        : invocations !== null && !failedIn(outcomes, 'errors')
          ? 0
          : null

    let status: CloudWatchServiceHealth['status']
    if (fn.status === 'Failed' || fn.status === 'Inactive') {
      status = 'down'
    } else if (errorRate !== null) {
      status = errorRate < 5 ? 'healthy' : 'degraded'
    } else {
      status = 'unknown'
    }

    return {
      service: {
        resourceId: fn.resource_id,
        resourceDbId: fn.id,
        resourceSortName: fn.resource_name,
        name: fn.resource_name || fn.resource_id,
        description: `Lambda · ${fn.metadata?.runtime ?? 'function'}`,
        resourceType: 'lambda',
        status,
        uptime: null,
        responseTimeMs,
        errorRate,
        critical: false,
        monitored: invocations !== null,
        metrics: [
          ...(invocations !== null ? [{ label: 'Invocations', value: invocations }] : []),
          ...(errors !== null ? [{ label: 'Errors', value: errors }] : []),
        ],
      },
      extra: undefined,
    }
  },
}

// Below what count of throttled requests (summed across the whole lookback window) we
// treat throttling as a secondary factor rather than enough on its own, combined with
// SystemErrors, to justify 'critical'. This is a magnitude heuristic, not true "repeated
// over time" detection — a single-window Sum can't distinguish "many small bursts" from
// "one big burst"; that would need multiple evaluation periods, deliberately out of scope
// for this first pass. Easy to retune or replace once we have real production signal.
const DYNAMODB_MEANINGFUL_THROTTLE_THRESHOLD = 10

const dynamoDbCapability: ResourceCapability = {
  resourceType: 'dynamodb',
  cloudwatchNamespace: 'AWS/DynamoDB',
  dimensionKey: 'TableName',
  // Discovery stores the bare table name as resource_id (extracted from the ARN's
  // "table/Name" suffix by resourceExplorer.service.ts's extractResourceId) — same value
  // CloudWatch's TableName dimension expects, so no further parsing needed here.
  getDimensionValue: (table) => table.resource_id,
  metrics: [
    { key: 'systemErrors', metricName: 'SystemErrors', statistic: 'Sum' },
    { key: 'throttledRequests', metricName: 'ThrottledRequests', statistic: 'Sum' },
  ],
  requiredMetrics: REQUIRED_METRICS.dynamodb,
  healthRule: (table, values) => {
    const systemErrors = values.systemErrors
    const throttledRequests = values.throttledRequests

    const hasData = systemErrors !== null || throttledRequests !== null
    const hasSystemErrors = systemErrors !== null && systemErrors > 0
    const hasThrottling = throttledRequests !== null && throttledRequests > 0
    const hasMeaningfulThrottling = throttledRequests !== null && throttledRequests >= DYNAMODB_MEANINGFUL_THROTTLE_THRESHOLD

    let status: CloudWatchServiceHealth['status']
    let reason: string | null

    if (!hasData) {
      status = 'unknown'
      reason = 'No CloudWatch telemetry available for this table in the selected window'
    } else if (hasSystemErrors && hasMeaningfulThrottling) {
      status = 'critical'
      reason = 'DynamoDB system errors with significant throttling detected'
    } else if (hasSystemErrors) {
      status = 'degraded'
      reason = 'DynamoDB system errors detected'
    } else if (hasThrottling) {
      status = 'degraded'
      reason = 'DynamoDB throttling detected'
    } else {
      status = 'healthy'
      reason = null
    }

    return {
      service: {
        resourceId: table.resource_id,
        resourceDbId: table.id,
        resourceSortName: table.resource_name,
        name: table.resource_name || table.resource_id,
        description: 'DynamoDB table',
        resourceType: 'dynamodb',
        status,
        uptime: null,
        responseTimeMs: null,
        errorRate: null,
        critical: false,
        monitored: hasData,
        reason,
        signals: { systemErrors, throttledRequests },
        metrics: [
          ...(systemErrors !== null ? [{ label: 'System errors', value: systemErrors }] : []),
          ...(throttledRequests !== null ? [{ label: 'Throttled', value: throttledRequests }] : []),
        ],
      },
      extra: undefined,
    }
  },
}

// Adding a future CloudWatch-backed resource type means adding a capability definition
// here — the fetch/dimension plumbing in evaluateResource() is generic. ECS is
// deliberately NOT in this registry — see evaluateEcsService() below and the
// ResourceCapability doc comment for why.
export const resourceTypeRegistry: {
  ec2: ResourceCapability
  rds: ResourceCapability
  'load-balancer': ResourceCapability<AlbExtra>
  lambda: ResourceCapability
  dynamodb: ResourceCapability
} = {
  ec2: ec2Capability,
  rds: rdsCapability,
  'load-balancer': loadBalancerCapability,
  lambda: lambdaCapability,
  dynamodb: dynamoDbCapability,
}

/**
 * INTERNAL ENGINEERING TRACKING ONLY — never serialized into any API response, never
 * imported by frontend code. Distinguishes three genuinely different milestones that are
 * easy to conflate in conversation and backlog notes: code that compiles, code that's
 * deployed and running, and code that's actually been exercised against real customer
 * AWS data. A clean deploy proves the code runs; it does not prove the feature works
 * against real infrastructure. Update this by hand when a capability crosses a milestone
 * (e.g. the first time a real ECS service is discovered and evaluateEcsService() actually
 * executes a DescribeServices call against it, bump ecs to 'live_verified').
 */
type ValidationLevel = 'compiled' | 'deployed' | 'live_verified'

const CAPABILITY_VALIDATION_STATUS: Record<CloudWatchServiceHealth['resourceType'], ValidationLevel> = {
  ec2: 'live_verified',
  // OB3: was live_verified for its inventory-only row; its AWS/RDS CloudWatch metrics
  // (observability states) have not been evaluated against a real instance yet.
  rds: 'deployed',
  'load-balancer': 'live_verified',
  lambda: 'live_verified',
  // Only the no-data/Unknown path has been exercised against a real (disposable) inventory
  // row in production. Healthy/Degraded/Critical are correct by code+type review only.
  dynamodb: 'deployed',
  // Deployed and type-safe; DescribeServices has never actually been called against real
  // AWS data — this account has zero ECS resources. IAM permission for
  // ecs:DescribeServices is also unconfirmed. Bump to 'live_verified' once a real or
  // disposable ECS service has been evaluated end-to-end.
  ecs: 'deployed',
  // Deployed and type-safe; eks:DescribeCluster has never actually been called against a
  // real cluster — the connected test account (123456789012, us-east-1 + us-west-2) has
  // zero EKS clusters. Unlike ECS, the IAM permission itself IS confirmed: live-tested via
  // eks:DescribeCluster/ListNodegroups/DescribeNodegroup against a nonexistent cluster name
  // under the connected org's actual assumed role (DevControlRole-Test, AWS managed
  // ReadOnlyAccess) — got ResourceNotFoundException, not AccessDeniedException, proving the
  // permission is granted without needing a real cluster to exist. That role used a broad
  // managed policy, not the recommended onboarding grant; that grant allows
  // eks:DescribeCluster through SecurityAudit and ViewOnlyAccess (checked offline by
  // __tests__/customer-role-iam-coverage.static.test.ts, not live-tested under it).
  // Bump to 'live_verified' once a real or disposable EKS cluster has
  // been evaluated end-to-end.
  eks: 'deployed',
  // Service Health Coverage Expansion: live-verified 2026-09-14 in production (account
  // 123456789012, us-east-1) against two real EBS volumes (IDs not recorded here: one
  // available; and the devcontrol-backend instance's attached root volume, in-use) —
  // ec2:DescribeVolumeStatus succeeded (IAM permission confirmed granted, distinct from
  // discovery's own ec2:DescribeVolumes), both resolved VolumeStatus.Status 'ok', and
  // evaluateEbsVolumes() correctly mapped both to 'healthy' with monitored: true and a
  // real "Status check events" signal — confirmed via the authenticated Infrastructure
  // Intelligence page, not generic Resource Explorer inventory data (which would show
  // status 'unknown' and a "Not monitored" pill instead).
  ebs: 'live_verified',
  // Deployed and type-safe; the AWS/CloudFront GetMetricData call (see
  // evaluateCloudFrontDistributions()) has never been called against real distribution
  // data — this account has zero CloudFront distributions. IAM permission for
  // cloudwatch:GetMetricData in us-east-1 for the AWS/CloudFront namespace is unconfirmed.
  // Bump to 'live_verified' once a real or disposable distribution has been evaluated
  // end-to-end.
  cloudfront: 'deployed',
  // Aurora Service Health: deployed and type-safe; rds:DescribeDBClusters (see
  // evaluateAuroraClusters()) has never been called against real cluster data --
  // this account has zero Aurora/RDS DB clusters. IAM permission for both
  // rds:DescribeDBClusters and cloudwatch:GetMetricData (AWS/RDS namespace,
  // DBClusterIdentifier+Role dimensions) was confirmed granted to the production
  // application role via a temporary, read-only assumed-role probe (2026-09-14) --
  // real API access, not a real cluster's health evaluated end-to-end. Bump to
  // 'live_verified' once a real or disposable Aurora cluster has been evaluated
  // end-to-end -- do not provision one merely to reach that status.
  aurora: 'deployed',
}

// SLO 3A: the subset of resourceTypeRegistry with a live_verified CloudWatch capability
// that also produces a meaningful single-resource health signal. RDS/ECS/EKS are
// deliberately excluded -- see CAPABILITY_VALIDATION_STATUS and evaluateEcsService/
// evaluateEksService's doc comments -- and DynamoDB is excluded because its validation
// level is still 'deployed', not 'live_verified' (see the audit this feature is built
// from). Widening this set is a deliberate follow-up, not something to do here.
export type SloResourceType = 'ec2' | 'load-balancer' | 'lambda'
export type SloWindow = Extract<MonitoringRange, '24h' | '7d'>

export interface SloResourceObservation {
  // False only when the SLO's configured resource_id no longer exists in this org's
  // discovered inventory (e.g. it was terminated/re-discovered under a new id) --
  // distinct from `monitored`, which covers "the resource exists but CloudWatch has no
  // data for it right now".
  resourceExists: boolean
  // Mirrors CloudWatchServiceHealth.monitored. PR-5b: no longer the SLO's gate (an ALB's is its
  // latency query, unrelated to an error-rate SLI): evaluateSlo reads queryOutcomes and its SLI's
  // own value instead.
  monitored: boolean
  uptime: number | null
  avgLatencyMs: number | null
  errorRatePercent: number | null
  // Multi-region PR-5a (FD-C), additive: present only when this SLO's CloudWatch reads were
  // actually made: the region they were made in (the resource's recorded region; null = the
  // home region's client, as for a row with no region) and the home region. Absent when no
  // read was made (no connection, resource not found, or no dimension to read).
  // PR-5b: also present on a not-checked observation (no read): the resource's region and the home region.
  region?: string | null
  homeRegion?: string
  // PR-5b (M-5): how each CloudWatch query of the SLO read ended, by metric key (getMetricStat:
  // complete, empty, or the failure). Present only when the reads were made.
  queryOutcomes?: Record<string, QueryOutcome>
  // PR-P2b: the org has a connection, but its role couldn't be used: nothing was looked up or read.
  connectionNotUsed?: true
  // PR-5b (FD-B, H-2): more than one non-terminated resource has this SLO's resource id and type. No
  // CloudWatch read was made (fail closed, whatever the multi-region setting): the regions they were
  // recorded in, de-duplicated, the home region first, then the others in order (none recorded: []).
  ambiguousRegions?: string[]
  // PR-5b (FD-3, OFF): the one match is in another region while multi-region is effectively OFF: not
  // checked, no CloudWatch read (region / homeRegion say where).
  notCheckedOutsideRegion?: true
  // PR-5b review L-8 (founder, Dec 11): the one match has no recorded region (missing or empty): not checked,
  // no CloudWatch or resource request and no client chosen for it, ON and OFF (never the home region's client).
  // The shared client setup before the lookup (its STS AssumeRole) still runs, as for every SLO check (RC-L1).
  notCheckedRegionNotRecorded?: true
}

/**
 * PR-5b: the regions of several same-named matches as the ambiguous sentence names them: each once,
 * the home region first, then the others in alphabetical order; a match with no recorded region adds none.
 */
export function ambiguousRegionsOf(rows: ReadonlyArray<{ region?: string | null }>, homeRegion: string): string[] {
  const regions = [...new Set(rows.map((r) => r.region).filter((r): r is string => typeof r === 'string' && r !== ''))]
  return regions.sort((a, b) => (a === homeRegion ? -1 : b === homeRegion ? 1 : a < b ? -1 : a > b ? 1 : 0))
}

/**
 * PR-5b (lock record: SLO lookup): every non-terminated row with the SLO's resource id and type, never
 * LIMIT 1 (H-2: an unordered LIMIT 1 picked one of several same-named functions or load balancers).
 * Exported for the statement-shape test.
 */
export const SLO_RESOURCE_LOOKUP_STATEMENT =
  `SELECT resource_id, resource_name, resource_type, resource_arn, region, status, metadata
       FROM aws_resources
       WHERE organization_id = $1 AND resource_id = $2 AND resource_type = $3
         AND status != 'terminated'
       ORDER BY region ASC NULLS LAST, id ASC`

// CloudWatch Scalability Phase 2A: response cache for getMetrics(). 45s TTL, matching
// the Phase 2 scoping decision (just under the frontend's existing 60s poll interval, so
// a normal poll almost always hits a fresh entry). Mirrors the established pattern in
// aws-cost.service.ts's monthlyCostCache/monthlyCostInFlight -- an in-process Map, not
// Redis, because CloudWatchService (like AWSCostService) is instantiated once per
// process (see cloudwatch.routes.ts) and PM2 runs devcontrol-api in fork_mode (a single
// process), so no cross-instance staleness is possible today. Would need to move to a
// shared store only if this deployment ever became multi-instance.
const METRICS_CACHE_TTL_MS = 45 * 1000

interface CachedMetricsEntry {
  data: CloudWatchMetrics | null
  cachedAt: number
  // The connection this answer was computed for (awsConnectionIdentity); compared on every
  // read. Outside CloudWatchMetrics, so it can't reach a response body.
  identity: string
  // Multi-region PR-5a (FD-5): the effective multi-region setting the sweep was gated on (the
  // one resolver read of the request that ran it). Compared on every read, the peek included,
  // so an answer gated under the other setting is never served (also when an older sweep
  // finishes after a flip and overwrites the slot: the next read compares and misses).
  effective: boolean
}

/**
 * Multi-region PR-5a (founder ruling FD-1 = c1; FD-8 log key): which inventory rows the sweep
 * checks in AWS.
 *   home_only   effectively OFF: home-region rows only, for every type. No call of any kind to
 *               another region. A regional row with a missing or empty region is never read in
 *               any state (fix round 1, decision 3): listed, not counted, no client built for it.
 *   eks_only    effectively ON: the same, plus an EKS DescribeCluster in each other-region
 *               cluster's own region (#422, R6). No other-region CloudWatch read, and no other
 *               describe, for any other type.
 *   all_regions every row in its own region (before PR-5a). No longer produced by getMetrics();
 *               named for the log key's vocabulary only.
 * CloudFront is regionless (its metrics live in us-east-1 whatever the home region) and is
 * always checked. Every unchecked row stays in the inventory and the snapshot (listed, never
 * counted).
 */
export type SweepGate = 'home_only' | 'eks_only' | 'all_regions'

export function sweepGateOf(setting: Pick<MultiRegionDiscoverySetting, 'effective'> | null | undefined): SweepGate {
  // Fail safe: anything but a clean effective ON is OFF (PR-1's resolver rule).
  return setting?.effective === true ? 'eks_only' : 'home_only'
}

/** Whether the sweep checks this row in AWS under `gate` (see SweepGate). */
export function isCheckedBySweep(row: Pick<InventoryRow, 'resource_type' | 'region'>, homeRegion: string, gate: SweepGate): boolean {
  if (row.resource_type === 'cloudfront') return true
  // PR-5a fix round 1 (decision 3): a regional row with a missing or empty region is never read (no
  // client of any region is built or used for it), in every state; it is listed, not counted.
  if (row.region === undefined || row.region === null || row.region === '') return false
  if (row.region === homeRegion) return true
  if (gate === 'all_regions') return true
  return gate === 'eks_only' && row.resource_type === 'eks'
}

/**
 * PR-1's discovery scope for the sweep's setting (PR-5a board 0 row 4, FD-F): one rule for the
 * snapshot's from_earlier_scan and (PR-5b) the placeholders' own. A missing setting is OFF.
 */
function discoveryScopeOf(setting: MultiRegionDiscoverySetting | undefined, homeRegion: string): DiscoveryScope {
  return scopeForHome(setting ?? { effective: false, platform: 'missing', workspace: 'not_read', account: 'inherit' }, homeRegion)
}

/**
 * Whether a row is listed from an earlier scan of a region not scanned now (PR-5a FD-F): outside the
 * discovery scope, and never a row with no recorded region (fix round 1, decision 3: it names no region).
 */
function isFromEarlierScan(resource: Pick<InventoryRow, 'resource_type' | 'region'>, scope: DiscoveryScope): boolean {
  return typeof resource.region === 'string' && resource.region !== '' && !resourceInScope(scope, resource)
}

/** A row built from the stored inventory only: no status claimed, no figure, not monitored. */
function storedOnlyRow(resource: InventoryRow): CloudWatchServiceHealth {
  const descriptions: Partial<Record<string, string>> = {
    ec2: `EC2 · ${resource.resource_id}`,
    rds: `RDS · ${resource.metadata?.engine ?? 'database'}`,
    'load-balancer': 'Application Load Balancer',
    lambda: `Lambda · ${resource.metadata?.runtime ?? 'function'}`,
    dynamodb: 'DynamoDB table',
    ecs: 'ECS service',
    eks: 'EKS cluster',
    ebs: `EBS · ${resource.metadata?.volume_type ?? 'volume'}`,
    cloudfront: 'CloudFront distribution',
    aurora: 'Aurora cluster',
  }
  return {
    resourceId: resource.resource_id,
    resourceDbId: resource.id,
    resourceSortName: resource.resource_name,
    name: resource.resource_name || resource.resource_id,
    description: descriptions[resource.resource_type] ?? resource.resource_type,
    resourceType: resource.resource_type as CloudWatchServiceHealth['resourceType'],
    status: 'unknown',
    uptime: null,
    responseTimeMs: null,
    errorRate: null,
    critical: false,
    monitored: false,
  }
}

/**
 * Whether the sweep lists a legacy row for this inventory row whatever its check's outcome: an
 * evaluated type (a load balancer only when it is an ALB), with a metric dimension when its type
 * is read by one. The rest of the inventory (S3, API Gateway, network load balancers) has none.
 */
function hasLegacyRow(resource: InventoryRow): boolean {
  if (resource.resource_type === 's3' || resource.resource_type === 'api-gateway') return false
  if (resource.resource_type === 'load-balancer' && resource.metadata?.type !== 'application') return false
  const capability = (resourceTypeRegistry as Partial<Record<string, Pick<ResourceCapability, 'getDimensionValue'>>>)[resource.resource_type]
  return !capability || capability.getDimensionValue(resource) !== null
}

/**
 * The legacy row of a resource whose whole type block failed (failedBlocks), so it was due a check
 * and got no result: PR-5b's failed required check (undetermined, counted), so the type stays in
 * healthSummary's total instead of vanishing from it. Never not_checked: that is PR-5a's gate.
 *
 * RDS keeps its usual inventory-only row: its legacy row is decided by the stored status alone,
 * never by a query, so the failed block took nothing from it (OB3).
 */
function failedBlockRow(resource: InventoryRow, homeRegion: string): CloudWatchServiceHealth {
  if (resource.resource_type === 'rds') return rdsCapability.healthRule(resource, {}, { lookbackSeconds: 0, dims: [], outcomes: {} }).service
  return {
    ...asCheckFailed(storedOnlyRow(resource), 'query_failed'),
    // As each type's evaluated rows have it.
    critical: resource.resource_type === 'ec2' || resource.resource_type === 'aurora',
    ...(resource.resource_type === 'eks' ? { region: resource.region ?? null, countedOnDashboard: isEksCountedOnDashboard(resource.region, homeRegion) } : {}),
  }
}

/**
 * The legacy row of a resource the sweep's gate left unchecked (another region): listed, never
 * counted (FD-2: countedOnDashboard false), no status claimed. Its description is its type's
 * existing one, built from the stored row only. PR-5b: its outcome is explicit (not_checked, never a
 * failure and never "no telemetry"), and it says when it is from an earlier scan (isFromEarlierScan),
 * so the Monitoring table words it with Operational Health's labels (lock record N-2).
 */
function notEvaluatedRow(resource: InventoryRow, scope: DiscoveryScope): CloudWatchServiceHealth {
  return {
    ...storedOnlyRow(resource),
    region: resource.region ?? null,
    countedOnDashboard: false,
    checkOutcome: 'not_checked',
    ...(isFromEarlierScan(resource, scope) ? { from_earlier_scan: true as const } : {}),
  }
}

// OB2: the order GET /api/observability/resources pages rows in -- the legacy services[]
// type order, then the types listed only as not measured -- then name (NULLS LAST), then id.
export const OBSERVABILITY_TYPE_ORDER: Record<string, number> = {
  ec2: 0,
  'load-balancer': 1,
  rds: 2,
  lambda: 3,
  dynamodb: 4,
  ecs: 5,
  eks: 6,
  ebs: 7,
  cloudfront: 8,
  aurora: 9,
  'api-gateway': 10,
  s3: 11,
}

export function compareObservabilityKeys(
  a: { row: { resource_type: string }; sortName: string | null; dbId: string },
  b: { row: { resource_type: string }; sortName: string | null; dbId: string }
): number {
  const ta = OBSERVABILITY_TYPE_ORDER[a.row.resource_type] ?? 99
  const tb = OBSERVABILITY_TYPE_ORDER[b.row.resource_type] ?? 99
  if (ta !== tb) return ta - tb
  if (a.sortName === null && b.sortName !== null) return 1
  if (a.sortName !== null && b.sortName === null) return -1
  if (a.sortName !== b.sortName) return (a.sortName as string) < (b.sortName as string) ? -1 : 1
  if (a.dbId !== b.dbId) return a.dbId < b.dbId ? -1 : 1
  return 0
}

// OB2: the sparse activity metric per type -- an idle function or a load balancer with no
// traffic publishes no datapoint for it, which is "no activity", never missing telemetry.
const ACTIVITY_METRIC_KEYS: Partial<Record<CloudWatchServiceHealth['resourceType'], string>> = {
  lambda: 'invocations',
  'load-balancer': 'requestSum',
}

/**
 * OB2: one resource's evidence from its current-window GetMetricData queries -- how each
 * ended and the newest datapoint among them. Previous-window (trend-only) queries are not
 * part of any check, so they are not required.
 */
function cloudWatchEvidence(
  metrics: Array<{ key: string; window?: 'current' | 'previous' }>,
  ids: Record<string, string>,
  statuses: BatchQueryStatuses,
  activityKey: string | undefined,
  values: Record<string, number | null>
): ResourceEvidence {
  const queries: Record<string, QueryOutcome> = {}
  const currentValues: Record<string, number | null> = {}
  let newest: Date | null = null
  for (const metric of metrics) {
    if (metric.window === 'previous') continue
    const status = statuses.get(ids[metric.key])
    queries[metric.key] = status?.outcome ?? 'query_failed'
    currentValues[metric.key] = values[metric.key] ?? null
    if (status?.newestTimestamp && (newest === null || status.newestTimestamp > newest)) newest = status.newestTimestamp
  }
  return {
    kind: 'cloudwatch',
    queries,
    values: currentValues,
    newestDatapointAt: newest,
    ...(activityKey ? { activity: { key: activityKey, value: values[activityKey] ?? null } } : {}),
  }
}

/** OB2: the outcome a failed AWS describe call gives the resources it covered. */
function describeFailureOutcome(err: unknown): QueryOutcome {
  if (isThrottlingError(err)) return 'throttled'
  if (isAccessDeniedError(err)) return 'access_denied'
  return 'query_failed'
}

/**
 * Multi-region PR 1b (review RR-M1): the Monitoring inventory's rows split by the region
 * their metrics and control-plane state live in. A row with no recorded region, or in
 * the clients' own (primary) region, is the home region's and keeps the existing path;
 * every other row is read through a client for its own region. Region-less types keep
 * their own rule (CloudFront: us-east-1; S3 / API Gateway: not measured).
 */
interface RegionSplit {
  home: InventoryRow[]
  /** Other regions, in the order first seen. */
  others: Map<string, InventoryRow[]>
}

export function splitByRegion(rows: readonly InventoryRow[], homeRegion: string): RegionSplit {
  const split: RegionSplit = { home: [], others: new Map() }
  for (const row of rows) {
    if (!row.region || row.region === homeRegion) split.home.push(row)
    else split.others.set(row.region, [...(split.others.get(row.region) ?? []), row])
  }
  return split
}

/** `items` back in the order of `rows` (by aws_resources id), whatever order the regions answered in. */
function inInventoryOrder<T>(rows: readonly InventoryRow[], items: T[], idOf: (item: T) => string): T[] {
  const position = new Map(rows.map((row, index) => [row.id, index]))
  return items
    .map((item, index) => ({ item, index, at: position.get(idOf(item)) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.at - b.at || a.index - b.index)
    .map(({ item }) => item)
}

type MonitoringClients = Awaited<ReturnType<typeof AWSClientFactory.createClients>>

/** One client per (kind, region) for one computeMetrics() sweep; the primary region's own clients for home rows. */
function regionalClients(clients: MonitoringClients) {
  const cache = new Map<string, unknown>()
  const pick = <T>(kind: string, home: T, factory: ((region: string) => T) | undefined, region: string | null | undefined): T => {
    // Without a factory (a mock that never reads another region) the primary region's client, as before.
    if (!region || region === clients.region || !factory) return home
    const key = `${kind}:${region}`
    if (!cache.has(key)) cache.set(key, factory(region))
    return cache.get(key) as T
  }
  return {
    cloudWatch: (region?: string | null) => pick('cloudwatch', clients.cloudWatch, clients.getCloudWatchClientForRegion, region),
    ec2: (region?: string | null) => pick('ec2', clients.ec2, clients.getEC2ClientForRegion, region),
    rds: (region?: string | null) => pick('rds', clients.rds, clients.getRDSClientForRegion, region),
    ecs: (region?: string | null) => pick('ecs', clients.ecs, clients.getECSClientForRegion, region),
    eks: (region?: string | null) => pick('eks', clients.eks, clients.getEKSClientForRegion, region),
  }
}

export class CloudWatchService {
  // One slot per organization, connection (aws_accounts.id) and range -- see
  // metricsCacheKey() -- so two AWS accounts of a workspace never replace each other's
  // answer (M8 V1-B). Both readers serve it only while its whole identity (role and home
  // region too) is the one they ask for, and the next sweep replaces it. This cache is an
  // efficiency layer only; it never widens who can see what. Every cached entry was itself
  // produced by computeMetrics()'s own organization-scoped queries and AWS calls, so a
  // cache hit returns exactly what a fresh call for that same org and connection would
  // have returned moments earlier -- tenant isolation is inherited from computeMetrics(),
  // not reimplemented here.
  private metricsCache = new Map<string, CachedMetricsEntry>()
  // In-flight promise per cache key and connection, so concurrent identical requests (e.g.
  // two browser tabs polling the same org+range at once) share one upstream computation
  // instead of each independently re-running the full AWS/CloudWatch sweep, and a sweep
  // for one connection is never joined for another.
  private metricsInFlight = new Map<string, Promise<CloudWatchMetrics | null>>()

  private metricsCacheKey(organizationId: string, identity: string, resolvedRange: MonitoringRange): string {
    return `${organizationId}:${awsConnectionIdOfIdentity(identity) ?? identity}:${resolvedRange}`
  }

  /** The org's one eligible account (aws-accounts.repository.ts); more than one is refused. */
  private async getAccount(organizationId: string): Promise<{ account_id: string; nickname: string | null } | null> {
    const account = await findEligibleAwsAccount(pool, organizationId)
    return account ? { account_id: account.account_id as string, nickname: account.nickname } : null
  }

  private async getResourceInventory(organizationId: string): Promise<InventoryRow[]> {
    // Phase 2D: `id ASC` is a required tiebreaker, not cosmetic -- resource_name has no
    // uniqueness constraint (can collide or be NULL for multiple rows), so without it
    // this is not a strict total order. Deterministic keyset pagination (see
    // cloudwatch-pagination.util.ts) depends on this exact order -- type bucket (fixed
    // downstream in computeMetrics()'s services[] concatenation), then resource_name ASC
    // NULLS LAST, then id ASC -- being stable across requests within a cache window.
    const { rows } = await pool.query(
      `SELECT id, resource_id, resource_name, resource_type, resource_arn, region, status, metadata
       FROM aws_resources
       WHERE organization_id = $1
         AND resource_type IN ('ec2', 'rds', 'load-balancer', 'lambda', 'dynamodb', 'ecs', 'eks', 'ebs', 'cloudfront', 'aurora', 'api-gateway', 's3')
         AND status != 'terminated'
       ORDER BY resource_name ASC NULLS LAST, id ASC`,
      [organizationId]
    )
    return rows
  }

  private async getMetricStat(
    client: CloudWatchClient,
    namespace: string,
    metricName: string,
    dimensions: Dimension[],
    startTime: Date,
    endTime: Date,
    periodSeconds: number,
    statistic: 'Average' | 'Sum'
  ): Promise<{ value: number | null; outcome: QueryOutcome }> {
    try {
      const command = new GetMetricStatisticsCommand({
        Namespace: namespace,
        MetricName: metricName,
        Dimensions: dimensions,
        StartTime: startTime,
        EndTime: endTime,
        Period: periodSeconds,
        Statistics: [statistic],
      })
      const response = await client.send(command)
      const points = response.Datapoints ?? []
      // PR-5b (M-5): answered with no datapoints is 'empty', never a failure.
      if (points.length === 0) return { value: null, outcome: 'empty' }
      if (statistic === 'Sum') {
        return { value: points.reduce((sum, p) => sum + (p.Sum ?? 0), 0), outcome: 'complete' }
      }
      return { value: points.reduce((sum, p) => sum + (p.Average ?? 0), 0) / points.length, outcome: 'complete' }
    } catch (err) {
      console.error(`[CloudWatch] ${namespace}/${metricName} fetch failed:`, awsErrorForLog(err))
      // PR-5b (M-5): a failed request is recorded as the failure it was, never as "no data".
      return { value: null, outcome: describeFailureOutcome(err) }
    }
  }

  /**
   * Generic engine: given a resource and its registry capability definition, fetches
   * every metric the capability declares except OB3's sweep-only ones (skipping the
   * CloudWatch call entirely for capabilities with no namespace/dimension wired up) and
   * hands the raw
   * values to the capability's healthRule to produce the resource's health row.
   * Returns null when the resource can't be mapped to a CloudWatch dimension value.
   */
  private async evaluateResource<TExtra>(
    client: CloudWatchClient,
    capability: ResourceCapability<TExtra>,
    resource: InventoryRow,
    currentStart: Date,
    previousStart: Date,
    now: Date,
    periodSeconds: number,
    lookbackSeconds: number
  ): Promise<{ service: CloudWatchServiceHealth; extra: TExtra; outcomes: Record<string, QueryOutcome> } | null> {
    let dims: Dimension[] = []
    const values: Record<string, number | null> = {}
    // PR-5b (M-5): how each query ended, by metric key; a failed query's value is null, never read.
    const outcomes: Record<string, QueryOutcome> = {}

    if (capability.cloudwatchNamespace && capability.dimensionKey) {
      const dimValue = capability.getDimensionValue(resource)
      if (dimValue === null) return null
      dims = [{ Name: capability.dimensionKey, Value: dimValue }]

      const namespace = capability.cloudwatchNamespace
      const entries = await Promise.all(
        capability.metrics.filter(isSloPathMetric).map(async (metric) => {
          const [start, end] = metric.window === 'previous' ? [previousStart, currentStart] : [currentStart, now]
          const result = await this.getMetricStat(client, namespace, metric.metricName, dims, start, end, periodSeconds, metric.statistic)
          return [metric.key, result] as const
        })
      )
      for (const [key, result] of entries) {
        outcomes[key] = result.outcome
        values[key] = isQueryFailure(result.outcome) ? null : result.value
      }
    }

    const evaluation = withRequiredOutcome(capability.healthRule(resource, values, { lookbackSeconds, dims, outcomes }), capability.requiredMetrics, outcomes)
    return { ...evaluation, outcomes }
  }

  /**
   * CloudWatch Scalability Phase 2C: batches every resource's CloudWatch-backed metrics
   * for one capability into as few GetMetricData requests as possible, then runs the SAME
   * unmodified capability.healthRule() per resource that evaluateResource() above always
   * has -- this function only changes how the raw values are fetched, never what they
   * mean. Used today by EC2/Lambda/DynamoDB (a single current-window batch) and ALB (a
   * current-window batch plus a second, independent previous-window batch, dispatched
   * concurrently -- see the two-window split below), and since OB3 RDS (sweep-only
   * metrics; an Aurora member instance is evaluated without queries, see skipQueries).
   * evaluateResourceForSlo() still uses
   * evaluateResource() directly for its single-named-resource lookups, unaffected by this
   * phase.
   *
   * A resource whose dimension value can't be resolved (e.g. a malformed ARN) is dropped
   * entirely, same as evaluateResource() returning null for it before.
   *
   * Query Ids are `${typePrefix}${resourceIndex}_${metricIndex}` -- built from array
   * indices, never from the resource's own identifier. AWS resource identifiers (EC2
   * instance IDs, ALB dimension values, Lambda function names, DynamoDB table names)
   * routinely contain hyphens, slashes, or periods, none of which MetricDataQuery.Id
   * permits (letters, digits, and underscore only, with a lowercase-leading first
   * character) -- see the Phase 2C scoping audit. Index-based Ids sidestep this entirely
   * and are trivially collision-safe within one capability's own batch.
   *
   * Returns, alongside each resource's evaluated {service, extra}, the raw current-window
   * series per resource (keyed by metric key) that was already fetched -- so a caller
   * needing a chart-quality series for one specific resource (only ALB's primary-ALB
   * response-time history today) can reuse an already-fetched query's result instead of
   * issuing a second, duplicate CloudWatch request for the same data.
   */
  /**
   * RR-M1: evaluateCapabilityBatch() for rows of any region. Home rows (all of them,
   * whenever no row is in another region) go through exactly the existing call with the
   * primary region's client; each other region's rows through that region's CloudWatch
   * client. Results come back in inventory order.
   */
  private async evaluateCapabilityBatchInRegions<TExtra>(
    clients: MonitoringClients,
    regional: ReturnType<typeof regionalClients>,
    capability: ResourceCapability<TExtra>,
    resources: InventoryRow[],
    typePrefix: string,
    currentStart: Date,
    previousStart: Date,
    now: Date,
    periodSeconds: number,
    lookbackSeconds: number,
    evidence?: EvidenceSink
  ): Promise<{
    evaluations: Array<{ service: CloudWatchServiceHealth; extra: TExtra }>
    currentSeriesByResource: Array<Record<string, BatchSeriesResult | null>>
  }> {
    const split = splitByRegion(resources, clients.region)
    const batch = (client: CloudWatchClient, rows: InventoryRow[]) =>
      this.evaluateCapabilityBatch(client, capability, rows, typePrefix, currentStart, previousStart, now, periodSeconds, lookbackSeconds, evidence)
    if (split.others.size === 0) return batch(clients.cloudWatch, resources)
    const parts = await Promise.all([
      batch(clients.cloudWatch, split.home),
      ...[...split.others].map(([region, rows]) => batch(regional.cloudWatch(region), rows)),
    ])
    const merged = inInventoryOrder(
      resources,
      parts.flatMap((part) => part.evaluations.map((evaluation, index) => ({ evaluation, series: part.currentSeriesByResource[index] }))),
      (entry) => entry.evaluation.service.resourceDbId
    )
    return { evaluations: merged.map((entry) => entry.evaluation), currentSeriesByResource: merged.map((entry) => entry.series) }
  }

  /** RR-M1: a per-region evaluator over rows of any region; home rows keep the existing call, results in inventory order. */
  private async evaluateInRegions(
    clientsRegion: string,
    rows: InventoryRow[],
    evaluate: (rows: InventoryRow[], region: string | null) => Promise<CloudWatchServiceHealth[]>
  ): Promise<CloudWatchServiceHealth[]> {
    const split = splitByRegion(rows, clientsRegion)
    if (split.others.size === 0) return evaluate(rows, null)
    const parts = await Promise.all([evaluate(split.home, null), ...[...split.others].map(([region, regionRows]) => evaluate(regionRows, region))])
    return inInventoryOrder(rows, parts.flat(), (service) => service.resourceDbId)
  }

  private async evaluateCapabilityBatch<TExtra>(
    client: CloudWatchClient,
    capability: ResourceCapability<TExtra>,
    resources: InventoryRow[],
    typePrefix: string,
    currentStart: Date,
    previousStart: Date,
    now: Date,
    periodSeconds: number,
    lookbackSeconds: number,
    evidence?: EvidenceSink
  ): Promise<{
    evaluations: Array<{ service: CloudWatchServiceHealth; extra: TExtra }>
    currentSeriesByResource: Array<Record<string, BatchSeriesResult | null>>
  }> {
    if (!capability.cloudwatchNamespace || !capability.dimensionKey) {
      // No CloudWatch metrics wired for this capability -- every resource's healthRule
      // runs with an empty values map, exactly as evaluateResource() does, with no AWS
      // call at all. (No registered capability takes this path today; kept so this
      // method stays a correct, general-purpose replacement for evaluateResource().)
      return {
        evaluations: resources.map((r) => capability.healthRule(r, {}, { lookbackSeconds, dims: [], outcomes: {} })),
        currentSeriesByResource: resources.map(() => ({})),
      }
    }

    const namespace = capability.cloudwatchNamespace
    const dimensionKey = capability.dimensionKey

    const contexts: Array<{ resource: InventoryRow; dims: Dimension[]; queried: boolean }> = []
    for (const resource of resources) {
      const dimValue = capability.getDimensionValue(resource)
      if (dimValue === null) continue
      contexts.push({ resource, dims: [{ Name: dimensionKey, Value: dimValue }], queried: !capability.skipQueries?.(resource) })
    }

    const currentQueries: BatchMetricQuery[] = []
    const previousQueries: BatchMetricQuery[] = []
    // resourceIndex -> metricKey -> queryId, so results can be looked up per resource
    // without re-deriving the id format at read time.
    const idsByResource: Array<Record<string, string>> = contexts.map(() => ({}))

    contexts.forEach((ctx, resourceIndex) => {
      if (!ctx.queried) return
      capability.metrics.forEach((metric, metricIndex) => {
        const id = `${typePrefix}${resourceIndex}_${metricIndex}`
        idsByResource[resourceIndex][metric.key] = id
        const query: BatchMetricQuery = {
          id,
          namespace,
          metricName: metric.metricName,
          dimensions: ctx.dims,
          period: periodSeconds,
          stat: metric.statistic,
        }
        if (metric.window === 'previous') previousQueries.push(query)
        else currentQueries.push(query)
      })
    })

    // GetMetricData's StartTime/EndTime are request-level, shared by every query in one
    // call -- current-window and previous-window metrics can never be combined into a
    // single request, so this always issues up to two independent requests. When a
    // capability has no previous-window metric (EC2/Lambda/DynamoDB today), previousQueries
    // is empty and fetchMetricDataBatch() returns immediately with no AWS call at all --
    // dispatched via the same Promise.all() regardless, so the two windows are always
    // concurrent when both are real requests (ALB today), never serialized.
    const [current, previous] = await Promise.all([
      fetchMetricDataBatchWithStatus(client, currentQueries, currentStart, now),
      fetchMetricDataBatchWithStatus(client, previousQueries, previousStart, currentStart),
    ])
    const currentResults = current.results
    const previousResults = previous.results

    const currentSeriesByResource: Array<Record<string, BatchSeriesResult | null>> = contexts.map(() => ({}))
    const evaluations = contexts.map((ctx, resourceIndex) => {
      if (!ctx.queried) return capability.healthRule(ctx.resource, {}, { lookbackSeconds, dims: ctx.dims, outcomes: {} })
      const values: Record<string, number | null> = {}
      // PR-5b: each query's outcome; a failed query contributes no value and no series (a PartialData
      // or Forbidden page can leave a partial series beside a failed outcome: never read, review M-4).
      const outcomes: Record<string, QueryOutcome> = {}
      capability.metrics.forEach((metric) => {
        const id = idsByResource[resourceIndex][metric.key]
        const isPrevious = metric.window === 'previous'
        const outcome = (isPrevious ? previous.statuses : current.statuses).get(id)?.outcome ?? 'query_failed'
        outcomes[metric.key] = outcome
        const series = isQueryFailure(outcome) ? null : (isPrevious ? previousResults : currentResults).get(id) ?? null
        if (!isPrevious) currentSeriesByResource[resourceIndex][metric.key] = series
        values[metric.key] = reduceSeriesToScalar(series, metric.statistic)
      })
      if (evidence) {
        evidence.set(
          ctx.resource.id,
          cloudWatchEvidence(capability.metrics, idsByResource[resourceIndex], current.statuses, ACTIVITY_METRIC_KEYS[capability.resourceType], values)
        )
      }
      return withRequiredOutcome(capability.healthRule(ctx.resource, values, { lookbackSeconds, dims: ctx.dims, outcomes }), capability.requiredMetrics, outcomes)
    })

    return { evaluations, currentSeriesByResource }
  }

  /**
   * ECS control-plane health, evaluated separately from the CloudWatch-only registry
   * above. ECS's authoritative health signal — desired/running/pending task counts and
   * service lifecycle state — comes from the ECS API's DescribeServices, not CloudWatch.
   * CloudWatch does support ClusterName+ServiceName CPU/Memory metrics without Container
   * Insights, but those are supplemental utilization numbers, not the control-plane
   * source of truth; wiring them in as a secondary signal is a deliberate later step, not
   * done here. This still returns the same universal CloudWatchServiceHealth shape so
   * getMetrics() can unify it with every CloudWatch-backed type with no special casing
   * downstream — the shared *output* contract is what matters, not a shared internal
   * execution engine that ECS doesn't naturally fit.
   *
   * The state itself (running, scaled to zero, degraded, deploying, deployment failed,
   * couldn't check...) and the launch type come from evaluateEcsServiceState() in
   * ecs-service-health.ts, a pure function of the same DescribeServices response; the
   * row's legacy status/reason/signals/metrics are derived from it, and it is returned
   * as-is under `ecs`. No AWS text (failure reasons, rollout reasons, events) is returned.
   */
  private async evaluateEcsService(client: ECSClient, resource: InventoryRow, evidence?: EvidenceSink): Promise<CloudWatchServiceHealth> {
    const parsed = parseEcsClusterAndService(resource.resource_arn)
    // The neutral states (scaled to zero, deleting, inactive) are recorded as a deliberate
    // stop (Stopped in Operational Health) and couldn't check as unsupported (never
    // passing). A call that failed records only its outcome, as before.
    const record = (describe: QueryOutcome | null, detail: EcsServiceHealthDetail | null) =>
      evidence?.set(resource.id, {
        kind: 'point_in_time',
        queries: describe ? { describe } : {},
        newestDatapointAt: null,
        unsupported: detail?.state === 'couldnt_check',
        ...(isEcsNeutralState(detail?.state) ? { stopped: true } : {}),
      })
    const rowFor = (detail: EcsServiceHealthDetail, description: string): CloudWatchServiceHealth => {
      const { status, monitored } = legacyEcsStatusOf(detail)
      const counted = detail.state !== 'couldnt_check'
      const metrics: ServiceMetric[] = []
      if (counted && detail.runningCount !== null) metrics.push({ label: 'Running', value: detail.runningCount })
      if (counted && detail.desiredCount !== null) metrics.push({ label: 'Desired', value: detail.desiredCount })
      if (counted && detail.pendingCount !== null) metrics.push({ label: 'Pending', value: detail.pendingCount })
      return {
        resourceId: resource.resource_id,
        resourceDbId: resource.id,
        resourceSortName: resource.resource_name,
        name: resource.resource_name || resource.resource_id,
        description,
        resourceType: 'ecs',
        status,
        uptime: null,
        responseTimeMs: null,
        errorRate: null,
        critical: false,
        monitored,
        reason: legacyEcsReasonOf(detail),
        ...(counted
          ? {
              signals: { desiredCount: detail.desiredCount, runningCount: detail.runningCount, pendingCount: detail.pendingCount },
              metrics,
            }
          : {}),
        ecs: detail,
      }
    }

    if (!parsed) {
      const detail = ecsCouldntCheck('arn_unparsed')
      record(null, detail)
      return rowFor(detail, 'ECS service')
    }

    try {
      const response = await client.send(
        new DescribeServicesCommand({ cluster: parsed.cluster, services: [parsed.service] })
      )
      const detail = evaluateEcsServiceState(response)
      record('complete', detail)
      return rowFor(detail, `ECS · ${parsed.cluster}`)
    } catch (err) {
      console.error(`[ECS] DescribeServices failed for ${parsed.cluster}/${parsed.service}:`, awsErrorForLog(err))
      record(describeFailureOutcome(err), null)
      return rowFor(ecsCouldntCheck('api_error'), `ECS · ${parsed.cluster}`)
    }
  }

  /**
   * EKS cluster control-plane health, evaluated separately from the CloudWatch-only
   * registry above — same reasoning as evaluateEcsService(), but the authoritative
   * signal here is even more direct than ECS's derived task counts: DescribeCluster
   * returns both `status` (lifecycle) AND `health.issues` (a purpose-built, AWS-curated
   * list of control-plane problems — IamRoleNotFound, Ec2SubnetNotFound,
   * ClusterUnreachable, UnsupportedVersion, KmsKeyDisabled, etc. — live-verified against
   * the installed @aws-sdk/client-eks type definitions). This is a genuine AWS-reported
   * verdict, not something DevControl has to infer from proxy metrics.
   *
   * There is no "AWS/EKS" CloudWatch namespace publishing always-on free metrics the way
   * AWS/EC2 or AWS/RDS do, and Container Insights — the only path to EKS CloudWatch
   * telemetry — cannot be assumed enabled for any given customer cluster (both
   * live-verified empty against the one connected test account, region us-east-1 and
   * us-west-2). So, like ECS, this bypasses evaluateResource() and the CloudWatch-dimension
   * registry entirely; there is currently no CloudWatch signal for EKS to fetch.
   *
   * Node-group-level detail (eks:ListNodegroups / eks:DescribeNodegroup — permissions
   * confirmed available, live-tested against the connected test account's IAM role) is
   * deliberately not fetched here. Cluster-level status+health is a complete, independent
   * signal on its own; per-nodegroup health is additive future work, not required for a
   * correct first version — see the audit note in this change's PR description.
   *
   * Scope boundary, stated explicitly: every signal here — `status` AND `health.issues`
   * alike — is control-plane-level. It answers "does AWS's EKS control plane consider
   * this cluster provisioned and reachable," never "are the workloads running on it
   * healthy." Pod/container status, Deployment rollout state, and node `Ready` conditions
   * are Kubernetes-API-level concepts that DescribeCluster/DescribeNodegroup cannot see
   * into at all — that would need a network path to each cluster's API server plus
   * cluster-side RBAC/access-entry grants this codebase's assumed-role architecture
   * doesn't have. Deliberately not approximated by anything below; a `healthy` result
   * here means "AWS reports no control-plane problems," not "the cluster's workloads
   * are healthy."
   */
  private async evaluateEksService(client: EKSClient, resource: InventoryRow, homeRegion: string, evidence?: EvidenceSink): Promise<CloudWatchServiceHealth> {
    // EKS health truth (FD-1..FD-3, FD-9): the cluster's state comes from
    // evaluateEksClusterState() / eksDetailForError() in eks-cluster-health.ts, codes only.
    // Evidence for Operational Health: a cluster left out of the counts (deleting, not found)
    // is a neutral stop, never a failed query (so a deleted cluster no longer makes the sweep
    // partial); a failed call records its outcome (couldn't check: access denied / throttled /
    // the query failed); an answer that can't be judged is unsupported (never passing).
    const record = (describe: QueryOutcome, detail: EksClusterHealthDetail) => {
      const count = eksCountOf(detail)
      evidence?.set(resource.id, {
        kind: 'point_in_time',
        queries: { describe },
        newestDatapointAt: null,
        unsupported: describe === 'complete' && count === 'couldnt_check',
        ...(count === 'excluded' ? { stopped: true } : {}),
      })
    }
    // R7: "Health issues" is AWS's raw issue count (health.issues.length), as before this branch;
    // null when AWS returned no issues list (there is no count of AWS's to show).
    const rowFor = (detail: EksClusterHealthDetail, rawIssueCount: number | null): CloudWatchServiceHealth => {
      const { status, monitored } = legacyEksStatusOf(detail)
      const judged = (detail.health === 'passing' || detail.health === 'needs_attention') && rawIssueCount !== null
      return {
        resourceId: resource.resource_id,
        resourceDbId: resource.id,
        resourceSortName: resource.resource_name,
        name: resource.resource_name || resource.resource_id,
        description: detail.version ? `EKS · Kubernetes ${detail.version}` : 'EKS cluster',
        resourceType: 'eks',
        status,
        uptime: null,
        responseTimeMs: null,
        errorRate: null,
        // Matches ECS's judgment call, not EC2/RDS's -- a container-orchestration control
        // plane, not a single compute/database instance.
        critical: false,
        monitored,
        reason: legacyEksReasonOf(detail),
        // The issue count only when AWS returned a health object to count (never a fabricated 0).
        ...(judged
          ? { signals: { issueCount: rawIssueCount }, metrics: [{ label: 'Health issues', value: rawIssueCount as number }] }
          : {}),
        eks: detail,
        region: resource.region ?? null,
        countedOnDashboard: isEksCountedOnDashboard(resource.region, homeRegion),
      }
    }
    try {
      const response = await client.send(new DescribeClusterCommand({ name: resource.resource_id }))
      const detail = evaluateEksClusterState(response)
      record('complete', detail)
      const rawIssues = response?.cluster?.health?.issues as unknown
      return rowFor(detail, Array.isArray(rawIssues) ? rawIssues.length : null)
    } catch (err) {
      const outcome = describeFailureOutcome(err)
      const detail = eksDetailForError(err, outcome)
      if (detail.health === 'not_found') {
        // A confirmed deletion (FD-3) is an answer, not a failure: logged without the error.
        console.warn(`[EKS] DescribeCluster: cluster not found (${awsErrorForLog(err)})`)
        record('complete', detail)
      } else {
        console.error(`[EKS] DescribeCluster failed for ${resource.resource_id}:`, awsErrorForLog(err))
        record(outcome, detail)
      }
      return rowFor(detail, null)
    }
  }

  /**
   * Service Health Coverage Expansion: EBS volume health, evaluated separately from the
   * CloudWatch-only registry above — same reasoning as evaluateEcsService()/
   * evaluateEksService(): EBS's authoritative health source is not a CloudWatch namespace
   * but ec2:DescribeVolumeStatus, the same AWS-native "volume status check" mechanism
   * EC2's own StatusCheckFailed CloudWatch metric is itself derived from for instances (no
   * equivalent metric is published for volumes, so the check must be called directly).
   *
   * Unlike ECS/EKS's one-call-per-resource pattern, DescribeVolumeStatus accepts a batch
   * of VolumeIds in one paginated call — so, like the CloudWatch capabilities' GetMetricData
   * batching, this fetches the whole fleet's live status in as few AWS calls as possible
   * (chunked defensively; ID count is unbounded in practice), never one call per volume.
   *
   * Two independent evidence sources are combined, both already real AWS state:
   * - `resource.status`, already stored from discovery's own DescribeVolumes call (the
   *   volume's lifecycle State: available/in-use/creating/deleting/deleted/error) — reused
   *   here with zero additional AWS calls, exactly as EC2's capability reuses
   *   instance.status for its own down-state override.
   * - The live VolumeStatus.Status from this method's own DescribeVolumeStatus call
   *   (ok/impaired/warning/insufficient-data) — AWS's own volume-level health verdict,
   *   analogous to EC2's status-check-derived uptime.
   *
   * A volume attached vs. unattached ("available") is deliberately NOT treated as a health
   * signal here — that is orphaned-resource/cost-waste territory (see
   * orphanedResourceDetector.ts), a different concern from "is this volume healthy."
   */
  private async evaluateEbsVolumes(client: EC2Client, volumes: InventoryRow[], evidence?: EvidenceSink): Promise<CloudWatchServiceHealth[]> {
    if (volumes.length === 0) return []

    const statusByVolumeId = new Map<string, VolumeStatusItem>()
    // OB2: how the chunk holding each volume ended, when it failed.
    const failureByVolumeId = new Map<string, QueryOutcome>()
    const CHUNK_SIZE = 200
    for (let offset = 0; offset < volumes.length; offset += CHUNK_SIZE) {
      const chunkIds = volumes.slice(offset, offset + CHUNK_SIZE).map((v) => v.resource_id)
      try {
        for await (const page of paginateDescribeVolumeStatus({ client }, { VolumeIds: chunkIds })) {
          for (const item of page.VolumeStatuses ?? []) {
            if (item.VolumeId) statusByVolumeId.set(item.VolumeId, item)
          }
        }
      } catch (err) {
        // This chunk's volumes fall through to the no-live-status branch below (still
        // evaluated from resource.status alone, never silently dropped) — other chunks
        // already fetched, or not yet attempted, are unaffected, mirroring
        // fetchMetricDataBatch's per-chunk failure isolation.
        console.error('[EBS] DescribeVolumeStatus failed for a chunk of volumes:', awsErrorForLog(err))
        const outcome = describeFailureOutcome(err)
        for (const id of chunkIds) failureByVolumeId.set(id, outcome)
      }
    }

    return volumes.map((volume) => {
      const state = volume.status
      // PR-5b final truth fix: a failed chunk's pages read before the failure are never used -- a
      // partial answer from a failed lookup never makes a volume healthy (or any verdict at all).
      const failure = failureByVolumeId.get(volume.resource_id)
      const live = failure === undefined ? statusByVolumeId.get(volume.resource_id) : undefined
      const checkStatus = live?.VolumeStatus?.Status
      const eventCount = live?.Events?.length ?? 0

      let status: CloudWatchServiceHealth['status']
      let reason: string | null
      let monitored: boolean

      if (state === 'error') {
        status = 'down'
        reason = 'AWS reports this volume is in an error state'
        monitored = true
      } else if (state === 'deleting' || state === 'deleted') {
        status = 'down'
        reason = `Volume is ${state}`
        monitored = true
      } else if (checkStatus === 'ok') {
        status = 'healthy'
        reason = null
        monitored = true
      } else if (checkStatus === 'impaired') {
        status = 'critical'
        reason = 'AWS volume status check reports this volume as impaired'
        monitored = true
      } else if (checkStatus === 'warning') {
        status = 'degraded'
        reason = 'AWS volume status check reports a warning for this volume'
        monitored = true
      } else if (checkStatus === 'insufficient-data') {
        status = 'unknown'
        reason = 'AWS has insufficient data to determine this volume\'s status check'
        monitored = true
      } else if (state === 'creating') {
        status = 'unknown'
        reason = 'Volume is still being created'
        monitored = false
      } else {
        status = 'unknown'
        reason = 'No volume status check data available for this volume'
        monitored = false
      }

      // OB2: a completed call that returned no verdict for the volume (insufficient-data,
      // or no entry) is no telemetry; a failed call is that failure. A lifecycle verdict
      // (error/deleting/deleted) comes from inventory and needs no live status.
      const lifecycleVerdict = state === 'error' || state === 'deleting' || state === 'deleted'
      const verdict = checkStatus === 'ok' || checkStatus === 'impaired' || checkStatus === 'warning'
      evidence?.set(volume.id, {
        kind: 'point_in_time',
        queries: { describe: lifecycleVerdict || verdict ? 'complete' : (failure ?? 'empty') },
        newestDatapointAt: null,
      })

      const row: CloudWatchServiceHealth = {
        resourceId: volume.resource_id,
        resourceDbId: volume.id,
        resourceSortName: volume.resource_name,
        name: volume.resource_name || volume.resource_id,
        description: `EBS · ${volume.metadata?.volume_type ?? 'volume'}`,
        resourceType: 'ebs',
        status,
        uptime: null,
        responseTimeMs: null,
        errorRate: null,
        // Supporting storage infrastructure, not a primary compute/data resource — matches
        // ALB/Lambda/DynamoDB/ECS/EKS's judgment call, not EC2/RDS's.
        critical: false,
        monitored,
        reason,
        ...(live ? { signals: { eventCount }, metrics: [{ label: 'Status check events', value: eventCount }] } : {}),
      }
      // PR-5b final truth fix: the failed lookup is the row's outcome -- undetermined and counted, never
      // "No telemetry received". Only an inventory lifecycle verdict, which needs no lookup, still stands.
      // failureByVolumeId holds failures only: a volume without one was in a chunk whose call completed.
      const lookupFailure = lifecycleVerdict ? null : requiredFailureOf({ describe: failure ?? 'complete' }, CONTROL_PLANE_LOOKUP)
      return lookupFailure ? asCheckFailed(row, lookupFailure) : row
    })
  }

  /**
   * Service Health Coverage Expansion: CloudFront distribution health. Bypasses the
   * ResourceCapability registry (like EBS/ECS/EKS above) for a different reason than any
   * of them: CloudFront's CloudWatch metrics require BOTH a DistributionId dimension AND a
   * fixed Region="Global" dimension together, which ResourceCapability's single
   * dimensionKey/getDimensionValue contract has no way to express without changing that
   * shared interface (and, with it, every other capability) — see the
   * ResourceCapability doc comment. This still reuses fetchMetricDataBatch directly (the
   * same Phase 2C GetMetricData batching utility evaluateCapabilityBatch() itself calls
   * internally), so the whole CloudFront fleet's metrics are still fetched in as few
   * requests as the 500-query batch limit allows -- never one request per distribution.
   *
   * CloudFront metrics are published ONLY to us-east-1's CloudWatch regardless of the
   * distribution's own configuration (a global service) -- the caller must pass a
   * us-east-1-scoped CloudWatchClient (see AWSClientFactory.getCloudWatchClientForRegion),
   * never the org's default-region client every other capability uses.
   *
   * Deployment/enabled state (dist.Status/dist.Enabled, already captured by discovery's
   * discoverCloudFrontDistributions with zero extra AWS calls -- resource.status is
   * 'active' only when AWS reports Status === 'Deployed') is checked BEFORE any
   * CloudWatch-derived error rate, mirroring evaluateEcsService's lifecycle-before-metrics
   * precedence: a distribution that AWS itself reports as disabled or still propagating
   * shouldn't be called "healthy" just because no errors have been recorded for it yet.
   *
   * Thresholds below are a first-pass heuristic, not a validated SLO -- same caveat as
   * dynamoDbCapability's DYNAMODB_MEANINGFUL_THROTTLE_THRESHOLD -- easy to retune once
   * real production error-rate distributions are observed.
   */
  private async evaluateCloudFrontDistributions(
    cloudWatchUsEast1: CloudWatchClient,
    distributions: InventoryRow[],
    currentStart: Date,
    now: Date,
    periodSeconds: number,
    evidence?: EvidenceSink
  ): Promise<CloudWatchServiceHealth[]> {
    if (distributions.length === 0) return []

    const metricDefs: { key: string; metricName: string }[] = [
      { key: 'totalErrorRate', metricName: 'TotalErrorRate' },
      { key: 'rate4xx', metricName: '4xxErrorRate' },
      { key: 'rate5xx', metricName: '5xxErrorRate' },
    ]

    const queries: BatchMetricQuery[] = []
    // distributionIndex -> metricKey -> queryId
    const idsByDistribution: Array<Record<string, string>> = distributions.map(() => ({}))

    distributions.forEach((dist, distIndex) => {
      const dims: Dimension[] = [
        { Name: 'DistributionId', Value: dist.resource_id },
        { Name: 'Region', Value: 'Global' },
      ]
      metricDefs.forEach((metric, metricIndex) => {
        const id = `cf${distIndex}_${metricIndex}`
        idsByDistribution[distIndex][metric.key] = id
        queries.push({
          id,
          namespace: 'AWS/CloudFront',
          metricName: metric.metricName,
          dimensions: dims,
          period: periodSeconds,
          stat: 'Average',
        })
      })
    })

    const { results, statuses } = await fetchMetricDataBatchWithStatus(cloudWatchUsEast1, queries, currentStart, now)

    return distributions.map((dist, distIndex) => {
      // PR-5b: each query's outcome; a failed query contributes no value (never a partial series).
      const outcomes: Record<string, QueryOutcome> = Object.fromEntries(
        metricDefs.map((m) => [m.key, statuses.get(idsByDistribution[distIndex][m.key])?.outcome ?? 'query_failed'])
      )
      const answered = (key: string) => (isQueryFailure(outcomes[key]) ? null : results.get(idsByDistribution[distIndex][key]) ?? null)
      const totalErrorRate = reduceSeriesToScalar(answered('totalErrorRate'), 'Average')
      // Display-only (founder, at lock): a failed 4xx or 5xx rate query only omits its figure.
      const rate4xxRaw = reduceSeriesToScalar(answered('rate4xx'), 'Average')
      const rate5xxRaw = reduceSeriesToScalar(answered('rate5xx'), 'Average')
      // CloudFront reports error rates as fractions (0.0-1.0), not percentages — convert
      // once here so status thresholds and displayed metrics both work in the same units
      // every other percentage-based capability (ALB/Lambda/DynamoDB) already uses.
      const totalErrorPct = totalErrorRate !== null ? Math.round(totalErrorRate * 10000) / 100 : null
      const rate4xxPct = rate4xxRaw !== null ? Math.round(rate4xxRaw * 10000) / 100 : null
      const rate5xxPct = rate5xxRaw !== null ? Math.round(rate5xxRaw * 10000) / 100 : null

      const isEnabled = dist.metadata?.is_enabled
      const isDeployed = dist.status === 'active'
      if (evidence) {
        evidence.set(dist.id, {
          ...cloudWatchEvidence(metricDefs, idsByDistribution[distIndex], statuses, undefined, {}),
          // A disabled distribution is a deliberate stop, like a stopped instance.
          stopped: isEnabled === false,
        })
      }

      let status: CloudWatchServiceHealth['status']
      let reason: string | null
      let monitored: boolean

      if (isEnabled === false) {
        status = 'down'
        reason = 'Distribution is disabled'
        monitored = true
      } else if (!isDeployed) {
        status = 'degraded'
        reason = 'Distribution configuration is still propagating (not yet Deployed)'
        monitored = true
      } else if (totalErrorPct === null) {
        status = 'unknown'
        reason = 'No CloudWatch telemetry available for this distribution in the selected window'
        monitored = false
      } else if (totalErrorPct >= 25) {
        status = 'critical'
        reason = `Elevated error rate (${totalErrorPct}% of requests failing)`
        monitored = true
      } else if (totalErrorPct >= 5) {
        status = 'degraded'
        reason = `Error rate above normal (${totalErrorPct}%)`
        monitored = true
      } else {
        status = 'healthy'
        reason = null
        monitored = true
      }

      const row: CloudWatchServiceHealth = {
        resourceId: dist.resource_id,
        resourceDbId: dist.id,
        resourceSortName: dist.resource_name,
        name: dist.resource_name || dist.resource_id,
        description: 'CloudFront distribution',
        resourceType: 'cloudfront',
        status,
        uptime: null,
        responseTimeMs: null,
        errorRate: totalErrorPct,
        // Edge/CDN layer, not a primary compute/data resource — matches
        // ALB/Lambda/DynamoDB/ECS/EKS/EBS's judgment call, not EC2/RDS's.
        critical: false,
        monitored,
        reason,
        signals: { totalErrorPct, rate4xxPct, rate5xxPct },
        metrics: [
          ...(rate4xxPct !== null ? [{ label: '4xx rate', value: rate4xxPct, unit: '%' }] : []),
          ...(rate5xxPct !== null ? [{ label: '5xx rate', value: rate5xxPct, unit: '%' }] : []),
        ],
      }
      // PR-5b (lock record, N-4): a failed TotalErrorRate query is a failed required check: undetermined
      // and counted, never "No telemetry received" and never out of the count.
      const failure = requiredFailureOf(outcomes, REQUIRED_METRICS.cloudfront)
      return failure ? asCheckFailed(row, failure) : row
    })
  }

  // CPU thresholds are PROPOSED PRODUCT BEHAVIOR, not AWS-defined boundaries -- see the
  // approved Aurora contract. <80 healthy, 80-90 inclusive degraded, >90 critical.
  private static auroraCpuStatus(cpuPercent: number | null): 'healthy' | 'degraded' | 'critical' | null {
    if (cpuPercent === null) return null
    if (cpuPercent > 90) return 'critical'
    if (cpuPercent >= 80) return 'degraded'
    return 'healthy'
  }

  // Replica-lag thresholds, same PROPOSED PRODUCT BEHAVIOR caveat. <1000ms healthy,
  // 1000-5000ms inclusive degraded, >5000ms critical. Returns null (ambiguous/transient,
  // never forced to 'unknown' on its own) when a datapoint is genuinely missing on a
  // cluster that has a reader, and is never called at all for a cluster with no reader --
  // see evaluateAuroraClusters()'s hasReader branch below.
  private static auroraLagStatus(lagMs: number | null): 'healthy' | 'degraded' | 'critical' | null {
    if (lagMs === null) return null
    if (lagMs > 5000) return 'critical'
    if (lagMs >= 1000) return 'degraded'
    return 'healthy'
  }

  /**
   * Aurora Service Health: control-plane state (this evaluation cycle's own fresh,
   * fleet-level describeAuroraClusters() call -- see aurora-cluster.util.ts's doc comment
   * for why this cannot reuse discovery's last enrichment result, which can be up to 6h
   * stale) combined with two CloudWatch signals. Both CPUUtilization and
   * AuroraReplicaLagMaximum are AWS-documented instance-level metrics that require the
   * DBClusterIdentifier+Role dimension pair to scope them to a cluster's writer instance
   * without needing to know its DBInstanceIdentifier -- see the approved contract. Like
   * EBS/CloudFront, this bypasses the single-dimensionKey ResourceCapability registry
   * entirely (two dimensions, not one) and batches both metrics for the whole fleet in one
   * fetchMetricDataBatch() call, never one GetMetricData per cluster.
   *
   * Defense in depth: even though discovery-time enrichment (see
   * awsResourceDiscovery.ts's enrichAuroraClusters()) already reclassifies confirmed
   * non-Aurora DBClusters out of the 'aurora' type, this evaluator re-checks Engine against
   * this cycle's own live DescribeDBClusters result before evaluating a row as Aurora -- a
   * row that's still 'aurora' only because discovery hasn't run again since a
   * classification changed must never be silently evaluated and displayed as if it were
   * Aurora.
   */
  private async evaluateAuroraClusters(
    rdsClient: RDSClient,
    cloudWatchClient: CloudWatchClient,
    clusters: InventoryRow[],
    currentStart: Date,
    now: Date,
    periodSeconds: number,
    evidence?: EvidenceSink
  ): Promise<CloudWatchServiceHealth[]> {
    if (clusters.length === 0) return []

    const controlPlane = await describeAuroraClusters(rdsClient)

    if (controlPlane.status === 'unavailable') {
      const outcome = describeFailureOutcome(controlPlane.error)
      for (const cluster of clusters) {
        evidence?.set(cluster.id, { kind: 'cloudwatch', queries: { describe: outcome }, newestDatapointAt: null })
      }
      // Whole-fleet control-plane failure -- every Aurora row this cycle is unknown, never
      // fabricated from stale CloudWatch data. Mirrors EBS's whole-chunk-failure isolation.
      // PR-5b final truth fix: the failed lookup is each row's outcome (undetermined, counted). Whether
      // a cluster has a reader is unknown here, so no CloudWatch query runs and no verdict is formed.
      const failure = requiredFailureOf({ describe: outcome }, CONTROL_PLANE_LOOKUP) ?? 'query_failed'
      return clusters.map((cluster) => asCheckFailed({
        resourceId: cluster.resource_id,
        resourceDbId: cluster.id,
        resourceSortName: cluster.resource_name,
        name: cluster.resource_name || cluster.resource_id,
        description: 'Aurora cluster',
        resourceType: 'aurora',
        status: 'unknown',
        uptime: null,
        responseTimeMs: null,
        errorRate: null,
        critical: true,
        monitored: false,
        reason: 'Failed to reach the RDS API for cluster status',
      }, failure))
    }

    // Only clusters this cycle's live DescribeDBClusters actually confirms are a real
    // Aurora engine are queried against CloudWatch at all -- a stale/misclassified row (or
    // one absent from this region's result entirely) never gets a fabricated health verdict.
    const evaluable: Array<{ resource: InventoryRow; info: AuroraClusterInfo }> = []
    const results: CloudWatchServiceHealth[] = []

    for (const resource of clusters) {
      const info = controlPlane.clustersById.get(resource.resource_id)
      // PR-5b final truth fix: the listing stopped at its page limit, so a cluster it did not reach
      // is unknown, never "not found": the lookup did not finish for it (query_failed, as
      // GetMetricData's own stopped-at-the-limit case).
      if (!info && !controlPlane.complete) {
        evidence?.set(resource.id, { kind: 'cloudwatch', queries: { describe: 'query_failed' }, newestDatapointAt: null })
        results.push(asCheckFailed({
          resourceId: resource.resource_id,
          resourceDbId: resource.id,
          resourceSortName: resource.resource_name,
          name: resource.resource_name || resource.resource_id,
          description: 'Aurora cluster',
          resourceType: 'aurora',
          status: 'unknown',
          uptime: null,
          responseTimeMs: null,
          errorRate: null,
          critical: true,
          monitored: false,
          reason: null,
        }, 'query_failed'))
        continue
      }
      if (!info || !info.isAuroraEngine) {
        evidence?.set(resource.id, { kind: 'cloudwatch', queries: { describe: 'complete' }, newestDatapointAt: null, unsupported: true })
      }
      if (!info) {
        results.push({
          resourceId: resource.resource_id,
          resourceDbId: resource.id,
          resourceSortName: resource.resource_name,
          name: resource.resource_name || resource.resource_id,
          description: 'Aurora cluster',
          resourceType: 'aurora',
          status: 'unknown',
          uptime: null,
          responseTimeMs: null,
          errorRate: null,
          critical: true,
          monitored: false,
          reason: 'Cluster not found in this evaluation cycle\'s DescribeDBClusters result',
        })
        continue
      }
      if (!info.isAuroraEngine) {
        results.push({
          resourceId: resource.resource_id,
          resourceDbId: resource.id,
          resourceSortName: resource.resource_name,
          name: resource.resource_name || resource.resource_id,
          description: `Aurora cluster · ${info.engine || 'unknown engine'}`,
          resourceType: 'aurora',
          status: 'unknown',
          uptime: null,
          responseTimeMs: null,
          errorRate: null,
          critical: true,
          monitored: false,
          reason: `Engine=${info.engine || 'unknown'} is not an Aurora engine -- awaiting discovery reclassification`,
        })
        continue
      }
      evaluable.push({ resource, info })
    }

    if (evaluable.length === 0) return results

    const metricDefs: { key: string; metricName: string; stat: 'Average' | 'Maximum' }[] = [
      { key: 'cpu', metricName: 'CPUUtilization', stat: 'Average' },
      { key: 'lag', metricName: 'AuroraReplicaLagMaximum', stat: 'Maximum' },
    ]

    const queries: BatchMetricQuery[] = []
    const idsByCluster: Array<Record<string, string>> = evaluable.map(() => ({}))

    evaluable.forEach((entry, index) => {
      const dims = [
        { Name: 'DBClusterIdentifier', Value: entry.resource.resource_id },
        { Name: 'Role', Value: 'WRITER' },
      ]
      metricDefs.forEach((metric, metricIndex) => {
        const id = `aur${index}_${metricIndex}`
        idsByCluster[index][metric.key] = id
        queries.push({
          id,
          namespace: 'AWS/RDS',
          metricName: metric.metricName,
          dimensions: dims,
          period: periodSeconds,
          stat: metric.stat,
        })
      })
    })

    const { results: metricResults, statuses: metricStatuses } = await fetchMetricDataBatchWithStatus(cloudWatchClient, queries, currentStart, now)

    evaluable.forEach((entry, index) => {
      const { resource, info } = entry
      // PR-5b: each query's outcome; a failed query contributes no value (never a partial series).
      const outcomes: Record<string, QueryOutcome> = Object.fromEntries(
        metricDefs.map((m) => [m.key, metricStatuses.get(idsByCluster[index][m.key])?.outcome ?? 'query_failed'])
      )
      const answered = (key: string) => (isQueryFailure(outcomes[key]) ? null : metricResults.get(idsByCluster[index][key]) ?? null)
      const cpuPercent = reduceSeriesToScalar(answered('cpu'), 'Average')
      const rawLagMs = reduceSeriesToScalar(answered('lag'), 'Maximum')
      // AuroraReplicaLagMaximum is only a real signal when the cluster actually has a
      // reader -- a writer-only cluster publishes no datapoints for it at all, and that
      // absence is not a failure, never treated as unknown/missing evidence.
      const lagMs = info.hasReader ? rawLagMs : null

      const controlStatus = info.status ?? null
      if (evidence) {
        // Replica lag is part of the check only when the cluster has a reader.
        const required = metricDefs.filter((m) => m.key === 'cpu' || info.hasReader)
        const fromMetrics = cloudWatchEvidence(required, idsByCluster[index], metricStatuses, undefined, {})
        const known = controlStatus === 'available' || controlStatus === 'failing-over' || controlStatus === 'deleting'
          || controlStatus === 'stopped' || controlStatus === 'stopping'
        evidence.set(resource.id, {
          ...fromMetrics,
          queries: { describe: 'complete', ...fromMetrics.queries },
          stopped: controlStatus === 'stopped' || controlStatus === 'stopping',
          unsupported: !known,
        })
      }
      let status: CloudWatchServiceHealth['status']
      let reason: string | null
      let monitored: boolean

      if (controlStatus === 'deleting' || controlStatus === 'stopped' || controlStatus === 'stopping') {
        status = 'down'
        reason = `Cluster is ${controlStatus}`
        monitored = true
      } else if (controlStatus === 'failing-over') {
        status = 'degraded'
        reason = 'Cluster is failing over (in-progress AWS operation, not a failure)'
        monitored = true
      } else if (controlStatus !== 'available') {
        status = 'unknown'
        reason = `Unrecognized or unsupported DB cluster status: ${controlStatus ?? 'none'}`
        monitored = true
      } else {
        const cpuState = CloudWatchService.auroraCpuStatus(cpuPercent)
        const lagState = info.hasReader ? CloudWatchService.auroraLagStatus(lagMs) : null
        const signals = [cpuState, lagState].filter((s): s is 'healthy' | 'degraded' | 'critical' => s !== null)

        if (signals.length === 0) {
          status = 'unknown'
          reason = 'Cluster is available but no CloudWatch telemetry was returned for this window'
          // Real control-plane evidence was obtained (Status: available) even though
          // CloudWatch returned nothing -- monitored reflects that a live evaluation
          // genuinely happened, without claiming a CloudWatch-confirmed healthy state.
          monitored = true
        } else if (signals.includes('critical')) {
          status = 'critical'
          reason = cpuState === 'critical' ? `CPU utilization is critical (${cpuPercent}%)` : `Replica lag is critical (${lagMs}ms)`
          monitored = true
        } else if (signals.includes('degraded')) {
          status = 'degraded'
          reason = cpuState === 'degraded' ? `CPU utilization is elevated (${cpuPercent}%)` : `Replica lag is elevated (${lagMs}ms)`
          monitored = true
        } else {
          status = 'healthy'
          reason = null
          monitored = true
        }
      }

      const row: CloudWatchServiceHealth = {
        resourceId: resource.resource_id,
        resourceDbId: resource.id,
        resourceSortName: resource.resource_name,
        name: resource.resource_name || resource.resource_id,
        description: `Aurora · ${info.engine}`,
        resourceType: 'aurora',
        status,
        uptime: null,
        responseTimeMs: null,
        errorRate: null,
        // Primary data resource, matching RDS's own judgment call, not the majority
        // supporting-infrastructure types (ALB/Lambda/DynamoDB/ECS/EKS/EBS/CloudFront).
        critical: true,
        monitored,
        reason,
        signals: { cpuPercent, lagMs },
        metrics: [
          ...(cpuPercent !== null ? [{ label: 'CPU', value: Math.round(cpuPercent * 10) / 10, unit: '%' }] : []),
          ...(lagMs !== null ? [{ label: 'Replica lag', value: Math.round(lagMs), unit: 'ms' }] : []),
        ],
      }
      // PR-5b (lock record, N-4): CPU always; replica lag only when the cluster has a reader (a
      // writer-only cluster has no replica-lag query that applies, so it is never undetermined for it).
      const failure = requiredFailureOf(outcomes, info.hasReader ? REQUIRED_METRICS.auroraWithReader : REQUIRED_METRICS.aurora)
      results.push(failure ? asCheckFailed(row, failure) : row)
    })

    return results
  }

  /**
   * CloudWatch Scalability Phase 2A: the actual AWS/CloudWatch sweep, unchanged from the
   * pre-Phase-2A getMetrics() implementation (renamed only) -- no AWS API selection,
   * batching, resource-evaluation cap, or health-evaluation semantics were touched here.
   * Never call this directly from outside the class; getMetrics() below is the cached
   * public entry point every caller (the /metrics route) should use.
   */
  private async computeMetrics(organizationId: string, range: string | undefined, setting: MultiRegionDiscoverySetting): Promise<CloudWatchMetrics | null> {
    // PR-5a (FD-5): the setting is the ONE resolver read getMetrics() made for this request
    // (never read again here, so the gate and the cache key can't disagree). Fail safe: a
    // missing setting is OFF.
    const gate = sweepGateOf(setting)
    const account = await this.getAccount(organizationId)
    if (!account) return null

    let clients
    try {
      // PR-5b (D14): the sweep's own clients, whose CloudWatch makes one attempt per request.
      clients = await AWSClientFactory.createClients(organizationId, MONITORING_CLIENT_OPTIONS)
    } catch (err) {
      // null says the connection can't be used, so only a connection that is proven
      // broken (or gone) gives it. Anything else (AWS throttling, DevControl's own
      // side) propagates, is never cached, and is answered as "couldn't check" (PR-P2b).
      const { class: failure } = classifyAwsFailure(err)
      if (failure !== 'connection_broken' && failure !== 'never_connected') throw err
      console.error('[CloudWatch] Failed to create AWS clients:', awsErrorForLog(err))
      return null
    }
    if (!clients.enabled) return null
    // RR-M1: each resource is read in its own region (home rows: the existing clients).
    const regional = regionalClients(clients)

    const resolvedRange = resolveRange(range)
    const { lookbackSeconds, periodSeconds } = RANGE_CONFIG[resolvedRange]
    const now = new Date()
    const currentStart = new Date(now.getTime() - lookbackSeconds * 1000)
    const previousStart = new Date(currentStart.getTime() - lookbackSeconds * 1000)

    const resources = await this.getResourceInventory(organizationId)
    // Multi-region PR-3 (D10): how many inventory rows are in the home region (or have none) and outside it.
    currentCallMeter()?.setScope(clients.region, {
      home: resources.filter((r) => !r.region || r.region === clients.region).length,
      other: resources.filter((r) => !!r.region && r.region !== clients.region).length,
    })
    // PR-5a (FD-1 c1): the rows checked in AWS this sweep. Every other row is still listed (a
    // placeholder in services[], unknown/outside_region in the snapshot), never dropped.
    const checked = resources.filter((r) => isCheckedBySweep(r, clients.region, gate))
    const notChecked = resources.filter((r) => !isCheckedBySweep(r, clients.region, gate))
    // healthSummary.total: the eligible inventory, counted here, before any check runs, so no
    // check's outcome (a failed type block included) can change it. Counted by the same rule as
    // each row's countedOnDashboard below.
    const connectedAccountId = clients.accountId ?? parseAwsAccountId(account.account_id)
    const eligibleTotal = resources.filter((r) => hasLegacyRow(r) && isCountedOnDashboard(r, clients.region, connectedAccountId)).length
    // OB2: how each resource's queries ended (written by the evaluators below), and the
    // types whose whole evaluation block failed. Read only to build `observability`.
    const evidence: EvidenceSink = new Map()
    const failedBlocks = new Set<string>()
    const ofType = (rows: InventoryRow[], type: string) => rows.filter((r) => r.resource_type === type)
    const isAlb = (r: InventoryRow) => r.resource_type === 'load-balancer' && r.metadata?.type === 'application'
    // Every discovered row of each type (resourceCounts, coverage and the inventory order).
    const ec2InstancesAll = ofType(resources, 'ec2')
    const rdsInstancesAll = ofType(resources, 'rds')
    const albsAll = resources.filter(isAlb)
    const lambdaFunctionsAll = ofType(resources, 'lambda')
    const dynamoTablesAll = ofType(resources, 'dynamodb')
    const ecsServicesInventoryAll = ofType(resources, 'ecs')
    const eksClustersInventoryAll = ofType(resources, 'eks')
    const ebsVolumesAll = ofType(resources, 'ebs')
    const cloudfrontDistributionsAll = ofType(resources, 'cloudfront')
    const auroraClustersAll = ofType(resources, 'aurora')

    // CloudWatch Scalability Phase 2D: the per-scan evaluation cap that used to live here
    // (slice(0, 15) / slice(0, 5), including ALB) has been removed -- aggregate health
    // and the CloudWatch/control-plane evaluation below now run over the COMPLETE
    // discovered fleet for every one of the seven types, not a capped subset. These are
    // now plain aliases of the *All arrays (kept, rather than renaming every downstream
    // reference below) so every evaluation task, `coverage`, and `resourceCounts`
    // computation needs no further change. Bounding what the CLIENT sees is handled
    // entirely downstream, by the pagination layer (cloudwatch-pagination.util.ts)
    // slicing the already-evaluated `services[]` in the route handler -- never here, and
    // never by re-capping evaluation itself.
    // PR-5a: the evaluation arrays are the rows the gate checks (with every row in the home
    // region, exactly the *All arrays, as before).
    const ec2Instances = ofType(checked, 'ec2')
    const rdsInstances = ofType(checked, 'rds')
    const albs = checked.filter(isAlb)
    const lambdaFunctions = ofType(checked, 'lambda')
    const dynamoTables = ofType(checked, 'dynamodb')
    const ecsServicesInventory = ofType(checked, 'ecs')
    const eksClustersInventory = ofType(checked, 'eks')
    const ebsVolumes = ofType(checked, 'ebs')
    const cloudfrontDistributions = ofType(checked, 'cloudfront')
    const auroraClusters = ofType(checked, 'aurora')

    // Monitoring Truthfulness Phase 1, amended by Phase 2D: shown now always equals
    // total for every type, since evaluation is no longer capped -- resourceCounts
    // answers "how many resources were discovered" (both fields are the complete
    // discovered inventory count), a separate question from pagination's "how many
    // evaluated rows are being returned in this response," which is answered by the new
    // `pagination` field the route layer adds. Kept structurally unchanged (not merged
    // with pagination) and left in place rather than removed, even though it can no
    // longer disclose a truncation that no longer exists.
    // PR-5a: every discovered row is still listed (an unchecked one as a placeholder), so shown
    // stays equal to total, as before.
    const resourceCounts: CloudWatchMetrics['resourceCounts'] = {
      ec2: { shown: ec2InstancesAll.length, total: ec2InstancesAll.length },
      loadBalancer: { shown: albsAll.length, total: albsAll.length },
      rds: { shown: rdsInstancesAll.length, total: rdsInstancesAll.length },
      lambda: { shown: lambdaFunctionsAll.length, total: lambdaFunctionsAll.length },
      dynamodb: { shown: dynamoTablesAll.length, total: dynamoTablesAll.length },
      ecs: { shown: ecsServicesInventoryAll.length, total: ecsServicesInventoryAll.length },
      eks: { shown: eksClustersInventoryAll.length, total: eksClustersInventoryAll.length },
      ebs: { shown: ebsVolumesAll.length, total: ebsVolumesAll.length },
      cloudfront: { shown: cloudfrontDistributionsAll.length, total: cloudfrontDistributionsAll.length },
      aurora: { shown: auroraClustersAll.length, total: auroraClustersAll.length },
    }

    // CloudWatch Scalability Phase 2B: the seven resource-type evaluation blocks below
    // start concurrently instead of sequentially. Each block reads only its own disjoint
    // slice of `resources` (partitioned by resource_type above, so no resource can ever
    // appear in two blocks) and writes no shared state -- see the Phase 2B audit for the
    // full independence proof. Each block is wrapped in its own try/catch so an
    // unexpected rejection (anything not already handled by that block's own internal
    // AWS-error handling inside evaluateResource/evaluateEcsService/evaluateEksService,
    // which already return safe 'unknown'/empty results and never throw for ordinary AWS
    // errors) degrades that one type to couldn't-check rows (failedBlockRow, below) instead
    // of failing the other six blocks or the whole response. This is strictly more
    // failure-isolated than the prior sequential-await chain, where an unhandled
    // rejection in an earlier block already prevented every later block from running at
    // all and produced a 500 with no partial data. Final response ordering (EC2, ALB,
    // RDS, Lambda, DynamoDB, ECS, EKS) is fixed explicitly in the `services` concatenation
    // below and does not depend on which block's promise settles first -- Promise.all()
    // resolves values in input order, not completion order.
    const ec2Task = (async (): Promise<CloudWatchServiceHealth[]> => {
      try {
        const { evaluations } = await this.evaluateCapabilityBatchInRegions(
          clients, regional, resourceTypeRegistry.ec2, ec2Instances, 'ec2', currentStart, previousStart, now, periodSeconds, lookbackSeconds, evidence
        )
        return evaluations.map((r) => r.service)
      } catch (err) {
        console.error('[CloudWatch] EC2 evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('ec2')
        return []
      }
    })()

    // OB3: RDS is batched like EC2. Its metrics feed only the observability states; its
    // legacy row is still the inventory-only healthRule.
    const rdsTask = (async (): Promise<CloudWatchServiceHealth[]> => {
      try {
        const { evaluations } = await this.evaluateCapabilityBatchInRegions(
          clients, regional, resourceTypeRegistry.rds, rdsInstances, 'rds', currentStart, previousStart, now, periodSeconds, lookbackSeconds, evidence
        )
        return evaluations.map((r) => r.service)
      } catch (err) {
        console.error('[CloudWatch] RDS evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('rds')
        return []
      }
    })()

    const lambdaTask = (async (): Promise<CloudWatchServiceHealth[]> => {
      try {
        const { evaluations } = await this.evaluateCapabilityBatchInRegions(
          clients, regional, resourceTypeRegistry.lambda, lambdaFunctions, 'lambda', currentStart, previousStart, now, periodSeconds, lookbackSeconds, evidence
        )
        return evaluations.map((r) => r.service)
      } catch (err) {
        console.error('[CloudWatch] Lambda evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('lambda')
        return []
      }
    })()

    const dynamoTask = (async (): Promise<CloudWatchServiceHealth[]> => {
      try {
        const { evaluations } = await this.evaluateCapabilityBatchInRegions(
          clients, regional, resourceTypeRegistry.dynamodb, dynamoTables, 'dynamodb', currentStart, previousStart, now, periodSeconds, lookbackSeconds, evidence
        )
        return evaluations.map((r) => r.service)
      } catch (err) {
        console.error('[CloudWatch] DynamoDB evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('dynamodb')
        return []
      }
    })()

    // ECS bypasses evaluateResource() entirely — see evaluateEcsService() doc comment.
    const ecsTask = (async (): Promise<CloudWatchServiceHealth[]> => {
      try {
        return await Promise.all(ecsServicesInventory.map((svc) => this.evaluateEcsService(regional.ecs(svc.region), svc, evidence)))
      } catch (err) {
        console.error('[CloudWatch] ECS evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('ecs')
        return []
      }
    })()

    // EKS also bypasses evaluateResource() entirely — see evaluateEksService() doc comment.
    // R6 (fix round 1): every discovered cluster, in every region, is described in its own
    // region and listed, as before this branch; each row says whether it counts on the
    // Dashboard (countedOnDashboard: home region only, FD-7), and fleetHealthOf counts only
    // those. At most EKS_DESCRIBE_CONCURRENCY calls at once, no retries (EKS-14, R8).
    const eksTask = (async (): Promise<CloudWatchServiceHealth[]> => {
      try {
        return await mapWithConcurrency(eksClustersInventory, EKS_DESCRIBE_CONCURRENCY, (cluster) => this.evaluateEksService(regional.eks(cluster.region), cluster, clients.region, evidence))
      } catch (err) {
        console.error('[CloudWatch] EKS evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('eks')
        return []
      }
    })()

    // Service Health Coverage Expansion: EBS also bypasses the CloudWatch registry — see
    // evaluateEbsVolumes() doc comment. Its own batched DescribeVolumeStatus call(s) are
    // isolated inside that method, same failure-isolation guarantee as every other block.
    const ebsTask = (async (): Promise<CloudWatchServiceHealth[]> => {
      try {
        return await this.evaluateInRegions(clients.region, ebsVolumes, (rows, region) => this.evaluateEbsVolumes(regional.ec2(region), rows, evidence))
      } catch (err) {
        console.error('[CloudWatch] EBS evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('ebs')
        return []
      }
    })()

    // Service Health Coverage Expansion: CloudFront metrics only exist in us-east-1's
    // CloudWatch regardless of the org's default region — a dedicated client is required
    // (see evaluateCloudFrontDistributions() doc comment), never clients.cloudWatch.
    const cloudfrontTask = (async (): Promise<CloudWatchServiceHealth[]> => {
      try {
        const cloudWatchUsEast1 = clients.getCloudWatchClientForRegion('us-east-1')
        return await this.evaluateCloudFrontDistributions(cloudWatchUsEast1, cloudfrontDistributions, currentStart, now, periodSeconds, evidence)
      } catch (err) {
        console.error('[CloudWatch] CloudFront evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('cloudfront')
        return []
      }
    })()

    // Aurora Service Health: DBClusterIdentifier+Role-dimensioned metrics are regional,
    // same as every other type here — the cluster's own region's RDS and CloudWatch
    // clients (RR-M1; the org's default region's for a home cluster), never the
    // us-east-1 rule CloudFront's global-service metrics require.
    const auroraTask = (async (): Promise<CloudWatchServiceHealth[]> => {
      try {
        return await this.evaluateInRegions(clients.region, auroraClusters, (rows, region) =>
          this.evaluateAuroraClusters(regional.rds(region), regional.cloudWatch(region), rows, currentStart, now, periodSeconds, evidence)
        )
      } catch (err) {
        console.error('[CloudWatch] Aurora evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('aurora')
        return []
      }
    })()

    // The ALB block additionally derives account-wide response-time/request-rate KPIs
    // from its own results (a dependency on ALB's *own* output, not on any other block --
    // see the Phase 2B audit), so its failure boundary returns the same "no ALB data"
    // defaults computeMetrics() has always used when there are zero ALBs, rather than a
    // bare empty array.
    interface AlbBlockResult {
      services: CloudWatchServiceHealth[]
      avgResponseTimeMs: number | null
      requestsPerMinute: number | null
      errorRate: number | null
      trendPercent: number | null
      responseTimeHistory: ResponseTimePoint[]
    }

    // O3b: each evaluated ALB's current-window TargetResponseTime series, by DB id, as the
    // batch returned it (read only to build the response-time chart; no extra query).
    const albLatencySeries = new Map<string, BatchSeriesResult | null>()

    const albTask = (async (): Promise<AlbBlockResult> => {
      const empty: AlbBlockResult = {
        services: [],
        avgResponseTimeMs: null,
        requestsPerMinute: null,
        errorRate: null,
        trendPercent: null,
        responseTimeHistory: [],
      }
      try {
        const { evaluations: albEvaluations, currentSeriesByResource } = await this.evaluateCapabilityBatchInRegions(
          clients,
          regional,
          resourceTypeRegistry['load-balancer'],
          albs,
          'alb',
          currentStart,
          previousStart,
          now,
          periodSeconds,
          lookbackSeconds,
          evidence
        )

        albEvaluations.forEach((r, i) => albLatencySeries.set(r.service.resourceDbId, currentSeriesByResource[i]?.['latencySec'] ?? null))
        const albServices = albEvaluations.map((r) => r.service)
        const albResults = albEvaluations.map((r, i) => ({
          service: r.service,
          avgResponseTimeMs: r.extra.avgResponseTimeMs,
          previousAvgResponseTimeMs: r.extra.previousAvgResponseTimeMs,
          requestsPerMinute: r.extra.requestsPerMinute,
          errorRate: r.extra.errorRate,
          requestSum: r.extra.requestSum,
          dims: r.extra.dims,
          resultIndex: i,
        }))

        // Response time / request-rate KPIs only make sense when at least one ALB exists —
        // an EC2-only or Lambda+API-Gateway account genuinely has no ALB-shaped metrics.
        if (albResults.length === 0) {
          return { ...empty, services: albServices }
        }

        const measuredLatencies = albResults.filter((r) => r.avgResponseTimeMs !== null)
        const avgResponseTimeMs =
          measuredLatencies.length > 0
            ? Math.round(measuredLatencies.reduce((sum, r) => sum + r.avgResponseTimeMs!, 0) / measuredLatencies.length)
            : null
        const requestsPerMinute = albResults.some((r) => r.requestsPerMinute !== null)
          ? albResults.reduce((sum, r) => sum + (r.requestsPerMinute ?? 0), 0)
          : null
        const errorRates = albResults.filter((r) => r.errorRate !== null)
        const errorRate = errorRates.length > 0 ? Math.round((errorRates.reduce((sum, r) => sum + r.errorRate!, 0) / errorRates.length) * 100) / 100 : null

        const previousLatencies = albResults.filter((r) => r.previousAvgResponseTimeMs !== null)
        const previousAvg =
          previousLatencies.length > 0
            ? previousLatencies.reduce((sum, r) => sum + r.previousAvgResponseTimeMs!, 0) / previousLatencies.length
            : null
        const trendPercent =
          avgResponseTimeMs !== null && previousAvg !== null && previousAvg > 0
            ? Math.round(((avgResponseTimeMs - previousAvg) / previousAvg) * 1000) / 10
            : null

        // Chart the highest-traffic ALB — response time isn't meaningfully additive
        // across multiple load balancers, so a single representative series beats an
        // average-of-averages line.
        const primary = albResults.reduce((best, r) => (r.requestSum > best.requestSum ? r : best), albResults[0])
        // Phase 2C: reuses the current-window latencySec query already fetched for
        // `primary` above -- the exact same namespace/metric/dimensions/window the old
        // getResponseTimeSeries() call duplicated -- instead of issuing a second CloudWatch
        // request for data already in hand.
        const primarySeries = currentSeriesByResource[primary.resultIndex]?.['latencySec'] ?? null
        const responseTimeHistory = seriesToResponseTimePoints(primarySeries)

        return { services: albServices, avgResponseTimeMs, requestsPerMinute, errorRate, trendPercent, responseTimeHistory }
      } catch (err) {
        console.error('[CloudWatch] ALB evaluation block failed unexpectedly:', awsErrorForLog(err))
        failedBlocks.add('load-balancer')
        return empty
      }
    })()

    // All ten tasks above have already started (each async IIFE runs synchronously up
    // to its own first await) -- this Promise.all() only waits for them, in a fixed input
    // order that determines the destructured order below regardless of completion timing.
    const [ec2Checked, albChecked, rdsChecked, lambdaChecked, dynamoChecked, ecsChecked, eksChecked, ebsChecked, cloudfrontChecked, auroraChecked] =
      await Promise.all([ec2Task, albTask, rdsTask, lambdaTask, dynamoTask, ecsTask, eksTask, ebsTask, cloudfrontTask, auroraTask])

    // PR-5a (FD-2): each unchecked row as a placeholder among its type's rows, in inventory
    // order (pagination depends on it). A type whose whole block failed lists the rows it was due
    // to check as couldn't check (failedBlockRow), so they stay in the totals: a failure never
    // makes the fleet look smaller or healthier. Its unchecked rows are listed all the same.
    // PR-5b: the discovery scope of the sweep's own setting (the snapshot uses the same, below).
    const placeholderScope = discoveryScopeOf(setting, clients.region)
    const failedBlockRowIds = new Set<string>()
    const listed = (all: InventoryRow[], evaluated: CloudWatchServiceHealth[]): CloudWatchServiceHealth[] => {
      const placeholders = notChecked.filter((r) => all.includes(r)).map((r) => notEvaluatedRow(r, placeholderScope))
      if (all.length > 0 && failedBlocks.has(all[0].resource_type)) {
        const ofThisType = new Set(all)
        for (const resource of checked) {
          if (!ofThisType.has(resource) || !hasLegacyRow(resource)) continue
          const row = failedBlockRow(resource, clients.region)
          failedBlockRowIds.add(row.resourceDbId)
          placeholders.push(row)
        }
      }
      return placeholders.length === 0 ? evaluated : inInventoryOrder(all, [...evaluated, ...placeholders], (s) => s.resourceDbId)
    }
    const ec2Services = listed(ec2InstancesAll, ec2Checked)
    const albBlock = { ...albChecked, services: listed(albsAll, albChecked.services) }
    const rdsServices = listed(rdsInstancesAll, rdsChecked)
    const lambdaServices = listed(lambdaFunctionsAll, lambdaChecked)
    const dynamoServices = listed(dynamoTablesAll, dynamoChecked)
    const ecsServices = listed(ecsServicesInventoryAll, ecsChecked)
    const eksServices = listed(eksClustersInventoryAll, eksChecked)
    const ebsServices = listed(ebsVolumesAll, ebsChecked)
    const cloudfrontServices = listed(cloudfrontDistributionsAll, cloudfrontChecked)
    const auroraServices = listed(auroraClustersAll, auroraChecked)

    const uptimeValues = ec2Services.map((s) => s.uptime).filter((v): v is number => v !== null)
    const uptime = uptimeValues.length > 0 ? Math.round((uptimeValues.reduce((a, b) => a + b, 0) / uptimeValues.length) * 100) / 100 : null

    let monthlyCost: number | null = null
    try {
      const cost = await awsCostService.fetchMonthlyCosts(organizationId)
      monthlyCost = cost.total
    } catch (err) {
      console.error('[CloudWatch] Monthly cost fetch failed:', awsErrorForLog(err))
    }

    // Ordering is an explicit preserved response contract (EC2, ALB, RDS, Lambda,
    // DynamoDB, ECS, EKS, EBS, CloudFront, Aurora) -- see
    // cloudwatch.service.concurrency.test.ts's ordering test and
    // cloudwatch-pagination.util.ts's TYPE_ORDER, which both must stay consistent with
    // this exact sequence. EBS/CloudFront/Aurora are appended after the original seven in
    // the order each was added, rather than interleaved, so existing pagination cursors
    // issued before each addition remain valid across the rollout.
    // This is now the COMPLETE evaluated fleet (Phase 2D removed the per-type evaluation
    // cap above) -- both healthSummary/systemStatus below and the pagination layer in
    // cloudwatch.routes.ts operate on this same array, never on a re-capped subset.
    // PR-5a (FD-H) + fix round 1 (decision 2, Option A): every type, EKS included, counts only when
    // isCountedOnDashboard holds: in the home scope AND not known to be in another AWS account, the
    // same rule (and the same connected account) Operational Health's verdicts use below. Any other
    // row (another region, no recorded region, or a concrete other account) gets countedOnDashboard
    // false; a row already marked false stays false.
    const inventoryById = new Map(resources.map((r) => [r.id, r]))
    const scoped = (service: CloudWatchServiceHealth): CloudWatchServiceHealth => {
      if (service.countedOnDashboard === false) return service
      const row = inventoryById.get(service.resourceDbId)
      const counted = isCountedOnDashboard(
        { resource_type: service.resourceType, region: row ? row.region : service.region, resource_arn: row?.resource_arn ?? null },
        clients.region,
        connectedAccountId
      )
      return counted ? service : { ...service, countedOnDashboard: false }
    }
    const allServices = [
      ...ec2Services,
      ...albBlock.services,
      ...rdsServices,
      ...lambdaServices,
      ...dynamoServices,
      ...ecsServices,
      ...eksServices,
      ...ebsServices,
      ...cloudfrontServices,
      ...auroraServices,
    ].map(scoped)

    // CloudWatch Scalability Phase 2D: complete-fleet aggregate health, computed here
    // (before any pagination exists) so it is unaffected by however the response is
    // later sliced into a page. Mirrors the precedent the frontend used to apply
    // client-side from a (formerly capped) services[] array -- same "only monitored
    // resources contribute a status" rule, same down > critical > degraded > healthy
    // systemStatus precedence -- moved server-side because that derivation stops being
    // correct once services[] is only a page rather than the whole fleet.
    const { healthSummary, systemStatus } = fleetHealthOf(allServices, clients.region, eligibleTotal)

    const observability = await this.buildObservabilitySnapshot({
      organizationId,
      // The connection the sweep's clients were built from (AWS connect PR B): stored
      // observations are written only while it is still the active connection.
      connection: connectionIdentityOfClients(clients),
      accountId: connectedAccountId,
      region: clients.region,
      range: resolvedRange,
      sweepAt: now,
      setting,
      resources,
      // Evaluated rows only: a failed block is already query_failed there (failedBlocks).
      services: failedBlockRowIds.size === 0 ? allServices : allServices.filter((s) => !failedBlockRowIds.has(s.resourceDbId)),
      evidence,
      failedBlocks,
      latencySeries: albLatencySeries,
    })

    return {
      accountId: account.account_id,
      nickname: account.nickname,
      region: clients.region,
      uptime,
      avgResponseTimeMs: albBlock.avgResponseTimeMs,
      requestsPerMinute: albBlock.requestsPerMinute,
      errorRate: albBlock.errorRate,
      monthlyCost,
      trendPercent: albBlock.trendPercent,
      responseTimeHistory: albBlock.responseTimeHistory,
      // PR-5a: what the account has, checked here or not (unchanged meaning).
      coverage: {
        ec2: ec2InstancesAll.length > 0,
        loadBalancer: albBlock.services.length > 0,
        rds: rdsInstancesAll.length > 0,
        lambda: lambdaFunctionsAll.length > 0,
        dynamodb: dynamoTablesAll.length > 0,
        ecs: ecsServicesInventoryAll.length > 0,
        eks: eksClustersInventoryAll.length > 0,
        ebs: ebsVolumesAll.length > 0,
        cloudfront: cloudfrontDistributionsAll.length > 0,
        aurora: auroraClustersAll.length > 0,
      },
      resourceCounts,
      healthSummary,
      systemStatus,
      services: allServices,
      capturedAt: new Date().toISOString(),
      multiRegionEffective: setting?.effective === true,
      observability,
    }
  }

  /**
   * OB2: the explicit per-resource states for GET /api/observability/resources, from this
   * sweep's rows and evidence plus stored history. Records this sweep's observations
   * first, so Last seen survives a later window with no datapoints. Never throws for
   * storage: with no stored history it reports what this sweep saw.
   */
  private async buildObservabilitySnapshot(input: {
    organizationId: string
    connection: string | null
    accountId: string | null
    region: string
    range: MonitoringRange
    sweepAt: Date
    // PR-5a: the setting the sweep was gated on (board 0 row 4's per-row flag uses its scope).
    setting?: MultiRegionDiscoverySetting
    resources: InventoryRow[]
    services: CloudWatchServiceHealth[]
    evidence: EvidenceSink
    failedBlocks: Set<string>
    // O3b: each ALB's latency series (absent: none was evaluated).
    latencySeries?: Map<string, BatchSeriesResult | null>
  }): Promise<ObservabilitySnapshot> {
    const { organizationId, connection, accountId, region, range, sweepAt, resources, services, evidence, failedBlocks } = input
    const rowsById = new Map(services.map((s) => [s.resourceDbId, s]))
    const contextFor = (resource: InventoryRow) => ({
      accountId,
      region,
      rangeLabel: range,
      sweepAt,
      blockFailed: failedBlocks.has(resource.resource_type),
    })

    // First pass without stored history: which rows are in scope, what to record, and
    // whether every in-scope query completed.
    const firstPass = resources.map((resource) => {
      const ctx = { ...contextFor(resource), stored: undefined }
      const row = observabilityRowFor(resource, rowsById.get(resource.id), evidence.get(resource.id), ctx)
      return { resource, row, ctx }
    })
    // A query that did not complete makes the collection partial even when the row's
    // state stands without it (an RDS status from discovery, a known 5xx problem).
    const collection: ObservabilitySnapshot['collection'] = firstPass.some(
      ({ resource, row, ctx }) =>
        row.unknown_reason === 'access_denied' ||
        row.unknown_reason === 'throttled' ||
        row.unknown_reason === 'query_failed' ||
        (row.unknown_reason !== 'outside_account' && row.unknown_reason !== 'outside_region' && !isNotMeasured(resource) && queryFailed(evidence.get(resource.id), ctx))
    )
      ? 'partial'
      : 'complete'

    const writes: ObservationWrite[] = []
    for (const { resource, row, ctx } of firstPass) {
      if (row.unknown_reason === 'outside_account' || row.unknown_reason === 'outside_region' || isNotMeasured(resource)) continue
      const e = evidence.get(resource.id)
      const completed = checkObserved(e, ctx)
      writes.push({
        resourceDbId: resource.id,
        lastDatapointAt: e?.kind === 'cloudwatch' ? e.newestDatapointAt : null,
        lastSuccessfulCheckAt: completed ? sweepAt : null,
      })
    }

    // Stored history is keyed by a 12-digit account and written only for the sweep's
    // known connection (fenced inside recordObservations); without either nothing is
    // read or written.
    const [recorded, coverage] = await Promise.all([
      accountId && connection
        ? recordObservations(pool, { organizationId, awsAccountId: accountId, region, connection }, writes, collection, sweepAt)
        : Promise.resolve({ stored: new Map(), lastFullSuccessAt: collection === 'complete' ? sweepAt : null, persisted: false }),
      readInventoryCapped(pool, organizationId),
    ])

    // PR-5a (board 0 row 4, FD-F): PR-1's discovery scope for the same setting (no second read).
    // While effectively OFF, an outside_region row outside that scope is "from an earlier scan".
    const discoveryScope = discoveryScopeOf(input.setting, region)
    const rows: ObservabilitySnapshotRow[] = firstPass.map(({ resource, ctx }) => {
      const evaluatedRow = observabilityRowFor(resource, rowsById.get(resource.id), evidence.get(resource.id), {
        ...ctx,
        stored: recorded.stored.get(resource.id),
      })
      // Fix round 1 (decision 3): never on a row with no recorded region (it names no earlier scan's region).
      const row = evaluatedRow.unknown_reason === 'outside_region' && isFromEarlierScan(resource, discoveryScope)
        ? { ...evaluatedRow, from_earlier_scan: true as const }
        : evaluatedRow
      // A failed type block's evidence may say "complete" (it failed after its queries
      // returned), but its rows weren't evaluated: no request total from it.
      const tableMetrics = ctx.blockFailed ? [] : requestsTableMetric(row, evidence.get(resource.id), range)
      return { row, sortName: resource.resource_name, dbId: resource.id, ...(tableMetrics.length > 0 ? { tableMetrics } : {}) }
    })
    rows.sort((a, b) => compareObservabilityKeys(a, b))
    const breakdown = breakdownOf(rows.map((r) => r.row))

    // O3b: the window every current-window query used (computeMetrics' currentStart..now);
    // never lets a chart problem fail the rest of the snapshot.
    const { lookbackSeconds, periodSeconds } = RANGE_CONFIG[range]
    const window = { range, windowStart: new Date(sweepAt.getTime() - lookbackSeconds * 1000), windowEnd: sweepAt, periodSeconds }
    let lbResponseTime: LbResponseTimeBlock
    if (failedBlocks.has('load-balancer')) {
      // The load balancer block failed, possibly after its batch returned complete
      // outcomes: its rows weren't evaluated, so the block is failed, never complete.
      lbResponseTime = failedLbResponseTime(window)
    } else {
      try {
        lbResponseTime = buildLbResponseTime({ ...window, rows, evidence, latencySeries: input.latencySeries ?? new Map(), sweepAt })
      } catch (err) {
        console.error('[Observability] load balancer response time could not be built:', err instanceof Error ? err.name : typeof err)
        lbResponseTime = failedLbResponseTime(window)
      }
    }

    return {
      region,
      connectedAccountId: accountId,
      range,
      collection,
      checkedAt: recorded.lastFullSuccessAt ? recorded.lastFullSuccessAt.toISOString() : null,
      inventoryCapped: coverage.capped,
      inventoryCappedReasons: coverage.reasons,
      typeSummary: typeSummaryOf(rows.map((r) => r.row)),
      typeBreakdown: breakdown.byType,
      fleetSummary: breakdown.fleet,
      rows,
      lbResponseTime,
    }
  }

  /**
   * CloudWatch Scalability Phase 2A: cached public entry point for the /metrics route.
   * Wraps computeMetrics() with a 45s per-(organization, resolved range, connection)
   * response cache plus in-flight promise deduplication -- no AWS API selection, batching,
   * resource cap, or health-evaluation semantics are touched; this method only decides
   * *when* to call computeMetrics() versus reuse a recent result.
   *
   * The account is read before the cache, so a changed connection is never answered from
   * it, and an organization with no eligible account gets null with nothing stored: its
   * first connect is seen at once. A failed read rejects: with no identity, no cached
   * answer can be shown to belong to the current connection.
   *
   * `forceRefresh` bypasses the completed-result cache (a stored, possibly-up-to-45s-old
   * answer) so a manual refresh always gets a genuinely fresh computeMetrics() call --
   * but it still joins an already-in-flight computation for the same key if one exists,
   * since an in-flight fetch is not stale data, it's a fresh one already underway.
   *
   * Only a *resolved* computeMetrics() result is ever cached: a rejected computation is
   * never written to metricsCache, and its in-flight entry is removed in the `catch`
   * below so the very next call (forced or not) starts a genuinely new attempt rather
   * than replaying a failure or hanging on a promise that already settled.
   */
  async getMetrics(organizationId: string, range?: string, forceRefresh = false): Promise<CloudWatchMetrics | null> {
    const resolvedRange = resolveRange(range)
    const account = await findEligibleAwsAccount(pool, organizationId)
    if (!account) return null
    const identity = awsConnectionIdentity(account)
    // Multi-region PR-5a (FD-5): the request's ONE read of the effective setting, outside any
    // transaction (none is open here), before the cache: it decides the slot hit, the in-flight
    // join and the sweep's gate (passed into computeMetrics, never read again). Never throws
    // (anything but a clean ON is OFF).
    const setting = await resolveMultiRegionDiscovery(
      pool,
      organizationId,
      { awsAccountRowId: account.id },
      { logLabel: '[CloudWatch]' }
    )
    const effective = setting.effective === true
    const cacheKey = this.metricsCacheKey(organizationId, identity, resolvedRange)
    const inFlightKey = `${cacheKey}:${identity}:${effective ? 'multi_region_on' : 'multi_region_off'}`

    if (!forceRefresh) {
      const cached = this.metricsCache.get(cacheKey)
      if (cached && cached.identity === identity && cached.effective === effective && Date.now() - cached.cachedAt < METRICS_CACHE_TTL_MS) {
        return cached.data
      }
    }

    const existingInFlight = this.metricsInFlight.get(inFlightKey)
    if (existingInFlight) {
      return existingInFlight
    }

    // Multi-region PR-3 (ruling Q5): a sweep actually run counts its AWS attempts and logs
    // one cloudwatch_sweep_calls line; a cached or joined answer makes no call and logs none.
    const meter = new CloudWatchCallMeter('cloudwatch_sweep_calls', {
      organization_id: organizationId,
      connection_id: typeof account.id === 'string' ? account.id : null,
      range: resolvedRange,
      force_refresh: forceRefresh,
      // PR-5a (FD-8): additive, the sweep line only.
      gate: sweepGateOf(setting),
    })
    const fetchPromise = metered(meter, () => this.computeMetrics(organizationId, range, setting))
      .then((result) => {
        this.metricsCache.set(cacheKey, { data: result, cachedAt: Date.now(), identity, effective })
        this.metricsInFlight.delete(inFlightKey)
        return result
      })
      .catch((err) => {
        this.metricsInFlight.delete(inFlightKey)
        throw err
      })

    this.metricsInFlight.set(inFlightKey, fetchPromise)
    return fetchPromise
  }

  /**
   * Read-only view of the last completed evaluation for this organization at the
   * default range (the one the Dashboard and /admin/monitoring share), if it is no
   * older than `maxAgeMs`. Never computes, never joins an in-flight computation, and
   * makes no AWS or database call: a caller that must not trigger an AWS sweep (the
   * Services Intelligence read) uses this instead of getMetrics(). Returns null when
   * nothing is cached or the entry is older than `maxAgeMs`; `data` is null when the
   * connection could not be used. `connection` is the identity of the caller's current
   * AWS connection (awsConnectionIdentity): an answer for any other is never returned.
   *
   * `maxAgeMs` is the caller's own tolerance and may exceed METRICS_CACHE_TTL_MS --
   * getMetrics() only overwrites an entry, it never evicts one -- so the caller must
   * report `cachedAt`/`data.capturedAt` alongside whatever it shows.
   *
   * Multi-region PR-5a (FD-5, FD-9, FD-I): `expectedEffective` is the caller's own read of the
   * effective multi-region setting. An entry gated on the other setting is never returned
   * (null, as with no entry), so no reader is served an answer from before a switch.
   */
  peekCachedMetrics(organizationId: string, maxAgeMs: number, expectedEffective: boolean, connection: string): { data: CloudWatchMetrics | null; cachedAt: number } | null {
    const cached = this.metricsCache.get(this.metricsCacheKey(organizationId, connection, DEFAULT_RANGE))
    if (!cached || cached.identity !== connection || cached.effective !== expectedEffective || Date.now() - cached.cachedAt > maxAgeMs) return null
    return { data: cached.data, cachedAt: cached.cachedAt }
  }

  /**
   * Engineering-only accessor for CAPABILITY_VALIDATION_STATUS — not part of the public
   * API surface, not called from any route today. Exists so this status is queryable from
   * code (e.g. a future internal debug endpoint or a test asserting a capability has been
   * bumped to 'live_verified' before some release gate) rather than only living in prose.
   */
  getCapabilityValidationStatus(): Record<CloudWatchServiceHealth['resourceType'], ValidationLevel> {
    return { ...CAPABILITY_VALIDATION_STATUS }
  }

  /**
   * SLO 3A: evaluates ONE specific, named resource's health telemetry over a fixed
   * 24h/7d window — deliberately NOT a second CloudWatch abstraction, just a second
   * entry point into the exact same evaluateResource() engine and capability registry
   * getMetrics() already uses for the full-account sweep. RANGE_CONFIG's existing
   * '24h'/'7d' entries are reused unchanged (see the module-level comment on
   * RANGE_CONFIG for why their periods are already CloudWatch-datapoint-safe).
   *
   * Returns null when the org has no active/enabled AWS connection at all — the caller
   * (slo.service.ts) must not interpret that as "0% availability" or any other
   * fabricated value. An org that has a connection whose role couldn't be used, for any
   * reason, gets `connectionNotUsed` (check_failed), never null (PR-P2b).
   */
  async evaluateResourceForSlo(
    organizationId: string,
    resourceType: SloResourceType,
    resourceId: string,
    window: SloWindow
  ): Promise<SloResourceObservation | null> {
    let clients
    try {
      // PR-5b (D14): this SLO check's own clients, whose CloudWatch makes one attempt per request.
      clients = await AWSClientFactory.createClients(organizationId, MONITORING_CLIENT_OPTIONS)
    } catch (err) {
      // null evaluates as aws_not_connected, which only an org with no account is.
      if (isPlatformAwsCredentialsUnavailable(err)) throw err
      console.error('[CloudWatch] SLO: failed to create AWS clients:', awsErrorForLog(err))
      if (classifyAwsFailure(err).class === 'never_connected') return null
      return { resourceExists: true, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null, connectionNotUsed: true }
    }
    if (!clients.enabled) return null

    const { rows } = await pool.query(SLO_RESOURCE_LOOKUP_STATEMENT, [organizationId, resourceId, resourceType])
    if (rows.length === 0) {
      return { resourceExists: false, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null }
    }
    // PR-5b (FD-B, H-2): more than one match is never resolved by picking one: no CloudWatch read, in
    // both multi-region states (the lookup above never reads the setting, so ON and OFF can't change
    // which resource an SLO targets).
    if (rows.length > 1) {
      return { resourceExists: true, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null, ambiguousRegions: ambiguousRegionsOf(rows, clients.region) }
    }
    const resource: InventoryRow = rows[0]
    // PR-5b review L-8 (founder, Dec 11): a resource with no recorded region is not checked, ON and OFF: no
    // CloudWatch or resource request and no client chosen for it (never the home region's client), as the sweep
    // never reads such a row (PR-5a fix round 1, decision 3). The setting is not read for it. RC-L1 (founder, Dec
    // 11: keep this order): createClients above still ran first, with its one STS AssumeRole, exactly as for every
    // SLO check (it decides "AWS not connected" and names the home region); that request is not resource-specific.
    if (typeof resource.region !== 'string' || resource.region === '') {
      return { resourceExists: true, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null, notCheckedRegionNotRecorded: true }
    }
    // PR-5b (FD-3): while multi-region is effectively OFF, a resource recorded in another region is not
    // checked (no read). The setting is read only here, for such a resource; anything but a clean ON is
    // OFF (sweepGateOf). ON reads it in its own region, as before (FD-C).
    if (resource.region !== clients.region) {
      const setting = await resolveMultiRegionDiscovery(pool, organizationId, 'workspace_default', { logLabel: '[CloudWatch] SLO' })
      if (sweepGateOf(setting) === 'home_only') {
        return { resourceExists: true, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null, notCheckedOutsideRegion: true, region: resource.region, homeRegion: clients.region }
      }
    }

    const { lookbackSeconds, periodSeconds } = RANGE_CONFIG[window]
    const now = new Date()
    const currentStart = new Date(now.getTime() - lookbackSeconds * 1000)
    const previousStart = new Date(currentStart.getTime() - lookbackSeconds * 1000)

    const capability = resourceTypeRegistry[resourceType]
    const result = await this.evaluateResource(
      // RR-M1: the resource's own region's CloudWatch (the default region's for a home resource).
      regionalClients(clients).cloudWatch(resource.region),
      capability as ResourceCapability<unknown>,
      resource,
      currentStart,
      previousStart,
      now,
      periodSeconds,
      lookbackSeconds
    )

    if (!result) {
      return { resourceExists: true, monitored: false, uptime: null, avgLatencyMs: null, errorRatePercent: null }
    }

    return {
      resourceExists: true,
      monitored: result.service.monitored,
      uptime: result.service.uptime,
      avgLatencyMs: result.service.responseTimeMs,
      errorRatePercent: result.service.errorRate,
      region: resource.region ?? null,
      homeRegion: clients.region,
      queryOutcomes: result.outcomes,
    }
  }

  async hasConnectedAccount(organizationId: string): Promise<boolean> {
    // A read that fails is not "not connected": it propagates (PR-P2b B5).
    return hasEligibleAwsAccount(pool, organizationId)
  }
}

/**
 * The process-wide instance behind GET /api/cloudwatch/metrics. Its cache is the one
 * the Dashboard's Resource checks fill, so anything that reports those same results
 * without re-evaluating (see peekCachedMetrics()) must read this instance. The SLO and
 * System Intelligence services keep their own instances.
 */
export const cloudWatchService = new CloudWatchService()
