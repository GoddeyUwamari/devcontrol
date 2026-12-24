/** C4b-on ON-3: which findings carry a figure of AWS's, and the feed's words for it. Pure. */
import * as rules from '../../config/optimization-rules';
import { awsEstimatePhrase, awsMonthlyFigure, countAwsFigureFindings } from '../aws-estimate-figure';

const { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING } = rules;
const usd = (value: unknown) => ({ currency: 'USD', value });
const rightsizing = (after: unknown, onDemand: unknown) =>
  ({ ec2_rightsizing: { aws_compute_optimizer_estimate: { after_discounts_monthly: after, on_demand_monthly: onDemand, counted_in_totals: false } } });
const idle = (monthly: unknown) => ({ aws_idle_estimate: { monthly, kind: 'after', source: null, counted_in_totals: false } });

describe('awsMonthlyFigure', () => {
  it.each([
    ['after discounts, when AWS supplies it', usd(41.5), usd(58), 41.5],
    ['On-Demand, when it does not', null, usd(58), 58],
    ['neither', null, null, null],
    // B2: supplied means supplied. On-Demand would overstate a saving AWS puts at $0.
    ['after discounts $0: not replaced by On-Demand', usd(0), usd(58), null],
    ['after discounts in another currency: not converted, not replaced', { currency: 'CNY', value: 300 }, usd(58), null],
    ['an unrecognized currency', null, { currency: 'unrecognized', value: 58 }, null],
    ['no currency', null, { value: 58 }, null],
    ['a negative amount', null, usd(-3), null],
    ['an amount that is not a number', null, usd('58'), null],
  ])('rightsizing, %s', (_name, after, onDemand, expected) => {
    expect(awsMonthlyFigure(ISSUE_EC2_RIGHTSIZING, rightsizing(after, onDemand))).toBe(expected);
  });

  it.each([ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE])('%s: the figure stored with AWS\'s idle verdict', (issue) => {
    expect(awsMonthlyFigure(issue, idle(usd(34)))).toBe(34);
    for (const none of [null, usd(0), { currency: 'CNY', value: 34 }]) expect(awsMonthlyFigure(issue, idle(none))).toBeNull();
    // AWS's over-provisioned signal on an idle finding is evidence, not that finding's figure.
    expect(awsMonthlyFigure(issue, { aws_rightsizing_signal: { monthly: usd(20) }, ...rightsizing(usd(20), null) })).toBeNull();
  });

  it('no other issue has one, whatever its metadata holds', () => {
    const everything = { ...rightsizing(usd(58), usd(58)), ...idle(usd(34)) };
    const issues = Object.entries(rules).flatMap(([name, value]) => (name.startsWith('ISSUE_') && typeof value === 'string' ? [value] : []));
    expect(issues.length).toBeGreaterThan(15);
    expect(issues.filter((issue) => awsMonthlyFigure(issue, everything) !== null).sort()).toEqual([ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING].sort());
  });

  it.each([[null], [undefined], [[]], ['text'], [7], [{ ec2_rightsizing: null, aws_idle_estimate: 'x' }]])('malformed metadata %j: none', (metadata) => {
    for (const issue of [ISSUE_EC2_RIGHTSIZING, ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE]) expect(awsMonthlyFigure(issue, metadata)).toBeNull();
  });

  it('countAwsFigureFindings counts findings, never dollars', () => {
    expect(countAwsFigureFindings([
      { issue: ISSUE_EC2_RIGHTSIZING, metadata: rightsizing(usd(5000), usd(9000)) },
      { issue: ISSUE_EC2_AWS_IDLE, metadata: idle(usd(34)) },
      { issue: ISSUE_EC2_AWS_IDLE, metadata: idle(null) },
      { issue: ISSUE_EC2_IDLE_INSTANCE },
    ])).toBe(2);
    expect(countAwsFigureFindings([])).toBe(0);
  });
});

describe('awsEstimatePhrase', () => {
  it.each([[58, 'AWS estimate $58.00/mo'], [1234.5, 'AWS estimate $1,234.50/mo'], [0.4, 'AWS estimate $0.40/mo'], [0.004, 'AWS estimate less than $0.01/mo'], [null, 'no AWS figure']])(
    '%s: %s', (figure, phrase) => { expect(awsEstimatePhrase(figure)).toBe(phrase); });
});
