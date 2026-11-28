/**
 * Placeholder-costs PR 2, item 8: the never-show-$0 formatter follow-ups.
 *   - Q-D: the POST /analyze message never says "$0.00/month".
 *   - P-1: DynamoDB description figures use the one shared cents formatter, which rounds a
 *     half-cent as the stored NUMERIC(10,2) and the card do (0.365 -> $0.37, not toFixed's $0.36).
 *   - DynamoDB on-demand descriptions: never a negative figure ("$-3.20") or a $0 placeholder.
 */
import { describeAnalyzeMessage } from '../estimated-savings';
import {
  centsText,
  modeledAdvantageBelowFloorReason,
  modeledCostDifferenceText,
  modeledOnDemandCostText,
  roundsToZeroCents,
} from '../dynamodb-cost-text';
import costOptimizationService from '../cost-optimization.service';

const MONEY_ZERO = /(?<![\d.,<])\$0(?:\.0{1,2})?(?![\d.,])/;
const NEGATIVE_MONEY = /\$-|-\$/;

describe('Q-D: the /analyze message never shows $0.00/month', () => {
  it('a positive total keeps a figure (the product savings formatter)', () => {
    expect(describeAnalyzeMessage(2, 12.4, {})).toBe('Analysis complete. Found 2 optimization opportunities with estimated potential savings of $12/month.');
    expect(describeAnalyzeMessage(1, '0.42', {})).toBe('Analysis complete. Found 1 optimization opportunities with estimated potential savings of $0.42/month.');
  });

  it.each([[0], ['0.00'], [null], [undefined], [Number.NaN], [-1]])('total %p: "no dollar estimate", never $0', (total) => {
    const text = describeAnalyzeMessage(3, total as never, {});
    expect(text).toBe('Analysis complete. Found 3 optimization opportunities with no dollar estimate.');
    expect(text).not.toMatch(MONEY_ZERO);
  });

  it('no estimate but upper bounds: each bound on its own, never added to a $0 total', () => {
    const text = describeAnalyzeMessage(2, 0, { S3: 41.27, DynamoDB: 20 });
    expect(text).toBe(
      'Analysis complete. Found 2 optimization opportunities with no dollar estimate. ' +
      'Up to $41/month if S3 data qualifies for Standard-IA (upper bound). ' +
      'Up to $20/month if DynamoDB provisioned capacity were cut to its observed peak (upper bound).'
    );
    expect(text).not.toMatch(MONEY_ZERO);
  });
});

// PR 2 follow-up: whole dollars from $1, but a positive amount under $1 never reads "$0/month". The
// project's money rule (formatSavingsCurrency, mirrored in lib/utils.ts): "<$0.01" under a cent,
// cents under $1, whole dollars from $1. A zero or missing total keeps "no dollar estimate".
describe('PR 2 follow-up: /analyze under $1', () => {
  const msg = (total: number | string) => describeAnalyzeMessage(1, total, {});
  const head = 'Analysis complete. Found 1 optimization opportunities with ';

  it.each([
    [12.34, 'estimated potential savings of $12/month.'],
    [1.49, 'estimated potential savings of $1/month.'],
    [0.75, 'estimated potential savings of $0.75/month.'],
    [0.01, 'estimated potential savings of $0.01/month.'],
    ['0.75', 'estimated potential savings of $0.75/month.'],
    [0.004, 'estimated potential savings of <$0.01/month.'],
  ])('%p -> %s', (total, tail) => {
    expect(msg(total)).toBe(head + tail);
    expect(msg(total)).not.toMatch(/\$0\/month/);
    expect(msg(total)).not.toMatch(MONEY_ZERO);
  });

  it.each([[0], ['0.00'], [null], [undefined]])('zero or no price (%p): "no dollar estimate", never a manufactured figure', (total) => {
    expect(describeAnalyzeMessage(1, total as never, {})).toBe(head + 'no dollar estimate.');
  });

  it('an upper bound under $1 keeps its cents too', () => {
    const text = describeAnalyzeMessage(1, 0, { S3: 0.75 });
    expect(text).toBe(head + 'no dollar estimate. Up to $0.75/month if S3 data qualifies for Standard-IA (upper bound).');
    expect(text).not.toMatch(MONEY_ZERO);
  });
});

describe('P-1: one shared cents formatter, rounding as the stored figure does', () => {
  it.each([
    [0.365, '$0.37'],
    [14.235, '$14.24'],
    [0.005, '$0.01'],
    [12.345, '$12.35'],
    [1234.5, '$1,234.50'],
  ])('%p -> %s', (amount, text) => {
    expect(centsText(amount)).toBe(text);
  });

  it('0.365 is $0.37 in the description, where toFixed(2) printed $0.36', () => {
    expect((0.365).toFixed(2)).toBe('0.36'); // the old, inconsistent rounding
    const description: string = (costOptimizationService as any).buildDynamoDBCapacityDescription({
      currentReadCapacity: 4, currentWriteCapacity: 3,
      readAnalysis: { validUtilizationIntervals: 700, totalIntervals: 720, lowUtilizationPercentage: 97, highestHourlyAverageUtilizationPercent: 10, throttleValidIntervals: 700, throttleConfirmedIntervals: 0 },
      writeAnalysis: { validUtilizationIntervals: 700, totalIntervals: 720, lowUtilizationPercentage: 97, highestHourlyAverageUtilizationPercent: 10, throttleValidIntervals: 700, throttleConfirmedIntervals: 0 },
      readQualifies: true, writeQualifies: true, billingMode: 'PROVISIONED', autoscalingState: 'AUTOSCALING_DISABLED', tableAgeDays: 400,
      currentMonthlyCost: 2.5, modeledMonthlySavings: 0.365,
    });
    expect(description).toContain('up to $0.37/month (an upper bound');
    expect(description).not.toContain('$0.36');
  });

  it('a figure that rounds to zero cents is zero, either sign', () => {
    for (const x of [0, -0, 0.004, -0.004, 2.220446049250313e-16, 0.004999999999999999]) expect(roundsToZeroCents(x)).toBe(true);
    for (const x of [0.005, -0.005, 0.01, 3.2]) expect(roundsToZeroCents(x)).toBe(false);
  });
});

describe('DynamoDB mode comparison: never a negative or $0 figure', () => {
  it('gate reason: a negative advantage is said in words with the absolute amount', () => {
    const text = modeledAdvantageBelowFloorReason(-3.2, 15);
    expect(text).toBe('on-demand is modeled to cost $3.20/month more than provisioned, so there is no advantage (DevControl policy floor: $15)');
    expect(text).not.toMatch(NEGATIVE_MONEY);
  });

  it.each([[0], [0.004], [-0.004]])('gate reason: %p is "no modeled monthly advantage", never $0.00', (diff) => {
    const text = modeledAdvantageBelowFloorReason(diff, 15);
    expect(text).toBe('no modeled monthly advantage (the two modeled costs are within $0.01 of each other), below the $15 DevControl policy floor');
    expect(text).not.toMatch(MONEY_ZERO);
  });

  it('gate reason: a positive advantage keeps its figure', () => {
    expect(modeledAdvantageBelowFloorReason(7.5, 15)).toBe('modeled monthly advantage $7.50 is below the $15 DevControl policy floor');
  });

  it('on-demand cost: zero usage is "none modeled", sub-cent is "under $0.01", otherwise the figure', () => {
    expect(modeledOnDemandCostText(0)).toBe('none modeled: no request units consumed in the 30-day window');
    expect(modeledOnDemandCostText(0.003)).toBe('under $0.01/month equivalent');
    expect(modeledOnDemandCostText(12.5)).toBe('$12.50/month equivalent');
  });

  it('cost difference: the direction in words, never a sign; zero is "none"', () => {
    expect(modeledCostDifferenceText(-3.2, -12.34)).toBe('on-demand higher by $3.20/month (12.3% of the modeled provisioned cost)');
    expect(modeledCostDifferenceText(5, 20)).toBe('on-demand lower by $5.00/month (20.0% of the modeled provisioned cost)');
    expect(modeledCostDifferenceText(0, 0)).toBe('none (the two modeled costs are within $0.01 of each other)');
    expect(modeledCostDifferenceText(0.001, 0.01)).toBe('none (the two modeled costs are within $0.01 of each other)');
  });

  it('the full description: no "$-" and no "$0.00" for a negative difference and zero on-demand usage', () => {
    const dim = { averageUtilizationPercent: 10, percentIntervalsBelowPeakFraction: 50, highestObservedHourlyAverageThroughputPerSecond: 1, throttleValidIntervals: 700, throttleConfirmedIntervals: 0 };
    const build = (modeledOnDemandCost: number, modeledCostDifference: number): string => (costOptimizationService as any).buildDynamoDBModeComparisonDescription({
      currentReadCapacity: 5, currentWriteCapacity: 5, readAnalysis: dim, writeAnalysis: dim, billingMode: 'PROVISIONED',
      autoscalingState: 'AUTOSCALING_DISABLED', tableAgeDays: 400, capacityChangeSafeForRecommendation: true,
      modeledProvisionedCost: 3.25, modeledOnDemandCost, modeledCostDifference,
      modeledPercentageDifference: (modeledCostDifference / 3.25) * 100, recommend: false,
      blockedReasons: [modeledAdvantageBelowFloorReason(modeledCostDifference, 15)],
    });
    for (const text of [build(6.45, -3.2), build(0, 3.25), build(3.25, 0)]) {
      expect(text).not.toMatch(NEGATIVE_MONEY);
      expect(text).not.toMatch(/\$0\.00/);
    }
    expect(build(6.45, -3.2)).toContain('- Modeled cost difference: on-demand higher by $3.20/month');
    expect(build(0, 3.25)).toContain('- Modeled on-demand cost: none modeled: no request units consumed in the 30-day window');
  });
});
