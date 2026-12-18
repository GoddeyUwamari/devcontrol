import type { TierRequiredReason } from '@/lib/plan/tier-required'
/**
 * The responses the Operational Health page reads, as the backend sends them:
 * GET /api/observability/resources (OB2, OB2.1, OB3) and GET
 * /api/observability/alarms (OB1). Nothing here is computed on the client.
 */

export type MonitoringRange = '5m' | '15m' | '1h' | '3h' | '24h' | '7d'

/** The explicit split of every resource row (OB2.1, observability-states.ts ObservabilityBreakdown). */
export interface Breakdown {
  count: number
  measured: number
  passing: number
  needs_attention: number
  failing: number
  check_unknown: number
  /** The check_unknown rows whose query failed, was denied or throttled. */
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
}

/**
 * type_breakdown.eks only (EKS health truth fix round 5, G2), from the whole list: `stopped` split into clusters
 * being created with no health data, being deleted and deleted; and the clusters in other regions that carry their
 * own result (each also in outside_scope). Absent from every other type and from fleet_summary.
 */
export interface EksBreakdownSplit {
  creating_no_health_data?: number
  being_deleted?: number
  deleted?: number
  outside_region_checked?: number
}

/**
 * Multi-region PR-5a (FD-E, RC-1), every type in type_breakdown, present only when > 0: the outside_scope rows that
 * are outside the REGION. outside_scope also counts rows in another AWS account, which this does not.
 */
export interface OutsideRegionCount {
  outside_region?: number
}

/** One type's breakdown in type_breakdown. */
export type TypeBreakdown = Breakdown & EksBreakdownSplit & OutsideRegionCount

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

/** One labelled metric value (observability-states.ts ObservabilityMetric). */
export interface ObservabilityMetric {
  label: string
  value: number
  unit?: string
  statistic: 'Average' | 'Sum' | 'Maximum' | 'Minimum' | null
  /** The range (e.g. "1h") for a value over the window; "current" for a point-in-time value. */
  window: string
}

/** One resource's row (observability-states.ts ObservabilityRow). */
export interface ObservabilityRow {
  resource_id: string
  resource_type: string
  name: string
  region: string | null
  check_status: CheckStatus
  unknown_reason: UnknownReason | null
  telemetry: 'reporting' | 'no_telemetry' | 'unknown'
  activity: 'active' | 'no_activity' | null
  status_detail: string | null
  last_seen: string | null
  last_seen_source: 'datapoint' | 'observation' | null
  metrics: ObservabilityMetric[]
  /** ECS rows only (ECS UI follow-up, D5b): codes for the service's state and launch type; read through lib/ecs-service-state.ts. */
  ecs?: { state: string; state_reason: string; launch_type: string; capacity_kinds: string[] }
  /**
   * EKS rows (EKS health truth FD-1): codes for the cluster's lifecycle and control-plane health. Home-region rows,
   * and (fix round 5, G1) other-region rows that carry own_region_result.
   */
  eks?: ObservabilityEks
  /** EKS rows only (R6): false for a cluster outside the home region. */
  counted_on_dashboard?: boolean
  /**
   * EKS rows outside the home region that the sweep described (fix round 5, G1): the cluster's real result, the
   * fields a home row carries at top level. The row's own fields stay "outside region" (order, filters and totals).
   */
  own_region_result?: ObservabilityOwnRegionResult
  /**
   * Multi-region PR-5a (FD-F, board 0 row 4): true only on an outside_region row while multi-region is effectively
   * OFF and the row is outside PR-1's discovery scope, so it is listed from an earlier scan. Absent otherwise.
   */
  from_earlier_scan?: true
}

/** observability-states.ts ObservabilityOwnRegionResult. */
export interface ObservabilityOwnRegionResult {
  region: string
  check_status: CheckStatus
  unknown_reason: UnknownReason | null
  telemetry: ObservabilityRow['telemetry']
  activity: ObservabilityRow['activity']
  status_detail: string | null
  last_seen: string | null
  last_seen_source: 'datapoint' | 'observation' | null
  metrics: ObservabilityMetric[]
}

/** observability-states.ts ObservabilityEks: codes only, no AWS text. */
export interface ObservabilityEks {
  lifecycle: 'creating' | 'active' | 'updating' | 'deleting' | 'failed' | 'pending' | 'not_found' | null
  health: 'passing' | 'needs_attention' | 'couldnt_check' | 'not_found' | 'neutral'
  severity: 'failing' | 'needs_attention' | null
  couldnt_check_reason: string | null
  /** AWS's issue codes (distinct), or 'unrecognized'; the issue COUNT is the "Health issues" metric (R7). */
  issues: Array<{ code: string; severity: 'failing' | null }>
  version: string | null
}

/** The Resource checks table's request (O2): sent as table=1&q=&filter=&page=. */
export interface TableQuery {
  q: string
  /** all · attention (failing + needs attention) · a resource type */
  filter: string
  page: number
}

/** The table block, sent only with table=1 (observability-table.ts). */
export interface TableBlock {
  /** The request as the server applied it; page is clamped to the last page. */
  query: TableQuery & { page_size: number; order: 'status' }
  rows: ObservabilityRow[]
  /** Rows matching q and filter. */
  total: number
  pages: number
  /** Over the rows matching q, before the filter. */
  facets: { all: number; attention: number; types: Record<string, number> }
}

/** One period's Average response time, as CloudWatch returned it (observability-lb-response-time.ts). */
export interface LbResponseTimePoint {
  t: string
  ms: number
}

/** The response-time chart's block, sent only with lb_response_time=1 (O3b). */
export interface LbResponseTime {
  range: string
  window_start: string
  window_end: string
  period_seconds: number
  statistic: 'Average'
  unit: 'ms'
  eligible_count: number | null
  selection_complete: boolean
  collection: 'complete' | 'partial'
  checked_at: string | null
  state: 'none' | 'ok' | 'no_data' | 'failed'
  charted: { resource_id: string; name: string; value_ms: number; points: LbResponseTimePoint[] } | null
}

export interface ResourcesOk {
  status: 'ok'
  region: string
  account_count: number
  multiple_accounts: false
  range: MonitoringRange
  collection: 'complete' | 'partial'
  checked_at: string | null
  captured_at: string
  inventory_capped: boolean | null
  inventory_capped_reasons: string[]
  type_breakdown: Record<string, TypeBreakdown>
  fleet_summary: Breakdown
  /** Multi-region PR-5a (FD-6/FD-D): whether multi-region is effectively ON for the sweep these rows come from. */
  multi_region_effective: boolean
  table?: TableBlock
  lb_response_time?: LbResponseTime
}

export interface ResourcesNotOk {
  status: 'not_connected' | 'multiple_accounts' | 'failed'
  reason?: 'query_failed' | 'connection_failed'
  region: null
  account_count: number | null
  /** Multi-region PR-5a: sent on every answer; optional here so an older server's answer still reads. */
  multi_region_effective?: boolean
}

export type ResourcesData = ResourcesOk | ResourcesNotOk

export type AlarmsErrorReason = 'access_denied' | 'throttled' | 'failed' | 'not_connected' | 'multiple_accounts'

/** The resource an alarm watches (cloudwatch-alarms.service.ts AlarmResource). */
export interface AlarmResource {
  type: string
  id: string
}

/** One alarm in ALARM (cloudwatch-alarms.service.ts InAlarmItem). No severity: CloudWatch has none (B4). */
export interface InAlarmItem {
  name: string
  type: 'metric' | 'composite'
  /** Null for composite and metric-math alarms. */
  namespace: string | null
  metric: string | null
  /** Null for composite alarms. */
  comparison: string | null
  /** Null for composite alarms and for alarms with no numeric threshold (anomaly bands). */
  threshold: number | null
  /** When the alarm last changed state (StateTransitionedTimestamp); null when AWS gives none. */
  state_since: string | null
  /** Only when one well-known dimension names it. */
  resource: AlarmResource | null
}

export type AlarmsData =
  | {
      status: 'ok'
      reason: null
      checked_at: string
      region: string
      /** In no particular order (API page order); the page sorts it. */
      in_alarm: InAlarmItem[]
      in_alarm_complete: boolean
      configured_count: number
      configured_count_complete: boolean
      truncated: boolean
    }
  | {
      status: 'error'
      reason: AlarmsErrorReason
      checked_at: string
      region: string | null
      in_alarm: null
      in_alarm_complete: null
      configured_count: null
      configured_count_complete: null
      truncated: null
    }

/**
 * One request's state on the page. `error`: the request itself failed
 * (`unavailable`: HTTP 503, DevControl couldn't reach AWS; `failed`: anything else).
 */
export type Source<T> = { state: 'loading' } | { state: 'ok'; data: T } | { state: 'error'; kind: 'unavailable' | 'failed' }

/** The SLO row's state (O1 decision D13). */
export type SloState =
  | { state: 'loading' }
  /** D11 (A6): holdReason when a billing hold is why the Enterprise feature was refused. */
  | { state: 'plan_required'; holdReason?: TierRequiredReason }
  | { state: 'plan_error' }
  | { state: 'none' }
  | { state: 'ok'; count: number; breached: number; unevaluated: number; notChecked?: number; outsideChecked?: OutsideHomeSloChecks; outsideNotChecked?: OutsideHomeSloChecks }
  | { state: 'error' }

/** Multi-region PR-5a (FD-C): SLO checks this load that read a resource outside the home region. */
export interface OutsideHomeSloChecks {
  count: number
  home: string
}

export interface PlanInfo {
  status: 'loading' | 'known' | 'error'
  tier: 'free' | 'starter' | 'pro' | 'enterprise'
  /** D11 (A6): owner/admin (canManageBillingRole): "Go to billing" on a held row; anyone else is asked. */
  canManageBilling?: boolean
}
