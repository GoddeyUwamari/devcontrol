/** C4b-on ON-8 (founder ruling N-4): what a finding may say about AWS's figure. "No AWS figure" only where AWS gave none. */
import { describe, expect, it } from 'vitest'
import { awsFigureOf, awsSignalFigureOf, carriesAwsEvidence } from '../aws-figure'

const usd = (value: number) => ({ currency: 'USD', value })
/** The two ways the server sends one figure: an over-provisioned finding's estimate, and a stored idle one. */
const FORMS: [string, (after: unknown, onDemand: unknown) => Parameters<typeof awsFigureOf>[0]][] = [
  ['EC2 Rightsizing', (after, onDemand) => ({ issue: 'EC2 Rightsizing', metadata: { ec2_rightsizing: { aws_compute_optimizer_estimate: { on_demand_monthly: onDemand, after_discounts_monthly: after, savings_estimation_source: 'PublicPricing' } } } })],
  ...['Idle instance, reported by AWS', 'Idle Instance'].map((issue): (typeof FORMS)[number] => [issue, (after, onDemand) => ({
    issue, metadata: { aws_idle_estimate: { monthly: after ?? onDemand, kind: after ? 'after' : onDemand ? 'ondemand' : null, source: 'PublicPricing' } },
  })]),
]

describe.each(FORMS)('%s', (issue, finding) => {
  it.each<[string, unknown, unknown, object]>([
    ['after discounts', usd(58), usd(91), { state: 'amount', amount: 58, kind: 'after', source: 'PublicPricing' }],
    ['On-Demand only', null, usd(91), { state: 'amount', amount: 91, kind: 'ondemand', source: 'PublicPricing' }],
    ['under a cent', null, usd(0.004), { state: 'amount', amount: 0.004, kind: 'ondemand', source: 'PublicPricing' }],
    ['$0 after discounts, never the $58 On-Demand', usd(0), usd(58), { state: 'no_saving', kind: 'after' }],
    ['below $0', usd(-3), usd(58), { state: 'no_saving', kind: 'after' }],
    ['$0 On-Demand', null, usd(0), { state: 'no_saving', kind: 'ondemand' }],
    ['another currency, never the On-Demand USD', { currency: 'CNY', value: 9 }, usd(58), { state: 'not_usd' }],
    ['$0 in another currency', { currency: 'CNY', value: 0 }, null, { state: 'not_usd' }],
    ['AWS gave none', null, null, { state: 'none' }],
    ['an unreadable amount', { currency: 'USD', value: '58' }, null, { state: 'withheld' }],
  ])('%s', (_name, after, onDemand, expected) => {
    expect(awsFigureOf(finding(after, onDemand))).toEqual(expected)
  })
  it('not served (a previous AWS account\'s): withheld, never "AWS gave none"', () => {
    for (const metadata of [undefined, null, {}, { ec2_rightsizing: {} }, { aws_idle_estimate: null }]) expect(awsFigureOf({ issue, metadata })).toEqual({ state: 'withheld' })
  })
})

it('a finding of another check never speaks of an AWS figure', () => {
  expect(awsFigureOf({ issue: 'Idle RDS Instance', metadata: { aws_idle_estimate: { monthly: usd(5), kind: 'after', source: null } } })).toEqual({ state: 'withheld' })
})
it('the over-provisioned signal beside a low-activity finding', () => {
  expect(awsSignalFigureOf({ metadata: { aws_rightsizing_signal: { monthly: usd(9), kind: 'after', source: 'CostExplorerRightsizing' } } })).toEqual({ state: 'amount', amount: 9, kind: 'after', source: 'CostExplorerRightsizing' })
  expect(awsSignalFigureOf({ metadata: {} })).toEqual({ state: 'withheld' })
})
it('carriesAwsEvidence: AWS\'s own keys only, never DevControl\'s outcome (always served, even with the gate off)', () => {
  expect(carriesAwsEvidence({ metadata: { devcontrol_low_activity: { kind: 'low_activity' }, ec2_rightsizing: { first_found_at: 'x' } } })).toBe(false)
  expect(carriesAwsEvidence({ metadata: { aws_idle_estimate: {} } })).toBe(true)
  expect(carriesAwsEvidence({ metadata: { aws_rightsizing_signal: {} } })).toBe(true)
  expect(carriesAwsEvidence({ metadata: { ec2_rightsizing: { aws_compute_optimizer_estimate: {} } } })).toBe(true)
})
