/**
 * F1 §3.3: the Forecast chart plots the forecast's own values in true $ per
 * day: the last 30 finished days (net, a credit day below $0) and the
 * projection through the end of the "Next 30 days" window, which is the
 * 30-day card's window. No ×30 run rate, no uncertainty band; the y axis
 * includes $0 and goes below it for a credit day.
 */
import { describe, expect, it } from 'vitest'
import { buildForecastChart, forecastMethodLabel, yAxisTicks } from '../forecast-chart'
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

describe('forecastMethodLabel', () => {
  it('the ensemble is labelled as the approved mock does', () => {
    expect(forecastMethodLabel('ensemble')).toBe('Linear trend')
  })
})
