/**
 * The Anomalies page's model (PR-2): every figure, grouping, count and sentence
 * the page shows, as pure functions of the /api/cost-anomalies answer, the
 * 90-day cost trend and the AWS accounts list. Nothing here calls anything.
 *
 * Money: the API sends raw floats. Every amount is shown with 2 decimals,
 * tabular numerals (set by the components), a real minus sign, and never
 * "-$0.00": |x| < $0.005 is $0.00 with no sign. Percentages are whole numbers
 * ("+339%"), "—" when the baseline was under $0.01.
 */
import type {
  AccountCoverage, AnomalyDay, AnomalyList, AnomalySeverity, AnomalyStatus, ChartPoint, CreditEvidence, HistoryEntry,
} from '@/lib/services/cost-anomalies.service'
import { serviceLabel } from '@/lib/aws-service-names'

// ─── Money and percent ─────────────────────────────────────────────────────

export const MINUS = '−'
const ZERO = 0.005

const usd = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** "$1,234.56", "−$3.20", "$0.00" (never "-$0.00"). */
export function formatMoney(amount: number): string {
  if (!Number.isFinite(amount) || Math.abs(amount) < ZERO) return '$0.00'
  const text = usd.format(Math.abs(amount))
  return amount < 0 ? `${MINUS}$${text}` : `$${text}`
}

/** "+$1,100.00", "−$14.10", or "$0.00" with no sign. */
export function formatSignedMoney(amount: number): string {
  if (!Number.isFinite(amount) || Math.abs(amount) < ZERO) return '$0.00'
  return amount > 0 ? `+${formatMoney(amount)}` : formatMoney(amount)
}

/** A fraction (1.05 = 105 %) as "+105%", "−5%", "0%"; "—" when there is no percentage. */
export function formatPct(fraction: number | null | undefined): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return '—'
  // Half away from zero, so a fall reads like the same rise (−19.5 % -> −20 %, as +19.5 % -> +20 %).
  const whole = Math.round(Math.abs(fraction) * 100)
  if (whole === 0) return '0%'
  const text = whole.toLocaleString('en-US')
  return fraction > 0 ? `+${text}%` : `${MINUS}${text}%`
}

/** The same without the sign ("355%"), for sentences. */
export function formatPctPlain(fraction: number | null | undefined): string {
  const signed = formatPct(fraction)
  return signed.replace(/^[+−]/, '')
}

/** Chart axis labels: "$0", "$700", "$1.4k", "$12k". */
export function formatAxisMoney(amount: number): string {
  if (Math.abs(amount) < ZERO) return '$0'
  const sign = amount < 0 ? MINUS : ''
  const abs = Math.abs(amount)
  if (abs >= 1000) {
    const k = abs / 1000
    return `${sign}$${k >= 10 ? Math.round(k) : Math.round(k * 10) / 10}k`
  }
  if (abs >= 10) return `${sign}$${Math.round(abs)}`
  return `${sign}$${Math.round(abs * 100) / 100}`
}

// ─── Dates (UTC calendar days, never shifted) ──────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "2026-11-24" -> "Nov 24". */
export function dayLabel(day: string): string {
  const [, m, d] = day.split('-').map(Number)
  return `${MONTHS[m - 1]} ${d}`
}

/** "Nov 24–26", "Nov 30–Dec 2", or "Nov 25" for one day. */
export function rangeLabel(firstDay: string, lastDay: string): string {
  if (firstDay === lastDay) return dayLabel(firstDay)
  const [, m1] = firstDay.split('-').map(Number)
  const [, m2, d2] = lastDay.split('-').map(Number)
  return m1 === m2 ? `${dayLabel(firstDay)}–${d2}` : `${dayLabel(firstDay)}–${MONTHS[m2 - 1]} ${d2}`
}

/** YYYY-MM-DD plus `days` (UTC calendar). */
export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Whole days from `a` to `b` (UTC calendar). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)
}

/** "today, 7:00 AM", "yesterday, 7:00 AM" or "Nov 28, 7:00 AM", in the viewer's time zone. */
export function relativeTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso)
  const time = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  if (sameDay(at, now)) return `today, ${time}`
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (sameDay(at, yesterday)) return `yesterday, ${time}`
  return `${MONTHS[at.getMonth()]} ${at.getDate()}, ${time}`
}

/** "Nov 28, 7:00 AM" (desktop history) or "Nov 28" (phone history), viewer's time zone. */
export function historyTime(iso: string, withTime: boolean): string {
  const at = new Date(iso)
  const date = `${MONTHS[at.getMonth()]} ${at.getDate()}`
  return withTime ? `${date}, ${at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}` : date
}

// ─── Labels ────────────────────────────────────────────────────────────────

export const SEVERITY_LABEL: Record<AnomalySeverity, string> = { high: 'High', medium: 'Medium', low: 'Low' }
export const SEVERITY_RANK: Record<AnomalySeverity, number> = { low: 1, medium: 2, high: 3 }
export const STATUS_LABEL: Record<AnomalyStatus, string> = {
  open: 'Open', acknowledged: 'Acknowledged', resolved: 'Resolved', not_anomaly: 'Not an anomaly', withdrawn: 'Withdrawn',
}

export { serviceLabel }

/**
 * An AWS account's name on the page: its nickname, else "Account ending 1234".
 * Accounts the organization no longer has in its list keep their last four digits.
 */
export function accountLabel(awsAccountId: string, nicknames: ReadonlyMap<string, string | null>): string {
  const nick = nicknames.get(awsAccountId)
  if (nick && nick.trim()) return nick.trim()
  return `Account ending ${awsAccountId.slice(-4)}`
}

/**
 * The "Spend changes by service" caption's account part when the connected account's Cost
 * Explorer scope is a consolidated bill (ruling Q6, 2026-12-05): the trend is the whole bill,
 * not one account's. Anomaly rows keep accountLabel (MA-D11: no per-row scope yet).
 */
export function consolidatedBillLabel(accountCount: number): string {
  return `Consolidated bill (${accountCount} accounts)`
}

// ─── Groups (D3: one stored row per day, consecutive days shown as one row) ──

export interface AnomalyGroup {
  /** Stable key: account, service, status and first day. */
  key: string
  awsAccountId: string
  service: string
  status: AnomalyStatus
  /** Ascending by usage day. */
  days: AnomalyDay[]
  firstDay: string
  lastDay: string
  /** The highest severity of its days. */
  severity: AnomalySeverity
  /** Σ spend. */
  spend: number
  /** Σ baseline / days: the usual spend per day across the group. */
  baselinePerDay: number
  /** Σ (spend − baseline). */
  above: number
  /** above ÷ (baseline per day × days), i.e. Σ above ÷ Σ baseline; null when the baseline per day is under $0.01. */
  pct: number | null
}

const PCT_BASELINE_FLOOR = 0.01

/**
 * Consecutive usage days of one account and service WITH THE SAME STATUS form a
 * group. Status is part of the key so every group has one status, its tab
 * count is honest, and a group action never changes a day the row didn't show.
 */
export function groupDays(days: ReadonlyArray<AnomalyDay>): AnomalyGroup[] {
  const sorted = [...days].sort((a, b) =>
    a.awsAccountId.localeCompare(b.awsAccountId) || a.service.localeCompare(b.service)
    || a.status.localeCompare(b.status) || a.usageDay.localeCompare(b.usageDay))
  const runs: AnomalyDay[][] = []
  for (const d of sorted) {
    const run = runs[runs.length - 1]
    const prev = run?.[run.length - 1]
    if (prev && prev.awsAccountId === d.awsAccountId && prev.service === d.service && prev.status === d.status
      && addDays(prev.usageDay, 1) === d.usageDay) {
      run.push(d)
    } else {
      runs.push([d])
    }
  }
  return runs.map(groupOf).sort(compareGroups)
}

export function groupOf(run: AnomalyDay[]): AnomalyGroup {
  const days = [...run].sort((a, b) => a.usageDay.localeCompare(b.usageDay))
  const spend = sum(days.map((d) => d.spend))
  const baselineSum = sum(days.map((d) => d.baseline))
  const above = sum(days.map((d) => d.above))
  const baselinePerDay = baselineSum / days.length
  return {
    key: `${days[0].awsAccountId}|${days[0].service}|${days[0].status}|${days[0].usageDay}`,
    awsAccountId: days[0].awsAccountId,
    service: days[0].service,
    status: days[0].status,
    days,
    firstDay: days[0].usageDay,
    lastDay: days[days.length - 1].usageDay,
    severity: days.reduce<AnomalySeverity>((s, d) => (SEVERITY_RANK[d.severity] > SEVERITY_RANK[s] ? d.severity : s), 'low'),
    spend,
    baselinePerDay,
    above,
    pct: baselinePerDay >= PCT_BASELINE_FLOOR ? above / baselineSum : null,
  }
}

/** Highest severity first, then the most recent, then the largest amount above. */
function compareGroups(a: AnomalyGroup, b: AnomalyGroup): number {
  return SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]
    || b.lastDay.localeCompare(a.lastDay)
    || b.above - a.above
    || a.service.localeCompare(b.service)
}

function sum(values: number[]): number {
  return values.reduce((s, v) => s + v, 0)
}

/** "Nov 24–26 · 3 days" or "Nov 25". */
export function groupDaysLabel(g: Pick<AnomalyGroup, 'firstDay' | 'lastDay' | 'days'>): string {
  return g.days.length === 1 ? dayLabel(g.firstDay) : `${rangeLabel(g.firstDay, g.lastDay)} · ${g.days.length} days`
}

// ─── Tabs and filters ──────────────────────────────────────────────────────

export type TabKey = 'open' | 'acknowledged' | 'resolved' | 'withdrawn' | 'all'
export const TABS: Array<{ key: TabKey; label: string }> = [
  { key: 'open', label: 'Open' },
  { key: 'acknowledged', label: 'Acknowledged' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'withdrawn', label: 'Withdrawn' },
  { key: 'all', label: 'All' },
]
export const PERIODS = [7, 30, 60, 90] as const
export type Period = (typeof PERIODS)[number]

export interface Filters {
  account: string | 'all'
  severity: AnomalySeverity | 'all'
  service: string | 'all'
  period: Period
}

export const DEFAULT_FILTERS: Filters = { account: 'all', severity: 'all', service: 'all', period: 30 }

/** The days a filter set keeps (status is the tab's job). `throughDay` = the latest finished day the API answered for. */
export function filterDays(days: ReadonlyArray<AnomalyDay>, f: Filters, throughDay: string): AnomalyDay[] {
  const fromDay = addDays(throughDay, -(f.period - 1))
  return days.filter((d) => d.usageDay >= fromDay
    && (f.account === 'all' || d.awsAccountId === f.account)
    && (f.severity === 'all' || d.severity === f.severity)
    && (f.service === 'all' || d.service === f.service))
}

export function groupsForTab(groups: ReadonlyArray<AnomalyGroup>, tab: TabKey): AnomalyGroup[] {
  return tab === 'all' ? [...groups] : groups.filter((g) => g.status === tab)
}

/** The count beside each tab label: groups (rows), never days. "All" has none (as the mock). */
export function tabCounts(groups: ReadonlyArray<AnomalyGroup>): Record<Exclude<TabKey, 'all'>, number> {
  const count = (s: AnomalyStatus) => groups.filter((g) => g.status === s).length
  return { open: count('open'), acknowledged: count('acknowledged'), resolved: count('resolved'), withdrawn: count('withdrawn') }
}

// ─── Summary cards (open groups in the last 30 finished days, selected account) ──

export interface Summary {
  openGroups: number
  openDays: number
  highest: { severity: AnomalySeverity; service: string } | null
  severityCounts: Record<AnomalySeverity, number>
  above: number
  services: string[]
  accounts: number
}

export function summaryOf(days: ReadonlyArray<AnomalyDay>, account: Filters['account'], throughDay: string): Summary {
  const scoped = filterDays(days, { ...DEFAULT_FILTERS, account, period: 30 }, throughDay).filter((d) => d.status === 'open')
  const groups = groupDays(scoped)
  const severityCounts: Record<AnomalySeverity, number> = { high: 0, medium: 0, low: 0 }
  for (const g of groups) severityCounts[g.severity] += 1
  const top = groups[0] ?? null
  const services: string[] = []
  for (const g of [...groups].sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || b.above - a.above)) {
    if (!services.includes(g.service)) services.push(g.service)
  }
  return {
    openGroups: groups.length,
    openDays: scoped.length,
    highest: top ? { severity: top.severity, service: top.service } : null,
    severityCounts,
    above: sum(scoped.map((d) => d.above)),
    services,
    accounts: new Set(scoped.map((d) => d.awsAccountId)).size,
  }
}

/** "1 high · 1 medium · 1 low", leaving out none (as the mock). */
export function severityCountsLabel(c: Summary['severityCounts']): string {
  // Only the severities present ("3 high", "1 high · 1 low"); the mock's "1 high · 1 medium · 1 low" when all are.
  const parts = (['high', 'medium', 'low'] as const).filter((s) => c[s] > 0).map((s) => `${c[s]} ${s}`)
  return parts.length ? parts.join(' · ') : '0 flagged'
}

// ─── Coverage: what was checked, when, and the page state ─────────────────

export function coverageFor(list: AnomalyList, account: Filters['account']): AccountCoverage[] {
  return account === 'all' ? list.coverage : list.coverage.filter((c) => c.awsAccountId === account)
}

/**
 * The connected AWS account's coverage, and nothing else (fix round 2, S-1).
 * An organization has ONE AWS account (aws_accounts UNIQUE org_id), so any
 * other account in coverage is one it used to have: PR-1 keeps its latest
 * runs forever. The header's "Checked", "Finished days through" and failed-check
 * lines read only this, whatever the account select shows. [] when no account
 * is connected or the accounts list didn't load.
 */
export function connectedCoverage(coverage: ReadonlyArray<AccountCoverage>, connectedAccountId: string | null): AccountCoverage[] {
  return connectedAccountId === null ? [] : coverage.filter((c) => c.awsAccountId === connectedAccountId)
}

/**
 * The page's ONE finished-through day (fix round 2, B-1): PR-1's own answer,
 * the connected account's latest successful detection's `finishedThrough`.
 * The header shows it, and nothing on the page treats a later day as finished:
 * the detail chart's appended days, the "next day … was not flagged" sentence
 * and "Spend changes by service" are all capped at it. PR-1's lag rule (a
 * trend day is finished only when 'final', with byService, and before
 * today−3) is never re-implemented here: the trend's 'final' alone is not
 * enough, because today−3..today−1 read 'final' once today has line items.
 * null when the connected account has no successful run: nothing is finished.
 */
export function pageFinishedThrough(coverage: ReadonlyArray<AccountCoverage>, connectedAccountId: string | null): string | null {
  return finishedThrough(connectedCoverage(coverage, connectedAccountId))
}

/** The latest finished day every shown account has been checked through: the earliest of their latest successful runs. */
export function finishedThrough(coverage: ReadonlyArray<AccountCoverage>): string | null {
  const days = coverage.map((c) => c.lastSuccessfulDetection?.finishedThrough).filter((d): d is string => !!d)
  return days.length ? days.sort()[0] : null
}

/** When the checked data was read from Cost Explorer: the oldest of the shown accounts' latest successful runs. */
export function checkedAt(coverage: ReadonlyArray<AccountCoverage>): string | null {
  const times = coverage.map((c) => c.lastSuccessfulDetection && (c.lastSuccessfulDetection.ceFetchedAt ?? c.lastSuccessfulDetection.finishedAt))
    .filter((t): t is string => !!t)
  return times.length ? times.sort()[0] : null
}

/** The latest failed detection that is newer than that account's latest success (or with no success at all). */
export function lastFailure(coverage: ReadonlyArray<AccountCoverage>): string | null {
  const failures = coverage.map((c) => {
    const last = c.lastDetection
    if (!last || last.outcome !== 'failed') return null
    const ok = c.lastSuccessfulDetection
    return !ok || last.finishedAt > ok.finishedAt ? last.finishedAt : null
  }).filter((t): t is string => !!t)
  return failures.length ? failures.sort().pop() as string : null
}

/**
 * Whether the latest detection of any shown account was refused because its
 * Cost Explorer amounts are not all in USD (FD-7, the run's error code). The
 * stored figures of that account may come from the same amounts, so the page
 * then shows the message in place of every one of them.
 */
export function currencyRefused(coverage: ReadonlyArray<AccountCoverage>): boolean {
  return coverage.some((c) => c.lastDetection?.outcome === 'failed' && c.lastDetection.errorCode === 'currency_not_usd')
}

/**
 * What "All accounts" shows (founder ruling R4-1, 2026-12-25): everything except a FORMER
 * account whose latest check was refused for its currency. That account is never checked again,
 * so its refusal must not stand for the connected account, and its stored amounts may not be
 * dollars, so its days, counts and coverage are left out. Selecting it still shows the message.
 * With no known connected account nothing is left out: a refused account then still gives the
 * message, never a page that looks as if nothing was found.
 */
export function allAccountsList(list: AnomalyList, connectedAccountId: string | null): AnomalyList {
  if (connectedAccountId === null) return list
  const left = new Set(list.coverage.filter((c) => c.awsAccountId !== connectedAccountId && currencyRefused([c])).map((c) => c.awsAccountId))
  if (left.size === 0) return list
  return { ...list, coverage: list.coverage.filter((c) => !left.has(c.awsAccountId)), days: list.days.filter((d) => !left.has(d.awsAccountId)) }
}

export type PageState =
  | { kind: 'not_checked' }
  /** startsAround null: no finished day with spend yet, so no date can be given (it would move forward every day). */
  | { kind: 'collecting'; historyDays: number; requiredDays: number; startsAround: string | null }
  | { kind: 'checked' }

/**
 * Not checked: no successful detection for any shown account. Collecting
 * (state B): every shown account with a successful run is still short of the
 * history the rule needs. Checked: everything else.
 */
export function pageState(coverage: ReadonlyArray<AccountCoverage>): PageState {
  const checked = coverage.filter((c) => c.lastSuccessfulDetection)
  if (checked.length === 0) return { kind: 'not_checked' }
  const collecting = checked.filter((c) => c.collectingHistory)
  if (collecting.length === checked.length) {
    // The account with the most history decides when checks start.
    const c = [...collecting].sort((a, b) => (b.collectingHistory!.historyDays - a.collectingHistory!.historyDays))[0]
    const { historyDays, requiredDays } = c.collectingHistory!
    const run = c.lastSuccessfulDetection!
    // One more finished day each calendar day: the missing days after the run's day.
    const runDay = run.finishedAt.slice(0, 10)
    return { kind: 'collecting', historyDays, requiredDays, startsAround: historyDays > 0 ? addDays(runDay, requiredDays - historyDays) : null }
  }
  return { kind: 'checked' }
}

/** Services evaluated by the shown accounts' latest successful runs. */
export function servicesChecked(coverage: ReadonlyArray<AccountCoverage>): number | null {
  const values = coverage.map((c) => c.lastSuccessfulDetection?.servicesEvaluated).filter((n): n is number => typeof n === 'number')
  return values.length ? sum(values) : null
}

/** PR-1's rule constants behind "days actually evaluated" (backend config/cost-anomalies.ts). */
const EVALUATED_WINDOW_DAYS = 30
const EVALUATION_HISTORY_DAYS = 14

/**
 * How many of the latest finished days were actually evaluated (O-7). Each run
 * looks at the latest 30 finished days, and a day is evaluated only when 14
 * finished days of history lie before it, so an account with H finished days
 * of history has H - 14 evaluated days, at most 30. That is the most any of its
 * services had: one with a shorter history had fewer. With more than one shown
 * account: the smallest count of those with any (one with none isn't counted).
 * So the texts say "up to the last N". null when a run didn't record its history.
 */
export function evaluatedDays(coverage: ReadonlyArray<AccountCoverage>): number | null {
  const runs = coverage.filter((c) => !c.collectingHistory).map((c) => c.lastSuccessfulDetection).filter((r) => r !== null)
  if (runs.length === 0 || runs.some((r) => typeof r.accountHistoryDays !== 'number')) return null
  const counts = runs.map((r) => Math.min(EVALUATED_WINDOW_DAYS, Math.max(0, (r.accountHistoryDays as number) - EVALUATION_HISTORY_DAYS)))
  const some = counts.filter((n) => n > 0)
  return some.length ? Math.min(...some) : 0
}

/** State A's panel: what was checked, and that nothing met the rule. `someTooNew`: services too new to check are named above it. */
export function nothingFlaggedText(days: number | null, someTooNew: boolean): { title: string; body: string } {
  const below = 'Spend changes by service are still shown below.'
  if (days === 0) return { title: 'No finished day checked yet', body: `No finished day is eligible for comparison yet. ${below}` }
  const title = days === null ? 'No unusual daily spend in the finished days checked'
    : days === 1 ? 'No unusual daily spend on the latest finished day'
      : `No unusual daily spend in up to the last ${days} finished days`
  return { title, body: `${someTooNew ? 'No day met the rule for the services checked.' : 'No day met the rule.'} ${below}` }
}

/** The "Open anomalies" card's line when nothing is open. */
export function checkedDaysLabel(days: number | null): string {
  if (days === null) return 'In the finished days checked'
  if (days === 0) return 'No finished day checked yet'
  return days === 1 ? 'Checked the latest finished day' : `Checked up to the last ${days} finished days`
}

/** Too-new services across the shown accounts, unique by raw name, in label order. */
export function tooNewServices(coverage: ReadonlyArray<AccountCoverage>): string[] {
  const names = new Set<string>()
  for (const c of coverage) for (const s of c.servicesTooNew ?? []) names.add(s.service)
  return [...names].sort((a, b) => serviceLabel(a).localeCompare(serviceLabel(b)))
}

/** "A, B and C". */
export function listLabel(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

// ─── Credits may have ended (state D; stage-a D15 + PR-1's credit evidence) ──

export interface CreditBanner {
  awsAccountId: string
  usageDay: string
  services: string[]
  /** "May" when every service's last credit month is the same month before usageDay; null otherwise. */
  lastCreditMonth: string | null
  sameMonth: boolean
}

/** Open days that could be the D15 pattern: 3+ services of one account on one day, each up from a usual daily spend at or under $0.00. */
export function creditBannerCandidates(days: ReadonlyArray<AnomalyDay>): Array<{ awsAccountId: string; usageDay: string; days: AnomalyDay[] }> {
  const byKey = new Map<string, AnomalyDay[]>()
  for (const d of days) {
    if (d.status !== 'open' || d.baseline >= ZERO) continue
    const key = `${d.awsAccountId}|${d.usageDay}`
    byKey.set(key, [...(byKey.get(key) ?? []), d])
  }
  return [...byKey.values()]
    .filter((ds) => new Set(ds.map((d) => d.service)).size >= 3)
    .map((ds) => ({ awsAccountId: ds[0].awsAccountId, usageDay: ds[0].usageDay, days: ds }))
    .sort((a, b) => b.usageDay.localeCompare(a.usageDay))
}

/**
 * The banner only when Cost Explorer recorded Credit lines against EVERY one
 * of those services before (PR-1 credit evidence 'recorded'). Unknown or
 * not-recorded evidence for any of them: no banner. Never inferred from spend.
 */
export function creditBanner(candidate: { awsAccountId: string; usageDay: string; days: AnomalyDay[] },
  evidence: ReadonlyMap<string, CreditEvidence | undefined>): CreditBanner | null {
  const services = [...new Set(candidate.days.map((d) => d.service))]
  const months: string[] = []
  for (const s of services) {
    const e = evidence.get(s)
    if (!e || e.state !== 'recorded') return null
    months.push(e.lastCreditMonth.slice(0, 7))
  }
  const same = months.every((m) => m === months[0])
  const dayMonth = candidate.usageDay.slice(0, 7)
  const before = same && months[0] < dayMonth
  return {
    awsAccountId: candidate.awsAccountId,
    usageDay: candidate.usageDay,
    services: services.sort((a, b) => serviceLabel(a).localeCompare(serviceLabel(b))),
    lastCreditMonth: before ? MONTH_NAMES[Number(months[0].slice(5, 7)) - 1] : null,
    sameMonth: same,
  }
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

export function creditBannerText(b: CreditBanner, account: string): { title: string; body: string } {
  const names = b.services.map(serviceLabel)
  const title = `${names.length} services rose together on ${dayLabel(b.usageDay)}: ${listLabel(names)} (${account})`
  const recorded = b.lastCreditMonth
    ? `Credits were last recorded against each of these services in ${b.lastCreditMonth}.`
    : 'Credits were recorded against each of these services before.'
  return { title, body: `${recorded} The increase may reflect credits ending rather than higher usage. Check your AWS credits before investigating usage.` }
}

// ─── Withdrawn (state E) ───────────────────────────────────────────────────

/**
 * A withdrawn day whose own spend didn't change (O-8): by less than half a
 * cent, or not in the two figures as shown. It was withdrawn because its
 * baseline moved, so nothing may say AWS revised the day.
 */
export function spendUnchanged(d: AnomalyDay): boolean {
  return d.revisedSpend !== null && sameSpend(d.revisedSpend, d.spend)
}

/** Two figures for one day's spend that differ by less than half a cent, or print the same. */
function sameSpend(a: number, b: number): boolean {
  return Math.abs(a - b) < ZERO || formatMoney(a) === formatMoney(b)
}

/** "AWS revised this day from $64.00 to $31.00, below the rule's threshold. Kept for your records." */
export function withdrawnSentence(d: AnomalyDay, flagFloor: { minAbove: number; minPct: number } = { minAbove: 5, minPct: 0.5 }): string {
  if (d.revisedSpend === null) return 'AWS revised this day and it no longer meets the rule. Kept for your records.'
  if (spendUnchanged(d)) return 'After a later check, this day no longer meets the rule. Kept for your records.'
  const above = d.revisedSpend - d.baseline
  const pct = d.baseline >= PCT_BASELINE_FLOOR ? above / d.baseline : null
  const belowFloor = above < flagFloor.minAbove || (pct !== null && pct < flagFloor.minPct)
  const reason = belowFloor ? "below the rule's threshold" : 'and it no longer meets the rule'
  return `AWS revised this day from ${formatMoney(d.spend)} to ${formatMoney(d.revisedSpend)}, ${reason}. Kept for your records.`
}

/**
 * A withdrawn group in the detail panel (fix round 2, S-2). AWS revised the
 * days and they no longer meet the rule, so the panel's current figures are
 * the revised ones; the figures and severity from when the days were flagged
 * appear only as history ("was $64.00, Medium"), never as current figures or
 * "so it is Medium".
 */
export function withdrawnPanelNote(days: ReadonlyArray<AnomalyDay>): string {
  if (days.some(spendUnchanged)) {
    return days.length === 1
      ? 'After a later check, this day no longer meets the rule. Kept for your records.'
      : 'After a later check, these days no longer meet the rule. Kept for your records.'
  }
  return days.length === 1
    ? 'AWS revised this day and it no longer meets the rule. Kept for your records.'
    : 'AWS revised these days and they no longer meet the rule. Kept for your records.'
}

/** Σ revised spend of a withdrawn group; null when any day's revised spend wasn't recorded. */
export function revisedTotal(days: ReadonlyArray<AnomalyDay>): number | null {
  return days.every((d) => d.revisedSpend !== null) ? sum(days.map((d) => d.revisedSpend as number)) : null
}

/** "How this was found" for a withdrawn group: past tense, the revised amounts, no original figure or severity. */
export function withdrawnHowFoundText(days: ReadonlyArray<AnomalyDay>, nextDay: { day: string; spend: number } | null): string {
  const parts: string[] = []
  if (days.length === 1) {
    const d = days[0]
    parts.push(`When it was flagged, ${dayLabel(d.usageDay)} was compared with the median of the 14 finished days before it (${formatMoney(d.baseline)}).`)
    parts.push(spendUnchanged(d) ? 'After a later check, it no longer meets the rule.' : d.revisedSpend === null
      ? 'AWS later revised the day, and it no longer meets the rule.'
      : `AWS later revised it to ${formatMoney(d.revisedSpend)}, and it no longer meets the rule.`)
  } else {
    const sameBaseline = days.every((d) => Math.abs(d.baseline - days[0].baseline) < ZERO)
    parts.push(sameBaseline
      ? `When they were flagged, each day was compared with the median of the 14 finished days before it (${formatMoney(days[0].baseline)}).`
      : 'When they were flagged, each day was compared with the median of the 14 finished days before it.')
    parts.push(days.some(spendUnchanged) ? 'After a later check, they no longer meet the rule.' : days.every((d) => d.revisedSpend !== null)
      ? `AWS later revised ${listLabel(days.map((d) => `${dayLabel(d.usageDay)} to ${formatMoney(d.revisedSpend as number)}`))}, and they no longer meet the rule.`
      : 'AWS later revised these days, and they no longer meet the rule.')
  }
  if (nextDay) parts.push(`${dayLabel(nextDay.day)} was ${formatMoney(nextDay.spend)} and was not flagged.`)
  return parts.join(' ')
}

/**
 * The chart of a withdrawn group: each of its days drawn at its revised spend
 * (PR-1's stored chart still holds the amount from when it was flagged). A day
 * without a recorded revised spend keeps the stored amount (PR-1 always
 * records one when it withdraws a day).
 */
export function withdrawnChartPoints(points: ReadonlyArray<ChartPoint>, days: ReadonlyArray<AnomalyDay>): ChartPoint[] {
  const revised = new Map(days.filter((d) => d.revisedSpend !== null).map((d) => [d.usageDay, d.revisedSpend as number]))
  return points.map((p) => (revised.has(p.date) ? { ...p, spend: revised.get(p.date) as number } : p))
}

/** The different statuses a withdrawn group's days had before (O-10), in day order. */
export function statusesBeforeWithdrawal(days: ReadonlyArray<AnomalyDay>): string[] {
  return [...new Set(days.map((d) => d.statusBeforeWithdrawal).filter((s) => s !== null))].map((s) => STATUS_LABEL[s])
}

/** The same as one phrase, for the panel's "Withdrawn Nov 24 · was Acknowledged"; null when none was recorded. */
export function statusBeforeWithdrawal(days: ReadonlyArray<AnomalyDay>): string | null {
  return listLabel(statusesBeforeWithdrawal(days)) || null
}

// ─── "Spend changes by service" (existing 90-day trend; no new request) ───

/** One GET /api/platform/costs/trend point, the fields read here. */
export interface TrendPoint {
  date: string
  reportState?: 'final' | 'updating' | 'not_reported'
  byService?: Array<{ service: string; amount: number }>
  /** Present only when the day's amounts are not all in USD (FD-7): none of them is shown. */
  currencyNotUsd?: true
}

export interface SpendChangeRow {
  service: string
  spend: number
  /** Mean of the 7 finished days before; null for a service charged on fewer of them ("New"). */
  average: number | null
  /** Finished days of history before the day, for "New". */
  newDays: number | null
  change: number | null
  pct: number | null
}

export interface SpendChanges {
  day: string
  rows: SpendChangeRow[]
}

const AVERAGE_DAYS = 7

/**
 * The latest finished day against the mean of the 7 finished days before it,
 * per raw SERVICE (a service without a group on a finished day spent $0.00).
 * A finished day is a 'final' point with byService ON OR BEFORE `through`
 * (pageFinishedThrough: PR-1's finished-through day for the connected
 * account); a later 'final' day may still be partly reported (B-1). null when
 * `through` is null or there is no finished day with 7 finished days before it.
 * Rows: services charged (|amount| ≥ $0.005) on the day or in its 7 days;
 * largest increases first, services too new for an average last.
 */
export function spendChanges(points: ReadonlyArray<TrendPoint>, through: string | null): SpendChanges | null {
  if (through === null) return null
  const finished = points.filter((p) => p.reportState === 'final' && Array.isArray(p.byService) && p.date.slice(0, 10) <= through)
  if (finished.length === 0) return null
  const last = finished[finished.length - 1]
  const byDate = new Map(finished.map((p) => [p.date, p]))
  const window: TrendPoint[] = []
  for (let i = AVERAGE_DAYS; i >= 1; i--) {
    const p = byDate.get(addDays(last.date, -i))
    if (!p) return null
    window.push(p)
  }
  const amount = (p: TrendPoint, s: string) => sum((p.byService ?? []).filter((g) => g.service === s).map((g) => g.amount))
  const firstCharge = (s: string) => finished.find((p) => Math.abs(amount(p, s)) >= ZERO)?.date ?? null
  const services = new Set<string>()
  for (const p of [last, ...window]) for (const g of p.byService ?? []) if (Math.abs(g.amount) >= ZERO) services.add(g.service)

  const rows: SpendChangeRow[] = [...services].map((service) => {
    const spend = amount(last, service)
    const first = firstCharge(service) as string
    if (first > window[0].date) {
      return { service, spend, average: null, newDays: daysBetween(first, last.date), change: null, pct: null }
    }
    const average = sum(window.map((p) => amount(p, service))) / AVERAGE_DAYS
    const change = spend - average
    return { service, spend, average, newDays: null, change, pct: average >= PCT_BASELINE_FLOOR ? change / average : null }
  })
  rows.sort((a, b) => {
    if (a.change === null || b.change === null) return (a.change === null ? 1 : 0) - (b.change === null ? 1 : 0) || b.spend - a.spend
    return b.change - a.change || a.service.localeCompare(b.service)
  })
  return { day: last.date, rows }
}

/** Below this a difference is float noise from averaging, not money (Cost Explorer sends at most 10 decimals). */
const NO_DIFFERENCE = 1e-9

/**
 * The words for a change too small to print as an amount (O-5), or null for
 * $0.01 and more. "No change" only when there is no difference and the two
 * figures beside it print the same; any other difference under $0.01 is said
 * ($0.15 against $0.16 can be $0.003 apart). Desktop and phone both use it.
 */
export function smallChangeLabel(row: SpendChangeRow): string | null {
  if (row.change === null || row.average === null) return null
  const size = Math.abs(row.change)
  if (size < NO_DIFFERENCE && formatMoney(row.spend) === formatMoney(row.average)) return 'No change'
  // Micro-dollars, so $0.03 against $0.02 (0.00999… as a float) is $0.01.
  return Math.round(size * 1e6) / 1e6 < 0.01 ? 'Less than $0.01' : null
}

/** "+$17.10 · +44%", "No change", "Less than $0.01", "+$10.00 · —". */
export function changeLabel(row: SpendChangeRow): string {
  if (row.change === null) return '—'
  const small = smallChangeLabel(row)
  if (small) return small
  return `${formatSignedMoney(row.change)} · ${formatPct(row.pct)}`
}

/** An increase worth the amber colour: at least $5 and 25 % (or no usual spend to compare with). */
export function isNotableIncrease(row: SpendChangeRow): boolean {
  return row.change !== null && row.change >= 5 && (row.pct === null || row.pct >= 0.25)
}

// ─── Detail chart through the latest finished day (fix round 1, F-8) ─────

/** PR-1's rule constants the chart's baseline line reads (backend config/cost-anomalies.ts). */
const CHART_BASELINE_DAYS = 14
const CHART_MIN_HISTORY_DAYS = 14
const TREND_DAY = /^\d{4}-\d{2}-\d{2}$/

function medianOf(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/**
 * The detail chart's points. The finding's stored chart (PR-1: the 30
 * finished days ending on the finding's day), then each later finished day
 * through the latest one, read from the 90-day cost trend the page already
 * loads, so the chart shows what happened after the flagged days. No request
 * is added.
 *
 * The trend is the exact series PR-1's detection reads (DAILY UnblendedCost
 * grouped by raw SERVICE, unclamped, for the organization's one active AWS
 * account; 409, so no data, when there is more than one). So it is extended
 * ONLY when the finding's account is that account (`trendAccountId`), and only
 * with the finding's own raw service. Anything else, an empty stored chart,
 * or a gap between the stored days and the trend's finished days returns the
 * stored chart unchanged.
 *
 * Appended days follow PR-1's series.ts and rule.ts baselineFor: finished =
 * reportState 'final' with a byService array, on or before `through` (PR-1's
 * finished-through day for the account, fix round 2 B-1); a finished day without the
 * service is $0.00; the baseline is the median of the 14 calendar days before
 * (all finished and on or after the service's first charge, with at least 14
 * finished days of history), else null.
 */
export function detailChartPoints(
  stored: ReadonlyArray<ChartPoint>,
  trend: ReadonlyArray<TrendPoint> | undefined,
  finding: { awsAccountId: string; service: string },
  trendAccountId: string | null,
  /** pageFinishedThrough: no day after it is drawn (B-1); null draws the stored chart only. */
  through: string | null,
): ChartPoint[] {
  const unchanged = [...stored]
  if (stored.length === 0 || !trend || trendAccountId === null || finding.awsAccountId !== trendAccountId || through === null) return unchanged

  const spendBy = new Map<string, number>()
  for (const p of trend) {
    const date = typeof p.date === 'string' ? p.date.slice(0, 10) : ''
    if (p.currencyNotUsd || p.reportState !== 'final' || !Array.isArray(p.byService) || !TREND_DAY.test(date) || date > through) continue
    let amount = spendBy.get(date) ?? 0
    for (const g of p.byService) if (g.service === finding.service && Number.isFinite(g.amount)) amount += g.amount
    spendBy.set(date, amount)
  }
  const finishedDays = [...spendBy.keys()].sort()
  const last = stored[stored.length - 1].date
  const after = finishedDays.filter((d) => d > last)
  if (after.length === 0 || after.some((d, i) => d !== addDays(last, i + 1))) return unchanged

  const firstCharge = finishedDays.find((d) => Math.abs(spendBy.get(d) as number) >= ZERO) ?? null
  const baselineFor = (d: string): number | null => {
    if (firstCharge === null) return null
    if (finishedDays.filter((x) => x >= firstCharge && x < d).length < CHART_MIN_HISTORY_DAYS) return null
    const window = Array.from({ length: CHART_BASELINE_DAYS }, (_, i) => addDays(d, i - CHART_BASELINE_DAYS))
    if (!window.every((x) => spendBy.has(x) && x >= firstCharge)) return null
    return medianOf(window.map((x) => spendBy.get(x) as number))
  }
  return [...unchanged, ...after.map((date) => ({ date, spend: spendBy.get(date) as number, baseline: baselineFor(date) }))]
}

/**
 * The first day after a group, for "{day} was {spend} and was not flagged."
 * Only for the connected account (the trend is its series), only when that
 * day is on or before `through` (pageFinishedThrough: PR-1 evaluated it, B-1),
 * is a 'final' trend point with byService, and no non-withdrawn day of the
 * same account and service is stored for it. Otherwise null: no sentence.
 */
export function nextUnflaggedDay(
  group: Pick<AnomalyGroup, 'awsAccountId' | 'service' | 'lastDay'>,
  trend: ReadonlyArray<TrendPoint> | undefined,
  days: ReadonlyArray<AnomalyDay>,
  connectedAccountId: string | null,
  through: string | null,
): { day: string; spend: number } | null {
  if (!trend || through === null || group.awsAccountId !== connectedAccountId) return null
  const day = addDays(group.lastDay, 1)
  if (day > through) return null
  const flaggedNext = days.some((d) => d.awsAccountId === group.awsAccountId && d.service === group.service && d.usageDay === day && d.status !== 'withdrawn')
  const p = trend.find((x) => x.date === day)
  if (flaggedNext || !p || p.currencyNotUsd || p.reportState !== 'final' || !p.byService) return null
  return { day, spend: p.byService.filter((g) => g.service === group.service).reduce((s, g) => s + g.amount, 0) }
}

// ─── Detail: "How this was found" and history ─────────────────────────────

export interface Floors { minAbove: number; minPct: number }
export interface Thresholds { flag: Floors; medium: Floors; high: Floors }
export const DEFAULT_THRESHOLDS: Thresholds = { flag: { minAbove: 5, minPct: 0.5 }, medium: { minAbove: 25, minPct: 1 }, high: { minAbove: 100, minPct: 2 } }

export function thresholdsOf(raw: unknown): Thresholds {
  const r = raw as Partial<Record<keyof Thresholds, Partial<Floors>>> | null | undefined
  const floor = (k: keyof Thresholds): Floors => {
    const v = r?.[k]
    return typeof v?.minAbove === 'number' && typeof v?.minPct === 'number' ? { minAbove: v.minAbove, minPct: v.minPct } : DEFAULT_THRESHOLDS[k]
  }
  return { flag: floor('flag'), medium: floor('medium'), high: floor('high') }
}

function floorText(f: Floors): string {
  return `${formatMoney(f.minAbove).replace(/\.00$/, '')} and ${Math.round(f.minPct * 100)}% above`
}

function severityReason(severity: AnomalySeverity, t: Thresholds): string {
  return severity === 'high' ? floorText(t.high) : severity === 'medium' ? floorText(t.medium) : floorText(t.flag)
}

function dollarFloor(severity: AnomalySeverity, t: Thresholds): string {
  return formatMoney((severity === 'high' ? t.high : severity === 'medium' ? t.medium : t.flag).minAbove).replace(/\.00$/, '')
}

function dayFigure(d: AnomalyDay): string {
  return d.abovePct === null
    ? `${formatMoney(d.above)} above`
    : `${formatMoney(d.above)} (${formatPctPlain(d.abovePct)}) above`
}

/**
 * Built only from the stored numbers (no AI): the baseline, each day's amount
 * and percent above, the floors its severity cleared, and why the days are one row.
 * `nextDay` is the first finished day after the group when the page knows it.
 */
/**
 * `compact` (the phone page, mock PhoneDetail): a group's per-day figures are left to the Days list above it, so
 * one sentence says they all met the same severity's floor ("All three were at least $100 and 200% above, so each
 * is High."). Days of different severities keep the full sentence, which names each one.
 */
export function howFoundText(days: AnomalyDay[], t: Thresholds, nextDay: { day: string; spend: number } | null, compact = false): string {
  const sameBaseline = days.every((d) => Math.abs(d.baseline - days[0].baseline) < ZERO)
  const allPctNa = days.every((d) => d.abovePct === null)
  const parts: string[] = []
  if (days.length === 1) {
    const d = days[0]
    parts.push(`${dayLabel(d.usageDay)} was compared with the median of the 14 finished days before it (${formatMoney(d.baseline)}).`)
    parts.push(d.abovePct === null
      ? `It was ${dayFigure(d)}. The median was under $0.01, so only the dollar floor applies: at least ${dollarFloor(d.severity, t)} above, so it is ${SEVERITY_LABEL[d.severity]}.`
      : `It was ${dayFigure(d)}, at least ${severityReason(d.severity, t)}, so it is ${SEVERITY_LABEL[d.severity]}.`)
  } else if (compact && days.every((d) => d.severity === days[0].severity)) {
    parts.push(sameBaseline
      ? `Each day was compared with the median of the 14 finished days before it (${formatMoney(days[0].baseline)}).`
      : 'Each day was compared with the median of the 14 finished days before it.')
    const who = days.length === 2 ? 'Both' : days.length === 3 ? 'All three' : `All ${days.length}`
    const floor = allPctNa ? `${dollarFloor(days[0].severity, t)} above` : severityReason(days[0].severity, t)
    parts.push(`${who} were at least ${floor}, so each is ${SEVERITY_LABEL[days[0].severity]}.`)
  } else {
    parts.push(sameBaseline
      ? `Each day was compared with the median of the 14 finished days before it (${formatMoney(days[0].baseline)}).`
      : 'Each day was compared with the median of the 14 finished days before it.')
    const figures = days.map((d, i) => {
      const base = sameBaseline ? '' : ` its ${formatMoney(d.baseline)} median`
      const fig = d.abovePct === null ? `${formatMoney(d.above)}` : `${formatMoney(d.above)} (${formatPctPlain(d.abovePct)})`
      return i === 0 ? `${dayLabel(d.usageDay)} was ${fig} above${base}` : `${dayLabel(d.usageDay)} ${fig}${base ? ` above${base}` : ''}`
    })
    const sameSeverity = days.every((d) => d.severity === days[0].severity)
    const severityText = sameSeverity
      ? (allPctNa ? `each at least ${dollarFloor(days[0].severity, t)} above, so each is ${SEVERITY_LABEL[days[0].severity]}`
        : `each at least ${severityReason(days[0].severity, t)}, so each is ${SEVERITY_LABEL[days[0].severity]}`)
      : listLabel(days.map((d) => `${dayLabel(d.usageDay)} is ${SEVERITY_LABEL[d.severity]}`))
    parts.push(`${listLabel(figures)}, ${severityText}.`)
    parts.push('They are grouped because they are consecutive.')
  }
  if (nextDay) parts.push(`${dayLabel(nextDay.day)} was ${formatMoney(nextDay.spend)} and was not flagged.`)
  return parts.join(' ')
}

/** The source line's credit sentence (D15 as PR-1 rules it): only from credit evidence, never from spend. */
export function creditSentence(evidence: CreditEvidence, creditNote: string | null, service: string, since: string | null): string | null {
  if (evidence.state === 'recorded') return creditNote
  if (evidence.state === 'not_recorded') {
    return since
      ? `No credits were recorded against ${serviceLabel(service)} since ${dayLabel(since)}.`
      : `No credits were recorded against ${serviceLabel(service)} in the months DevControl read.`
  }
  return null
}

export interface HistoryLine { at: string; text: string; muted?: boolean }

const USER_VERB: Partial<Record<AnomalyStatus, string>> = {
  acknowledged: 'Acknowledged', resolved: 'Marked resolved', not_anomaly: 'Marked not an anomaly', open: 'Reopened',
}

/**
 * The system entries where the day's own spend had changed, so only those say
 * "AWS revised" (review L-1): a day can also leave or meet the rule because its
 * baseline moved. Each entry's recorded spend is compared with the spend before
 * it: for a withdrawal, the flagged figure (the last one for a day withdrawn
 * now, else the one it was first flagged or last requalified with); for a day
 * that meets the rule again, the withdrawal's. A figure that isn't recorded
 * never counts as a change.
 */
function revisedEntries(sorted: ReadonlyArray<HistoryEntry>, days: ReadonlyArray<AnomalyDay>, firstSpend: ReadonlyMap<string, number>): Set<HistoryEntry> {
  const out = new Set<HistoryEntry>()
  for (const d of days) {
    const mine = sorted.filter((e) => e.dayId === d.id && e.actor === 'system')
    const lastWithdrawal = d.status === 'withdrawn' ? mine.filter((e) => e.reason === 'no_longer_qualifies').pop() : undefined
    let before: number | null = firstSpend.get(d.id) ?? null
    for (const e of mine) {
      if (e.reason !== 'no_longer_qualifies' && e.reason !== 'requalified') continue
      const recorded = typeof e.details?.spend === 'number' ? e.details.spend : null
      const from = e === lastWithdrawal ? d.spend : before
      const to = recorded ?? (e === lastWithdrawal ? d.revisedSpend : null)
      if (from !== null && to !== null && !sameSpend(from, to)) out.add(e)
      before = to
    }
  }
  return out
}

/**
 * The group's history, oldest first. One user action across several days (a
 * group action: one call per day) is one line; detection of a later day of the
 * group is "<day> added to this anomaly".
 */
export function historyLines(entries: ReadonlyArray<HistoryEntry>, days: ReadonlyArray<AnomalyDay>,
  nameOf: (actor: string) => string, compact: boolean, firstSpend: ReadonlyMap<string, number> = new Map()): HistoryLine[] {
  const dayOf = new Map(days.map((d) => [d.id, d.usageDay]))
  // S-2: a withdrawn day's figures from when it was flagged are history only.
  const wasOf = new Map(days.filter((d) => d.status === 'withdrawn').map((d) => [d.id, ` · was ${formatMoney(d.spend)}, ${SEVERITY_LABEL[d.severity]}`]))
  const mine = entries.filter((e) => dayOf.has(e.dayId)).sort((a, b) => a.at.localeCompare(b.at))
  const revised = revisedEntries(mine, days, firstSpend)
  const firstDay = [...dayOf.values()].sort()[0]
  const lines: HistoryLine[] = []
  const merged: Array<{ e: HistoryEntry; dayIds: string[] }> = []
  for (const e of mine) {
    const prev = merged[merged.length - 1]
    if (prev && e.actor !== 'system' && prev.e.actor === e.actor && prev.e.to === e.to
      && Math.abs(Date.parse(e.at) - Date.parse(prev.e.at)) < 120_000) {
      prev.dayIds.push(e.dayId)
      continue
    }
    merged.push({ e, dayIds: [e.dayId] })
  }
  for (const { e, dayIds } of merged) {
    const day = dayOf.get(e.dayId) as string
    let text: string
    if (e.actor === 'system') {
      if (e.reason === 'detected') {
        text = (day === firstDay ? `Flagged once ${dayLabel(day)} was finished` : compact ? `${dayLabel(day)} added` : `${dayLabel(day)} added to this anomaly`)
          + (wasOf.get(e.dayId) ?? '')
      } else if (e.reason === 'no_longer_qualifies') {
        text = revised.has(e)
          ? `AWS revised ${dayLabel(day)}; it no longer meets the rule (withdrawn)`
          : `After a later check, ${dayLabel(day)} no longer meets the rule (withdrawn)`
      } else if (e.reason === 'requalified') {
        text = revised.has(e) ? `AWS revised ${dayLabel(day)}; it meets the rule again` : `After a later check, ${dayLabel(day)} meets the rule again.`
      } else {
        text = `${STATUS_LABEL[e.to]} (${dayLabel(day)})`
      }
    } else {
      const verb = USER_VERB[e.to] ?? STATUS_LABEL[e.to]
      const scope = dayIds.length === days.length ? '' : ` · ${listLabel(dayIds.map((id) => dayLabel(dayOf.get(id) as string)))}`
      text = `${verb} by ${nameOf(e.actor)}${scope}${e.note ? `: “${e.note}”` : ''}`
    }
    lines.push({ at: e.at, text })
  }
  return lines
}

// ─── Actions (one call per day; partial failure reported day by day) ──────

export const ACTIONS = [
  { action: 'acknowledge', label: 'Acknowledge', to: 'acknowledged', from: ['open'] },
  { action: 'resolve', label: 'Mark resolved', to: 'resolved', from: ['open', 'acknowledged'] },
  { action: 'not-anomaly', label: 'Not an anomaly', to: 'not_anomaly', from: ['open', 'acknowledged', 'resolved'] },
] as const
export type ActionSpec = (typeof ACTIONS)[number]

/** The actions a group's status allows (withdrawn and not_anomaly allow none). */
export function actionsFor(status: AnomalyStatus): ActionSpec[] {
  return ACTIONS.filter((a) => (a.from as readonly string[]).includes(status))
}

/** `conflict`: the API answered 409 (the day's status no longer allows the action), so trying again can't change it. */
export interface DayOutcome { day: string; ok: boolean; reason?: string; conflict?: boolean }

/** One honest sentence for a group action: which days changed and which didn't. Never a success when any day failed. */
export function actionResultText(spec: ActionSpec, outcomes: DayOutcome[]): { ok: boolean; text: string } {
  const done = outcomes.filter((o) => o.ok).map((o) => dayLabel(o.day))
  const failed = outcomes.filter((o) => !o.ok)
  const verb = spec.to === 'acknowledged' ? 'Acknowledged' : spec.to === 'resolved' ? 'Marked resolved' : 'Marked not an anomaly'
  if (failed.length === 0) return { ok: true, text: `${verb}: ${listLabel(done)}.` }
  const failedText = failed.map((o) => `${dayLabel(o.day)} (${o.reason ?? 'not changed'})`)
  const head = done.length ? `${verb}: ${listLabel(done)}. ` : ''
  return { ok: false, text: `${head}Not changed: ${listLabel(failedText)}. Nothing else was changed${failed.every((o) => o.conflict) ? '' : '; try again'}.` }
}

/** Why one day's call failed, in words. */
export function failureReason(status: number | null, currentStatus?: string): string {
  if (status === 409) return currentStatus && currentStatus in STATUS_LABEL ? `it is already ${STATUS_LABEL[currentStatus as AnomalyStatus].toLowerCase()}` : 'its status changed meanwhile'
  if (status === 403) return "your role can't change statuses"
  if (status === 404) return 'not found'
  return "the request didn't complete"
}

// ─── "Where to look" ───────────────────────────────────────────────────────

/** Services DevControl lists as resources, and what to check for each. */
const LOOK: Record<string, string> = {
  'Amazon Elastic Compute Cloud - Compute': "new or larger instances, or a job that didn't stop",
  'Amazon Relational Database Service': 'new or larger database instances, more storage or snapshots',
  'Amazon Simple Storage Service': 'new buckets, more stored data or more requests',
  'AWS Lambda': 'more invocations or longer-running functions',
  'Amazon DynamoDB': 'more reads and writes, or larger tables',
  'Amazon Elastic Container Service': 'more tasks or larger task sizes',
  'Amazon Elastic Kubernetes Service': 'new clusters or larger node groups',
  'Amazon ElastiCache': 'new or larger cache nodes',
  'Amazon CloudFront': 'more requests or data served',
  'Amazon API Gateway': 'more API requests',
  'Amazon Elastic Load Balancing': 'new load balancers or more traffic',
  'Amazon Virtual Private Cloud': 'new NAT gateways, endpoints or public IPv4 addresses',
}

/** null for services DevControl doesn't list as resources (tax, support, data transfer, Savings Plans, Marketplace, …). */
export function whereToLook(service: string): string | null {
  return LOOK[service] ?? null
}

export const COST_EXPLORER_URL = 'https://console.aws.amazon.com/cost-management/home#/cost-explorer'
