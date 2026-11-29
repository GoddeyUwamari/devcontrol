/**
 * The spend tile's sparkline (match-mock item 7): this month's daily values to
 * date, in the month's UTC days (Cost Explorer's own day boundary).
 *
 * - Each value is the day's netTotal (after credits and refunds, PR B1): never
 *   the clamped segments or their `total` (negative per-service amounts shown
 *   as $0), so the line is the real net.
 * - A day Cost Explorer has not reported yet (isNotReportedYet) is omitted, not
 *   drawn as $0; so is a day without a net (an older backend's point).
 * - Fewer than two days: no sparkline (null). No forecast or projection.
 *
 * Pure and in its own module (a Next.js page may export only its component).
 */
import { isNotReportedYet, type TrendReportFields } from '@/lib/cost-trend-basis'

export type SparklineDay = { date: string; netTotal?: number | null } & TrendReportFields

/** `month` is "YYYY-MM" (UTC). Returns the days' nets in date order, or null when there is nothing to draw. */
export function spendSparklineValues(points: readonly SparklineDay[], month: string): number[] | null {
  const values = points
    .filter((p) => typeof p.date === 'string' && p.date.slice(0, 7) === month)
    .filter((p) => !isNotReportedYet(p))
    .filter((p): p is SparklineDay & { netTotal: number } => typeof p.netTotal === 'number' && Number.isFinite(p.netTotal))
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((p) => p.netTotal)
  return values.length >= 2 ? values : null
}

/** The SVG path for `values` in a width × height box (the mock's 300 × 40), with a 2px inset so the stroke is never cut. */
export function sparklinePath(values: readonly number[], width = 300, height = 40): string {
  const min = Math.min(...values)
  const max = Math.max(...values)
  const range = max - min || 1
  const inset = 2
  const step = width / (values.length - 1)
  return values
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)} ${(inset + (1 - (v - min) / range) * (height - inset * 2)).toFixed(1)}`)
    .join(' ')
}
