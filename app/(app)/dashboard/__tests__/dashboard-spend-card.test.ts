/**
 * The Dashboard spend KPI (computeDashboardSpendCard) in real mode: each cost
 * evidence state reads distinctly, and a missing figure or comparison never
 * becomes $0, "Syncing…", or a flat trend. Sections are fixtures shaped like
 * GET /api/platform/costs/summary responses, not production data.
 */
import { describe, it, expect } from 'vitest'
import type { CostSummary } from '@/lib/types'
import { computeDashboardSpendCard, undefinedPercentLabel } from '../dashboardSpendCard'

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
const FLAT_OR_ZERO_CLAIM = /flat|stable|no change|unchanged|syncing/i

describe('Dashboard spend figure keeps its provenance', () => {
  it('actual $0 is actual $0.00 -- not "Syncing…", not an estimate', () => {
    const c = card({ spend: spend(0), monthOverMonth: mom(0, 0) })
    expect(c.label).toBe('Month-to-Date Spend')
    expect(c.value).toBe('$0.00')
    expect(c.caption).toBe('Sep 1–27 (UTC) · AWS Cost Explorer')
    expect(c.evidence?.source).toMatch(/^Sep 1–27 \(UTC\) · Actual · AWS Cost Explorer/)
  })

  it('a net credit stays negative and actual', () => {
    const c = card({ spend: spend(-12.34), monthOverMonth: mom(0, 0) })
    expect(c.value).toBe('-$12.34')
    expect(c.caption).toBe('Sep 1–27 (UTC) · AWS Cost Explorer · net of credits')
  })

  it('a sub-dollar month keeps its cents', () => {
    expect(card({ spend: spend(0.42), monthOverMonth: mom(0, 0) }).value).toBe('$0.42')
  })

  it('an inventory estimate is labeled estimated, never AWS billed spend', () => {
    const c = card({ spend: spend(42.5, 'estimated'), monthOverMonth: missing('unavailable') as CostSummary['monthOverMonth'] })
    expect(c.label).toBe('Estimated Monthly Run-Rate')
    expect(c.value).toBe('$42.50/mo')
    expect(c.caption).toBe('Estimated from 3 of 4 priced · not AWS billed spend')
    expect(c.caption).not.toMatch(/Actual|Cost Explorer ·/)
    expect(c.evidence?.source).toMatch(/^Estimated from 3 of 4 priced · not AWS billed spend/)
  })

  it('unavailable, error, and a failed request are "—" -- never $0', () => {
    const unavailable = card({ spend: missing('unavailable') as CostSummary['spend'], monthOverMonth: missing('unavailable') as CostSummary['monthOverMonth'] })
    expect(unavailable.value).toBe('—')
    expect(unavailable.caption).toMatch(/^Not available/)

    const error = card({ spend: missing('error') as CostSummary['spend'], monthOverMonth: missing('error') as CostSummary['monthOverMonth'] })
    expect(error.value).toBe('—')
    expect(error.caption).toBe('Could not be retrieved')

    const failed = computeDashboardSpendCard({ costSummary: undefined, isLoading: false, isError: true })
    expect(failed.value).toBe('—')
    expect(failed.caption).toBe('Could not be retrieved')
    expect(failed.evidence).toEqual({ source: 'Could not be retrieved', comparison: 'Month-over-month could not be retrieved' })
    for (const c of [unavailable, error, failed]) expect(c.value).not.toMatch(/\$/)
  })

  it('loading shows no figure and no claim', () => {
    const c = computeDashboardSpendCard({ costSummary: undefined, isLoading: true, isError: false })
    expect(c.value).toBe('—')
    expect(c.trend).toBeUndefined()
    expect(c.caption).toBeNull()
    expect(c.evidence).toBeNull()
  })
})

describe('Dashboard spend face caption: one line, still-billing said once', () => {
  it('today still billing: one short note on the face; the panel keeps the full spend and comparison wording', () => {
    const c = card({ spend: spend(123.45, 'actual', true), monthOverMonth: mom(-7, -0.7) })
    expect(c.caption).toBe('Sep 1–27 (UTC) · AWS Cost Explorer · today still billing')
    expect(c.caption!.match(/billing|billed/g)).toHaveLength(1)
    expect(c.caption).not.toMatch(/not the selected range|still being billed/)
    expect(c.evidence).toEqual({
      source: "Sep 1–27 (UTC) · Actual · AWS Cost Explorer · today's spend still being billed",
      comparison: 'Finished days this month vs same days last month · not the selected range · Sep 1–27 vs Aug 1–27 · the current window ends today, which is still being billed',
    })
  })

  it('partial Cost Explorer data is on the face', () => {
    const c = card({ spend: { ...spend(5, 'actual', true), state: 'partial' }, monthOverMonth: mom(0, 0) })
    expect(c.caption).toBe('Sep 1–27 (UTC) · AWS Cost Explorer · today still billing · partial data')
  })

  it('day 1 with a charge already reported: the amount, "latest days still updating" (never "no billed days" beside a number, DAY1-D6), and no percentage', () => {
    const day1 = spend(0.37, 'actual', true, { kind: 'range', start: '2026-10-01', endExclusive: '2026-10-02' })
    const c = card({ spend: day1, monthOverMonth: mom(-80, -8) })
    expect(c.value).toBe('$0.37')
    expect(c.caption).toBe('Oct 1 (UTC) · AWS Cost Explorer · latest days still updating')
    expect(c.trend).toBeUndefined()
    expect(c.evidence?.comparison).toBe('No comparison until a day of this month has finished reporting · AWS Cost Explorer is still reporting the latest days')
    expect(JSON.stringify(c)).not.toMatch(/\d%/)
  })

  it('a one-day period whose day has finished billing is not "no billed days"', () => {
    const c = card({ spend: spend(4, 'actual', false, { kind: 'range', start: '2026-10-01', endExclusive: '2026-10-02' }), monthOverMonth: mom(10, 1, 10, false) })
    expect(c.caption).toBe('Oct 1 (UTC) · AWS Cost Explorer')
    expect(c.trend?.label).toBe('+10% vs same days last month')
  })

  it('no period on the section: never inferred as day 1', () => {
    const c = card({ spend: spend(4, 'actual', true, null), monthOverMonth: mom(10, 1) })
    expect(c.caption).toBe('AWS Cost Explorer · today still billing')
    expect(c.trend).toBeDefined()
  })
})

describe('Dashboard month-over-month trend', () => {
  it('a real 0% is a flat 0% trend, with its basis, windows, and (from an older backend) the still-billing note', () => {
    const c = card({ spend: spend(10), monthOverMonth: mom(0, 0) })
    expect(c.trend).toEqual({ direction: 'flat', label: '0% vs same days last month', color: 'var(--text-secondary)' })
    expect(c.evidence?.comparison).toBe('Finished days this month vs same days last month · not the selected range · Sep 1–27 vs Aug 1–27 · the current window ends today, which is still being billed')
  })

  it('positive and negative changes show their real percentages, in neutral grey in every direction (PR A: never red, amber or green)', () => {
    expect(card({ spend: spend(150), monthOverMonth: mom(12.5, 1.25, 10, false) }).trend).toEqual({ direction: 'up', label: '+12.5% vs same days last month', color: 'var(--text-secondary)' })
    expect(card({ spend: spend(20), monthOverMonth: mom(12.5, 1.25, 10, false) }).trend?.color).toBe('var(--text-secondary)')
    expect(card({ spend: spend(20), monthOverMonth: mom(-8.3, -0.83, 10, false) }).trend).toEqual({ direction: 'down', label: '-8.3% vs same days last month', color: 'var(--text-secondary)' })
    for (const c of [card({ spend: spend(150), monthOverMonth: mom(0, 0, 10, false) }), card({ spend: spend(150), monthOverMonth: mom(null, 13, 0, false) }), card({ spend: spend(150), monthOverMonth: mom(null, 156, -26, false) })]) {
      expect(c.trend?.color).toBe('var(--text-secondary)')
    }
  })

  it('a window that includes today (still being billed) is neutral in every direction -- never "improvement" green', () => {
    for (const [pct, amt] of [[-8.3, -0.83], [12.5, 1.25], [0, 0]] as const) {
      const c = card({ spend: spend(150), monthOverMonth: mom(pct, amt) })
      expect(c.trend?.color).toBe('var(--text-secondary)')
      expect(c.evidence?.comparison).toMatch(/still being billed$/)
    }
    expect(card({ spend: spend(150), monthOverMonth: mom(null, 3.2, 0) }).trend?.color).toBe('var(--text-secondary)')
  })

  it('unavailable and error comparisons show no trend at all -- never 0% or flat', () => {
    const unavailable = card({ spend: spend(10), monthOverMonth: missing('unavailable') as CostSummary['monthOverMonth'] })
    expect(unavailable.trend).toBeUndefined()
    expect(unavailable.evidence?.comparison).toBe('Month-over-month not available')

    const error = card({ spend: spend(10), monthOverMonth: missing('error') as CostSummary['monthOverMonth'] })
    expect(error.trend).toBeUndefined()
    expect(error.evidence?.comparison).toBe('Month-over-month could not be retrieved')

    for (const c of [unavailable, error]) expect(`${c.caption} ${c.evidence?.comparison}`).not.toMatch(FLAT_OR_ZERO_CLAIM)
  })

  it('previous period $0: the dollar change, and no fabricated percentage', () => {
    const c = card({ spend: spend(3.2), monthOverMonth: mom(null, 3.2, 0) })
    expect(c.trend?.label).toBe('+$3.20 vs same days last month (% change undefined: last month was $0)')
    expect(c.trend?.label).not.toMatch(/\d%/)
  })
})

describe('Dashboard spend comparison: finished days only (backend finishedThrough)', () => {
  const withFinished = (s: CostSummary['spend'], finishedThrough: string | null): CostSummary['spend'] => ({ ...s, data: { ...s.data!, finishedThrough } })
  const windows = (current: [string, string], previous: [string, string]): CostSummary['monthOverMonth'] => {
    const m = mom(0, 0, 10, false)
    return { ...m, data: { ...m.data!, currentWindow: { start: current[0], end: current[1] }, previousWindow: { start: previous[0], end: previous[1] } } }
  }

  it('Oct 2: days are billed but none has finished reporting -- "latest days still updating", no percentage', () => {
    const oct2 = withFinished(spend(0.19, 'actual', true, { kind: 'range', start: '2026-10-01', endExclusive: '2026-10-03' }), '2026-09-30')
    const c = card({ spend: oct2, monthOverMonth: missing('unavailable') as CostSummary['monthOverMonth'] })
    expect(c.value).toBe('$0.19')
    expect(c.caption).toBe('Oct 1–2 (UTC) · AWS Cost Explorer · latest days still updating')
    expect(c.trend).toBeUndefined()
    expect(c.evidence?.comparison).toBe('No comparison until a day of this month has finished reporting · AWS Cost Explorer is still reporting the latest days')
    expect(JSON.stringify(c)).not.toMatch(/\d%/)
  })

  it('Oct 1 with nothing reported keeps the existing day-1 wording; with a charge it is "latest days still updating" (DAY1-D6)', () => {
    const oct1None = withFinished({ ...spend(0, 'actual', true, { kind: 'range', start: '2026-10-01', endExclusive: '2026-10-02' }), data: { ...spend(0, 'actual', true).data!, topServices: [] } }, '2026-09-29')
    const none = card({ spend: oct1None, monthOverMonth: missing('unavailable') as CostSummary['monthOverMonth'] })
    expect(none.caption).toBe('Oct 1 (UTC) · AWS Cost Explorer · no billed days yet this month')
    expect(none.evidence?.comparison).toBe('No comparison until a day of this month has finished billing')
    const oct1 = withFinished(spend(0.05, 'actual', true, { kind: 'range', start: '2026-10-01', endExclusive: '2026-10-02' }), '2026-09-29')
    const c = card({ spend: oct1, monthOverMonth: missing('unavailable') as CostSummary['monthOverMonth'] })
    expect(c.caption).toBe('Oct 1 (UTC) · AWS Cost Explorer · latest days still updating')
    expect(c.evidence?.comparison).toBe('No comparison until a day of this month has finished reporting · AWS Cost Explorer is still reporting the latest days')
  })

  it('Oct 3: the panel names the one-day windows, "Oct 1 vs Sep 1"', () => {
    const oct3 = withFinished(spend(0.5, 'actual', true, { kind: 'range', start: '2026-10-01', endExclusive: '2026-10-04' }), '2026-10-01')
    const c = card({ spend: oct3, monthOverMonth: windows(['2026-10-01', '2026-10-01'], ['2026-09-01', '2026-09-01']) })
    expect(c.caption).toBe('Oct 1–3 (UTC) · AWS Cost Explorer · today still billing')
    expect(c.trend?.label).toBe('0% vs same days last month')
    expect(c.evidence?.comparison).toBe('Finished days this month vs same days last month · not the selected range · Oct 1 vs Sep 1')
  })

  it('Oct 15: "Oct 1–13 vs Sep 1–13"', () => {
    const c = card({ spend: withFinished(spend(42), '2026-10-13'), monthOverMonth: windows(['2026-10-01', '2026-10-13'], ['2026-09-01', '2026-09-13']) })
    expect(c.evidence?.comparison).toBe('Finished days this month vs same days last month · not the selected range · Oct 1–13 vs Sep 1–13')
  })

  it('Mar 31: the capped previous window is disclosed', () => {
    const c = card({ spend: withFinished(spend(42), '2027-03-29'), monthOverMonth: windows(['2027-03-01', '2027-03-29'], ['2027-02-01', '2027-02-28']) })
    expect(c.evidence?.comparison).toBe('Finished days this month vs same days last month · not the selected range · Mar 1–29 vs Feb 1–28 (Feb has only 28 days)')
  })

  it('a response without finishedThrough (older backend) never claims days are still being reported', () => {
    const c = card({ spend: spend(0.19, 'actual', true, { kind: 'range', start: '2026-10-01', endExclusive: '2026-10-03' }), monthOverMonth: missing('unavailable') as CostSummary['monthOverMonth'] })
    expect(c.caption).toBe('Oct 1–2 (UTC) · AWS Cost Explorer · today still billing')
    expect(c.evidence?.comparison).toBe('Month-over-month not available')
  })
})

/**
 * PR B follow-up, fix 2: since B1 the previous window is a real net, which can
 * be below $0 (credits exceeded charges). The backend then gives no percentage,
 * and the tile states the net -- never a percentage, never "$0", never "-$0.00".
 */
describe('Dashboard tile: the previous window nets below $0', () => {
  const label = (m: CostSummary['monthOverMonth']) => card({ spend: spend(130), monthOverMonth: m }).trend?.label

  it('positive previous window: the percentage, unchanged', () => {
    expect(label(mom(25, 26, 104, false))).toBe('+25% vs same days last month')
  })

  it('exactly $0 previous window: the existing zero-baseline wording', () => {
    expect(label(mom(null, 13, 0, false))).toBe('+$13.00 vs same days last month (% change undefined: last month was $0)')
  })

  it('negative previous window: "Same days last month netted -$26.00 (credits exceeded charges)", no % and no $0', () => {
    const l = label(mom(null, 156, -26, false))
    expect(l).toBe('+$156.00 · Same days last month netted -$26.00 (credits exceeded charges)')
    expect(l).not.toMatch(/%/)
    expect(l).not.toMatch(/last month was \$0|-\$0\.00/)
    // The comparison text and the trend direction are unchanged by the label.
    const c = card({ spend: spend(130), monthOverMonth: mom(null, 156, -26, false) })
    expect(c.trend?.direction).toBe('up')
    expect(c.evidence?.comparison).toBe('Finished days this month vs same days last month · not the selected range · Sep 1–27 vs Aug 1–27')
  })

  it('a negative net under half a cent is the zero case, never "-$0.00"; -$0.005 reads "-$0.01", as in the chart (PR A)', () => {
    for (const previous of [-0.004, -0.0049, -0]) {
      const l = label(mom(null, 1, previous, false))
      expect(l).toBe('+$1.00 vs same days last month (% change undefined: last month was $0)')
      expect(l).not.toMatch(/-\$0\.00/)
    }
    // The chart's formatNet rule: exactly -0.005 is not the zero case (it was "$0" here before PR A).
    expect(label(mom(null, 1, -0.005, false))).toBe('+$1.00 · Same days last month netted -$0.01 (credits exceeded charges)')
    expect(undefinedPercentLabel('+$1.00', -0.006)).toBe('+$1.00 · Same days last month netted -$0.01 (credits exceeded charges)')
  })

  it('unavailable comparison (missing day-level data): the existing unavailable state, no trend', () => {
    const c = card({ spend: spend(130), monthOverMonth: missing('unavailable') as CostSummary['monthOverMonth'] })
    expect(c.trend).toBeUndefined()
    expect(c.evidence?.comparison).toBe('Month-over-month not available')
  })
})
