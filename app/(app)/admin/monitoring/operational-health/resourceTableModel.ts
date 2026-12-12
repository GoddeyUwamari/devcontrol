/**
 * The Resource checks table (O2), from the resources response as the backend
 * sent it (GET /api/observability/resources?table=1). Pure: no requests, no
 * React. The order, search, filters, counts and paging are the server's; this
 * only words each row and picks the table's state. A status is never inferred:
 * every label and reason restates check_status, unknown_reason, status_detail
 * or telemetry, and a key metric is shown only when the row carries it.
 *
 * Founder decisions (o2-step1.md, Oct 29):
 *   D1  order: failing, needs attention, no telemetry, unknown, passing, not
 *       enough traffic / no activity, stopped, outside region / account, not
 *       measured (server-side, before paging).
 *   D3  "Needs attention" filter = failing + needs attention.
 *   D5  only API fields in Key metric, with their statistic/window labels.
 *   D7  no Core service badge. D8 no row link.
 */
import type { ObservabilityEks, ObservabilityMetric, ObservabilityOwnRegionResult, ObservabilityRow, ResourcesData, ResourcesOk, Source, TableBlock, TableQuery } from './observabilityTypes'
import { formatCheckTime, relativeTime, type Tone } from './operationalHealthModel'
import { DISCOVERY_COPY, ECS_ROW, EKS_ROW, KEY_METRICS, LB_FIVE_XX, NO_HEALTH_METRIC_TYPES, ROW_REASON, ROW_STATUS, TABLE_COPY, TYPE_LABEL, TYPE_NAME, TYPE_ORDER } from './operationalHealthCopy'
import type { ExplorerEvidence } from './discoveryEvidence'
import { ecsCouldntCheckText, ecsLaunchTypeText, ecsViewFromObservabilityRow, type EcsView } from '@/lib/ecs-service-state'

export const FIRST_PAGE: TableQuery = { q: '', filter: 'all', page: 1 }

// ---------------------------------------------------------------- one row

export interface StatusView {
  label: string
  reason: string | null
  tone: Tone
}

/**
 * Label, reason line and tone for a row. `range`, `region` and `multiRegionEffective` are the response's own
 * (multi_region_effective; undefined from an older server reads as ON, the wording that claims less).
 */
export function statusView(row: ObservabilityRow, range: string, region: string, multiRegionEffective?: boolean): StatusView {
  const base = baseStatusView(row, range, region, multiRegionEffective)
  const ecs = row.resource_type === 'ecs' ? ecsViewFromObservabilityRow(row.ecs) : undefined
  if (ecs) return ecsStatusView(row, ecs, base)
  const other = otherRegionResult(row)
  if (other) return otherRegionStatusView(other, range, region)
  const eks = eksOf(row)
  return eks ? eksStatusView(row, eks, base) : base
}

/**
 * An EKS cluster outside the home region that the sweep described (fix round 5 G1, board 0 rows 6-7): the row with
 * its own region's result (own_region_result) in place of its "outside region" fields, so it is worded, measured and
 * last seen exactly as a home-region cluster with that result. Null for any other row. The server's order, filters
 * and totals still read the row's own fields: it stays in the outside-region group, out of "Needs attention" and
 * out of every count.
 */
export function otherRegionResult(row: ObservabilityRow): (ObservabilityRow & { own_region_result: ObservabilityOwnRegionResult }) | null {
  const own = row.own_region_result
  if (row.resource_type !== 'eks' || row.check_status !== 'unknown' || row.unknown_reason !== 'outside_region') return null
  if (!own || typeof own !== 'object' || typeof own.region !== 'string' || !own.region || !Array.isArray(own.metrics)) return null
  return {
    ...row,
    check_status: own.check_status,
    unknown_reason: own.unknown_reason,
    telemetry: own.telemetry,
    activity: own.activity,
    status_detail: own.status_detail,
    last_seen: own.last_seen,
    last_seen_source: own.last_seen_source,
    metrics: own.metrics,
    own_region_result: own,
  }
}

/**
 * Board 0 rows 6-7: the cluster's real result, then where it is and that it isn't counted. "checked" only when the
 * check answered; a cluster that couldn't be checked keeps its couldn't-check reason, says only where it is, and is
 * neutral (it is in no count).
 */
function otherRegionStatusView(row: ObservabilityRow & { own_region_result: ObservabilityOwnRegionResult }, range: string, home: string): StatusView {
  const base = baseStatusView(row, range, home)
  const eks = eksOf(row)
  const own = eks ? eksStatusView(row, eks, base) : base
  const checked = row.check_status !== 'unknown'
  const where = checked ? EKS_ROW.otherRegion.checked(row.own_region_result.region, home) : EKS_ROW.otherRegion.notChecked(row.own_region_result.region, home)
  return { label: own.label, reason: [own.reason, where].filter(Boolean).join(' · '), tone: checked ? own.tone : 'neutral' }
}

/** The row's eks block, for an EKS row that has one. */
const eksOf = (row: ObservabilityRow): ObservabilityEks | undefined =>
  row.resource_type === 'eks' && row.eks && typeof row.eks === 'object' ? row.eks : undefined

/** AWS returned no health data for a cluster that is judged on it (R7): Unknown, "—" with a note, never 0. */
const isEksHealthMissing = (eks: ObservabilityEks) => eks.health === 'couldnt_check' && eks.couldnt_check_reason === 'health_missing'

/** The lifecycle that words the row before any health result (board 0 row 1); null when the health result does. */
function eksLifecycleState(eks: ObservabilityEks): 'creating' | 'deleting' | 'not_found' | null {
  if (eks.lifecycle === 'deleting') return 'deleting'
  if (eks.lifecycle === 'not_found' || eks.health === 'not_found') return 'not_found'
  // Creating with no health data yet (R2); creating WITH health data is judged on it.
  if (eks.lifecycle === 'creating' && eks.health === 'neutral') return 'creating'
  return null
}

const unique = (codes: string[]) => [...new Set(codes)]

/**
 * An EKS row's wording from its eks block (EKS_ROW, board 0 rows 1-5). Lifecycle first: a cluster being deleted,
 * deleted, or being created with no health data reads by its lifecycle whatever its health or check_status says
 * (never "Couldn't check" or "Failing"). Then the health result, only where check_status agrees with it; any other
 * pair reads as check_status alone (never a guess). The label of a judged row and its tone stay check_status's.
 */
function eksStatusView(row: ObservabilityRow, eks: ObservabilityEks, base: StatusView): StatusView {
  const lifecycle = eksLifecycleState(eks)
  if (lifecycle) return { label: EKS_ROW.label[lifecycle], reason: EKS_ROW.reason[lifecycle], tone: 'neutral' }

  const s = row.check_status
  const creating = (v: StatusView): StatusView =>
    eks.lifecycle === 'creating' ? { ...v, reason: [v.reason, EKS_ROW.reason.beingCreated].filter(Boolean).join(' · ') } : v
  if (eks.health === 'passing' && s === 'passing') return creating(base)
  if (eks.health === 'needs_attention') {
    const named = unique(eks.issues.filter((i) => i.severity === 'failing' && i.code !== 'unrecognized').map((i) => i.code))
    if (s === 'failing' && named.length > 0) return creating({ ...base, reason: EKS_ROW.reason.issue(named) })
    if (s === 'needs_attention' && eks.issues.length > 0 && eks.issues.every((i) => i.code === 'Other')) return creating({ ...base, reason: EKS_ROW.reason.other })
    return creating(base)
  }
  // The answer had no health data: an Unknown result, worded neutrally (a query that failed, was denied or
  // throttled keeps its own reason; its couldnt_check_reason is never health_missing).
  if (isEksHealthMissing(eks) && s === 'unknown' && row.unknown_reason === 'not_supported') {
    return { label: ROW_STATUS.unknown, reason: EKS_ROW.reason.healthMissing, tone: 'neutral' }
  }
  return base
}

/**
 * An ECS row's wording from its state (ECS_ROW). Only where the state and check_status agree; the
 * label (except the neutral states') and the tone stay check_status's. Any other pair reads as
 * check_status alone: never a guess.
 */
function ecsStatusView(row: ObservabilityRow, ecs: EcsView, base: StatusView): StatusView {
  const s = row.check_status
  switch (ecs.state) {
    case 'scaled_to_zero': {
      if (s !== 'stopped') return base
      const running = find(row, 'Running')
      return { label: ECS_ROW.label.scaled_to_zero, reason: running && running.value > 0 ? ECS_ROW.reason.scaled_to_zero_stopping : ECS_ROW.reason.scaled_to_zero, tone: base.tone }
    }
    case 'deleting':
    case 'inactive':
      return s === 'stopped' ? { label: ECS_ROW.label[ecs.state], reason: ECS_ROW.reason[ecs.state], tone: base.tone } : base
    case 'deploying':
      return s === 'needs_attention' ? { ...base, reason: ECS_ROW.reason.deploying } : base
    case 'degraded':
      return s === 'needs_attention' || s === 'failing' ? { ...base, reason: ECS_ROW.reason[ecs.stateReason as 'tasks_below_desired' | 'no_tasks_running' | 'deployment_tasks_failing'] } : base
    case 'deployment_failed':
      return s === 'failing' ? { ...base, reason: ECS_ROW.reason.deployment_failed } : base
    case 'couldnt_check':
      // A query that failed, was denied or throttled keeps its own, more specific reason.
      return s === 'unknown' && row.unknown_reason === 'not_supported' ? { ...base, reason: ecsCouldntCheckText(ecs) } : base
    default:
      return base
  }
}

/**
 * The label and reason of a row the regional gate left unchecked (outside_region): ONE rule, read by this table and
 * (multi-region PR-5b, lock record N-2) by the Monitoring page's Resource Checks table, from the row's own region and
 * from_earlier_scan, the home region and multi_region_effective; never inferred from a status.
 */
export function notCheckedView(
  row: { region?: string | null; from_earlier_scan?: true | boolean },
  region: string,
  multiRegionEffective?: boolean,
): { label: string; reason: string } {
  // PR-5a fix round 1 (decision 3): no recorded region (null or ''), in either state, whatever else the row
  // carries: "Not checked · Region not recorded". It is never read, so it never says "yet", never names a
  // region and never claims an earlier scan. Regionless types (CloudFront 'global', S3) are never outside_region.
  if (row.region === null || row.region === undefined || row.region === '') {
    return { label: ROW_STATUS.not_checked, reason: ROW_REASON.regionNotRecorded }
  }
  // Multi-region PR-5a (board 0 rows 3-4, FD-F): never read in its region. "Not checked" (and "from an earlier
  // scan" when PR-1's scope says so) while effectively OFF; "Not checked yet" while ON.
  const off = row.from_earlier_scan === true || multiRegionEffective === false
  const where = ROW_REASON.outsideRegion(row.region, region)
  return {
    label: off ? ROW_STATUS.not_checked : ROW_STATUS.not_checked_yet,
    reason: row.from_earlier_scan === true ? `${where}${ROW_REASON.fromEarlierScan}` : where,
  }
}

/** PR-5b: the not-checked label as one line, as the Monitoring table shows it: "Not checked · In eu-west-1, outside us-east-1". */
export function notCheckedText(row: { region?: string | null; from_earlier_scan?: true | boolean }, region: string, multiRegionEffective?: boolean): string {
  const view = notCheckedView(row, region, multiRegionEffective)
  return `${view.label} · ${view.reason}`
}

function baseStatusView(row: ObservabilityRow, range: string, region: string, multiRegionEffective?: boolean): StatusView {
  const detail = row.status_detail
  switch (row.check_status) {
    case 'failing':
      return { label: ROW_STATUS.failing, reason: detail ? ROW_REASON.status(detail) : null, tone: 'danger' }
    case 'needs_attention':
      return { label: ROW_STATUS.needs_attention, reason: detail ? ROW_REASON.status(detail) : null, tone: 'warning' }
    case 'passing':
      return { label: ROW_STATUS.passing, reason: null, tone: 'success' }
    case 'stopped':
      return { label: ROW_STATUS.stopped, reason: detail ? `${ROW_REASON.stopped} · ${ROW_REASON.status(detail)}` : ROW_REASON.stopped, tone: 'neutral' }
    case 'not_measured':
      return {
        label: NO_HEALTH_METRIC_TYPES.has(row.resource_type) ? ROW_STATUS.no_health_metric : ROW_STATUS.not_measured,
        reason: ROW_REASON.notMeasured,
        tone: 'neutral',
      }
    case 'unknown':
      switch (row.unknown_reason) {
        case 'no_telemetry':
          return {
            label: ROW_STATUS.no_telemetry,
            // RDS (R3): one required metric empty while the others reported.
            reason: row.telemetry === 'reporting' ? ROW_REASON.requiredMetricEmpty(range) : ROW_REASON.noTelemetry(range),
            tone: 'warning',
          }
        case 'access_denied':
        case 'throttled':
        case 'query_failed':
          return { label: ROW_STATUS.unknown, reason: ROW_REASON[row.unknown_reason], tone: 'warning' }
        case 'not_supported':
          return { label: ROW_STATUS.unknown, reason: detail ? ROW_REASON.notSupportedIn(detail) : ROW_REASON.notSupported, tone: 'warning' }
        case 'not_enough_traffic':
          return { label: ROW_STATUS.not_enough_traffic, reason: ROW_REASON.notEnoughTraffic(range), tone: 'neutral' }
        case 'no_activity':
          return {
            label: ROW_STATUS.no_activity,
            reason:
              row.resource_type === 'lambda'
                ? ROW_REASON.noInvocations(range)
                : row.resource_type === 'load-balancer'
                  ? ROW_REASON.noRequests(range)
                  : ROW_REASON.noActivity(range),
            tone: 'neutral',
          }
        case 'outside_region':
          return { ...notCheckedView(row, region, multiRegionEffective), tone: 'neutral' }
        case 'outside_account':
          return { label: ROW_STATUS.unknown, reason: ROW_REASON.outsideAccount, tone: 'neutral' }
      }
  }
  // A pair this page doesn't know (unreachable with today's contract): never a guess.
  return { label: ROW_STATUS.unknown, reason: ROW_REASON.unrecognised, tone: 'warning' }
}

const formatValue = (m: ObservabilityMetric) => {
  const value = m.value.toLocaleString(undefined, { maximumFractionDigits: 2 })
  if (!m.unit) return value
  return m.unit.startsWith('%') ? `${value}${m.unit}` : `${value} ${m.unit}`
}

/** "(1h average)", "(1h sum)", "(current)"; a value with no statistic over the range is "(1h)". */
export function metricWindow(m: ObservabilityMetric): string {
  if (m.window === 'current') return '(current)'
  return m.statistic ? `(${m.window} ${m.statistic.toLowerCase()})` : `(${m.window})`
}

const find = (row: ObservabilityRow, label: string, unit?: string) =>
  row.metrics.find((m) => m.label === label && (unit === undefined || m.unit === unit))

const count = (n: number) => n.toLocaleString(undefined, { maximumFractionDigits: 0 })
const requestsText = (n: number) => LB_FIVE_XX.requests(count(n), n === 1)

/**
 * A load balancer's "5xx X% of N requests" (O3b), only from the table row's own 5xx
 * rate (sent only when judged), 5xx errors and Requests (completed queries only):
 *   rate sent, 5xx <= N       "5xx 0.4% of 12,000 requests (over 1h)"
 *   rate sent, 5xx > N        "150 5xx, 5 requests routed to targets (over 1h)" (decision 4)
 *   no rate, N = 0, judged    "150 5xx, 0 requests routed to targets (over 1h)" (decision 6)
 * Null otherwise (no Requests: the O2 text, never "of — requests").
 */
export function lbFiveXxText(row: ObservabilityRow): string | null {
  const requests = find(row, 'Requests')
  const errors = find(row, '5xx errors')
  if (!requests || !errors || requests.window === 'current') return null
  const rate = find(row, '5xx rate', '%')
  if (rate) {
    return errors.value > requests.value
      ? LB_FIVE_XX.counts(count(errors.value), requestsText(requests.value), requests.window)
      : LB_FIVE_XX.rateOf(formatValue(rate), requestsText(requests.value), requests.window)
  }
  // With no request routed, only the 5xx rule can have judged the row (L1: at least 100 5xx).
  const judged = row.check_status === 'failing' || row.check_status === 'needs_attention'
  if (requests.value === 0 && errors.value > 0 && judged) return LB_FIVE_XX.counts(count(errors.value), requestsText(0), requests.window)
  return null
}

/** The type's key metrics that the row carries, joined; null when it carries none of them. */
export function keyMetricText(row: ObservabilityRow): string | null {
  const parts: string[] = []
  for (const def of KEY_METRICS[row.resource_type] ?? []) {
    if (row.resource_type === 'load-balancer' && def.label === '5xx rate') {
      const fiveXx = lbFiveXxText(row)
      if (fiveXx) {
        parts.push(fiveXx)
        continue
      }
    }
    const metric = find(row, def.label, def.unit)
    if (!metric || (def.positive && metric.value <= 0)) continue
    const also = def.also ? find(row, def.also.label, def.also.unit) : undefined
    const value = also ? `${formatValue(metric)}, ${formatValue(also)}` : formatValue(metric)
    parts.push(`${def.name} ${value} ${def.over && metric.window !== 'current' ? `(over ${metric.window})` : metricWindow(metric)}`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

export interface LastSeenView {
  iso: string
  relative: string
  local: string
  /** Last datapoint (CloudWatch) or last status check (point-in-time types), decision D6. */
  title: string
}

/** "3 min ago" over "today, 5:12 PM EDT"; null when never seen. */
export function lastSeenView(iso: string | null, source: ObservabilityRow['last_seen_source'], now: Date = new Date()): LastSeenView | null {
  if (!iso) return null
  const local = formatCheckTime(iso, now)
  if (!local) return null
  const relative = relativeTime(new Date(iso), now)
  return { iso, relative, local, title: source === 'observation' ? TABLE_COPY.lastStatusCheck : TABLE_COPY.lastDatapoint }
}

export interface RowView {
  key: string
  name: string
  /** Null when the name is the ID (no name was discovered), so it isn't shown twice. */
  id: string | null
  type: string
  status: StatusView
  metric: string | null
  /** Under the Key metric's "—", why there is no value (EKS: AWS returned no health data); null otherwise. */
  metricNote: string | null
  lastSeen: LastSeenView | null
}

/** "ECS · Fargate" for an ECS service whose launch type ECS named; the type alone otherwise. */
function typeText(row: ObservabilityRow): string {
  const type = TYPE_NAME[row.resource_type] ?? row.resource_type
  const ecs = row.resource_type === 'ecs' ? ecsViewFromObservabilityRow(row.ecs) : undefined
  const launchType = ecs ? ecsLaunchTypeText(ecs) : null
  return launchType ? `${type} · ${launchType}` : type
}

/** The note under "—" for an EKS cluster AWS returned no health data for, unless its lifecycle words the row. */
function metricNoteOf(row: ObservabilityRow, metric: string | null): string | null {
  const eks = eksOf(row)
  if (metric !== null || !eks || eksLifecycleState(eks) || !isEksHealthMissing(eks)) return null
  return EKS_ROW.noHealthData
}

export function rowView(row: ObservabilityRow, index: number, range: string, region: string, now?: Date, multiRegionEffective?: boolean): RowView {
  // An other-region EKS cluster's Key metric and Last seen are its own region's (board 0 row 6).
  const measured = otherRegionResult(row) ?? row
  const metric = keyMetricText(measured)
  return {
    key: `${row.resource_type}:${row.resource_id}:${index}`,
    name: row.name,
    id: row.name === row.resource_id ? null : row.resource_id,
    type: typeText(row),
    status: statusView(row, range, region, multiRegionEffective),
    metric,
    metricNote: metricNoteOf(measured, metric),
    lastSeen: lastSeenView(measured.last_seen, measured.last_seen_source, now),
  }
}

// ---------------------------------------------------------------- the table

export interface FilterButton {
  filter: string
  label: string
  count: number
  pressed: boolean
}

/** The "Showing a–b of N" line and the pager's position. */
export interface PagerView {
  footer: string
  page: number
  pages: number
}

export type TableBody =
  | ({ kind: 'rows'; rows: RowView[] } & PagerView)
  | { kind: 'empty_inventory'; text: string }
  | { kind: 'no_match'; text: string; clearSearch: boolean; showAll: boolean }

export type TableView =
  /**
   * filters, pager: the previous answer's (same range) while another query loads, so the
   * controls, the live footer and the focused pager button stay mounted; null on a first load.
   */
  | { state: 'loading'; filters: FilterButton[] | null; pager: PagerView | null }
  | { state: 'error' }
  | { state: 'notice'; text: string }
  | { state: 'ok'; filters: FilterButton[]; captions: string[]; body: TableBody }

const filterLabel = (filter: string) => (filter === 'attention' ? TABLE_COPY.attention : (TYPE_LABEL[filter] ?? filter))

/** All, Needs attention, then each type with matches (the pressed one even at 0). */
export function filterButtons(facets: TableBlock['facets'], pressed: string): FilterButton[] {
  const types = [...TYPE_ORDER, ...Object.keys(facets.types).filter((t) => !TYPE_ORDER.includes(t))]
  return [
    { filter: 'all', label: TABLE_COPY.all, count: facets.all, pressed: pressed === 'all' },
    { filter: 'attention', label: TABLE_COPY.attention, count: facets.attention, pressed: pressed === 'attention' },
    ...types
      .filter((t) => (facets.types[t] ?? 0) > 0 || t === pressed)
      .map((t) => ({ filter: t, label: filterLabel(t), count: facets.types[t] ?? 0, pressed: t === pressed })),
  ]
}

const resources = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'resource' : 'resources'}`

/** The footer and pager for a table answer; null when it has no rows to page. */
export function pagerOf(table: TableBlock): PagerView | null {
  if (table.total === 0 || table.rows.length === 0) return null
  const first = (table.query.page - 1) * table.query.page_size + 1
  const last = first + table.rows.length - 1
  const shown = first === last ? `${first.toLocaleString()}` : `${first.toLocaleString()}–${last.toLocaleString()}`
  return { footer: `Showing ${shown} of ${resources(table.total)} · most urgent first`, page: table.query.page, pages: table.pages }
}

/**
 * The table's state for the resources answer and the table query it answered.
 * Anything but an ok answer carrying a table block for that query is an error,
 * never an empty table. `previous` is the latest answer for the same range
 * (another table query): while the new one loads, its filter buttons, footer
 * and pager stay.
 */
export function tableView(
  source: Source<ResourcesData>, requested: TableQuery, now: Date | undefined, previous: Source<ResourcesData> | undefined,
  /** The home region's Resource Explorer evidence (discoveryEvidence.ts); null when the plan doesn't list its types. */
  explorer: ExplorerEvidence | null,
): TableView {
  if (source.state === 'loading') {
    const prev = previous?.state === 'ok' && previous.data.status === 'ok' ? previous.data.table : undefined
    return { state: 'loading', filters: prev ? filterButtons(prev.facets, requested.filter) : null, pager: prev ? pagerOf(prev) : null }
  }
  if (source.state === 'error') return { state: 'error' }
  const data = source.data
  if (data.status === 'not_connected') return { state: 'notice', text: TABLE_COPY.notConnected }
  if (data.status === 'multiple_accounts') return { state: 'notice', text: TABLE_COPY.multipleAccounts }
  if (data.status !== 'ok') return { state: 'error' }
  const ok: ResourcesOk = data
  const table = ok.table
  if (!table || table.query.q !== requested.q || table.query.filter !== requested.filter) return { state: 'error' }

  const captions: string[] = []
  if (ok.collection === 'partial') captions.push(TABLE_COPY.partial)
  const filters = filterButtons(table.facets, table.query.filter)

  // "No resources found in {region}" only when every listing, Resource Explorer's included, is proven complete.
  const explorerUnproven = explorer?.state === 'incomplete'
  if (table.facets.all === 0 && !table.query.q) {
    if (ok.inventory_capped === false && explorer?.state === 'loading') return { state: 'loading', filters, pager: null }
    // An empty, incomplete inventory says "discovery didn't finish" once, in the body.
    const text = ok.inventory_capped !== false ? TABLE_COPY.emptyIncomplete : explorerUnproven ? DISCOVERY_COPY.tableEmpty(ok.region) : TABLE_COPY.emptyIn(ok.region)
    return { state: 'ok', filters, captions, body: { kind: 'empty_inventory', text } }
  }
  if (ok.inventory_capped !== false) captions.unshift(TABLE_COPY.incomplete)
  else if (explorerUnproven) captions.unshift(DISCOVERY_COPY.tableIncomplete(ok.region))
  if (table.total === 0) {
    const q = table.query.q
    const filtered = table.query.filter !== 'all'
    const parts = [q ? `“${q}”` : null, filtered ? `the “${filterLabel(table.query.filter)}” filter` : null].filter(Boolean).join(' and ')
    return { state: 'ok', filters, captions, body: { kind: 'no_match', text: `No resources match ${parts}.`, clearSearch: !!q, showAll: filtered } }
  }

  const pager = pagerOf(table)
  if (!pager) return { state: 'error' }
  return {
    state: 'ok',
    filters,
    captions,
    body: { kind: 'rows', rows: table.rows.map((r, i) => rowView(r, i, ok.range, ok.region, now, ok.multi_region_effective)), ...pager },
  }
}
