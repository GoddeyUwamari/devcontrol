/**
 * The spend-anomaly rule (Anomalies PR-1), deterministic and pure: no AI, no
 * database, no clock, no AWS. Every number comes from
 * config/cost-anomalies.ts. Founder rulings of 2026-12-01; evidence and the
 * fixture results it reproduces in anomalies/stage-a.md §5d.
 *
 * Input: ONE service of ONE AWS account, as Cost Explorer's daily
 * UnblendedCost per SERVICE (credits and refunds AWS records against the
 * service are netted in), on FINISHED days only (reportState 'final';
 * cost-trend-report-state.ts). A finished day on which the service has no
 * group is a genuine $0.00. A day that is not finished (updating, not
 * reported, or absent from the series) is never $0: it is missing, and any
 * evaluation that needs it is not made.
 *
 * Evaluating finished day T:
 *
 *   history   the service's first charge is its first finished day with
 *             |amount| >= zeroAmount ($0.005). T is evaluated only when at
 *             least minHistoryDays (14) finished days lie in
 *             [first charge, T). Otherwise: not_enough_history.
 *   window W  the 14 calendar days T-14 .. T-1. Every one must be finished
 *             and on or after the first charge; otherwise: baseline_incomplete
 *             (never filled with $0). Credit days (negative) and genuine $0
 *             days are part of W. Days already flagged stay in W: the median
 *             ignores up to 6 contaminated days of 14 (stage-a §5c).
 *   baseline  b = median(W) (the mean of the two middle values; 14 is even).
 *   spread    s = madScale (1.4826) x median(|w - b| for w in W): a robust
 *             standard deviation estimate.
 *   above     spend(T) - b.
 *   pct       above / b, only when b >= pctBaselineFloor ($0.01); otherwise
 *             n/a (a zero or credit-negative baseline has no meaningful %).
 *
 * T is FLAGGED only if every check below passes:
 *   1. dollar floor    above >= flag.minAbove ($5.00)
 *   2. percent floor   pct is n/a, or pct >= flag.minPct (50 %)
 *   3. noise check     above >= noiseSpreads (3) x s
 *                      (a noisy service must move further than its own spread)
 *   4. same-weekday    the points are spend on T-7, T-14, T-21, T-28 that are
 *      check           finished and on or after the first charge. With at
 *                      least weekdayMinPoints (2) points, g = their median and
 *                      the check passes only if spend(T) - g >= $5.00 and
 *                      (g < $0.01 or (spend(T) - g) / g >= 50 %): T must also
 *                      clear the base floors against its own weekday (a weekly
 *                      job on its usual day is not flagged). Fewer points: not
 *                      applied (passes).
 *   5. 1st-of-month    only when T is the 1st of a month. The points are spend
 *      check           on every earlier 1st in the series that is finished and
 *                      on or after the first charge. With at least
 *                      monthStartMinPoints (1), m = their median and the check
 *                      passes only if spend(T) - m >= $5.00 and (m < $0.01 or
 *                      (spend(T) - m) / m >= 50 %): a monthly fee posted on
 *                      the 1st, as on earlier 1sts, is not flagged. Otherwise
 *                      not applied (passes).
 * Decreases are never flagged (above < 0 fails check 1).
 *
 * Severity ADDS to the base rule: only a flagged day has one.
 *   High    flagged, and above >= $100 and (pct n/a or pct >= 200 %)
 *   Medium  flagged, and above >= $25  and (pct n/a or pct >= 100 %)
 *   Low     every other flagged day
 * So $0.05 -> $0.20 (+300 %, +$0.15) is never flagged, let alone High.
 *
 * Money comparisons use amounts rounded to compareDecimals (6) decimals, so a
 * float artefact never decides a boundary: exactly $5.00 and exactly 50 %
 * above are flagged.
 */
import { COST_ANOMALY_THRESHOLDS, CostAnomalyThresholds, Floor } from '../../config/cost-anomalies';

export type Severity = 'low' | 'medium' | 'high';

/** One service's finished days. */
export interface ServiceDays {
  /** Is `date` (YYYY-MM-DD) a finished day of the account's series? */
  isFinished(date: string): boolean;
  /** Spend on a finished day ($0 when the service has no group that day). Only called for finished days. */
  spendOn(date: string): number;
  /** Every finished day, ascending. */
  readonly finishedDays: readonly string[];
  /** The first finished day with |amount| >= zeroAmount, or null if the service was never charged. */
  readonly firstCharge: string | null;
}

export interface GuardOutcome {
  applied: boolean;
  passed: boolean;
  points: Array<{ date: string; spend: number }>;
  median: number | null;
  above: number | null;
  pct: number | null;
}

export interface DayChecks {
  dollarFloor: { passed: boolean; above: number; minAbove: number };
  percentFloor: { passed: boolean; applies: boolean; pct: number | null; minPct: number };
  noise: { passed: boolean; spread: number; required: number };
  sameWeekday: GuardOutcome;
  monthStart: GuardOutcome;
}

export type NotEvaluatedReason = 'day_not_finished' | 'never_charged' | 'not_enough_history' | 'baseline_incomplete';

export type DayEvaluation =
  | { kind: 'not_evaluated'; day: string; reason: NotEvaluatedReason; historyDays: number }
  | {
      kind: 'evaluated';
      day: string;
      flagged: boolean;
      severity: Severity | null;
      spend: number;
      baseline: number;
      spread: number;
      above: number;
      pct: number | null;
      baselineDates: string[];
      baselineAmounts: number[];
      checks: DayChecks;
      historyDays: number;
    };

/** YYYY-MM-DD plus `days` (UTC calendar). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error('median of no values');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Rounded for comparison (compareDecimals). */
function r(value: number, t: CostAnomalyThresholds): number {
  const f = 10 ** t.compareDecimals;
  return Math.round(value * f) / f;
}

/** Spend `spend` against a reference `ref`: clears `floor` in $ and, when `ref` has a meaningful %, in %. */
function clears(spend: number, ref: number, floor: Floor, t: CostAnomalyThresholds): boolean {
  const above = r(spend - ref, t);
  if (above < floor.minAbove) return false;
  if (ref < t.pctBaselineFloor) return true;
  return r(above / ref, t) >= floor.minPct;
}

function guard(points: Array<{ date: string; spend: number }>, minPoints: number, spend: number, t: CostAnomalyThresholds): GuardOutcome {
  if (points.length < minPoints) return { applied: false, passed: true, points, median: null, above: null, pct: null };
  const m = median(points.map((p) => p.spend));
  const above = spend - m;
  return {
    applied: true,
    passed: clears(spend, m, t.flag, t),
    points,
    median: m,
    above,
    pct: m < t.pctBaselineFloor ? null : above / m,
  };
}

/** Finished days in [firstCharge, day). */
export function historyDaysBefore(series: ServiceDays, day: string): number {
  if (series.firstCharge === null) return 0;
  let n = 0;
  for (const d of series.finishedDays) {
    if (d >= series.firstCharge && d < day) n += 1;
  }
  return n;
}

/** The severity of a FLAGGED day: High, Medium, else Low (each in addition to the base rule). */
export function severityOf(above: number, pct: number | null, t: CostAnomalyThresholds = COST_ANOMALY_THRESHOLDS): Severity {
  const meets = (floor: Floor) => r(above, t) >= floor.minAbove && (pct === null || r(pct, t) >= floor.minPct);
  if (meets(t.high)) return 'high';
  if (meets(t.medium)) return 'medium';
  return 'low';
}

/** The median of W for `day`, when W is complete (the chart's baseline line); null otherwise. */
export function baselineFor(series: ServiceDays, day: string, t: CostAnomalyThresholds = COST_ANOMALY_THRESHOLDS): number | null {
  if (series.firstCharge === null || historyDaysBefore(series, day) < t.minHistoryDays) return null;
  const dates = Array.from({ length: t.baselineDays }, (_, i) => addDays(day, -t.baselineDays + i));
  if (!dates.every((d) => series.isFinished(d) && d >= (series.firstCharge as string))) return null;
  return median(dates.map((d) => series.spendOn(d)));
}

export function evaluateDay(series: ServiceDays, day: string, t: CostAnomalyThresholds = COST_ANOMALY_THRESHOLDS): DayEvaluation {
  if (!series.isFinished(day)) return { kind: 'not_evaluated', day, reason: 'day_not_finished', historyDays: 0 };
  if (series.firstCharge === null) return { kind: 'not_evaluated', day, reason: 'never_charged', historyDays: 0 };
  const firstCharge = series.firstCharge;
  const historyDays = historyDaysBefore(series, day);
  if (historyDays < t.minHistoryDays) return { kind: 'not_evaluated', day, reason: 'not_enough_history', historyDays };

  const baselineDates = Array.from({ length: t.baselineDays }, (_, i) => addDays(day, -t.baselineDays + i));
  if (!baselineDates.every((d) => series.isFinished(d) && d >= firstCharge)) {
    return { kind: 'not_evaluated', day, reason: 'baseline_incomplete', historyDays };
  }
  const baselineAmounts = baselineDates.map((d) => series.spendOn(d));
  const spend = series.spendOn(day);
  const baseline = median(baselineAmounts);
  const spread = t.madScale * median(baselineAmounts.map((w) => Math.abs(w - baseline)));
  const above = spend - baseline;
  const pctApplies = baseline >= t.pctBaselineFloor;
  const pct = pctApplies ? above / baseline : null;

  const historyPoint = (d: string) => series.isFinished(d) && d >= firstCharge;
  const weekdayPoints = Array.from({ length: t.weekdayWeeks }, (_, i) => addDays(day, -7 * (i + 1)))
    .filter(historyPoint)
    .map((d) => ({ date: d, spend: series.spendOn(d) }));
  const isFirstOfMonth = day.endsWith('-01');
  const monthPoints = isFirstOfMonth
    ? series.finishedDays.filter((d) => d < day && d.endsWith('-01') && historyPoint(d)).map((d) => ({ date: d, spend: series.spendOn(d) }))
    : [];

  const checks: DayChecks = {
    dollarFloor: { passed: r(above, t) >= t.flag.minAbove, above, minAbove: t.flag.minAbove },
    percentFloor: { passed: pct === null || r(pct, t) >= t.flag.minPct, applies: pctApplies, pct, minPct: t.flag.minPct },
    noise: { passed: r(above, t) >= r(t.noiseSpreads * spread, t), spread, required: t.noiseSpreads * spread },
    sameWeekday: guard(weekdayPoints, t.weekdayMinPoints, spend, t),
    monthStart: isFirstOfMonth
      ? guard(monthPoints, t.monthStartMinPoints, spend, t)
      : { applied: false, passed: true, points: [], median: null, above: null, pct: null },
  };
  const flagged = checks.dollarFloor.passed && checks.percentFloor.passed && checks.noise.passed
    && checks.sameWeekday.passed && checks.monthStart.passed;

  return {
    kind: 'evaluated',
    day,
    flagged,
    severity: flagged ? severityOf(above, pct, t) : null,
    spend,
    baseline,
    spread,
    above,
    pct,
    baselineDates,
    baselineAmounts,
    checks,
    historyDays,
  };
}
