/**
 * Cost Explorer not-ready fix (founder rulings F2, F6, Dec 2): when the cost summary carries
 * costExplorerCode cost_explorer_not_enabled or cost_explorer_not_ready, the Dashboard spend tile,
 * "What this scan covers" (its Costs line is the tile's caption) and the Infrastructure overview say
 * Cost Explorer isn't ready yet, one wording for both codes. Without that code, or with any other
 * code, every surface says what it said before. Strings are written out here, not imported.
 */
import { describe, it, expect } from 'vitest'
import type { CostSummary } from '@/lib/types'
import { computeDashboardSpendCard } from '../dashboardSpendCard'
import { scanCoverageRows } from '../scanCoverage'
import { describeSpend } from '../../costs/cost-display'
import { describeOverview, costByService } from '../../infrastructure/overview/overviewModel'
import { inputs, ready, NOW, estimatedSummary } from '../../infrastructure/__tests__/overview-fixtures'
import { liveMultiRegionCoverage } from './__fixtures__/multi-region-partial'

const TEXT = "AWS Cost Explorer isn't ready for this account yet (it can take about a day after it's turned on)"
const SUB = `Not available · ${TEXT}`
const NO_MOM: CostSummary['monthOverMonth'] = { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: null, data: null }

/** The backend's summary for a not-ready month to date with no estimate (cost-summary-ce-not-ready.test.ts). */
const noFigure = (code?: string): CostSummary => ({
  spend: { state: 'unavailable', source: 'AWS Cost Explorer', provenance: null, asOf: null, coverage: null, reason: 'no AWS Cost Explorer result (AWS Cost Explorer isn\'t enabled or its data isn\'t ready yet) and no inventory estimate', data: null } as unknown as CostSummary['spend'],
  monthOverMonth: NO_MOM,
  ...(code ? { costExplorerCode: code } : {}),
})
const failed = (): CostSummary => ({
  spend: { state: 'error', source: 'AWS Cost Explorer', provenance: null, asOf: null, coverage: null, reason: 'the Cost Explorer request failed', data: null } as unknown as CostSummary['spend'],
  monthOverMonth: NO_MOM,
})
const withEstimate = (code?: string): CostSummary => {
  const s = estimatedSummary()
  return { ...s, spend: { ...s.spend, data: { ...s.spend.data!, estimateCoverage: { pricedResources: 3, totalResources: 4, excludedResources: 1, pricedLambdaResources: 0 } } as never }, ...(code ? { costExplorerCode: code } : {}) }
}

const card = (costSummary: CostSummary, isError = false) => computeDashboardSpendCard({ costSummary, isLoading: false, isError })
const costsRow = (costSummary: CostSummary) => scanCoverageRows({
  coverage: liveMultiRegionCoverage(), securityReason: null, resourceScanCompleted: true, resourceComplianceError: false,
  costSource: card(costSummary).caption, costSpend: costSummary.spend, intelligence: { loading: false, components: undefined } as never,
}).find((r) => r.key === 'costs')

describe('Dashboard spend tile and "What this scan covers"', () => {
  it.each(['cost_explorer_not_enabled', 'cost_explorer_not_ready'])('%s, no estimate: the not-ready wording, never "Could not be retrieved"', (code) => {
    expect(card(noFigure(code))).toMatchObject({ value: '—', caption: SUB })
    expect(costsRow(noFigure(code))).toMatchObject({ label: 'Costs', status: 'not_checked', lines: [SUB] })
  })

  it('no code: today\'s wording (not connected / failed) is unchanged', () => {
    expect(card(noFigure())).toMatchObject({ value: '—', caption: 'Not available · no AWS Cost Explorer data or inventory estimate' })
    expect(card(failed())).toMatchObject({ value: '—', caption: 'Could not be retrieved' })
    expect(card(noFigure('cost_explorer_failed'))).toMatchObject({ caption: 'Not available · no AWS Cost Explorer data or inventory estimate' })
  })

  it('the request itself failed: "Could not be retrieved" even with a not-ready code in a stale body', () => {
    expect(card(noFigure('cost_explorer_not_ready'), true)).toMatchObject({ caption: 'Could not be retrieved' })
  })

  it('with an inventory estimate: the estimate stands, and its evidence says Cost Explorer is not ready yet', () => {
    const ready_ = describeSpend(withEstimate('cost_explorer_not_enabled').spend, { isLoading: false, isError: false, costExplorerCode: 'cost_explorer_not_enabled' })
    expect(ready_).toMatchObject({ value: '$777.77/mo', provenance: 'estimated' })
    expect(ready_.sub).toMatch(/ \(Cost Explorer not ready yet\)$/)
    const before = describeSpend(withEstimate().spend, { isLoading: false, isError: false })
    expect(before.sub).toMatch(/ \(Cost Explorer unavailable\)$/)
    expect(ready_.sub.replace(' (Cost Explorer not ready yet)', '')).toBe(before.sub.replace(' (Cost Explorer unavailable)', ''))
    // The tile's face caption is the coverage line either way; the evidence panel carries the reason.
    expect(card(withEstimate('cost_explorer_not_enabled')).caption).toBe(card(withEstimate()).caption)
    expect(card(withEstimate('cost_explorer_not_enabled')).evidence?.source).toMatch(/Cost Explorer not ready yet/)
  })
})

describe('Infrastructure overview', () => {
  const view = (costSummary: CostSummary) => describeOverview(inputs({ costSummary: ready(costSummary) }), NOW)

  it.each(['cost_explorer_not_enabled', 'cost_explorer_not_ready'])('%s: the spend tile and cost by service give the not-ready reason', (code) => {
    const v = view(noFigure(code))
    expect(v.tiles!.spend).toMatchObject({ value: 'Cost data not available yet', captions: [[TEXT]], line: [TEXT] })
    expect(costByService(ready(noFigure(code))).unavailable).toMatch(new RegExp(`${TEXT.replace(/[()]/g, '\\$&')}$`))
    // An estimate stands in on the dashboard, but the overview tile has no billed figure: the reason is still not-ready.
    expect(view(withEstimate(code)).tiles!.spend.captions).toEqual([[TEXT]])
  })

  it('no code: today\'s reasons are unchanged', () => {
    expect(view(estimatedSummary()).tiles!.spend.captions).toEqual([['Cost Explorer is not enabled']])
    expect(view(noFigure('cost_explorer_failed')).tiles!.spend.captions).toEqual([[noFigure().spend.reason]])
    expect(costByService(ready(failed())).unavailable).toMatch(/the Cost Explorer request failed$/)
  })
})
