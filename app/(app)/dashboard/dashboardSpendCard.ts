/**
 * The Dashboard's spend KPI in real mode, from the same evidence sections the
 * Costs page reads (GET /api/platform/costs/summary: gatherCostContext() ->
 * spendSection() / monthOverMonthSection()). Actual Cost Explorer spend
 * (including $0, credits, and sub-dollar amounts), an inventory estimate, and
 * a missing figure each read differently -- none becomes $0, "Syncing…", or a
 * flat trend.
 *
 * Deliberately independent of /api/platform/stats/dashboard's monthlyAwsCost,
 * which still drives the AWS connection gates (computeDashboardAwsGates) and
 * the connection state (computeAwsConnectionState) unchanged.
 *
 * Lives in its own module (not exported from page.tsx) because Next.js's App
 * Router only permits a fixed set of named exports from a page file.
 */
import type { CostSummary } from '@/lib/types'
import { describeComparisonWindows, describeMonthOverMonth, describeSpend, estimateCoverageSub, formatUsd, LATEST_DAYS_REPORTING, MOM_BASIS_LABEL, monthHasUnfinishedDays, monthStateOf, NO_BILLED_DAYS_YET, noBilledDaysThisMonth, noChargesReportedYet, noFinalDayThisMonth, previousMonthLine, spendCurrencyNotUsd, spendPeriodLabel } from '../costs/cost-display'

/**
 * The change line's colour in every direction (PR A): neutral grey, never red,
 * amber or green. A month-over-month change is not a verdict on its own.
 */
export const SPEND_CHANGE_COLOR = 'var(--text-secondary)'

/** Demo mode's sample change line (the former demo badge's figure), labelled "Demo" on the tile. */
export const DEMO_SPEND_CHANGE_LINE = { label: '+8% vs last 30 days', direction: 'up' as const, testId: 'spend-change' }

/**
 * A net amount that rounds to $0.00 at the formatter's cent rounding (|net| <
 * $0.005, -0 included) is the zero case, never "-$0.00": the same rule as the
 * cost trend chart's tooltip (cost-trend-chart.tsx formatNet). Every other
 * amount keeps the formatter's own rounding (-0.005 is "-$0.01" in both places).
 */
export function isZeroNet(amount: number): boolean {
  return Math.abs(amount) < 0.005
}
export function formatNetUsd(amount: number): string {
  return formatUsd(isZeroNet(amount) ? 0 : amount)
}
/** "+$3.20", "-$1.05", "$0.00" under the zero rule above. */
function formatSignedNetUsd(amount: number): string {
  return !isZeroNet(amount) && amount > 0 ? `+${formatUsd(amount)}` : formatNetUsd(amount)
}

export interface DashboardSpendCard {
  label: string
  value: string
  /** Only when a real comparison exists; never a flat line for a missing one. Always neutral grey (SPEND_CHANGE_COLOR). */
  trend?: { direction: 'up' | 'down' | 'flat'; label: string; color: string }
  /** The one concise basis line on the card face; null while loading. */
  caption: string | null
  /**
   * Only while no day of this month has finished: the previous month's total
   * ("October (UTC): $412.37 · latest days still updating"). null otherwise.
   */
  previousMonth: string | null
  /** The info panel's full wording: provenance and comparison basis. null while loading. */
  evidence: { source: string; comparison: string } | null
}

/**
 * The face caption, from the same evidence fields describeSpend reads and the
 * month's state (spend.data.monthState). The month-over-month window's own
 * "includes today" note stays in the panel, so the still-billing day is
 * mentioned once on the face.
 */
function spendFaceCaption(section: CostSummary['spend'] | undefined, spend: ReturnType<typeof describeSpend>): string {
  if (spend.provenance === 'estimated') {
    // F-5: describeSpend shows an estimate only with its K of N coverage.
    const coverage = section?.data?.estimateCoverage
    return coverage ? estimateCoverageSub(coverage) : spend.sub
  }
  if (spend.provenance !== 'actual' || !section?.data) return spend.sub
  // "<range> (UTC) · AWS Cost Explorer · latest days still updating" (PR A): the
  // month-to-date period, in UTC (Cost Explorer's own day boundary), then the source.
  const period = spendPeriodLabel(section)
  const notes = [...(period ? [period] : []), 'AWS Cost Explorer']
  const state = monthStateOf(section)
  const amount = section.data.amount ?? 0
  // A net in the zero case is $0.00, not a credit.
  if (amount < 0 && !isZeroNet(amount)) notes.push('net of credits')
  // A charge already reported on day 1 is "latest days still updating", never
  // "no billed days" next to a number (DAY1-D6).
  if (state === 'no_billed_days_yet') notes.push(NO_BILLED_DAYS_YET)
  // Rule 6: an updating or not-reported day this month (the backend's
  // per-day evidence) is "latest days still updating", not "today still billing".
  else if (monthHasUnfinishedDays(section)) notes.push(LATEST_DAYS_REPORTING)
  else if (section.data.lastDayInProgress) notes.push('today still billing')
  if (section.state === 'partial') notes.push('partial data')
  return notes.join(' · ')
}

/**
 * The tile's trend label when the comparison has no percentage (changePercent
 * null): the backend gives none when the previous window's net is not above $0.
 * Since PR B1 that net can be below $0 (credits exceeded charges), which is not
 * "last month was $0": the net itself is stated, with the same formatter as
 * every other amount here, and never as a percentage. A net that rounds to
 * $0.00 is the zero case (never "-$0.00"). `value` is the signed dollar change.
 */
export function undefinedPercentLabel(value: string, previousWindowTotal: number | null | undefined): string {
  const net = typeof previousWindowTotal === 'number' && Number.isFinite(previousWindowTotal) ? previousWindowTotal : 0
  // The chart's zero rule (isZeroNet): exactly -$0.005 is "-$0.01" here as in the chart's tooltip, never "$0".
  return net < 0 && !isZeroNet(net)
    ? `${value} · Same days last month netted ${formatUsd(net)} (credits exceeded charges)`
    : `${value} vs same days last month (% change undefined: last month was $0)`
}

export function computeDashboardSpendCard(params: {
  costSummary: CostSummary | undefined
  isLoading: boolean
  isError: boolean
}): DashboardSpendCard {
  const { costSummary, isLoading, isError } = params
  const status = { isLoading, isError }
  // F6: the not-ready wording on the tile and, through its caption, in "What this scan covers".
  const spend = describeSpend(costSummary?.spend, { ...status, costExplorerCode: costSummary?.costExplorerCode })
  const noFinishedDay = noFinalDayThisMonth(costSummary?.spend)
  const mom = describeMonthOverMonth(costSummary?.monthOverMonth, status, { noFinishedDay })

  if (isLoading) return { label: spend.label, value: spend.value, caption: null, previousMonth: null, evidence: null }

  const noBilledDays = noBilledDaysThisMonth(costSummary?.spend)
  // Nothing reported yet this month is "no data yet", not a measured $0.00. A billed
  // net in the zero case is "$0.00", never "-$0.00" (the chart's rule, isZeroNet).
  const value = noChargesReportedYet(costSummary?.spend) ? '—'
    : spend.provenance === 'actual' && spend.amount !== null ? formatNetUsd(spend.amount)
    : spend.value

  const caption = spendFaceCaption(costSummary?.spend, spend)
  let trend: DashboardSpendCard['trend']
  let comparison: string
  if (noBilledDays) {
    // Today's partial day against a fully billed day last month is not a comparison.
    comparison = 'No comparison until a day of this month has finished billing'
  } else if (noFinishedDay) {
    // Days of this month are billed, but AWS Cost Explorer is still reporting
    // them: no day has finished, so there is nothing like-for-like to compare.
    comparison = 'No comparison until a day of this month has finished reporting · AWS Cost Explorer is still reporting the latest days'
  } else if (mom.direction !== null) {
    // Neutral grey in every direction (PR A): never red, amber or green.
    const changeAmount = costSummary?.monthOverMonth.data?.changeAmount
    trend = {
      direction: mom.direction,
      label: mom.changePercent !== null
        ? `${mom.value} vs same days last month`
        : undefinedPercentLabel(typeof changeAmount === 'number' ? formatSignedNetUsd(changeAmount) : mom.value, costSummary?.monthOverMonth.data?.previousWindowTotal),
      color: SPEND_CHANGE_COLOR,
    }
    const windows = costSummary?.monthOverMonth.data ? ` · ${describeComparisonWindows(costSummary.monthOverMonth.data)}` : ''
    // Built from the daily trend's real nets (finished days, nothing floored at $0; PR B1), so no clamping note.
    comparison = `${MOM_BASIS_LABEL}${windows}${mom.includesToday ? ' · the current window ends today, which is still being billed' : ''}`
  } else {
    const failed = isError || costSummary?.monthOverMonth.state === 'error'
    comparison = failed ? 'Month-over-month could not be retrieved' : 'Month-over-month not available'
  }
  // The inventory estimate (PR A): the value and its "K of N priced · not AWS billed" line,
  // never a change line beside it (the comparison is Cost Explorer's, not the estimate's).
  if (spend.provenance === 'estimated') trend = undefined
  // FD-7: Cost Explorer's amounts are not in USD, so no change line either (it can be a dollar amount).
  if (spendCurrencyNotUsd(costSummary?.spend)) {
    trend = undefined
    comparison = 'Month-over-month not available'
  }
  return { label: spend.label, value, trend, caption, previousMonth: previousMonthLineNet(costSummary?.spend), evidence: { source: spend.sub, comparison } }
}

/**
 * The shared previousMonthLine (cost-display.ts, also the Costs page's) with the
 * zero rule above on the previous month's net: a net under half a cent is
 * "$0.00", never "-$0.00"; every other amount keeps the formatter's rounding
 * (-$0.005 is "-$0.01"). Only the Dashboard's copy of the section is changed.
 */
function previousMonthLineNet(section: CostSummary['spend'] | undefined): string | null {
  const data = section?.data
  if (!section || !data) return previousMonthLine(section)
  const zeroed = <T extends { amount: number }>(p: T | null | undefined): T | null | undefined =>
    p && isZeroNet(p.amount) ? { ...p, amount: 0 } : p
  const monthState = data.monthState ? { ...data.monthState, previousMonth: zeroed(data.monthState.previousMonth) ?? null } : data.monthState
  return previousMonthLine({ ...section, data: { ...data, previousMonth: zeroed(data.previousMonth), monthState } })
}
