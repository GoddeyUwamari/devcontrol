/**
 * Fargate billed spend breakdown (ECS/Fargate plan item 3, Phase 1a): the
 * account-level split of the ECS SERVICE line by usage type, from ONE
 * GetCostAndUsage read (DAILY, UnblendedCost, Filter SERVICE = "Amazon Elastic
 * Container Service", GroupBy RECORD_TYPE then USAGE_TYPE) over the UTC month
 * to date. Pure here; the request and its cache are
 * AWSCostService.fetchFargateSpend.
 *
 * Rules (fargate-spend-build.md §3):
 *   - Account level only: no service, task or cluster attribution (F-9).
 *   - Each day's report state is the account's own, as the Costs page's 30d
 *     view shows it (the cached 90d SERVICE series sliced by
 *     thirtyDayTrendFrom). A filtered read can't tell "ECS not reported yet"
 *     from "no ECS that day"; the account-wide series can. One exception: a
 *     day the account series calls not_reported but that has ECS line items
 *     in this (newer) read is 'updating', never final and never dropped.
 *   - A not_reported day has no amounts (null), never $0. A final or updating
 *     day without ECS line items is a real $0 for ECS.
 *   - Usage record types (Usage, DiscountedUsage, SavingsPlanCoveredUsage)
 *     are split into components by usage type (fargate-usage-types.ts). Every
 *     other record type (Credit, Refund, SavingsPlanNegation, Tax, ...) is an
 *     adjustment, kept under its own name. Components are therefore usage
 *     BEFORE credits, refunds and Savings Plans; the net is after them.
 *   - The net is the netTotal rule: the unclamped sum of every group (so it
 *     can be negative), equal to the ECS line of the by-service trend for the
 *     same days. Nothing is floored, rounded or dropped here.
 *   - Unrecognised usage types are 'other_fargate': counted, never dropped,
 *     never guessed; their names are returned so the caller logs them (S-1).
 */
import type { ResultByTime } from '@aws-sdk/client-cost-explorer';
import { costMetricAmount } from './cost-month-state';
import type { CostReportState } from './cost-trend-report-state';
import {
  ALL_COMPONENTS,
  classifyUsageType,
  FARGATE_COMPONENTS,
  isUsageRecordType,
  type CpuArchitecture,
  type FargateComponent,
  type FargateOs,
} from './fargate-usage-types';

export type ComponentAmounts = Record<FargateComponent, number>;

export interface FargateSpendDay {
  /** YYYY-MM-DD (UTC). */
  date: string;
  reportState: CostReportState;
  /** null on a not_reported day. Usage before credits, refunds and Savings Plans. */
  components: ComponentAmounts | null;
  /** Sum of the day's adjustment record types; null on a not_reported day. */
  adjustments: number | null;
  /** Every ECS group of the day, unclamped (netTotal rule); null on a not_reported day. */
  net: number | null;
  /** ECS groups Cost Explorer returned for the day. */
  lineItems: number;
}

export interface FargateUsageTypeAmount {
  usageType: string;
  component: FargateComponent;
  architecture: CpuArchitecture | null;
  os: FargateOs | null;
  /** Usage records only, over reported days. */
  amount: number;
}

export interface FargateSpendTotals {
  /** Usage over reported days, by component (before adjustments). */
  components: ComponentAmounts;
  /** Sum of the Fargate components (every component but ecs_not_fargate), 'other_fargate' included. */
  fargateUsage: number;
  /** Recognised ECS charges that are not Fargate (EC2 launch-type metering, ECS Anywhere, Managed Instances). */
  ecsNotFargate: number;
  /** Adjustments by RECORD_TYPE, as Cost Explorer names them, largest |amount| first. */
  adjustments: Array<{ recordType: string; amount: number }>;
  /** fargateUsage + ecsNotFargate + every adjustment: the ECS line's net over reported days. */
  ecsNet: number;
}

export interface FargateSpend {
  /** The UTC month to date: start inclusive, end exclusive (tomorrow). */
  period: { start: string; end: string };
  /** When Cost Explorer answered the read (set by the service). */
  fetchedAt: string;
  days: FargateSpendDay[];
  /** null when no day of the period is reported yet: never a $0 month. */
  totals: FargateSpendTotals | null;
  /** By usage type over reported days, largest |amount| first. */
  byUsageType: FargateUsageTypeAmount[];
  dayCounts: { final: number; updating: number; notReported: number };
  /** ECS groups over reported days; 0 = no ECS charges at all in the reported days. */
  lineItems: number;
  /** Names that landed in 'other_fargate', sorted. Never amounts. */
  unrecognisedUsageTypes: string[];
}

/** One day's state as the account's 30d view decided it. */
export interface AccountDayState {
  date: string;
  reportState?: CostReportState;
}

function zeroComponents(): ComponentAmounts {
  return Object.fromEntries(ALL_COMPONENTS.map((c) => [c, 0])) as ComponentAmounts;
}

function day(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * The breakdown from the read's results (every page merged) and the account's
 * day states. `period` is the read's own TimePeriod.
 */
export function buildFargateSpend(input: {
  period: { start: string; end: string };
  results: ReadonlyArray<ResultByTime>;
  accountDays: ReadonlyArray<AccountDayState>;
  fetchedAt: string;
}): FargateSpend {
  const accountState = new Map<string, CostReportState | undefined>();
  for (const p of input.accountDays) accountState.set(day(p.date), p.reportState);

  const byUsageType = new Map<string, FargateUsageTypeAmount>();
  const adjustmentsByType = new Map<string, number>();
  const unrecognised = new Set<string>();
  const totals = zeroComponents();
  let ecsNet = 0;
  let reportedDays = 0;
  let lineItems = 0;
  const dayCounts = { final: 0, updating: 0, notReported: 0 };

  const days: FargateSpendDay[] = [...input.results]
    .filter((r) => {
      const start = day(r.TimePeriod?.Start ?? '');
      return start >= input.period.start && start < input.period.end;
    })
    .sort((a, b) => (a.TimePeriod?.Start ?? '').localeCompare(b.TimePeriod?.Start ?? ''))
    .map((result) => {
      const date = day(result.TimePeriod?.Start ?? '');
      const groups = result.Groups ?? [];
      // A day the account series doesn't carry, or carries without a state, is not decided: a gap.
      const accountDayState = accountState.get(date) ?? 'not_reported';
      const reportState: CostReportState = accountDayState === 'not_reported' && groups.length > 0 ? 'updating' : accountDayState;

      if (reportState === 'not_reported') {
        dayCounts.notReported++;
        return { date, reportState, components: null, adjustments: null, net: null, lineItems: groups.length };
      }
      if (reportState === 'updating') dayCounts.updating++;
      else dayCounts.final++;
      reportedDays++;
      lineItems += groups.length;

      const components = zeroComponents();
      let adjustments = 0;
      let net = 0;
      for (const group of groups) {
        const recordType = group.Keys?.[0] ?? '';
        const usageType = group.Keys?.[1] ?? '';
        // A group without the metric fails the whole read (CostMetricMissingError), never $0.
        const amount = costMetricAmount(group);
        net += amount;
        if (!isUsageRecordType(recordType)) {
          adjustments += amount;
          adjustmentsByType.set(recordType, (adjustmentsByType.get(recordType) ?? 0) + amount);
          continue;
        }
        const cls = classifyUsageType(usageType);
        if (!cls.recognised) unrecognised.add(usageType);
        components[cls.component] += amount;
        totals[cls.component] += amount;
        const row = byUsageType.get(usageType) ?? { usageType, component: cls.component, architecture: cls.architecture, os: cls.os, amount: 0 };
        row.amount += amount;
        byUsageType.set(usageType, row);
      }
      ecsNet += net;
      return { date, reportState, components, adjustments, net, lineItems: groups.length };
    });

  const byMagnitude = <T extends { amount: number }>(a: T, b: T) => Math.abs(b.amount) - Math.abs(a.amount);
  const adjustments = [...adjustmentsByType].map(([recordType, amount]) => ({ recordType, amount })).sort(byMagnitude);
  const fargateUsage = FARGATE_COMPONENTS.reduce((sum, c) => sum + totals[c], 0);

  return {
    period: { ...input.period },
    fetchedAt: input.fetchedAt,
    days,
    totals:
      reportedDays === 0
        ? null
        : { components: totals, fargateUsage, ecsNotFargate: totals.ecs_not_fargate, adjustments, ecsNet },
    byUsageType: reportedDays === 0 ? [] : [...byUsageType.values()].sort(byMagnitude),
    dayCounts,
    lineItems,
    unrecognisedUsageTypes: [...unrecognised].sort(),
  };
}
