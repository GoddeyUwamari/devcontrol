/**
 * PR A: the Spend tile's rules -- the change line is neutral grey in every direction, the value
 * follows the chart's zero rule (|net| < $0.005 is $0.00, never "-$0.00"; -$0.005 stays -$0.01),
 * the caption is "<range> (UTC) · AWS Cost Explorer · …", and the inventory estimate shows its
 * "K of N priced · not AWS billed" line with no change line. Sections are fixtures.
 */
import { describe, it, expect } from 'vitest'
import type { CostSummary } from '@/lib/types'
import { computeDashboardSpendCard, formatNetUsd, isZeroNet, SPEND_CHANGE_COLOR } from '../dashboardSpendCard'
import { previousMonthLine } from '../../costs/cost-display'
import { billedSummary } from '../../costs/__tests__/month-state-fixtures'

const ready = { isLoading: false, isError: false }

function spend(amount: number, provenance: 'actual' | 'estimated' = 'actual', lastDayInProgress = false, period: CostSummary['spend']['period'] = { kind: 'range', start: '2026-09-01', endExclusive: '2026-09-28' }): CostSummary['spend'] {
  return {
    state: 'available', source: provenance === 'actual' ? 'AWS Cost Explorer' : 'DevControl inventory cost estimate', provenance, asOf: null, coverage: null, reason: null,
    period: provenance === 'actual' ? period : { kind: 'point_in_time' },
    data: { amount, basis: provenance === 'actual' ? 'billed_month_to_date' : 'estimated_monthly_run_rate', lastDayInProgress, ...(provenance === 'estimated' ? { estimateCoverage: { pricedResources: 3, totalResources: 4 } } : {}) },
  }
}
function missing<T>(state: 'unavailable' | 'error'): { state: typeof state; source: string; provenance: null; asOf: null; coverage: null; reason: string; data: T | null } {
  return { state, source: 'fixture', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null }
}
function mom(changePercent: number | null, changeAmount: number, previousWindowTotal = 10, includesToday = true): CostSummary['monthOverMonth'] {
  return {
    state: 'available', source: 'DevControl month-over-month comparison', provenance: 'derived', asOf: null, coverage: null, reason: null,
    data: {
      currentWindow: { start: '2026-09-01', end: '2026-09-27' }, previousWindow: { start: '2026-08-01', end: '2026-08-27' },
      currentWindowTotal: previousWindowTotal + changeAmount, previousWindowTotal, changeAmount, changePercent, currentWindowIncludesToday: includesToday,
    },
  }
}
const card = (costSummary: CostSummary) => computeDashboardSpendCard({ costSummary, ...ready })

describe('PR A spend tile', () => {
  it('the value: a net under half a cent is $0.00 (never "-$0.00"); -$0.005 is -$0.01 as in the chart', () => {
    for (const amount of [-0.004, -0.0049, -0, 0.004]) {
      const c = card({ spend: spend(amount), monthOverMonth: mom(0, 0) })
      expect(c.value).toBe('$0.00')
      expect(c.caption).not.toMatch(/net of credits/)
    }
    expect(card({ spend: spend(-0.005), monthOverMonth: mom(0, 0) }).value).toBe('-$0.01')
    expect(card({ spend: spend(-0.005), monthOverMonth: mom(0, 0) }).caption).toMatch(/net of credits/)
    expect(card({ spend: spend(-12.34), monthOverMonth: mom(0, 0) }).value).toBe('-$12.34')
    expect(isZeroNet(-0.0049)).toBe(true)
    expect(isZeroNet(-0.005)).toBe(false)
    expect(formatNetUsd(-0.004)).toBe('$0.00')
  })

  it('a dollar change under half a cent is "$0.00", never "-$0.00"', () => {
    const c = card({ spend: spend(20), monthOverMonth: mom(null, -0.003, 0, false) })
    expect(c.trend?.label).toBe('$0.00 vs same days last month (% change undefined: last month was $0)')
  })

  it('the change line is grey in every direction, and there is none when the comparison is unavailable', () => {
    for (const [pct, amt] of [[25, 2.5], [-25, -2.5], [0, 0]] as const) {
      expect(card({ spend: spend(500), monthOverMonth: mom(pct, amt, 10, false) }).trend?.color).toBe(SPEND_CHANGE_COLOR)
    }
    expect(SPEND_CHANGE_COLOR).toBe('var(--text-secondary)')
    expect(card({ spend: spend(500), monthOverMonth: missing('unavailable') as CostSummary['monthOverMonth'] }).trend).toBeUndefined()
    expect(card({ spend: spend(500), monthOverMonth: missing('error') as CostSummary['monthOverMonth'] }).trend).toBeUndefined()
  })

  it('the caption: "<range> (UTC) · AWS Cost Explorer", no "Actual"', () => {
    expect(card({ spend: spend(12), monthOverMonth: mom(1, 0.1) }).caption).toBe('Sep 1–27 (UTC) · AWS Cost Explorer')
  })

  it('the inventory estimate: the value with "K of N priced · not AWS billed", no change line', () => {
    const c = card({ spend: spend(88, 'estimated'), monthOverMonth: mom(12, 1.2, 10, false) })
    expect(c.value).toBe('$88.00/mo')
    expect(c.caption).toBe('Estimated from 3 of 4 priced · not AWS billed spend')
    expect(c.trend).toBeUndefined()
    expect(c.caption).not.toMatch(/UTC|Cost Explorer|%/)
  })

  describe('the previous-month line: the same zero rule (never "-$0.00")', () => {
    // Dec 1, nothing billed for December yet: the tile shows November's net instead.
    const day1 = (amount: number, latestDaysUpdating = false) =>
      billedSummary({ state: 'no_billed_days_yet', endExclusive: '2026-12-02', amount: 0, finishedThrough: '2026-11-30', previous: { amount, latestDaysUpdating } })

    it('a net under half a cent is $0.00', () => {
      for (const amount of [-0.004, -0.0049, -0, 0.004]) {
        expect(card(day1(amount)).previousMonth).toBe('November (UTC): $0.00')
      }
      expect(card(day1(-0.004, true)).previousMonth).toBe('November (UTC): $0.00 · latest days still updating')
    })

    it('-$0.005 keeps the formatter\'s minus; other amounts unchanged', () => {
      expect(card(day1(-0.005)).previousMonth).toBe('November (UTC): -$0.01')
      expect(card(day1(-12.34)).previousMonth).toBe('November (UTC): -$12.34')
      expect(card(day1(399)).previousMonth).toBe('November (UTC): $399.00')
      expect(card(day1(0.01, true)).previousMonth).toBe('November (UTC): $0.01 · latest days still updating')
    })

    it('a month state without previousMonth (data.previousMonth only): the same rule', () => {
      const s = day1(-0.004)
      const data = { ...s.spend.data!, monthState: { ...s.spend.data!.monthState!, previousMonth: null } }
      expect(card({ ...s, spend: { ...s.spend, data } }).previousMonth).toBe('November (UTC): $0.00')
    })

    it('the shared helper (also the Costs page\'s) is called, not copied: same text for a normal amount', () => {
      expect(card(day1(399)).previousMonth).toBe(previousMonthLine(day1(399).spend))
    })
  })
})
