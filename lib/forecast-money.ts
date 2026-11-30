/**
 * Money and date text for the Forecast page (F1 §8). Always US dollars to
 * the cent, en-US whatever the browser locale (formatUsdCents), never a bare
 * toLocaleString(). A recorded (finished-day) amount and a projected one read
 * differently below a cent:
 *   - recorded: a positive amount under half a cent is "<$0.01" (there was
 *     spend); one that rounds to zero otherwise is "$0.00", never "-$0.00";
 *   - projected: under half a cent is "$0.00", an estimate (never "<$0.01",
 *     and never "—", which means no figure).
 * Below zero uses a true minus sign ("−$0.08"), as the approved mock does.
 * A missing or non-finite amount is "—", never "$NaN".
 */
import { formatUsdCents } from '@/lib/utils'

export const MINUS = '−'

const withMinus = (text: string) => (text.startsWith('-') ? MINUS + text.slice(1) : text)

/** A finished day's (or other recorded) net amount. */
export function formatRecordedUsd(amount: number | null | undefined): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—'
  if (amount > 0 && amount < 0.005) return '<$0.01'
  return withMinus(formatUsdCents(Math.abs(amount) < 0.005 ? 0 : amount))
}

/** A projected amount (the projection is floored at $0): "$0.00" under half a cent, an estimate. */
export function formatProjectedUsd(amount: number | null | undefined): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—'
  return formatUsdCents(amount < 0.005 ? 0 : amount)
}

/** A signed change ("+$3.20", "−$1.05", "$0.00"); "—" when missing. */
export function formatSignedUsd(amount: number | null | undefined): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '—'
  if (Math.abs(amount) < 0.005) return '$0.00'
  return amount > 0 ? `+${formatUsdCents(amount)}` : withMinus(formatUsdCents(amount))
}

/** "Nov 12": a UTC day. */
export function forecastDay(d: Date | string): string {
  return new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}
