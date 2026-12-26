/**
 * Currency truth (FD-7): when the cost summary says the month to date is not in USD (month state reason
 * currency_not_usd), the Dashboard spend card and every other reader of that same figure show the approved
 * message and no amount, never $0. Strings are written out here, not imported. Figures are fixtures.
 */
import { describe, it, expect } from 'vitest'
import type { CostSummary } from '@/lib/types'
import { computeDashboardSpendCard } from '../dashboardSpendCard'
import { scanCoverageRows } from '../scanCoverage'
import { describeSpend } from '../../costs/cost-display'
import { describeServicesSpend } from '../../services/SummaryTiles'

const MESSAGE = "Cost Explorer returned a currency that DevControl can't show here."

function summary(changePercent: number | null, currency: boolean): CostSummary {
  return {
    spend: {
      state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: '2026-12-15T09:00:00.000Z', coverage: null, reason: currency ? MESSAGE : null,
      period: { kind: 'range', start: '2026-12-01', endExclusive: '2026-12-16' },
      data: {
        amount: currency ? null : 612.4, basis: 'billed_month_to_date', lastDayInProgress: true, topServices: [], previousMonth: null,
        monthState: {
          version: 1, state: currency ? 'unavailable' : 'month_to_date', period: { month: '2026-12', start: '2026-12-01', endExclusive: '2026-12-16', calendar: 'UTC' },
          amount: currency ? null : 612.4, amountUsable: !currency, costBasis: 'unblended_net_after_credits', lineItems: 2, finishedThrough: '2026-12-13', billedThrough: null,
          reportDays: null, ceEstimated: null, asOf: null, reason: currency ? { code: 'currency_not_usd', text: MESSAGE } : null, previousMonth: null,
        },
      },
    },
    monthOverMonth: {
      state: 'available', source: 'x', provenance: 'derived', asOf: null, coverage: null, reason: null,
      data: {
        currentWindow: { start: '2026-12-01', end: '2026-12-13' }, previousWindow: { start: '2026-11-01', end: '2026-11-13' },
        currentWindowTotal: 30, previousWindowTotal: changePercent === null ? 0 : 20, changeAmount: changePercent === null ? 30 : 10, changePercent, currentWindowIncludesToday: false,
      },
    },
  } as unknown as CostSummary
}
const card = (s: CostSummary) => computeDashboardSpendCard({ costSummary: s, isLoading: false, isError: false })

describe('month to date not in USD', () => {
  it.each([[50], [null]])('the Dashboard card (change percent %s): the message, no amount, no change line', (changePercent) => {
    const shown = card(summary(changePercent, true))
    expect(shown).toMatchObject({ value: '—', caption: MESSAGE, previousMonth: null, evidence: { source: MESSAGE, comparison: 'Month-over-month not available' } })
    expect(shown.trend).toBeUndefined()
    expect(JSON.stringify(shown)).not.toMatch(/[$€]/)
  })

  it('describeSpend (Costs, By Team, Efficiency) and the Services spend: no figure', () => {
    const s = summary(50, true)
    expect(describeSpend(s.spend, { isLoading: false, isError: false })).toMatchObject({ value: '—', sub: MESSAGE, amount: null, provenance: null })
    expect(describeServicesSpend({ loading: false, error: false, summary: s })).toEqual({ kind: 'unavailable' })
  })

  const costsRow = (s: CostSummary) => scanCoverageRows({
    coverage: undefined, securityReason: null, resourceScanCompleted: true, resourceComplianceError: false,
    costSource: card(s).caption, costSpend: s.spend, intelligence: { loading: false, components: undefined },
  }).find((r) => r.key === 'costs')

  it('the "What this scan covers" Costs row: Not checked, the message alone (a consolidated bill too)', () => {
    const s = summary(50, true)
    const consolidated = { ...s, spend: { ...s.spend, scope: { kind: 'cost_explorer', consolidatedBilling: true, linkedAccountCount: 4 } } } as unknown as CostSummary
    for (const c of [s, consolidated]) expect(costsRow(c)).toEqual({ key: 'costs', label: 'Costs', status: 'not_checked', lines: [MESSAGE] })
    expect(costsRow(summary(50, false))).toMatchObject({ status: 'checked', lines: [card(summary(50, false)).caption] })
  })

  it('USD: unchanged', () => {
    const shown = card(summary(50, false))
    expect(shown).toMatchObject({ value: '$612.40', trend: { direction: 'up', label: '+50% vs same days last month' } })
    expect(JSON.stringify(shown)).not.toContain(MESSAGE)
  })
})
