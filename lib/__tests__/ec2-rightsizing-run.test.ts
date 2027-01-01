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
  // ON-8 (founder copy-2, Jan 1 2027): B-1 to B-4 of the locked addendum. Grey where nothing failed, amber otherwise, never green.
  const SAYS = {
    not_available_in_region: "EC2 rightsizing wasn't checked: AWS Compute Optimizer isn't available in the home region used for this analysis.",
    not_enrolled: "EC2 rightsizing wasn't checked: AWS Compute Optimizer was off for this AWS account when DevControl last looked. An account admin can turn it on in the AWS Compute Optimizer console.",
    enrollment_pending: "EC2 rightsizing wasn't checked: AWS was still turning on Compute Optimizer for this account.",
    enrollment_failed: "EC2 rightsizing wasn't checked: AWS reported that turning on Compute Optimizer didn't finish for this account.",
    update_connection: "EC2 rightsizing wasn't checked: your connection needed an update when DevControl last checked your role.",
    not_capable: "EC2 rightsizing wasn't checked: your role's policies didn't match DevControl's current set when DevControl last checked them.",
    active_not_ready: 'AWS Compute Optimizer was turned on recently and may still be analysing this account, so EC2 rightsizing results may be incomplete.',
    placeholder_state: "This analysis didn't record whether EC2 rightsizing was checked.",
  }
  const ran = (state: string) => (state === 'active_not_ready' ? 3 : 2)
  it.each(Object.entries(SAYS).slice(0, 6))('B-1 %s: grey, and why', async (state, says) => {
    expect(resultBannerContent(await received({ state }))).toEqual({ tone: 'neutral', title: GAPS, description: `2 of 3 checks ran. ${says} ${UP_TO_DATE}` })
  })
  it('B-2 still analysing: grey; the check did run', async () => {
    expect(resultBannerContent(await received({ state: 'active_not_ready' }))).toEqual({ tone: 'neutral', title: GAPS, description: `3 of 3 checks ran. ${SAYS.active_not_ready} ${UP_TO_DATE}` })
  })
  it('B-3 a state this page does not know, or none recorded: amber, never dropped', async () => {
    const result = await received({ state: 'placeholder_state' })
    expect(result.ec2RightsizingState).toBe('placeholder_state')
    const expected = { tone: 'warning', title: GAPS, description: `2 of 3 checks ran. ${SAYS.placeholder_state} ${UP_TO_DATE}` }
    expect(resultBannerContent(result)).toEqual(expected)
    expect(resultBannerContent(await received({}))).toEqual(expected)
  })
  it.each(Object.entries(SAYS))('B-4 %s, with resources another check couldn\'t evaluate, or a failed check: amber, both said', async (state, says) => {
    const unchecked = await received({ state }, ['i-0aaaaaaaaaaaaaaaa'])
    expect(resultBannerContent(unchecked)).toEqual({ tone: 'warning', title: GAPS, description: `${ran(state)} of 3 checks ran. 1 resource couldn't be fully checked. ${says} ${UP_TO_DATE}` })
    const failed = { ...(await received({ state })), state: 'partial' as const, checksRan: ran(state) - 1, failedChecks: [{ reason: 'timeout' as const, count: 1 }] }
    expect(resultBannerContent(failed)).toEqual({ tone: 'warning', title: GAPS, description: `${ran(state) - 1} of 3 checks ran. 1 check couldn't run because of a timeout. ${says} ${UP_TO_DATE}` })
  })
  it('no state recorded, and it was another check that failed: both said', async () => {
    const result = { ...(await received({})), state: 'partial' as const, checksRan: 1, failedChecks: [{ reason: 'timeout' as const, count: 1 }] }
    expect(resultBannerContent(result).description).toBe(`1 of 3 checks ran. 1 check couldn't run because of a timeout. ${SAYS.placeholder_state} ${UP_TO_DATE}`)
  })
  it('the check failed: the general sentence alone; the same check is never counted twice', async () => {
    expect(resultBannerContent(await received({ success: false }))).toEqual({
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
