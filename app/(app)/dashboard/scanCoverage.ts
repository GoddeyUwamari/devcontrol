/**
 * "What this scan covers" (PR A, design §8; match-mock): one row per area, in
 * the mock's order (Costs, Resources, Security, Alerts, Live health), each
 * from data the page already loads, in its existing wording, with a status
 * chip mapped from the row's existing state (Checked / Partly checked / Not
 * checked, or no chip when the state is unknown). Costs and Resources are left
 * out with no data; Alerts while System Intelligence loads (it keeps its
 * unavailable and not-yet-available states); Security always shows.
 *
 * - Costs: the spend tile's face caption (dashboardSpendCard's caption), the same
 *   wording for the same fact (basis, range, updating state). Chip: billed spend
 *   is Checked, a partial section or an inventory estimate Partly checked, no
 *   usable figure Not checked. Amounts refused for their currency (FD-7): Not
 *   checked, with the approved text alone.
 * - Resources: the partly-checked sentence (regionPartial.ts) with a "See
 *   regions" link to the region coverage; when nothing was partly checked, the
 *   Services page's organising line.
 *   Chip: Partly checked with that sentence, a running scan or regions not
 *   checked; Not checked when no scan finished, the region list is unread or the
 *   scan failed; otherwise Checked.
 * - Security: "Account and resource checks · <last scan time>", then the security component's own
 *   reason, and "Compliance scan pending" under the shared rule
 *   (complianceScanPending). Chip: Partly checked when pending or the component's
 *   evidence is partial; Checked with a ready score; Not checked otherwise; no
 *   chip while loading or when the response is missing ("Unavailable").
 * - Anomalies (launch fixes item 3): between Costs and Resources, built by
 *   anomalyCoverage.ts from the existing /api/cost-anomalies list; absent when
 *   that says nothing (detector off, plan unknown, loading).
 * - Alerts: the alert coverage component (describePostureComponent). With a
 *   score (launch fixes item 2): what it measures and what it doesn't, from the
 *   component's `measured` numbers ("EC2 alarms only: 1 of 1 in-scope resource
 *   covered. Monitoring coverage, … aren't measured yet."), never the bare
 *   "100/100 · Partial"; a backend without `measured`, its reason. Without a
 *   score: "Not yet available" / "Could not be retrieved", or "Unavailable"
 *   when the System Intelligence response is missing. Chip from the same state.
 * - Live health (launch fix 8; was labelled "Not checked"): what DevControl does
 *   not check (static, the mock's text), its chip Not checked.
 * - Billing scope (billing-scope truth fix): only when the spend section's Cost Explorer
 *   scope is a consolidated bill (consolidatedBillOf), the Costs line starts "Whole bill,
 *   <N> AWS accounts · " and the Resources and Security rows' first line ends
 *   " · this account only". A single account or an unknown scope changes nothing.
 */
import type { ServicesCoverage } from '@/lib/services/aws-services.service'
import type { SystemIntelligenceResult } from '@/lib/services/system-intelligence.service'
import type { CostSummary } from '@/lib/types'
import { describePostureComponent } from '@/components/dashboard/posture-evidence'
import { complianceScanPending, SECURITY_STATUS_BADGE } from './securityHealthKpi'
import { REGION_COVERAGE_HREF, regionPartialSentence, resourcesCoverageLines } from './regionPartial'
import { multiRegionOf, organisingLine, REDESIGN_COPY } from '../services/redesignModel'
import { billingScopePendingFor, consolidatedBillOf, COST_CURRENCY_NOT_SHOWN_TEXT, spendCurrencyNotUsd, THIS_ACCOUNT_ONLY } from '../costs/cost-display'

export type ScanCoverageStatus = 'checked' | 'partial' | 'not_checked' | 'not_on_plan'

export const SCAN_COVERAGE_STATUS_LABEL: Record<ScanCoverageStatus, string> = {
  checked: 'Checked',
  partial: 'Partly checked',
  not_checked: 'Not checked',
  not_on_plan: 'Not on your plan',
}

export const SECURITY_COVERAGE_LINE = 'Account and resource checks'
/** The not-checked row's label (launch fix 8): what the row is about; its chip still says "Not checked". */
export const LIVE_HEALTH_LABEL = 'Live health'
export const NOT_CHECKED_LINE = 'Latency, error rates, application health, resources not reporting telemetry'
export const SEE_REGIONS = 'See regions'

export interface ScanCoverageRow {
  key: 'costs' | 'anomalies' | 'resources' | 'security' | 'alerts' | 'not-checked'
  label: string
  /** null: the state is not known (loading, or the response is missing): no chip. */
  status: ScanCoverageStatus | null
  lines: string[]
  link?: { href: string; label: string }
}

type Components = SystemIntelligenceResult['components'] | undefined

export function scanCoverageRows(i: {
  coverage: ServicesCoverage | undefined
  securityReason: string | null | undefined
  resourceScanCompleted: boolean | undefined
  resourceComplianceError: boolean
  costSource: string | null | undefined
  /** The spend section the caption is read from (its provenance and state give the Costs chip). */
  costSpend?: CostSummary['spend'] | undefined
  /** The summary's billingScopePending (founder addendum): while true, no row carries a scope phrase. */
  costScopePending?: boolean
  /** The last finished scan's time ("today, 1:00 PM"), the same one the freshness line states; null when unknown. */
  scanTime?: string | null
  intelligence: { loading: boolean; components: Components }
  /** The Anomalies row (anomalyCoverage.ts), or null for none. */
  anomalies?: ScanCoverageRow | null
}): ScanCoverageRow[] {
  const rows: ScanCoverageRow[] = []
  // Billing-scope truth fix: a consolidated bill is the whole bill, while Resources and
  // Security cover the connected account only. Single account and unknown: no change.
  // While the summary's billing-scope read is pending (founder addendum): no scope phrase at all.
  const bill = billingScopePendingFor(i.costSpend, i.costScopePending) ? null : consolidatedBillOf(i.costSpend)

  if (spendCurrencyNotUsd(i.costSpend)) {
    rows.push({ key: 'costs', label: 'Costs', status: 'not_checked', lines: [COST_CURRENCY_NOT_SHOWN_TEXT] })
  } else if (i.costSource) {
    const costLine = bill ? `Whole bill, ${bill.accountCount} AWS accounts · ${i.costSource}` : i.costSource
    rows.push({ key: 'costs', label: 'Costs', status: costStatus(i.costSpend), lines: [costLine] })
  }
  if (i.anomalies) rows.push(i.anomalies)

  const resources = resourcesCoverageLines(i.coverage)
  if (i.coverage && resources.length > 0) {
    const sentence = regionPartialSentence(i.coverage)
    const partial = sentence !== null
    rows.push({
      key: 'resources',
      label: 'Resources',
      status: resourcesStatus(i.coverage, partial),
      // The mock: partly checked shows the sentence alone (no organising count line); otherwise the organising line.
      lines: thisAccountOnly(sentence !== null ? [sentence] : resources, bill !== null),
      ...(partial ? { link: { href: REGION_COVERAGE_HREF, label: SEE_REGIONS } } : {}),
    })
  }

  const pending = complianceScanPending(i.resourceScanCompleted, i.resourceComplianceError)
  rows.push({
    key: 'security',
    label: 'Security',
    status: securityStatus(i.intelligence, pending),
    lines: thisAccountOnly([
      i.scanTime ? `${SECURITY_COVERAGE_LINE} · ${i.scanTime}` : SECURITY_COVERAGE_LINE,
      ...(i.securityReason ? [i.securityReason] : []),
      ...(pending ? ['Compliance scan pending'] : []),
      ...(!i.intelligence.loading && !i.intelligence.components?.security ? ['Unavailable'] : []),
    ], bill !== null),
  })

  const alerts = alertRow(i.intelligence)
  if (alerts) rows.push({ key: 'alerts', label: 'Alerts', ...alerts })

  rows.push({ key: 'not-checked', label: LIVE_HEALTH_LABEL, status: 'not_checked', lines: [NOT_CHECKED_LINE] })
  return rows
}

/** The row's first line (what the row covers) with " · this account only" after it, when the bill is consolidated. */
function thisAccountOnly(lines: string[], consolidated: boolean): string[] {
  if (!consolidated || lines.length === 0) return lines
  return [`${lines[0]}${THIS_ACCOUNT_ONLY}`, ...lines.slice(1)]
}

function costStatus(section: CostSummary['spend'] | undefined): ScanCoverageStatus | null {
  if (!section) return null
  if (section.provenance === 'estimated' || section.data?.basis === 'estimated_monthly_run_rate') return 'partial'
  if (section.provenance === 'actual' && section.data) return section.state === 'partial' ? 'partial' : 'checked'
  return 'not_checked'
}

function resourcesStatus(coverage: ServicesCoverage, partial: boolean): ScanCoverageStatus {
  if (partial) return 'partial'
  const line = organisingLine(coverage)
  if (line.failed || line.text === REDESIGN_COPY.noScanYet || line.text === REDESIGN_COPY.regionListUnread) return 'not_checked'
  const status = multiRegionOf(coverage)?.coverage_status
  if (status === 'in_progress' || status === 'completed_with_regions_not_checked') return 'partial'
  return 'checked'
}

function securityStatus({ loading, components }: { loading: boolean; components: Components }, pending: boolean): ScanCoverageStatus | null {
  if (loading || !components?.security) return null
  const security = components.security
  if (pending || security.state === 'partial') return 'partial'
  return security.ready && security.score !== null ? 'checked' : 'not_checked'
}

function alertRow({ loading, components }: { loading: boolean; components: Components }): Pick<ScanCoverageRow, 'status' | 'lines'> | null {
  if (loading) return null
  if (!components?.observability) return { status: null, lines: ['Unavailable'] }
  const d = describePostureComponent('observability', components.observability, SECURITY_STATUS_BADGE)
  const reason = components.observability.reason
  const status: ScanCoverageStatus | null = d.score !== null ? (d.partial ? 'partial' : 'checked')
    : components.observability.state === 'error' ? null
    : 'not_checked'
  if (d.score === null) return { status, lines: [`${d.label}: ${d.missingText}`, ...(reason ? [reason] : [])] }
  const measured = components.observability.measured
  if (measured) return { status, lines: [alertCoverageMeasuredLine(measured)] }
  return { status, lines: reason ? [reason] : [] }
}

type Measured = NonNullable<NonNullable<Components>['observability']['measured']>

/** "A, B and C". */
function listOf(items: string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/** "EC2/RDS alarms" from the measured types (the posture row's scope too). */
export function alertCoverageScope(measured: Pick<Measured, 'types'>): string {
  return `${measured.types.join('/')} alarms`
}

/**
 * What alert coverage measures and what it doesn't, in the backend's own terms
 * (launch fixes item 2): "EC2 alarms only: 1 of 1 in-scope resource covered.
 * Monitoring coverage, signal freshness, response setup and ALB/Lambda alert
 * coverage aren't measured yet."
 */
export function alertCoverageMeasuredLine(m: Measured): string {
  const head = `${alertCoverageScope(m)} only: ${m.covered} of ${m.inScope} in-scope ${m.inScope === 1 ? 'resource' : 'resources'} covered.`
  if (m.notMeasured.length === 0) return head
  const rest = listOf(m.notMeasured)
  return `${head} ${rest.charAt(0).toUpperCase()}${rest.slice(1)} aren't measured yet.`
}
