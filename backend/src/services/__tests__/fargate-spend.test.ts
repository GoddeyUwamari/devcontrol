/**
 * buildFargateSpend (fargate-spend.ts), pure: net of credits and refunds by
 * the netTotal rule, components before adjustments, report states from the
 * account's 30d view, no $0 for a not-reported day, unknown usage types kept
 * as Other Fargate (Fargate shape) or Other ECS (never in the Fargate total;
 * fix round H-1), every bucket's verification (M-1) and the stated basis
 * (M-2). Every figure is a fixture.
 */
import type { ResultByTime } from '@aws-sdk/client-cost-explorer';
import { buildFargateSpend, FARGATE_SPEND_BASIS, FARGATE_SPEND_BUCKETS, type FargateSpend } from '../fargate-spend';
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
    expect(t.otherEcs).toBe(0);
    expect(t.fargateUsage + t.ecsNotFargate + t.otherEcs + t.adjustments.reduce((s, a) => s + a.amount, 0)).toBeCloseTo(t.ecsNet, 9);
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
    expect(spend.byUsageType[0]).toEqual({ usageType: 'USE1-Fargate-vCPU-Hours:perCPU', component: 'vcpu', architecture: 'x86', os: 'linux', verification: 'verified', amount: 14 });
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
    expect(spend.byUsageType.find((r) => r.usageType === 'USE1-Fargate-GPU-Hours')).toEqual({ usageType: 'USE1-Fargate-GPU-Hours', component: 'other_fargate', architecture: null, os: null, verification: 'unrecognised', amount: 5 });
    expect(spend.totals!.otherEcs).toBe(0);
  });

  it('H-1 (reviewer probe P5): an unknown name without the Fargate shape is Other ECS and never raises the Fargate total', () => {
    const spend = build(
      [
        result('2026-12-01', [['Usage', 'USE1-ECS-SomeNewNonFargate-Hours', '5.00'], ['Usage', 'USE1-Fargate-GB-Hours', '1.00']]),
        result('2026-12-02', [['Usage', 'USE1-ECS-Managed-Instances:c5.large', '2.00'], ['Usage', 'USE1-Fargate-GPU-Hours', '0.50'], ['Credit', 'USE1-ECS-SomeNewNonFargate-Hours', '-1.00']]),
      ],
      ALL_FINAL
    );
    const t = spend.totals!;
    expect(t.components.other_ecs).toBe(7);
    expect(t.otherEcs).toBe(7);
    expect(t.components.other_fargate).toBe(0.5);
    expect(t.fargateUsage).toBe(1.5);
    expect(t.ecsNotFargate).toBe(0);
    // Both Other buckets stay in the ECS net, and in the unrecognised list.
    expect(t.ecsNet).toBe(7.5);
    expect(t.fargateUsage + t.ecsNotFargate + t.otherEcs + t.adjustments.reduce((s, a) => s + a.amount, 0)).toBe(t.ecsNet);
    expect(spend.unrecognisedUsageTypes).toEqual(['USE1-ECS-Managed-Instances:c5.large', 'USE1-ECS-SomeNewNonFargate-Hours', 'USE1-Fargate-GPU-Hours']);
    expect(spend.byUsageType.find((r) => r.usageType === 'USE1-ECS-SomeNewNonFargate-Hours')).toEqual({ usageType: 'USE1-ECS-SomeNewNonFargate-Hours', component: 'other_ecs', architecture: null, os: null, verification: 'unrecognised', amount: 5 });
    expect(spend.days[0].components).toMatchObject({ other_ecs: 5, other_fargate: 0, memory: 1 });
  });

  it('H-1: a made-up non-Fargate name added to a day leaves the Fargate total exactly where it was', () => {
    const base: G[] = [['Usage', 'USE1-Fargate-vCPU-Hours:perCPU', '3.00'], ['Usage', 'USE1-Fargate-GB-Hours', '1.00']];
    const without = build([result('2026-12-01', base)], { '2026-12-01': 'final' });
    const withIt = build([result('2026-12-01', [...base, ['Usage', 'USE1-ECS-MadeUpMeter-Hours', '40.00']])], { '2026-12-01': 'final' });
    expect(withIt.totals!.fargateUsage).toBe(without.totals!.fargateUsage);
    expect(withIt.totals!.ecsNet).toBe(without.totals!.ecsNet + 40);
    expect(withIt.totals!.otherEcs).toBe(40);
  });

  it('an unknown record type is an adjustment under its own name, still in the net', () => {
    const spend = build([result('2026-12-01', [['Usage', 'USE1-Fargate-GB-Hours', '2.00'], ['Some New Discount', 'USE1-Fargate-GB-Hours', '-0.50']])], { '2026-12-01': 'final' });
    expect(spend.totals!.adjustments).toEqual([{ recordType: 'Some New Discount', amount: -0.5 }]);
    expect(spend.totals!.ecsNet).toBe(1.5);
    expect(spend.unrecognisedUsageTypes).toEqual([]);
  });
});

describe('verification in the response (M-1, reviewer probe P6): the Spot buckets are unverified', () => {
  const spend = build(
    [result('2026-12-01', [['Usage', 'USE1-SpotUsage-Fargate-GB-Hours', '2.00'], ['Usage', 'USE1-SpotUsage-Fargate-ARM-vCPU-Hours:perCPU', '1.00'], ['Usage', 'USE1-Fargate-GB-Hours', '0.50']])],
    { '2026-12-01': 'final' }
  );

  it('every bucket carries whether it is Fargate and its verification, in display order', () => {
    expect(spend.buckets).toEqual([
      { component: 'vcpu', fargate: true, verification: 'verified' },
      { component: 'memory', fargate: true, verification: 'verified' },
      { component: 'ephemeral_storage', fargate: true, verification: 'verified' },
      { component: 'spot_vcpu', fargate: true, verification: 'unverified' },
      { component: 'spot_memory', fargate: true, verification: 'unverified' },
      { component: 'windows_os_license', fargate: true, verification: 'verified' },
      { component: 'other_fargate', fargate: true, verification: 'unrecognised' },
      { component: 'ecs_not_fargate', fargate: false, verification: 'verified' },
      { component: 'other_ecs', fargate: false, verification: 'unrecognised' },
    ]);
    expect(spend.buckets).toBe(FARGATE_SPEND_BUCKETS);
    expect(Object.keys(spend.totals!.components)).toEqual(spend.buckets.map((b) => b.component));
  });

  it('Spot rows are unverified; on-demand rows verified', () => {
    expect(spend.totals!.components.spot_memory).toBe(2);
    expect(spend.byUsageType.map((r) => [r.usageType, r.component, r.verification])).toEqual([
      ['USE1-SpotUsage-Fargate-GB-Hours', 'spot_memory', 'unverified'],
      ['USE1-SpotUsage-Fargate-ARM-vCPU-Hours:perCPU', 'spot_vcpu', 'unverified'],
      ['USE1-Fargate-GB-Hours', 'memory', 'verified'],
    ]);
  });

  it('the serialised response never calls a Spot bucket or row verified', () => {
    const json = JSON.parse(JSON.stringify(spend)) as FargateSpend;
    for (const b of json.buckets) if (b.component.startsWith('spot_')) expect(b.verification).toBe('unverified');
    for (const r of json.byUsageType) if (r.component.startsWith('spot_')) expect(r.verification).toBe('unverified');
  });

  it('buckets are present even when nothing is reported yet', () => {
    const none = build([result('2026-12-01', [])], { '2026-12-01': 'not_reported' });
    expect(none.totals).toBeNull();
    expect(none.buckets).toBe(FARGATE_SPEND_BUCKETS);
  });
});

describe('the accounting basis is stated (M-2): components before credits, refunds and Savings Plans; net after', () => {
  it('every response carries the basis, which says the components do not sum to the net', () => {
    const spend = build([result('2026-12-01', [['Usage', 'USE1-Fargate-GB-Hours', '1.00'], ['SavingsPlanNegation', 'USE1-Fargate-GB-Hours', '-0.40']])], { '2026-12-01': 'final' });
    expect(spend.basis).toEqual({
      components: 'usage_before_credits_refunds_savings_plans',
      net: 'net_after_credits_refunds_savings_plans',
      componentsSumToNet: false,
      metric: 'UnblendedCost',
      currency: 'USD',
      rounding: 'unrounded',
    });
    expect(spend.basis).toBe(FARGATE_SPEND_BASIS);
    // And indeed they don't: the components are 1.00, the net 0.60.
    expect(spend.totals!.fargateUsage).toBe(1);
    expect(spend.totals!.ecsNet).toBeCloseTo(0.6, 9);
    const none = build([result('2026-12-01', [])], { '2026-12-01': 'not_reported' });
    expect(none.basis).toBe(FARGATE_SPEND_BASIS);
  });

  it('the basis cannot be changed by a caller', () => {
    expect(Object.isFrozen(FARGATE_SPEND_BASIS)).toBe(true);
    expect(Object.isFrozen(FARGATE_SPEND_BUCKETS)).toBe(true);
  });
});

describe('a group without the cost metric fails the read, never $0', () => {
  it('throws CostMetricMissingError', () => {
    const bad: ResultByTime = { TimePeriod: { Start: '2026-12-01', End: '2026-12-02' }, Groups: [{ Keys: ['Usage', 'USE1-Fargate-GB-Hours'], Metrics: {} }] };
    expect(() => build([bad], { '2026-12-01': 'final' })).toThrow(/COST_METRIC_MISSING/);
  });
});
