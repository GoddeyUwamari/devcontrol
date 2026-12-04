/**
 * buildFargateSpend (fargate-spend.ts), pure: net of credits and refunds by
 * the netTotal rule, components before adjustments, report states from the
 * account's 30d view, no $0 for a not-reported day, unknown usage types kept
 * as Other Fargate. Every figure is a fixture.
 */
import type { ResultByTime } from '@aws-sdk/client-cost-explorer';
import { buildFargateSpend, type FargateSpend } from '../fargate-spend';
import type { CostReportState } from '../cost-trend-report-state';

type G = [recordType: string, usageType: string, amount: string];

function result(date: string, groups: G[]): ResultByTime {
  const [y, m, d] = date.split('-').map(Number);
  const end = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return {
    TimePeriod: { Start: date, End: end },
    Total: {},
    Groups: groups.map(([recordType, usageType, amount]) => ({ Keys: [recordType, usageType], Metrics: { UnblendedCost: { Amount: amount, Unit: 'USD' } } })),
    Estimated: true,
  };
}

const PERIOD = { start: '2026-12-01', end: '2026-12-05' };
const FETCHED_AT = '2026-12-04T10:00:00.000Z';

function build(results: ResultByTime[], states: Record<string, CostReportState | undefined>): FargateSpend {
  return buildFargateSpend({
    period: PERIOD,
    results,
    accountDays: Object.entries(states).map(([date, reportState]) => ({ date, reportState })),
    fetchedAt: FETCHED_AT,
  });
}

const ALL_FINAL = { '2026-12-01': 'final', '2026-12-02': 'final', '2026-12-03': 'final', '2026-12-04': 'final' } as const;

describe('net of credits and refunds (netTotal rule)', () => {
  const spend = build(
    [
      result('2026-12-01', [
        ['Usage', 'USE1-Fargate-vCPU-Hours:perCPU', '10.00'],
        ['Usage', 'USE1-Fargate-GB-Hours', '2.50'],
        ['Usage', 'EU-Fargate-ARM-vCPU-Hours:perCPU', '1.25'],
        ['Usage', 'USE1-Fargate-EphemeralStorage-GB-Hours', '0.10'],
        ['Credit', 'USE1-Fargate-vCPU-Hours:perCPU', '-12.00'],
      ]),
      result('2026-12-02', [
        ['Usage', 'USE1-SpotUsage-Fargate-vCPU-Hours:perCPU', '3.00'],
        ['Usage', 'USE1-SpotUsage-Fargate-GB-Hours', '0.75'],
        ['SavingsPlanCoveredUsage', 'USE1-Fargate-vCPU-Hours:perCPU', '4.00'],
        ['SavingsPlanNegation', 'USE1-Fargate-vCPU-Hours:perCPU', '-4.00'],
        ['Refund', '', '-1.00'],
        ['Tax', '', '0.40'],
      ]),
      result('2026-12-03', [
        ['Usage', 'USE1-Fargate-Windows-vCPU-Hours:perCPU', '2.00'],
        ['Usage', 'USE1-Fargate-Windows-GB-Hours', '0.50'],
        ['Usage', 'USE1-Fargate-Windows-OS-Hours:perCPU', '1.00'],
        ['Usage', 'USE1-ECS-Anywhere-Instance-hours', '0.30'],
      ]),
      result('2026-12-04', []),
    ],
    ALL_FINAL
  );

  it('components are usage before adjustments; adjustments keep their own record type', () => {
    expect(spend.totals).not.toBeNull();
    const t = spend.totals!;
    expect(t.components.vcpu).toBeCloseTo(10 + 1.25 + 4 + 2, 9);
    expect(t.components.memory).toBeCloseTo(2.5 + 0.5, 9);
    expect(t.components.ephemeral_storage).toBeCloseTo(0.1, 9);
    expect(t.components.spot_vcpu).toBeCloseTo(3, 9);
    expect(t.components.spot_memory).toBeCloseTo(0.75, 9);
    expect(t.components.windows_os_license).toBeCloseTo(1, 9);
    expect(t.components.other_fargate).toBe(0);
    expect(t.components.ecs_not_fargate).toBeCloseTo(0.3, 9);
    expect(t.adjustments).toEqual([
      { recordType: 'Credit', amount: -12 },
      { recordType: 'SavingsPlanNegation', amount: -4 },
      { recordType: 'Refund', amount: -1 },
      { recordType: 'Tax', amount: 0.4 },
    ]);
  });

  it('the net is the unclamped sum of every group and equals usage + adjustments', () => {
    const t = spend.totals!;
    const everyGroup = 10 + 2.5 + 1.25 + 0.1 - 12 + 3 + 0.75 + 4 - 4 - 1 + 0.4 + 2 + 0.5 + 1 + 0.3;
    expect(t.ecsNet).toBeCloseTo(everyGroup, 9);
    expect(t.fargateUsage + t.ecsNotFargate + t.adjustments.reduce((s, a) => s + a.amount, 0)).toBeCloseTo(t.ecsNet, 9);
    expect(t.fargateUsage).toBeCloseTo(10 + 2.5 + 1.25 + 0.1 + 3 + 0.75 + 4 + 2 + 0.5 + 1, 9);
    expect(spend.days.map((d) => d.net)).toEqual([expect.closeTo(1.85, 9), expect.closeTo(3.15, 9), expect.closeTo(3.8, 9), 0]);
  });

  it('a credit larger than the day\'s usage leaves the day net negative, never floored', () => {
    const negative = build([result('2026-12-01', [['Usage', 'USE1-Fargate-GB-Hours', '1.00'], ['Credit', 'USE1-Fargate-GB-Hours', '-5.00']])], { '2026-12-01': 'final' });
    expect(negative.days[0].net).toBe(-4);
    expect(negative.totals!.ecsNet).toBe(-4);
    expect(negative.totals!.components.memory).toBe(1);
  });

  it('byUsageType lists usage records only, by |amount|, with architecture and OS', () => {
    expect(spend.byUsageType[0]).toEqual({ usageType: 'USE1-Fargate-vCPU-Hours:perCPU', component: 'vcpu', architecture: 'x86', os: 'linux', amount: 14 });
    expect(spend.byUsageType.find((r) => r.usageType === 'EU-Fargate-ARM-vCPU-Hours:perCPU')).toMatchObject({ architecture: 'arm', os: 'linux' });
    expect(spend.byUsageType.find((r) => r.usageType === 'USE1-Fargate-Windows-OS-Hours:perCPU')).toMatchObject({ component: 'windows_os_license', os: 'windows' });
    expect(spend.byUsageType.some((r) => r.usageType === '')).toBe(false);
  });

  it('a final day without ECS line items is a real $0, not a gap', () => {
    expect(spend.days[3]).toEqual({ date: '2026-12-04', reportState: 'final', components: expect.objectContaining({ vcpu: 0 }), adjustments: 0, net: 0, lineItems: 0 });
  });
});

describe('finished vs still-updating days follow the account report state', () => {
  const results = [
    result('2026-12-01', [['Usage', 'USE1-Fargate-vCPU-Hours:perCPU', '5.00']]),
    result('2026-12-02', [['Usage', 'USE1-Fargate-vCPU-Hours:perCPU', '2.00']]),
    result('2026-12-03', []),
    result('2026-12-04', []),
  ];

  it('not_reported days have no amounts (null), never $0, and are left out of the totals', () => {
    const spend = build(results, { '2026-12-01': 'final', '2026-12-02': 'updating', '2026-12-03': 'not_reported', '2026-12-04': 'not_reported' });
    expect(spend.days.map((d) => [d.date, d.reportState, d.net])).toEqual([
      ['2026-12-01', 'final', 5],
      ['2026-12-02', 'updating', 2],
      ['2026-12-03', 'not_reported', null],
      ['2026-12-04', 'not_reported', null],
    ]);
    expect(spend.days[2].components).toBeNull();
    expect(spend.days[2].adjustments).toBeNull();
    expect(spend.dayCounts).toEqual({ final: 1, updating: 1, notReported: 2 });
    expect(spend.totals!.ecsNet).toBe(7);
  });

  it('a day the (older) account series calls not_reported but this read has ECS lines for is updating, never dropped', () => {
    const spend = build(results, { '2026-12-01': 'final', '2026-12-02': 'not_reported', '2026-12-03': 'not_reported', '2026-12-04': 'not_reported' });
    expect(spend.days[1]).toMatchObject({ reportState: 'updating', net: 2 });
    expect(spend.totals!.ecsNet).toBe(7);
  });

  it('a day missing from the account series, or without a state, is not_reported', () => {
    const spend = build(results.slice(2), { '2026-12-04': undefined });
    expect(spend.days.map((d) => d.reportState)).toEqual(['not_reported', 'not_reported']);
    expect(spend.totals).toBeNull();
    expect(spend.byUsageType).toEqual([]);
  });

  it('nothing reported yet (the 1st of the month): totals null, never a $0 month', () => {
    const spend = buildFargateSpend({ period: { start: '2026-12-01', end: '2026-12-02' }, results: [result('2026-12-01', [])], accountDays: [{ date: '2026-12-01', reportState: 'not_reported' }], fetchedAt: FETCHED_AT });
    expect(spend.totals).toBeNull();
    expect(spend.days).toEqual([{ date: '2026-12-01', reportState: 'not_reported', components: null, adjustments: null, net: null, lineItems: 0 }]);
  });

  it('reported days with no ECS line items at all: totals of $0 with lineItems 0 (the "no Fargate spend" state)', () => {
    const spend = build([result('2026-12-01', []), result('2026-12-02', [])], { '2026-12-01': 'final', '2026-12-02': 'updating' });
    expect(spend.lineItems).toBe(0);
    expect(spend.totals).toMatchObject({ fargateUsage: 0, ecsNotFargate: 0, ecsNet: 0, adjustments: [] });
  });

  it('results outside the period are ignored, and days come back in date order', () => {
    const spend = build([results[1], result('2026-11-30', [['Usage', 'USE1-Fargate-GB-Hours', '99']]), results[0]], ALL_FINAL);
    expect(spend.days.map((d) => d.date)).toEqual(['2026-12-01', '2026-12-02']);
    expect(spend.totals!.ecsNet).toBe(7);
  });
});

describe('unrecognised usage types: Other Fargate, never dropped', () => {
  it('kept in the components, the net and byUsageType, and named (sorted, de-duplicated)', () => {
    const spend = build(
      [
        result('2026-12-01', [['Usage', 'USE1-Fargate-GPU-Hours', '4.00'], ['Usage', 'USE1-Fargate-GB-Hours', '1.00']]),
        result('2026-12-02', [['Usage', 'USE1-Fargate-GPU-Hours', '1.00'], ['Usage', 'APS1-Fargate-NewThing', '0.50']]),
      ],
      ALL_FINAL
    );
    expect(spend.totals!.components.other_fargate).toBe(5.5);
    expect(spend.totals!.fargateUsage).toBe(6.5);
    expect(spend.totals!.ecsNet).toBe(6.5);
    expect(spend.unrecognisedUsageTypes).toEqual(['APS1-Fargate-NewThing', 'USE1-Fargate-GPU-Hours']);
    expect(spend.byUsageType.find((r) => r.usageType === 'USE1-Fargate-GPU-Hours')).toEqual({ usageType: 'USE1-Fargate-GPU-Hours', component: 'other_fargate', architecture: null, os: null, amount: 5 });
  });

  it('an unknown record type is an adjustment under its own name, still in the net', () => {
    const spend = build([result('2026-12-01', [['Usage', 'USE1-Fargate-GB-Hours', '2.00'], ['Some New Discount', 'USE1-Fargate-GB-Hours', '-0.50']])], { '2026-12-01': 'final' });
    expect(spend.totals!.adjustments).toEqual([{ recordType: 'Some New Discount', amount: -0.5 }]);
    expect(spend.totals!.ecsNet).toBe(1.5);
    expect(spend.unrecognisedUsageTypes).toEqual([]);
  });
});

describe('a group without the cost metric fails the read, never $0', () => {
  it('throws CostMetricMissingError', () => {
    const bad: ResultByTime = { TimePeriod: { Start: '2026-12-01', End: '2026-12-02' }, Groups: [{ Keys: ['Usage', 'USE1-Fargate-GB-Hours'], Metrics: {} }] };
    expect(() => build([bad], { '2026-12-01': 'final' })).toThrow(/COST_METRIC_MISSING/);
  });
});
