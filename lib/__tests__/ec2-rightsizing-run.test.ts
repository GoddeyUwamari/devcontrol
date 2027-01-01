/**
 * C4b-on ON-7 (H-1): what a run's rightsizing check did, equal to the backend's own rule, and the scan
 * result banner it leads to: from a real backend summary, through the result, JSON and the parser.
 * No tone is green unless AWS's records were read in full.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resultBannerContent } from '@/app/(app)/cost-optimization/costScanBanner'
import { rightsizingRunClass, rightsizingStateClass } from '@/lib/ec2-rightsizing-run'
import { costRecommendationsService, type CostRunResult } from '@/lib/services/cost-recommendations.service'
import { api } from '@/lib/api'
import { ISSUE_EC2_RIGHTSIZING } from '@/backend/src/config/optimization-rules'
import { buildCostRunResult, RIGHTSIZING_STATE_RAN } from '@/backend/src/services/cost-run-result'
import { summarizeDetectors, type CostAnalysisCheck } from '@/backend/src/services/cost-analysis-outcome'

vi.mock('@/lib/api', () => {
  const mockApi = { get: vi.fn(), post: vi.fn() }
  return { api: mockApi, default: mockApi, handleApiResponse: (response: { data: { data: unknown } }) => response.data.data }
})
beforeEach(() => vi.clearAllMocks())

/** A run with the low-activity, rightsizing and Reserved Instance checks, as the page receives it. */
async function received(rightsizing: { state?: string; success?: boolean }, unknown: string[] = []): Promise<CostRunResult> {
  const { success = true, state } = rightsizing
  const summary = summarizeDetectors([
    { issue: 'Idle Instance', success: true, recommendations: [], unknownResourceIds: unknown },
    { issue: ISSUE_EC2_RIGHTSIZING, success, recommendations: [], ...(success ? { ec2Rightsizing: { state } } : { failureReason: 'timeout' }) } as never,
  ], true, [])
  const result = buildCostRunResult({
    id: 'run', state: summary.state, completedAt: null, checks: summary.checks, newCount: 0, openCount: 0,
    unknownResourceCount: summary.unknownResourceCount, message: null, findingsUnchanged: false,
  })
  vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: JSON.parse(JSON.stringify(result)) } } as never)
  return (await costRecommendationsService.getMyRunResult())!
}
const GAPS = 'Cost analysis completed with gaps'
const UP_TO_DATE = 'Findings from the completed checks are up to date.'

describe('the banner', () => {
  it.each(['not_enrolled', 'enrollment_pending', 'enrollment_failed', 'not_available_in_region', 'update_connection', 'not_capable'])('%s: amber, 2 of 3 checks ran', async (state) => {
    expect(resultBannerContent(await received({ state }))).toEqual({ tone: 'warning', title: GAPS, description: `2 of 3 checks ran. ${UP_TO_DATE}` })
  })
  it('still analysing: amber; the check did run', async () => {
    expect(resultBannerContent(await received({ state: 'active_not_ready' }))).toEqual({ tone: 'warning', title: GAPS, description: `3 of 3 checks ran. ${UP_TO_DATE}` })
  })
  it('a state this page does not know: amber, never dropped', async () => {
    const result = await received({ state: 'placeholder_state' })
    expect(result.ec2RightsizingState).toBe('placeholder_state')
    expect(resultBannerContent(result)).toMatchObject({ tone: 'warning', description: `2 of 3 checks ran. ${UP_TO_DATE}` })
  })
  it('the check failed: the general sentence', async () => {
    expect(resultBannerContent(await received({ success: false }))).toMatchObject({
      tone: 'warning', title: GAPS, description: `2 of 3 checks ran. 1 check couldn't run because of a timeout. ${UP_TO_DATE}`,
    })
  })
  it.each(['checked', 'no_instances'])('%s: green', async (state) => {
    expect(resultBannerContent(await received({ state }))).toMatchObject({ tone: 'success', title: 'Cost analysis complete' })
  })
  it('checked, with a resource another check couldn\'t evaluate: amber as today', async () => {
    expect(resultBannerContent(await received({ state: 'checked' }, ['i-0aaaaaaaaaaaaaaaa']))).toMatchObject({ tone: 'warning', description: `3 of 3 checks ran. 1 resource couldn't be fully checked. ${UP_TO_DATE}` })
  })
})

describe('the banner of a run served as failed, no check the plan shows having run (ON-7 review, L-3 and L-3b)', () => {
  const notRead: CostAnalysisCheck = { rule_id: 'ec2_rightsizing', issue: ISSUE_EC2_RIGHTSIZING, outcome: 'complete', detected: 0, unknown: 0, ec2_rightsizing: { state: 'not_enrolled' } as never }
  it.each([['every check failed', []], ['Compute Optimizer is off and every other check failed', [notRead]]])('%s: the text of a run with no completed check; never that completed checks are up to date', async (_name, rightsizing) => {
    const failed = (issue: string): CostAnalysisCheck => ({ rule_id: null, issue, outcome: 'failed', detected: 0, unknown: 0, failure_reason: 'timeout' })
    // As the server serves it: c4b-on-7-account-state.test.ts.
    const served = buildCostRunResult({
      id: 'run', state: 'failed', completedAt: null, checks: [failed('Idle Instance'), failed('Unattached EBS Volume'), ...rightsizing], newCount: 1, openCount: 3,
      unknownResourceCount: 0, message: 'None of the cost checks could complete. Try again.', findingsUnchanged: false,
    })
    vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: JSON.parse(JSON.stringify(served)) } } as never)
    expect(resultBannerContent((await costRecommendationsService.getMyRunResult())!)).toEqual({
      tone: 'danger', title: "Cost analysis didn't finish", description: 'None of the cost checks could complete.', retry: true,
    })
  })
})

describe('the class of a run', () => {
  it('ran and incomplete are exactly the states the backend counts as run', () => {
    for (const [state, ran] of Object.entries(RIGHTSIZING_STATE_RAN)) {
      expect([state, ['ran', 'incomplete'].includes(rightsizingStateClass(state))]).toEqual([state, ran])
      expect(rightsizingStateClass(state)).not.toBe('unproven')
    }
  })
  it('from the stored checks: none, failed, no state, unknown', () => {
    const check = (over: Partial<CostAnalysisCheck> = {}) => [{ rule_id: 'ec2_rightsizing', issue: ISSUE_EC2_RIGHTSIZING, outcome: 'complete', detected: 0, unknown: 0, ...over }] as CostAnalysisCheck[]
    expect(rightsizingRunClass(null)).toBeNull()
    expect(rightsizingRunClass(check({ rule_id: 'ec2_idle', issue: 'Idle Instance' }))).toBeNull()
    expect(rightsizingRunClass(check({ rule_id: null, ec2_rightsizing: { state: 'not_enrolled' } as never }))).toBe('not_read')
    expect(rightsizingRunClass(check({ outcome: 'failed' }))).toBe('failed')
    expect(rightsizingRunClass(check())).toBe('unproven')
    expect(rightsizingRunClass(check({ ec2_rightsizing: { state: 'toString' } as never }))).toBe('unproven')
    expect(rightsizingRunClass(check({ ec2_rightsizing: { state: 'checked' } as never }))).toBe('ran')
  })
})
