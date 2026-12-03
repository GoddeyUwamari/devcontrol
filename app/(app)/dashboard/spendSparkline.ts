/**
 * The spend tile's sparkline (launch fix 9, founder Dec 3; replaces match-mock
 * item 7's month-to-date line): daily spend over the last 14 COMPLETE days,
 * crossing month boundaries, from the cost trend's own 30-day series (the
 * chart's request and cache entry; no request of its own).
 *
 * - Each value is the day's netTotal (after credits and refunds, PR B1), the
 *   same daily net the cost trend chart's tooltip Total reads: never the
 *   clamped segments or their `total` (a sum of $0-floored amounts).
 * - Complete: a day AWS Cost Explorer reports as final (reportState 'final';
 *   an older backend's point without reportState, only when it says
 *   provisional false), before today (UTC). Days still updating, days not
 *   reported yet and today are left out, never drawn as $0.
 * - History starts at the first day with a Cost Explorer line item: the empty
 *   days before it are not $0 days of spend, so they are never counted or
 *   drawn (no padding). A reported $0 after it is a real $0 and stays.
 * - Fewer than 7 complete days: no line, the note instead.
 * - The y-scale starts at $0 (sparklinePath). No forecast or projection.
 *
 * Pure and in its own module (a Next.js page may export only its component).
 */
import type { TrendReportFields } from '@/lib/cost-trend-basis'
import { trendDateLabel } from '@/components/dashboard/cost-trend-window'

export type SparklineDay = { date: string; netTotal?: number | null } & TrendReportFields

/** Days on the line at most. */
export const SPARKLINE_DAYS = 14
/** Fewer complete days than this: no line. */
export const SPARKLINE_MIN_DAYS = 7
export const SPARKLINE_TOO_FEW_NOTE = 'Daily trend shows once AWS has 7 complete days of costs'

export type SpendSparkline =
  | { kind: 'line'; values: number[]; caption: string; first: string; last: string }
  | { kind: 'too_few'; note: string }

function isComplete(p: SparklineDay, today: string): boolean {
  if (p.date.slice(0, 10) >= today) return false
  if (p.reportState !== undefined) return p.reportState === 'final'
  return p.provisional === false
}

/**
 * The last up-to-14 complete days' nets (oldest first) with their caption, or
 * the too-few note; `today` is the UTC day (YYYY-MM-DD).
 */
export function spendSparkline(points: readonly SparklineDay[], today: string): SpendSparkline {
  const days = points
    .filter((p) => typeof p.date === 'string' && p.date.length >= 10)
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date))
  // History starts at the first day with a line item (an older backend without lineItems: its first day).
  const start = days.findIndex((p) => p.lineItems === undefined || p.lineItems > 0)
  const complete = (start < 0 ? [] : days.slice(start))
    .filter((p) => isComplete(p, today))
    .filter((p): p is SparklineDay & { netTotal: number } => typeof p.netTotal === 'number' && Number.isFinite(p.netTotal))
    .slice(-SPARKLINE_DAYS)
  if (complete.length < SPARKLINE_MIN_DAYS) return { kind: 'too_few', note: SPARKLINE_TOO_FEW_NOTE }
  const first = complete[0].date.slice(0, 10)
  const last = complete[complete.length - 1].date.slice(0, 10)
  return {
    kind: 'line',
    values: complete.map((p) => p.netTotal),
    caption: `Daily spend · last ${complete.length} complete days (${trendDateLabel(first, false)} – ${trendDateLabel(last, false)})`,
    first,
    last,
  }
}

/**
 * The SVG path for `values` in a width × height box (the mock's 300 × 40), the
 * scale from $0 (a credit day below $0 lowers the floor to it) to the highest
 * day, with a 2px inset so the stroke is never cut. All $0: a line on the baseline.
 */
export function sparklinePath(values: readonly number[], width = 300, height = 40): string {
  const min = Math.min(0, ...values)
  const max = Math.max(0, ...values)
  const range = max - min || 1
  const inset = 2
  const step = values.length > 1 ? width / (values.length - 1) : 0
  return values
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)} ${(inset + (1 - (v - min) / range) * (height - inset * 2)).toFixed(1)}`)
    .join(' ')
}
