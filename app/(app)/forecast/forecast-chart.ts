/**
 * The Forecast chart's data (F1 §3.3), from the one forecast: no figure is
 * computed here, only selected and labelled.
 *   - True $ per day: each row is one day's amount, never multiplied into a
 *     monthly run rate.
 *   - History: the last 30 finished days (net, may be below $0), ending on the
 *     last finished day the backend used.
 *   - Projection: every predicted day after it, through the end of the "Next
 *     30 days" window (today .. today+29, the same window as the 30-day card).
 *   - The y axis always includes $0, and goes below it when a finished day did.
 *   - No uncertainty band.
 * Lives outside page.tsx because Next.js only allows a page's own exports there.
 */
import type { CostForecast } from '@/types/forecast.types'
import { forecastDay, formatRecordedUsd, MINUS } from '@/lib/forecast-money'

/** Finished days of history the chart shows. */
export const CHART_HISTORY_DAYS = 30

export interface ForecastChartRow {
  /** YYYY-MM-DD (UTC). */
  key: string
  /** "Nov 12": the x-axis category. */
  label: string
  /** A finished day's net, $ per day. */
  historical: number | null
  /** A day the backend filled with the average (actual: false): an estimate, not spend. */
  estimated: number | null
  /** The projection, $ per day (also on the last finished day, to join the lines, when that day is not below $0). */
  predicted: number | null
}

export interface ForecastChart {
  rows: ForecastChartRow[]
  /** Finished (actual) days drawn. */
  historyDays: number
  lastFinishedLabel: string
  todayLabel: string
  windowEndLabel: string
  /** "Nov 30 – Dec 29": the Next 30 days window. */
  windowText: string
  /** Finished days below $0 in view, lowest first. */
  creditDays: { label: string; value: number }[]
  yTicks: number[]
  yTicksCompact: number[]
  yDomain: [number, number]
  xTicks: string[]
  xTicksCompact: string[]
}

const DAY_MS = 86_400_000
const key = (d: Date | string) => new Date(d).toISOString().slice(0, 10)
const addDays = (k: string, n: number) => key(new Date(Date.parse(`${k}T00:00:00Z`) + n * DAY_MS))
/** A credit day on the chart: at least one cent below $0 (the same rule as the backend's evidence). */
const CREDIT_BELOW = -0.005

/** The forecast's Next 30 days window as YYYY-MM-DD keys (start = today). */
export function next30Window(forecast: CostForecast): { start: string; end: string } {
  if (forecast.next30Days) return { start: key(forecast.next30Days.start), end: key(forecast.next30Days.end) }
  const start = forecast.forecastStartDate ? key(forecast.forecastStartDate) : key(forecast.predictions[0]?.date ?? forecast.historicalEndDate)
  return { start, end: addDays(start, 29) }
}

/** The 1, 2, 2.5, 5 x 10^n step at or above `raw`. */
function niceStep(raw: number): number {
  const x = Math.max(raw, 0.01)
  const pow = 10 ** Math.floor(Math.log10(x))
  const n = x / pow
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * pow
}
const tidy = (v: number) => Math.round(v * 1e9) / 1e9

/**
 * Y ticks for $/day values: $0, then steps up to the top. Below $0 only when a
 * value is: half a step when that covers it, else whole steps. The step comes
 * from the larger side of $0, so neither side has more than three steps: a
 * small account with one large credit (-$25 beside $0.61 a day) keeps a
 * readable axis (review S-3).
 */
export function yAxisTicks(values: number[]): { ticks: number[]; compact: number[]; domain: [number, number] } {
  const max = Math.max(0, ...values)
  const min = Math.min(0, ...values)
  const step = niceStep(Math.max(max, -min) / 3)
  const top = tidy(Math.max(step, Math.ceil(tidy(max / step)) * step))
  const ticks: number[] = []
  for (let v = 0; v <= top + 1e-9; v = tidy(v + step)) ticks.push(v)
  let bottom = 0
  if (min < 0) {
    if (-min <= step / 2) {
      bottom = tidy(-step / 2)
      ticks.unshift(bottom)
    } else {
      const n = Math.ceil(tidy(-min / step))
      for (let i = 1; i <= n; i++) ticks.unshift(tidy(-i * step))
      bottom = tidy(-n * step)
    }
  }
  const compact = [...(bottom < 0 ? [bottom] : []), 0, top]
  return { ticks, compact, domain: [bottom, top] }
}

const shortNumber = (n: number) => String(Math.round(n * 100) / 100)

/**
 * A y-axis tick's text (review S-2): short enough to fit the axis at any
 * account size, and never losing its minus sign. An axis whose largest tick
 * is under $100 keeps cents ("−$0.25", as the approved mock); from $100 a tick
 * is whole dollars ("$750", "−$500"), from $1,000 thousands ("−$1k",
 * "$2.5k"), from $1,000,000 millions. Tooltips and cards keep two-decimal money.
 */
export function formatYAxisTick(value: number, ticks: number[]): string {
  const scale = Math.max(0, ...ticks.map(Math.abs))
  if (scale < 100) return formatRecordedUsd(value)
  const abs = Math.abs(value)
  if (abs === 0) return '$0'
  const sign = value < 0 ? MINUS : ''
  if (abs < 1000) return `${sign}$${Math.round(abs)}`
  if (abs < 1_000_000) return `${sign}$${shortNumber(abs / 1000)}k`
  return `${sign}$${shortNumber(abs / 1_000_000)}M`
}

/** The y axis's width for its tick texts (about 7.2 px a character at the 12 px chart text, plus the tick line), never under 56 px. */
export function yAxisWidth(labels: string[]): number {
  return Math.max(56, Math.ceil(Math.max(0, ...labels.map((l) => l.length)) * 7.2) + 12)
}

export function buildForecastChart(forecast: CostForecast, historyDays: number = CHART_HISTORY_DAYS): ForecastChart {
  const lastFinished = key(forecast.historicalEndDate)
  const firstShown = addDays(lastFinished, -(historyDays - 1))
  const window = next30Window(forecast)

  const rows: ForecastChartRow[] = forecast.historicalData
    .filter((p) => key(p.date) >= firstShown && key(p.date) <= lastFinished)
    .map((p) => {
      const estimate = p.actual === false
      return { key: key(p.date), label: forecastDay(p.date), historical: estimate ? null : p.value, estimated: estimate ? p.value : null, predicted: null }
    })

  // Join the projection to the last finished day, unless that day is below $0:
  // the projected line never goes below $0, even for its first segment.
  const last = rows[rows.length - 1]
  if (last && last.key === lastFinished && last.historical !== null && last.historical >= 0) last.predicted = last.historical

  for (const p of forecast.predictions) {
    const k = key(p.date)
    if (k <= lastFinished || k > window.end) continue
    rows.push({ key: k, label: forecastDay(p.date), historical: null, estimated: null, predicted: p.value })
  }

  const values = rows.flatMap((r) => [r.historical, r.estimated, r.predicted]).filter((v): v is number => v !== null)
  const { ticks, compact, domain } = yAxisTicks(values)

  const at = (k: string) => rows.find((r) => r.key === k)?.label
  const todayLabel = at(window.start) ?? forecastDay(`${window.start}T00:00:00Z`)
  const lastIndex = rows.findIndex((r) => r.key === lastFinished)
  const pick = (i: number) => rows[Math.max(0, Math.min(rows.length - 1, i))]?.label
  const xTicks = [...new Set([
    pick(0),
    pick(Math.floor(lastIndex / 2)),
    pick(lastIndex),
    pick(Math.floor((lastIndex + rows.length - 1) / 2)),
    pick(rows.length - 1),
  ].filter((l): l is string => !!l))]

  const creditDays = rows
    .filter((r) => r.historical !== null && r.historical <= CREDIT_BELOW)
    .map((r) => ({ label: r.label, value: r.historical as number }))
    .sort((a, b) => a.value - b.value)

  return {
    rows,
    historyDays: rows.filter((r) => r.historical !== null).length,
    lastFinishedLabel: forecastDay(forecast.historicalEndDate),
    todayLabel,
    windowEndLabel: at(window.end) ?? forecastDay(`${window.end}T00:00:00Z`),
    windowText: `${forecastDay(`${window.start}T00:00:00Z`)} – ${forecastDay(`${window.end}T00:00:00Z`)}`,
    creditDays,
    yTicks: ticks,
    yTicksCompact: compact,
    yDomain: domain,
    xTicks,
    xTicksCompact: [...new Set([pick(0), todayLabel, pick(rows.length - 1)].filter((l): l is string => !!l))],
  }
}

/** The forecast method as the summary's tag: the ensemble's three parts each extend a straight-line trend. */
export function forecastMethodLabel(method: string): string {
  switch (method) {
    case 'moving_average': return 'Moving average'
    case 'exponential_smoothing': return 'Exponential smoothing'
    default: return 'Linear trend'
  }
}
