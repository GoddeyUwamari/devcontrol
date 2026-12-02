/**
 * From DevControl's existing 90-day Cost Explorer trend (aws-cost.service.ts
 * fetchCostTrend '90d': DAILY, UnblendedCost, GroupBy SERVICE, no RECORD_TYPE
 * filter, used unchanged) to the per-service finished-day series the rule
 * reads, and the evaluation of an account's latest finished days. Pure.
 *
 * Data contract:
 *   - a day is FINISHED only when ALL of these hold:
 *       - its point has reportState 'final' (cost-trend-report-state.ts);
 *       - it has a byService array (a point without one, an older cache
 *         shape, is not finished);
 *       - it is before updatingWindowStart(asOf): on or before today-4,
 *         where today is the UTC day the series was fetched (`asOf`).
 *     The last rule is the AWS-lag guard (review S-1). costReportStates()
 *     marks only the single most recent period with line items 'updating',
 *     so when any service has a line item for today, today-1 .. today-3 are
 *     all 'final' even though Cost Explorer has not finished them: services
 *     it has not reported yet would read as $0.00 and late credits would
 *     raise, then withdraw, findings. today-3 .. today are therefore never
 *     used, whatever their state;
 *   - service identity is the RAW Cost Explorer SERVICE string (byService),
 *     never the display name, the category buckets or byServiceDisplay;
 *   - on a finished day a service without a group is a genuine $0.00;
 *   - amounts are used unclamped: credit days stay negative.
 */
import { COST_ANOMALY_THRESHOLDS, CostAnomalyThresholds } from '../../config/cost-anomalies';
import { CostReportState, updatingWindowStart } from '../cost-trend-report-state';
import { addDays, baselineFor, DayEvaluation, evaluateDay, historyDaysBefore, ServiceDays } from './rule';

export interface TrendPointLike {
  date: string;
  reportState?: CostReportState;
  byService?: ReadonlyArray<{ service: string; amount: number }> | null;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface AccountSeries {
  /** Finished days, ascending. */
  finishedDays: string[];
  /** The latest finished day, or null when there is none. */
  finishedThrough: string | null;
  /** Raw SERVICE name -> its finished-day series. */
  services: Map<string, ServiceDays>;
}

/**
 * `asOf`: when the series was fetched from Cost Explorer (the instant its
 * report states were decided for). Required: no caller can skip the lag
 * guard. An invalid instant finishes no day (fails closed).
 */
export function accountSeriesFrom(points: ReadonlyArray<TrendPointLike>, asOf: Date, t: CostAnomalyThresholds = COST_ANOMALY_THRESHOLDS): AccountSeries {
  // Days on or after this one (today-3 at asOf, UTC) are never finished. '' finishes nothing.
  const lagFrom = asOf instanceof Date && Number.isFinite(asOf.getTime()) ? updatingWindowStart(asOf) : '';
  const byDay = new Map<string, Map<string, number>>();
  for (const p of points) {
    const day = typeof p.date === 'string' ? p.date.slice(0, 10) : '';
    if (p.reportState !== 'final' || !Array.isArray(p.byService) || !DAY.test(day) || !(day < lagFrom)) continue;
    const amounts = byDay.get(day) ?? new Map<string, number>();
    for (const { service, amount } of p.byService) {
      if (typeof service !== 'string' || service === '' || !Number.isFinite(amount)) continue;
      amounts.set(service, (amounts.get(service) ?? 0) + amount);
    }
    byDay.set(day, amounts);
  }
  const finishedDays = [...byDay.keys()].sort();
  const finished = new Set(finishedDays);
  const names = new Set<string>();
  for (const amounts of byDay.values()) for (const name of amounts.keys()) names.add(name);

  const services = new Map<string, ServiceDays>();
  for (const name of [...names].sort()) {
    const spendOn = (date: string) => byDay.get(date)?.get(name) ?? 0;
    const firstCharge = finishedDays.find((d) => Math.abs(spendOn(d)) >= t.zeroAmount) ?? null;
    services.set(name, { isFinished: (d) => finished.has(d), spendOn, finishedDays, firstCharge });
  }
  return { finishedDays, finishedThrough: finishedDays.length ? finishedDays[finishedDays.length - 1] : null, services };
}

export interface TooNewService {
  service: string;
  /** Finished days from its first charge through finishedThrough. */
  historyDays: number;
  /** The first usage day that can be evaluated: first charge + minHistoryDays. It is checked once that day is finished. */
  firstEvaluableDay: string;
}

export interface ChartPoint {
  date: string;
  spend: number;
  /** The rule's baseline for that day (median of its 14 finished days before), or null when it has none. */
  baseline: number | null;
}

export interface ServiceEvaluation {
  service: string;
  evaluations: DayEvaluation[];
}

export interface AccountEvaluation {
  finishedThrough: string | null;
  /** The earliest finished day re-evaluated (of the latest reevaluateFinishedDays). */
  evaluatedFrom: string | null;
  /** Services charged at least once in the finished days. */
  servicesSeen: number;
  /** Services with at least one evaluated day in the window. */
  servicesEvaluated: number;
  /** Finished days from the account's first charge (any service) through finishedThrough. */
  accountHistoryDays: number;
  tooNew: TooNewService[];
  results: ServiceEvaluation[];
}

/** The latest `n` finished days, ascending. */
export function latestFinishedDays(series: AccountSeries, n: number): string[] {
  return series.finishedDays.slice(Math.max(0, series.finishedDays.length - n));
}

export function evaluateAccount(series: AccountSeries, t: CostAnomalyThresholds = COST_ANOMALY_THRESHOLDS): AccountEvaluation {
  const window = latestFinishedDays(series, t.reevaluateFinishedDays);
  const results: ServiceEvaluation[] = [];
  const tooNew: TooNewService[] = [];
  let servicesSeen = 0;
  let servicesEvaluated = 0;
  let accountFirst: string | null = null;

  for (const [service, days] of series.services) {
    if (days.firstCharge === null) continue;
    servicesSeen += 1;
    if (accountFirst === null || days.firstCharge < accountFirst) accountFirst = days.firstCharge;
    const evaluations = window.map((day) => evaluateDay(days, day, t));
    if (evaluations.some((e) => e.kind === 'evaluated')) servicesEvaluated += 1;
    results.push({ service, evaluations });
    const after = series.finishedThrough ? addDays(series.finishedThrough, 1) : null;
    if (after && historyDaysBefore(days, after) < t.minHistoryDays) {
      tooNew.push({ service, historyDays: historyDaysBefore(days, after), firstEvaluableDay: addDays(days.firstCharge, t.minHistoryDays) });
    }
  }

  const accountHistoryDays = accountFirst === null ? 0 : series.finishedDays.filter((d) => d >= (accountFirst as string)).length;
  return {
    finishedThrough: series.finishedThrough,
    evaluatedFrom: window[0] ?? null,
    servicesSeen,
    servicesEvaluated,
    accountHistoryDays,
    tooNew,
    results,
  };
}

/** The chart series for a finding: the chartDays finished days ending on `day`. */
export function chartSeries(series: AccountSeries, service: string, day: string, t: CostAnomalyThresholds = COST_ANOMALY_THRESHOLDS): ChartPoint[] {
  const days = series.services.get(service);
  if (!days) return [];
  const upTo = series.finishedDays.filter((d) => d <= day);
  return upTo.slice(Math.max(0, upTo.length - t.chartDays)).map((d) => ({ date: d, spend: days.spendOn(d), baseline: baselineFor(days, d, t) }));
}
