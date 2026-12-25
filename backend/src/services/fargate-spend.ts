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
 *     BEFORE credits, refunds and Savings Plans; the net is after them. The
 *     two are on different bases (M-2): the response says so in `basis`, and
 *     the components are never to be presented as reconciling to the net.
 *   - The net is the netTotal rule: the unclamped sum of every ECS group (so
 *     it can be negative), on the same metric and record types as the
 *     by-service trend. Nothing is floored, rounded or dropped here; amounts
 *     are unrounded.
 *   - Unrecognised usage types are 'other_fargate' (Fargate shape) or
 *     'other_ecs' (anything else, never in the Fargate total; H-1): counted,
 *     never dropped, never guessed; their names are returned so the caller
 *     logs them (S-1).
 *   - Every bucket and every byUsageType row carries its verification (M-1):
 *     the four Fargate Spot names are 'unverified', never verified Fargate Spot.
 */
import type { ResultByTime } from '@aws-sdk/client-cost-explorer';
import { costMetricAmount } from './cost-month-state';
import { anyAmountNotUsd, CostCurrencyNotUsdError } from './cost-currency';
import type { CostReportState } from './cost-trend-report-state';
import {
  ALL_COMPONENTS,
  classifyUsageType,
  COMPONENT_VERIFICATION,
  FARGATE_COMPONENTS,
  isUsageRecordType,
  verificationOf,
  type CpuArchitecture,
  type FargateComponent,
  type FargateOs,
  type UsageTypeVerification,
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
  /** How far this name is confirmed (M-1): the Spot names are 'unverified'. */
  verification: UsageTypeVerification;
  /** Usage records only, over reported days. Before credits, refunds and Savings Plans. */
  amount: number;
}

/** One bucket of `totals.components`, in display order (M-1). Static: the same in every response. */
export interface FargateSpendBucket {
  component: FargateComponent;
  /** true when the bucket counts towards `totals.fargateUsage`. False for 'ecs_not_fargate' and 'other_ecs'. */
  fargate: boolean;
  /** 'unverified' buckets are never shown as verified (the Spot buckets until V-1). */
  verification: UsageTypeVerification;
}

/**
 * The accounting basis of the amounts (M-2), stated in the response so no
 * reader has to infer it:
 *   - components (and fargateUsage, ecsNotFargate, otherEcs, byUsageType) are
 *     usage BEFORE credits, refunds and Savings Plans;
 *   - net (days[].net, totals.ecsNet) is AFTER them: every ECS record type;
 *   - the components do not sum to the net, and are never to be presented as
 *     reconciling to it;
 *   - amounts are unrounded USD.
 */
export const FARGATE_SPEND_BASIS = Object.freeze({
  components: 'usage_before_credits_refunds_savings_plans',
  net: 'net_after_credits_refunds_savings_plans',
  componentsSumToNet: false,
  metric: 'UnblendedCost',
  currency: 'USD',
  rounding: 'unrounded',
} as const);

export type FargateSpendBasis = typeof FARGATE_SPEND_BASIS;

/** The buckets in display order, with their verification. */
export const FARGATE_SPEND_BUCKETS: readonly FargateSpendBucket[] = Object.freeze(
  ALL_COMPONENTS.map((component) => Object.freeze({ component, fargate: FARGATE_COMPONENTS.includes(component), verification: COMPONENT_VERIFICATION[component] }))
);

export interface FargateSpendTotals {
  /** Usage over reported days, by component: before credits, refunds and Savings Plans (basis.components). */
  components: ComponentAmounts;
  /** Sum of the Fargate buckets (buckets[].fargate), 'other_fargate' included; never 'ecs_not_fargate' or 'other_ecs'. Usage basis. */
  fargateUsage: number;
  /** Recognised ECS charges that are not Fargate (EC2 launch-type metering, ECS Anywhere, Managed Instances). Usage basis. */
  ecsNotFargate: number;
  /** Unrecognised ECS usage types without the Fargate shape ('other_ecs'; H-1). Usage basis; never in fargateUsage. */
  otherEcs: number;
  /** Credits, refunds, Savings Plans negation, tax and every other non-usage RECORD_TYPE, as Cost Explorer names them, largest |amount| first. */
  adjustments: Array<{ recordType: string; amount: number }>;
  /** The ECS line's net over reported days: every ECS group, unclamped (basis.net). A different basis from the components. */
  ecsNet: number;
}

export interface FargateSpend {
  /** The UTC month to date: start inclusive, end exclusive (tomorrow). */
  period: { start: string; end: string };
  /** What the amounts mean (M-2): components before credits, refunds and Savings Plans; net after. */
  basis: FargateSpendBasis;
  /** Every bucket of the components, in display order, with whether it is Fargate and its verification (M-1). */
  buckets: readonly FargateSpendBucket[];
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
  /** Names that landed in 'other_fargate' or 'other_ecs', sorted (byUsageType says which). Never amounts. */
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
 * day states. `period` is the read's own TimePeriod. Amounts that are not all in
 * USD fail the whole read (CostCurrencyNotUsdError): the basis says USD.
 */
export function buildFargateSpend(input: {
  period: { start: string; end: string };
  results: ReadonlyArray<ResultByTime>;
  accountDays: ReadonlyArray<AccountDayState>;
  fetchedAt: string;
}): FargateSpend {
  if (anyAmountNotUsd(input.results)) throw new CostCurrencyNotUsdError();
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
        const row = byUsageType.get(usageType) ?? { usageType, component: cls.component, architecture: cls.architecture, os: cls.os, verification: verificationOf(cls), amount: 0 };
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
    basis: FARGATE_SPEND_BASIS,
    buckets: FARGATE_SPEND_BUCKETS,
    fetchedAt: input.fetchedAt,
    days,
    totals:
      reportedDays === 0
        ? null
        : { components: totals, fargateUsage, ecsNotFargate: totals.ecs_not_fargate, otherEcs: totals.other_ecs, adjustments, ecsNet },
    byUsageType: reportedDays === 0 ? [] : [...byUsageType.values()].sort(byMagnitude),
    dayCounts,
    lineItems,
    unrecognisedUsageTypes: [...unrecognised].sort(),
  };
}
