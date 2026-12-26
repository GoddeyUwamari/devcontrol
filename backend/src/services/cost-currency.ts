/**
 * Currency truth (FD-7): a Cost Explorer amount is shown with "$" only when
 * Cost Explorer itself says it is in USD. Any other unit, a missing unit, or a
 * response that mixes units is never shown, never converted and never $0: the
 * page says COST_CURRENCY_NOT_SHOWN_TEXT instead.
 *
 * The reads carry `currencyNotUsd: true` only then, so a USD answer is exactly
 * what it was. Every reader of these amounts that a customer or a model can see
 * refuses them: the cost section (AI surfaces, GET /api/platform/costs/summary)
 * through withoutNonUsdAmounts, every daily or monthly series through
 * anyPointNotUsd, and a read with no figure to give through CostCurrencyNotUsdError.
 *
 * Pure: no AWS, database or clock reads beyond the `now` it is given.
 */
import type { ChatCostSection } from './ai-chat.service';
import { COST_METRIC_KEY, monthToDatePeriodUtc, unavailableCostMonthState } from './cost-month-state';

/** The approved customer text (Stage 2, FD-6), word for word. The frontend's copy is in cost-display.ts. */
export const COST_CURRENCY_NOT_SHOWN_TEXT = "Cost Explorer returned a currency that DevControl can't show here.";

/** The month state's reason code, and the Fargate endpoint's reason. */
export const CURRENCY_NOT_USD = 'currency_not_usd' as const;

type UnitGroup = { Metrics?: Record<string, { Unit?: string } | undefined> };

/**
 * Whether any amount in these results is not stated to be in USD (another unit,
 * or none). One such group is enough: sums over mixed units mean nothing.
 * Results without groups carry no amount, so there is nothing to refuse; a group
 * without the metric itself is costMetricAmount's error (CostMetricMissingError).
 */
export function anyAmountNotUsd(results: ReadonlyArray<{ Groups?: ReadonlyArray<UnitGroup> }>): boolean {
  return results.some((result) => (result.Groups ?? []).some((group) => {
    const metric = group.Metrics?.[COST_METRIC_KEY];
    return metric !== undefined && metric.Unit !== 'USD';
  }));
}

/** Whether any of these trend points carries amounts that are not all in USD. */
export function anyPointNotUsd(points: ReadonlyArray<{ currencyNotUsd?: true }>): boolean {
  return points.some((p) => p.currencyNotUsd === true);
}

/** A read whose amounts are not all in USD, where the caller cannot return a figure at all (the Fargate breakdown, the forecast). */
export class CostCurrencyNotUsdError extends Error {
  readonly code = CURRENCY_NOT_USD;
  constructor() {
    super('COST_CURRENCY_NOT_USD: Cost Explorer amounts are not all in USD; the result was not used');
    this.name = 'CostCurrencyNotUsdError';
  }
}

export function isCostCurrencyNotUsdError(error: unknown): error is CostCurrencyNotUsdError {
  return error instanceof CostCurrencyNotUsdError;
}

/**
 * The cost section without any amount of the month-to-date read, when that read
 * is not all in USD: the figure, the top services and the previous month are
 * gone, and the month's state says why. Cost Explorer did answer, so it stays
 * 'actual' and no inventory estimate stands in. Otherwise the section itself.
 */
export function withoutNonUsdAmounts(costs: ChatCostSection, now: Date = new Date()): ChatCostSection {
  if (costs.currencyNotUsd !== true || !costs.data) return costs;
  // A section without a date range is refused too: the state then names the current month to date.
  const period = costs.period?.kind === 'range' ? { start: costs.period.start, end: costs.period.endExclusive } : monthToDatePeriodUtc(now);
  return {
    ...costs,
    data: { ...costs.data, current: null, topSpenders: null },
    previousMonth: null,
    monthState: unavailableCostMonthState(period, { code: CURRENCY_NOT_USD, text: COST_CURRENCY_NOT_SHOWN_TEXT }, now),
  };
}
