/**
 * C4b-on ON-8: every new string is the locked one, character for character. c4b-on-8-locked-strings.json was extracted
 * by script from the two locked files it names (the mock's own source, and the addendum's tables), never typed.
 */
import { describe, expect, it } from 'vitest'
import locked from './c4b-on-8-locked-strings.json'
import * as copy from '../rightsizingCopy'
import { GAPS_UP_TO_DATE, RESULT_GAPS_TITLE } from '../costScanBanner'

const { mock, addendum } = locked
type Row = keyof typeof addendum
const cell = (id: Row, index = 0) => addendum[id][index]

it('from the two locked files', () => {
  expect(locked.sources).toEqual({
    'c4b-on-mock-r8-review.zip': 'e4825cf566355c64842684b16548f97d85821e7d37568dba674275a4a9b6b228',
    'c4b-on-copy-addendum-v1.md': '327e44ed7be069d9a810dde6cc81e5642329fae5e45cff4934fd66e161cbc455',
  })
})

it('the mock: every string, by its inventory id', () => {
  const { cloudwatch, ...devControl } = mock['sig-dev']
  const ours: Record<keyof typeof mock, unknown> = {
    'fig-after': copy.FIGURE_LABEL.after, 'fig-ondemand': copy.FIGURE_LABEL.ondemand, 'fig-none': copy.NO_AWS_FIGURE, 'fig-nonusd': copy.NO_AWS_FIGURE_IN_USD,
    'fig-basis': Object.fromEntries(['PublicPricing', 'CostExplorerRightsizing', 'CostOptimizationHub', 'unknown'].map((source) => [source, copy.figureBasis(source)])),
    'idle-aws-under': copy.idleAwsUnder('after', '$28/mo', 'CostExplorerRightsizing'), 'idle-default-total': copy.IDLE_DEFAULT_NO_TOTAL,
    'sig-title': copy.SIGNALS_TITLE, chip: copy.CHECKS_DISAGREE, 'sig-dev-idle': copy.SIGNAL_LOW_ACTIVITY, 'sig-dev': mock['sig-dev'], 'sig-aws-idle': copy.SIGNAL_AWS_IDLE,
    'sig-aws-over': [copy.signalAwsOver('t3.small', '$9/mo'), copy.signalAwsOver('t3.small', null)],
    'reopened-rec': copy.reopenedRecommendation('m6i.large', 'm6i.xlarge'), 'reopened-type': copy.reopenedType('r6i.2xlarge', 'r6i.4xlarge'),
    'reopened-kind': [copy.reopenedKind(copy.KIND_TEXT.idle, copy.KIND_TEXT.over_provisioned), copy.reopenedKind(copy.KIND_TEXT.over_provisioned, copy.KIND_TEXT.idle)],
    'back-on': copy.backOn('Dec 16, 2026'), 'notice-title': copy.NOTICE_TITLE, 'n-update': [copy.NOTICE_UPDATE, copy.NOTICE_UPDATE_ACTION], 'n-notenrolled': copy.noticeNotEnrolled('{until}'),
    'n-owner-sooner': [copy.OWNER_SOONER, copy.OWNER_SOONER_ACTION], 'n-nonowner-sooner': copy.NON_OWNER_SOONER, 'n-pending': copy.NOTICE_TURNING_ON, 'n-failed': copy.NOTICE_ENROLLMENT_FAILED,
    'n-notready': copy.NOTICE_STILL_ANALYSING, 'n-notcapable': [copy.NOTICE_POLICIES, copy.NOTICE_POLICIES_ACTION], 'n-couldnt': copy.noticeCouldntCheck('{time}'), 'n-denied': copy.noticeDenied('{until}'),
    'n-hold': Object.fromEntries(Object.entries(copy.HOLD_REASON_TEXT).map(([key, text]) => [key, copy.noticeHold('{time}', text, '{until}')])), 'n-shownfrom': copy.noticeShownFrom('{date}'),
    'n-region': copy.noticeRegion('{region}'), 'n-plan': [copy.NOTICE_PLAN, 'See plans'], 'n-plan-down': copy.NOTICE_PLAN_DOWNGRADED, 'n-notchecked': copy.NOTICE_NOT_CHECKED,
    'cov-notrunning': copy.COVERAGE_NOT_RUNNING, 'cov-running-wait': copy.COVERAGE_WAITING, 'cov-running-retry': copy.COVERAGE_RETRY, 'cov-notchecked': copy.COVERAGE_NOT_CHECKED, 'cov-plan': copy.COVERAGE_PLAN,
    'aws-bullet': [copy.awsFiguresLine(1), copy.awsFiguresLine(3)], disclaimer: copy.DISCLAIMER_WITH_AWS,
    'norec-summary': [copy.noRecommendationSummary({ tooNew: 2, notCovered: 1 }), copy.noRecommendationSummary({ tooNew: 1, notCovered: 1 })], 'empty-heading': copy.NOTHING_IN_WHAT_WAS_CHECKED,
    'empty-body': [[2, 1], [1, 3]].map(([tooNew, notCovered]) => copy.emptyBodyWithGap({ kind: 'no_recommendation', tooNew, notCovered }, null)),
  }
  expect(ours).toEqual(mock)
  expect(copy.SIGNAL_DEVCONTROL).toEqual({ ...devControl, cloudwatch_failed: cloudwatch, cloudwatch_incomplete: cloudwatch })
})

describe('the addendum, by its ids', () => {
  it('A1, A2, A5', () => {
    expect([copy.NO_SAVING.after, copy.NO_SAVING.ondemand, copy.noticeNotEnrolledNoHold('{time}')]).toEqual([cell('A1'), cell('A2'), cell('A5')])
  })
  it('A6, A7, and A8 before the schedule sentence', () => {
    for (const [kind, id] of [['not_read', 'A6'], ['still_analysing', 'A7']] as const) {
      expect(copy.emptyBodyWithGap({ kind }, null)).toBe(cell(id))
      expect(copy.emptyBodyWithGap({ kind }, '2 resources couldn\'t be fully checked (S3)')).toBe(cell(id).replace('DevControl runs the checks again', `${cell('A8').replace('{N}', '2')} DevControl runs the checks again`))
    }
  })
  it('A9a, A9b', () => {
    const many = (text: string) => text.replaceAll('{n}', '3')
    for (const [id, counts] of [['A9a', { tooNew: 3, notCovered: 0 }], ['A9b', { tooNew: 0, notCovered: 3 }]] as const) {
      expect(copy.noRecommendationSummary(counts)).toBe(many(cell(id, 1)))
      expect(copy.emptyBodyWithGap({ kind: 'no_recommendation', ...counts }, null).startsWith(`${many(cell(id, 2))} DevControl's other checks`)).toBe(true)
    }
    expect(copy.noRecommendationSummary({ tooNew: 1, notCovered: 0 })).toBe("1 instance doesn't have an AWS Compute Optimizer recommendation (too new for AWS to analyse).")
    expect(copy.emptyBodyWithGap({ kind: 'no_recommendation', tooNew: 1, notCovered: 0 }, null)).toContain("1 instance doesn't have an AWS Compute Optimizer recommendation because it's too new for AWS")
  })
  it('C-1 to C-8, by the state each row names; C-8 for anything else', () => {
    for (const id of ['C-1', 'C-2', 'C-3', 'C-4', 'C-5', 'C-6', 'C-7'] as const) expect(copy.rightsizingRunSentence(cell(id, 1))).toBe(cell(id))
    for (const state of [null, 'placeholder_state', 'toString']) expect(copy.rightsizingRunSentence(state)).toBe(cell('C-8'))
  })
  it('the "Last analysis" line: L-1, L-2, and C-8 without its full stop (copy-4)', () => {
    expect([copy.ONE_CHECK_DIDNT_RUN, copy.RESULTS_MAY_BE_INCOMPLETE, `${copy.RIGHTSIZING_NOT_RECORDED}.`]).toEqual([cell('L-1'), cell('L-2'), cell('C-8')])
  })
  it('B-1 to B-3: the title and the last sentence', () => {
    expect(cell('B-1', 2)).toContain(`Title: ${RESULT_GAPS_TITLE}. Body: {ran} of {total} checks ran.`)
    for (const id of ['B-1', 'B-2', 'B-3'] as const) expect(cell(id, 2).endsWith(GAPS_UP_TO_DATE)).toBe(true)
  })
})
