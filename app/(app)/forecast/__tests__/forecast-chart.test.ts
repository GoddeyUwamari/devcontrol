/**
 * F1 §3.3: the Forecast chart plots the forecast's own values in true $ per
 * day: the last 30 finished days (net, a credit day below $0) and the
 * projection through the end of the "Next 30 days" window, which is the
 * 30-day card's window. No ×30 run rate, no uncertainty band; the y axis
 * includes $0 and goes below it for a credit day.
 */
import { describe, expect, it } from 'vitest'
import { buildForecastChart, formatYAxisTick, forecastMethodLabel, yAxisTicks, yAxisWidth } from '../forecast-chart'
import { f1Forecast } from './f1-fixture'

const key = (d: Date) => d.toISOString().slice(0, 10)

describe('buildForecastChart', () => {
  const forecast = f1Forecast()
  const chart = buildForecastChart(forecast)

  it('history: the last 30 finished days (Oct 30 .. Nov 28), each the finished day\'s own net amount ($ per day)', () => {
    const history = chart.rows.filter((r) => r.historical !== null)
    expect(history).toHaveLength(30)
    expect([history[0].key, history.at(-1)!.key]).toEqual(['2026-10-30', '2026-11-28'])
    for (const row of history) {
      const source = forecast.historicalData.find((p) => key(p.date) === row.key)!
      expect([row.key, row.historical]).toEqual([row.key, source.value])
    }
    expect(chart.historyDays).toBe(30)
  })

  it('a credit day stays below $0 on the chart, and the axis reaches below $0 to show it', () => {
    expect(chart.rows.find((r) => r.key === '2026-11-13')!.historical).toBe(-0.08)
    expect(chart.creditDays).toEqual([{ label: 'Nov 13', value: -0.08 }])
    expect(chart.yDomain[0]).toBeLessThanOrEqual(-0.08)
    expect(chart.yTicks).toEqual([-0.25, 0, 0.5, 1, 1.5])
    expect(chart.yTicksCompact).toEqual([-0.25, 0, 1.5])
  })

  it('projection: each predicted day\'s own value ($ per day), from Nov 29 to the end of the 30-day window, never below $0', () => {
    const projected = chart.rows.filter((r) => r.historical === null && r.predicted !== null)
    expect([projected[0].key, projected.at(-1)!.key]).toEqual(['2026-11-29', '2026-12-29'])
    for (const row of projected) {
      const source = forecast.predictions.find((p) => key(p.date) === row.key)!
      expect([row.key, row.predicted]).toEqual([row.key, source.value])
    }
    expect(chart.rows.every((r) => r.predicted === null || r.predicted >= 0)).toBe(true)
  })

  it('the shaded "Next 30 days" is the 30-day card\'s window: its projected days sum to predicted30Day exactly', () => {
    expect(chart.todayLabel).toBe('Nov 30')
    expect(chart.windowEndLabel).toBe('Dec 29')
    expect(chart.windowText).toBe('Nov 30 – Dec 29')
    const inWindow = chart.rows.filter((r) => r.key >= '2026-11-30' && r.key <= '2026-12-29' && r.historical === null)
    expect(inWindow).toHaveLength(30)
    expect(inWindow.reduce((s, r) => s + (r.predicted as number), 0)).toBe(forecast.predicted30Day)
  })

  it('no uncertainty band: rows carry only history, estimate and projection', () => {
    for (const row of chart.rows) expect(Object.keys(row).sort()).toEqual(['estimated', 'historical', 'key', 'label', 'predicted'])
  })

  it('the projection joins the last finished day when it is not below $0, and not when it is', () => {
    expect(chart.rows.find((r) => r.key === '2026-11-28')!.predicted).toBe(0.61)
    const credit = f1Forecast()
    credit.historicalData[credit.historicalData.length - 1] = { ...credit.historicalData.at(-1)!, value: -0.3 }
    const joined = buildForecastChart(credit).rows.find((r) => r.key === '2026-11-28')!
    expect([joined.historical, joined.predicted]).toEqual([-0.3, null])
  })

  it('x ticks: the approved mock\'s dates (desktop) and first / today / last (phone)', () => {
    expect(chart.xTicks).toEqual(['Oct 30', 'Nov 13', 'Nov 28', 'Dec 13', 'Dec 29'])
    expect(chart.xTicksCompact).toEqual(['Oct 30', 'Nov 30', 'Dec 29'])
  })

  it('a filled gap day is an estimate, not history', () => {
    const gap = f1Forecast()
    const i = gap.historicalData.findIndex((p) => key(p.date) === '2026-11-20')
    gap.historicalData[i] = { ...gap.historicalData[i], actual: false }
    const row = buildForecastChart(gap).rows.find((r) => r.key === '2026-11-20')!
    expect([row.historical, row.estimated]).toEqual([null, 0.61])
  })

  it('an older backend (no next30Days): the window still starts at today (forecastStartDate)', () => {
    const old = f1Forecast({ next30Days: undefined })
    expect(buildForecastChart(old).windowText).toBe('Nov 30 – Dec 29')
  })
})

describe('yAxisTicks', () => {
  it('always includes $0; no negative tick without a negative value', () => {
    expect(yAxisTicks([0.5, 1.2, 0.9])).toEqual({ ticks: [0, 0.5, 1, 1.5], compact: [0, 1.5], domain: [0, 1.5] })
  })
  it('a large negative day gets whole steps below $0', () => {
    expect(yAxisTicks([3, -2.2]).ticks).toEqual([-3, -2, -1, 0, 1, 2, 3])
  })
  it('all-$0 history still has an axis', () => {
    expect(yAxisTicks([0, 0]).domain).toEqual([0, 0.01])
  })
})

// Review S-3: the step came from the positive side only. $0.61 a day with a −$25 credit gave 104 ticks at a $0.25 step.
describe('yAxisTicks: the step covers both sides of $0', () => {
  /** Ten $0.61 days, plus the given days. */
  const days = (...extra: number[]) => [...Array<number>(10).fill(0.61), ...extra]
  const steps = (ticks: number[]) => ticks.slice(1).map((v, i) => Math.round((v - ticks[i]) * 1e6) / 1e6)

  it('positive-only history: unchanged, from $0', () => {
    expect(yAxisTicks(days(1.38))).toEqual({ ticks: [0, 0.5, 1, 1.5], compact: [0, 1.5], domain: [0, 1.5] })
    expect(yAxisTicks([1850, 1790, 1910])).toEqual({ ticks: [0, 1000, 2000], compact: [0, 2000], domain: [0, 2000] })
  })

  it('an ordinary small negative day: the approved mock\'s half step, unchanged', () => {
    expect(yAxisTicks(days(1.38, -0.08))).toEqual({ ticks: [-0.25, 0, 0.5, 1, 1.5], compact: [-0.25, 0, 1.5], domain: [-0.25, 1.5] })
    expect(yAxisTicks(days(1.38, -0.4)).ticks).toEqual([-0.5, 0, 0.5, 1, 1.5])
  })

  it('a large negative day sets the step: −$25 beside $0.61 a day', () => {
    expect(yAxisTicks(days(-25))).toEqual({ ticks: [-30, -20, -10, 0, 10], compact: [-30, 0, 10], domain: [-30, 10] })
    expect(yAxisTicks(days(1.38, -25)).ticks).toEqual([-30, -20, -10, 0, 10])
    expect(yAxisTicks(days(-500)).ticks).toEqual([-600, -400, -200, 0, 200])
    const ticks = yAxisTicks(days(-25)).ticks
    expect(ticks.map((v) => formatYAxisTick(v, ticks))).toEqual(['−$30.00', '−$20.00', '−$10.00', '$0.00', '$10.00'])
  })

  it('mixed ranges: whichever side is larger sets the step', () => {
    expect(yAxisTicks([3, -2.2]).ticks).toEqual([-3, -2, -1, 0, 1, 2, 3])
    expect(yAxisTicks([2.2, -3]).ticks).toEqual([-3, -2, -1, 0, 1, 2, 3])
    expect(yAxisTicks([4, -25]).ticks).toEqual([-30, -20, -10, 0, 10])
    expect(yAxisTicks([25, -4]).ticks).toEqual([-5, 0, 10, 20, 30])
    expect(yAxisTicks([-0.61, -0.5])).toEqual({ ticks: [-0.75, -0.5, -0.25, 0, 0.25], compact: [-0.75, 0, 0.25], domain: [-0.75, 0.25] })
  })

  it('every pair of sizes: every value is inside the domain, at most seven ticks, distinct labels, no negative lost', () => {
    const sizes = [0, 0.004, 0.08, 0.61, 1.38, 7, 25, 99, 100, 500, 1850, 12_500, 2_000_000]
    for (const max of sizes) for (const low of sizes) {
      const values = [max, -low]
      const { ticks, compact, domain } = yAxisTicks(values)
      const where = JSON.stringify({ max, low, ticks })
      expect(domain[0], where).toBeLessThanOrEqual(-low)
      expect(domain[1], where).toBeGreaterThanOrEqual(max)
      expect([ticks[0], ticks.at(-1)], where).toEqual(domain)
      expect(domain[0] < 0, where).toBe(low > 0)
      expect(ticks, where).toContain(0)
      expect(ticks.length, where).toBeLessThanOrEqual(7)
      expect([...ticks].sort((a, b) => a - b), where).toEqual(ticks)
      // One step, but for a half step below $0.
      const all = steps(ticks)
      expect(new Set(all.slice(1)).size, where).toBeLessThanOrEqual(1)
      if (all.length > 1) expect([all[1], all[1] / 2], where).toContain(all[0])
      expect(compact.every((v) => ticks.includes(v)), where).toBe(true)
      if (Math.max(max, low) >= 0.08) {
        const labels = ticks.map((v) => formatYAxisTick(v, ticks))
        expect(new Set(labels).size, where).toBe(labels.length)
        expect(labels.every((l, i) => l.startsWith('−') === ticks[i] < 0), where).toBe(true)
      }
    }
  })

  it('the history is drawn as it is: a −$25 day stays −$25, inside the axis', () => {
    const f = f1Forecast()
    f.historicalData = f.historicalData.map((p) => (key(p.date) === '2026-11-13' ? { ...p, value: -25 } : p))
    const chart = buildForecastChart(f)
    expect(chart.rows.find((r) => r.key === '2026-11-13')!.historical).toBe(-25)
    expect(chart.rows.filter((r) => r.historical !== null).map((r) => r.historical)).toEqual(f.historicalData.slice(-30).map((p) => p.value))
    expect([chart.yDomain, chart.yTicks, chart.yTicksCompact]).toEqual([[-30, 10], [-30, -20, -10, 0, 10], [-30, 0, 10]])
    expect(chart.creditDays).toEqual([{ label: 'Nov 13', value: -25 }])
  })
})

// Review N-3 (Q12): the desktop "credit day" label and the phone "(lowest …)" note name the lowest day.
describe('credit days on the chart', () => {
  it('with several credit days in view, the lowest comes first', () => {
    const f = f1Forecast()
    f.historicalData = f.historicalData.map((p) => (key(p.date) === '2026-11-20' ? { ...p, value: -0.3 } : key(p.date) === '2026-11-02' ? { ...p, value: -0.05 } : p))
    expect(buildForecastChart(f).creditDays).toEqual([
      { label: 'Nov 20', value: -0.3 },
      { label: 'Nov 13', value: -0.08 },
      { label: 'Nov 2', value: -0.05 },
    ])
  })
})

// Review S-2: at about $1,850 a day the ticks were "−$1,000.00" in a 56 px axis and lost their minus sign.
describe('y-axis tick text', () => {
  /** About $1,850 a day, a −$420.55 credit day and a $4,210.40 spike (the reviewer's "large" variant). */
  const large = yAxisTicks([1850, 1720.4, 1990.1, -420.55, 4210.4, 1902.3])

  it('a large account: thousands with a true minus ("−$1k", "$2k"), never cents', () => {
    expect(large.ticks).toEqual([-1000, 0, 2000, 4000, 6000])
    expect(large.ticks.map((v) => formatYAxisTick(v, large.ticks))).toEqual(['−$1k', '$0', '$2k', '$4k', '$6k'])
    expect(large.compact.map((v) => formatYAxisTick(v, large.compact))).toEqual(['−$1k', '$0', '$6k'])
  })

  it('a steady ~$1,850 a day: "$1k" steps; half thousands keep their decimal ("$2.5k")', () => {
    const steady = yAxisTicks([1850, 1790, 1910, 1870])
    expect(steady.ticks.map((v) => formatYAxisTick(v, steady.ticks))).toEqual(['$0', '$1k', '$2k'])
    const half = [-2500, 0, 2500, 5000, 7500]
    expect(half.map((v) => formatYAxisTick(v, half))).toEqual(['−$2.5k', '$0', '$2.5k', '$5k', '$7.5k'])
  })

  it('$100 to $999: whole dollars; $1M and up: millions; every negative tick keeps "−"', () => {
    const hundreds = yAxisTicks([310, -120, 420])
    expect(hundreds.ticks.map((v) => formatYAxisTick(v, hundreds.ticks))).toEqual(['−$200', '$0', '$200', '$400', '$600'])
    const mixed = [0, 250, 500, 750, 1000]
    expect(mixed.map((v) => formatYAxisTick(v, mixed))).toEqual(['$0', '$250', '$500', '$750', '$1k'])
    const millions = [-1_000_000, 0, 1_500_000]
    expect(millions.map((v) => formatYAxisTick(v, millions))).toEqual(['−$1M', '$0', '$1.5M'])
  })

  it('under $100 a day the approved mock\'s cents are unchanged', () => {
    const mock = [-0.25, 0, 0.5, 1, 1.5]
    expect(mock.map((v) => formatYAxisTick(v, mock))).toEqual(['−$0.25', '$0.00', '$0.50', '$1.00', '$1.50'])
    expect(buildForecastChart(f1Forecast()).yTicks.map((v, _i, all) => formatYAxisTick(v, all))).toEqual(['−$0.25', '$0.00', '$0.50', '$1.00', '$1.50'])
  })

  it('every large-series label is short and the axis is never narrower than its longest label', () => {
    const labels = large.ticks.map((v) => formatYAxisTick(v, large.ticks))
    expect(Math.max(...labels.map((l) => l.length))).toBeLessThanOrEqual(6)
    expect(yAxisWidth(labels)).toBeGreaterThanOrEqual(56)
    expect(yAxisWidth(['−$97.50'])).toBeGreaterThan(56)
    expect(yAxisWidth(['−$0.25', '$1.50'])).toBe(56)
  })
})

describe('forecastMethodLabel', () => {
  it('the ensemble is labelled as the approved mock does', () => {
    expect(forecastMethodLabel('ensemble')).toBe('Linear trend')
  })
})
