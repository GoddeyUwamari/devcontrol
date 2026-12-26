/**
 * The Fargate split on the Costs page (founder LOCKED v2 rulings, Dec 4; mock
 * ~/devcontrol-security-notes/mocks/fargate-spend/project). Copy is the mock's, word for word; the
 * model is pure so every state and every rule is testable without the page.
 *
 * Rules kept here:
 *   - The collapsed card's ECS figure is the page's own trend read (no new request): the ECS SERVICE
 *     line of the trend points' byService over the UTC month to date (ruling 2, 3).
 *   - Component rows are usage BEFORE credits, refunds and Savings Plans; the ECS net is its own figure
 *     on its own basis, in its own box. Nothing joins them (ruling 4, 8; basis.componentsSumToNet false).
 *   - Spot: any bucket or byUsageType row marked 'unverified' is folded into Other Fargate charges
 *     (amount added to that row, names in its disclosure). Never a Spot row, share, split or savings (ruling 5).
 *   - 'ECS charges that aren't Fargate' and 'Other ECS charges' are never in the Fargate total: the total
 *     is the API's totals.fargateUsage (ruling 4).
 *   - Never $0 for missing data: totals null is "nothing reported yet"; zero rows are hidden (ruling 6, 8).
 */
import { formatDriverAmount } from './cost-intelligence'
import { utcChartLabel } from './trend-chart-data'
import { isNotReportedYet, type TrendReportFields } from '@/lib/cost-trend-basis'
import type { FargateComponent, FargateSpend } from '@/lib/services/fargate-spend.service'

// ─── Copy (word for word from Main.dc.html, Phone.dc.html and States.dc.html) ────────────────────

/** The card's anchor: the Cost drivers link jumps here. */
export const FARGATE_CARD_ID = 'fargate'
export const FARGATE_DRIVERS_LINK = 'ECS: see the Fargate split ↓'
export const FARGATE_COLLAPSED_TITLE = 'Fargate (ECS) this month'
export const fargateCollapsedLead = (ecsSoFar: string) => `ECS so far this month: ${ecsSoFar}. See how much of it is Fargate vCPU, memory and storage.`
/** Founder ruling N-3 (Dec 5): a month to date below zero (credits and refunds larger than the charges). */
export const fargateCollapsedLeadNegative = (ecsSoFar: string) => `ECS so far this month: ${ecsSoFar} after credits and refunds.`
export const FARGATE_SHOW_BUTTON = 'Show the Fargate split'
export const FARGATE_REQUEST_DISCLOSURE = 'Makes 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours.'
export const FARGATE_LOADING = 'Loading from AWS Cost Explorer…'
export const fargateNothingReported = (month: string) => `AWS hasn't reported any ${month} days yet.`
export const FARGATE_LOAD_FAILED = "Couldn't load the Fargate breakdown from AWS. Try again later."
export const fargateOpenedTitle = (monthYear: string) => `Fargate (ECS) · ${monthYear}`
/** Founder ruling N-4 (Dec 5): a successful answer whose Fargate usage is zero. `period` is the heading's ("December 2026"). */
export const fargateNoUsage = (period: string) => `AWS reported no Fargate usage for ${period}.`
export const FARGATE_BILLED_BY_AWS = 'Billed by AWS'
export const FARGATE_ACCOUNT_LEVEL = "From Cost Explorer, this AWS account. Account level: DevControl can't split this by service or task."
export const FARGATE_COLLAPSE_BUTTON = 'Collapse breakdown'
export const FARGATE_USAGE_TITLE = 'Fargate usage breakdown'
export const FARGATE_USAGE_BASIS = 'Before credits, refunds and Savings Plans'
export const fargateSoFarIncludes = (days: string) => `so far, includes ${days}`
export const FARGATE_ROW_LABEL = {
  vcpu: 'vCPU',
  memory: 'Memory',
  ephemeral_storage: 'Extra ephemeral storage',
  windows_os_license: 'Windows OS licence',
  other_fargate: 'Other Fargate charges',
} as const
/** The muted suffix on the Windows OS licence row (States F). */
export const FARGATE_WINDOWS_SUFFIX = '· Fargate'
export const fargateOtherDisclosure = (n: number) => `${n} Fargate usage type${n === 1 ? '' : 's'} DevControl doesn't recognise yet`
export const fargateArchitectureNote = (parts: readonly string[]) => `vCPU and memory: ${parts.join(' · ')}`
export const FARGATE_NET_TITLE = 'Total ECS net cost'
export const FARGATE_NET_BASIS = 'After credits, refunds and Savings Plans'
export const FARGATE_NET_NOT_RECONCILED = "A different basis from the Fargate usage breakdown. The two aren't meant to add up or reconcile."
export const FARGATE_ECS_NOT_FARGATE_LABEL = "ECS charges that aren't Fargate"
export const FARGATE_ECS_NOT_FARGATE_DETAIL = 'EC2 launch type, ECS Anywhere, Managed Instances'
export const FARGATE_OTHER_ECS_LABEL = 'Other ECS charges'
export const FARGATE_OTHER_ECS_DETAIL = 'not recognised yet, not counted as Fargate'
/** The phone board's own line under the Other ECS charges row. */
export const FARGATE_OTHER_ECS_DETAIL_PHONE = 'Not recognised yet, not counted as Fargate'
export const fargateOtherEcsDisclosure = (n: number) => `${n} ECS usage type${n === 1 ? '' : 's'} DevControl doesn't recognise yet`
export const fargateFooterUpdating = (days: string) => `Both totals include ${days}, which AWS may still change.`
/** Founder ruling RC-N1 (Dec 5): the no-Fargate-usage card shows one total (the ECS net), so its footer is singular. */
export const fargateFooterUpdatingOneTotal = (days: string) => `The total includes ${days}, which AWS may still change.`
export const fargateFooterNotReported = (days: string) => `No amount is shown for ${days}.`
export const FARGATE_FOOTER_REQUEST = 'Loaded on request: 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours'
export const fargateDataThrough = (day: string) => `AWS data through ${day} (final)`
export const fargateStillUpdating = (days: string) => `${days} still updating`
export const fargateNotReportedYet = (days: string) => `${days} not reported yet`

// ─── Amounts ────────────────────────────────────────────────────────────────

/** An amount the page's formatter would show as "$0.00" (or "-$0.00"). A positive sub-cent amount reads "<$0.01". */
export function showsAsZero(amount: number): boolean {
  return !(amount > 0) && Math.abs(amount) < 0.005
}

/** The page's existing money formatter (Cost drivers'): cents, "<$0.01" for a positive sub-cent amount. */
export const formatFargateAmount = formatDriverAmount

/**
 * The collapsed card's line. Positive: the mock's text. Below zero (founder ruling N-3): the real amount, in the
 * page's formatter, "after credits and refunds". The card is never offered for an amount that shows as $0.
 */
export function fargateCollapsedLine(ecsMonthToDate: number): string {
  const amount = formatFargateAmount(ecsMonthToDate)
  return ecsMonthToDate < 0 ? fargateCollapsedLeadNegative(amount) : fargateCollapsedLead(amount)
}

// ─── The collapsed card's ECS figure, from the page's own trend read ───────

/** The ECS SERVICE line as Cost Explorer names it: the same filter the breakdown reads (backend ECS_COST_EXPLORER_SERVICE). */
export const ECS_SERVICE = 'Amazon Elastic Container Service'

export interface TrendPointWithServices extends TrendReportFields {
  date: string
  /** Every service, unclamped (credits and refunds netted in), as the trend response carries it. */
  byService?: ReadonlyArray<{ service: string; amount: number }>
  /** Present only when the day's amounts are not all in USD (FD-7). */
  currencyNotUsd?: true
}

/**
 * ECS month to date from trend points the page already has: the ECS line of byService summed over the
 * reported days of the UTC month of the series' last point (today). null ("missing") when the series
 * doesn't reach back to the 1st of that month, when a reported day of the month has no byService (an
 * older cached response), or when no day of the month is reported yet. Never fetched for.
 */
export function ecsMonthToDate(points: ReadonlyArray<TrendPointWithServices> | null | undefined): number | null {
  if (!points || points.length === 0) return null
  const month = points[points.length - 1].date.slice(0, 7)
  const first = `${month}-01`
  if (points[0].date.slice(0, 10) > first) return null
  let sum = 0
  let reported = 0
  for (const point of points) {
    if (point.date.slice(0, 7) !== month || isNotReportedYet(point)) continue
    if (!Array.isArray(point.byService)) return null
    reported += 1
    for (const { service, amount } of point.byService) {
      if (service === ECS_SERVICE && typeof amount === 'number' && Number.isFinite(amount)) sum += amount
    }
  }
  return reported > 0 ? sum : null
}

/** Whether a reported day behind ecsMonthToDate() is not in USD (FD-7): that figure is then never shown. */
export function ecsMonthCurrencyNotUsd(points: ReadonlyArray<TrendPointWithServices> | null | undefined): boolean {
  if (!points || points.length === 0) return false
  const month = points[points.length - 1].date.slice(0, 7)
  return points.some((p) => p.date.slice(0, 7) === month && !isNotReportedYet(p) && p.currencyNotUsd === true)
}

// ─── Days ───────────────────────────────────────────────────────────────────

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** "Dec 3", "Dec 3–4", or runs joined by ", " ("Dec 1, Dec 3–4"). UTC dates. */
export function dayList(dates: readonly string[]): string {
  const sorted = [...dates].map((d) => d.slice(0, 10)).sort()
  const runs: Array<[string, string]> = []
  for (const date of sorted) {
    const run = runs[runs.length - 1]
    if (run && Date.parse(`${date}T00:00:00Z`) - Date.parse(`${run[1]}T00:00:00Z`) === 86_400_000) run[1] = date
    else runs.push([date, date])
  }
  return runs.map(([a, b]) => (a === b ? utcChartLabel(a) : `${utcChartLabel(a)}–${Number(b.slice(8, 10))}`)).join(', ')
}

// ─── The opened card ────────────────────────────────────────────────────────

export interface FargateUsageTypeLine {
  usageType: string
  amount: string
}

export interface FargateRow {
  key: 'vcpu' | 'memory' | 'ephemeral_storage' | 'windows_os_license' | 'other_fargate'
  label: string
  amount: string
  /** Bar width: the row's share of the Fargate usage total, 0–100. */
  barPercent: number
  /** Other Fargate charges: grey bar and the names DevControl doesn't recognise (or hasn't confirmed). */
  other: boolean
  names: FargateUsageTypeLine[]
}

export interface FargateEcsRow {
  key: 'ecs_not_fargate' | 'other_ecs'
  label: string
  detail: string
  amount: string
  names: FargateUsageTypeLine[]
}

export type FargateSplitView =
  | { kind: 'nothing_reported'; month: string }
  /**
   * Founder rulings N-4 (Dec 5): reported days, and the Fargate usage shows as $0. Only the Fargate usage figures are
   * replaced, by the message; no $0.00 Fargate figure. In order: the message, the "ECS charges that aren't Fargate"
   * row (when not $0), the ECS net box, the "Other ECS charges" row (when not $0), the footer.
   */
  | {
      kind: 'no_fargate_usage'
      title: string
      freshness: { lead: string | null; rest: string[] }
      message: string
      notFargateRow: FargateEcsRow | null
      ecsNet: string
      soFar: string | null
      otherEcsRow: FargateEcsRow | null
      footer: { days: string | null; request: string }
    }
  | {
      kind: 'opened'
      title: string
      freshness: { lead: string | null; rest: string[] }
      fargateTotal: string
      soFar: string | null
      rows: FargateRow[]
      architectureNote: string | null
      ecsNet: string
      ecsRows: FargateEcsRow[]
      footer: { days: string | null; request: string }
    }

const DISPLAY_ROWS: readonly FargateRow['key'][] = ['vcpu', 'memory', 'ephemeral_storage', 'windows_os_license', 'other_fargate']

function monthOf(periodStart: string): { month: string; monthYear: string } {
  const month = MONTHS[Number(periodStart.slice(5, 7)) - 1] ?? ''
  return { month, monthYear: `${month} ${periodStart.slice(0, 4)}` }
}

/** A whole-percent share, "<1%" for a positive share that rounds to 0 (as Cost drivers). */
function share(amount: number, total: number): string {
  const pct = Math.round((amount / total) * 100)
  return pct === 0 && amount > 0 ? '<1%' : `${pct}%`
}

/**
 * The opened card from the API's answer. Callers hide the card for `lineItems === 0` with totals (no
 * Fargate spend, ruling D-3) before asking for a view; totals null is the nothing-reported state.
 */
export function fargateSplitView(data: FargateSpend): FargateSplitView {
  const { month, monthYear } = monthOf(data.period.start)
  const totals = data.totals
  if (!totals) return { kind: 'nothing_reported', month }

  // ── Fold every 'unverified' bucket or name into an Other row (ruling 5): Fargate buckets into Other
  // Fargate charges, a non-Fargate one into Other ECS charges (none today), so the Fargate total stays the API's.
  const isFargate = new Map(data.buckets.map((b) => [b.component, b.fargate]))
  const unverifiedBucket = new Set(data.buckets.filter((b) => b.verification === 'unverified').map((b) => b.component))
  const amounts = new Map<FargateComponent, number>()
  for (const [component, amount] of Object.entries(totals.components) as Array<[FargateComponent, number]>) {
    if (typeof amount === 'number' && Number.isFinite(amount)) amounts.set(component, amount)
  }
  const add = (c: FargateComponent, x: number) => amounts.set(c, (amounts.get(c) ?? 0) + x)
  const otherOf = (c: FargateComponent): 'other_fargate' | 'other_ecs' => (isFargate.get(c) ?? false ? 'other_fargate' : 'other_ecs')
  const displayed = new Set<FargateComponent>([...DISPLAY_ROWS, 'ecs_not_fargate', 'other_ecs'])
  for (const [component, amount] of [...amounts]) {
    // An unverified bucket (the Spot buckets), or any bucket this page has no row for, folds whole.
    if (unverifiedBucket.has(component) || !displayed.has(component)) {
      if (component === 'other_fargate' || component === 'other_ecs') continue
      amounts.set(component, 0)
      add(otherOf(component), amount)
    }
  }
  const names: Record<'other_fargate' | 'other_ecs', FargateUsageTypeLine[]> = { other_fargate: [], other_ecs: [] }
  for (const row of data.byUsageType) {
    const bucketFolds = unverifiedBucket.has(row.component) || !displayed.has(row.component)
    // An unverified name in a bucket that is shown as its own row moves to the Other row too.
    if (row.verification === 'unverified' && !bucketFolds && row.component !== 'other_fargate' && row.component !== 'other_ecs') {
      add(row.component, -row.amount)
      add(otherOf(row.component), row.amount)
    }
    const target: 'other_fargate' | 'other_ecs' | null = row.component === 'other_fargate' || row.component === 'other_ecs' ? row.component
      : row.verification === 'unverified' || bucketFolds ? otherOf(row.component)
      : null
    if (target && !showsAsZero(row.amount)) names[target].push({ usageType: row.usageType, amount: formatFargateAmount(row.amount) })
  }

  const fargateTotal = totals.fargateUsage
  const rows: FargateRow[] = DISPLAY_ROWS.flatMap((key) => {
    const amount = amounts.get(key) ?? 0
    if (showsAsZero(amount)) return []
    const barPercent = fargateTotal > 0 && amount > 0 ? Math.min(100, (amount / fargateTotal) * 100) : 0
    return [{ key, label: FARGATE_ROW_LABEL[key], amount: formatFargateAmount(amount), barPercent, other: key === 'other_fargate', names: key === 'other_fargate' ? names.other_fargate : [] }]
  })

  // ── vCPU and memory by variant, only when more than one is present (ruling 4). Confirmed names only.
  const variants = new Map<string, number>()
  for (const row of data.byUsageType) {
    if ((row.component !== 'vcpu' && row.component !== 'memory') || row.verification !== 'verified' || !(row.amount > 0)) continue
    const variant = row.os === 'windows' ? 'Windows' : row.architecture === 'arm' ? 'ARM' : 'x86'
    variants.set(variant, (variants.get(variant) ?? 0) + row.amount)
  }
  const variantTotal = [...variants.values()].reduce((s, x) => s + x, 0)
  const architectureNote = variants.size > 1
    ? fargateArchitectureNote(['x86', 'ARM', 'Windows'].filter((v) => variants.has(v)).map((v) => `${v} ${share(variants.get(v)!, variantTotal)}`))
    : null

  // ── ECS rows outside the Fargate total, each only when not $0 (ruling 4).
  const ecsRows: FargateEcsRow[] = []
  const notFargate = amounts.get('ecs_not_fargate') ?? 0
  if (!showsAsZero(notFargate)) ecsRows.push({ key: 'ecs_not_fargate', label: FARGATE_ECS_NOT_FARGATE_LABEL, detail: FARGATE_ECS_NOT_FARGATE_DETAIL, amount: formatFargateAmount(notFargate), names: [] })
  const otherEcs = amounts.get('other_ecs') ?? 0
  if (!showsAsZero(otherEcs)) ecsRows.push({ key: 'other_ecs', label: FARGATE_OTHER_ECS_LABEL, detail: FARGATE_OTHER_ECS_DETAIL, amount: formatFargateAmount(otherEcs), names: names.other_ecs })

  const { freshness, soFar, footer } = dayLines(data, 'both')

  // ── No Fargate usage in the reported days (founder rulings N-4): only the Fargate usage figures give way to the
  // message; the ECS rows and the net are the opened card's own. "Exactly zero" is read as what the page's formatter
  // would print as $0.00 (or -$0.00), so no $0.00 Fargate figure can render either way.
  if (showsAsZero(fargateTotal)) {
    return {
      kind: 'no_fargate_usage',
      title: fargateOpenedTitle(monthYear),
      freshness,
      message: fargateNoUsage(monthYear),
      notFargateRow: ecsRows.find((r) => r.key === 'ecs_not_fargate') ?? null,
      ecsNet: formatFargateAmount(totals.ecsNet),
      soFar,
      otherEcsRow: ecsRows.find((r) => r.key === 'other_ecs') ?? null,
      // One total on this card (founder ruling RC-N1): "The total includes …", not "Both totals include …".
      footer: dayLines(data, 'one').footer,
    }
  }

  return {
    kind: 'opened',
    title: fargateOpenedTitle(monthYear),
    freshness,
    fargateTotal: formatFargateAmount(fargateTotal),
    soFar,
    rows,
    architectureNote,
    ecsNet: formatFargateAmount(totals.ecsNet),
    ecsRows,
    footer,
  }
}

/**
 * Days: the freshness line, "so far" and the footer, from days[] (ruling 4); empty parts left out. `totals`: how many
 * totals the card shows ('both' on the opened card, 'one' on the no-Fargate-usage card, founder ruling RC-N1), for the
 * footer's still-updating sentence. The not-reported sentence ("No amount is shown for …") reads the same on both.
 */
function dayLines(data: FargateSpend, totals: 'both' | 'one'): { freshness: { lead: string | null; rest: string[] }; soFar: string | null; footer: { days: string | null; request: string } } {
  const final = data.days.filter((d) => d.reportState === 'final').map((d) => d.date.slice(0, 10)).sort()
  const updating = data.days.filter((d) => d.reportState === 'updating').map((d) => d.date)
  const notReported = data.days.filter((d) => d.reportState === 'not_reported').map((d) => d.date)
  const lastFinal = final.length > 0 ? utcChartLabel(final[final.length - 1]) : null
  const updatingDays = updating.length > 0 ? dayList(updating) : null
  const notReportedDays = notReported.length > 0 ? dayList(notReported) : null
  const rest = [...(updatingDays ? [fargateStillUpdating(updatingDays)] : []), ...(notReportedDays ? [fargateNotReportedYet(notReportedDays)] : [])]
  const updatingSentence = totals === 'one' ? fargateFooterUpdatingOneTotal : fargateFooterUpdating
  const footerDays = [...(updatingDays ? [updatingSentence(updatingDays)] : []), ...(notReportedDays ? [fargateFooterNotReported(notReportedDays)] : [])]
  return {
    freshness: { lead: lastFinal ? fargateDataThrough(lastFinal) : null, rest },
    soFar: updatingDays ? fargateSoFarIncludes(updatingDays) : null,
    footer: { days: footerDays.length > 0 ? footerDays.join(' ') : null, request: FARGATE_FOOTER_REQUEST },
  }
}

/** No Fargate spend (ruling D-3: hide the card): reported days, and no ECS charge at all in them. */
export function noFargateSpend(data: FargateSpend): boolean {
  return data.totals !== null && data.lineItems === 0
}
