/**
 * Spend anomalies per AWS service (Anomalies PR-1): the feature flag, and
 * EVERY threshold the deterministic rule uses. Nothing else in the codebase
 * holds a number that changes what is flagged, how severe it is, or which
 * days are re-evaluated; the rule (services/cost-anomalies/rule.ts) reads
 * only from here. Founder rulings of 2026-12-01; evidence in
 * anomalies/stage-a.md §5.
 *
 * Feature flag: COST_ANOMALY_DETECTION_ENABLED. On only when it is exactly
 * "true". Default OFF. While it is off:
 *   - every /api/cost-anomalies route answers 503 COST_ANOMALIES_NOT_ENABLED
 *     (after authentication and the Pro gate), before any table is touched;
 *   - no detection runs after a Cost Explorer fetch, and the daily fallback
 *     job does nothing;
 *   - no code path reads or writes cost_anomaly_* (admin migration
 *     202612011200), so the release runs unchanged whether or not that
 *     migration has been applied.
 * It is independent of ANOMALY_DETECTION_ACTIVE (services/anomaly-detection
 * .service.ts and lib/features/coming-soon.ts), which stays false and keeps
 * governing the legacy anomaly_detections readers. Read per call, never at
 * module load, so a restart with a new value is all a change needs.
 */
export const COST_ANOMALY_DETECTION_ENABLED_ENV = 'COST_ANOMALY_DETECTION_ENABLED';

export function costAnomalyDetectionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[COST_ANOMALY_DETECTION_ENABLED_ENV] === 'true';
}

/** Stored on every finding and run; bump it when any value below changes meaning. */
export const COST_ANOMALY_RULE_VERSION = 'spend-median14-v1';

/** A floor ($ above the baseline, and fraction above it): both must hold. */
export interface Floor {
  /** Minimum spend above the baseline, in USD. */
  readonly minAbove: number;
  /** Minimum (spend - baseline) / baseline. 0.5 = 50 %. Not applied when the baseline is under pctBaselineFloor. */
  readonly minPct: number;
}

export interface CostAnomalyThresholds {
  /** Finished days before T whose median is the baseline (T-14 .. T-1). */
  readonly baselineDays: number;
  /** Finished days since a service's first charge before any of its days is evaluated. */
  readonly minHistoryDays: number;
  /** The base rule: a day is flagged only if it clears this (and every guard). */
  readonly flag: Floor;
  /** Severity ADDS to the base rule: a flagged day is Medium if it also clears this... */
  readonly medium: Floor;
  /** ...and High if it also clears this. Otherwise Low. */
  readonly high: Floor;
  /** Noise guard: spend above the baseline must be at least this many robust spreads. */
  readonly noiseSpreads: number;
  /** Median absolute deviation x this = a robust standard deviation estimate. */
  readonly madScale: number;
  /** Same-weekday guard: T-7, T-14, ... T-7*weekdayWeeks ... */
  readonly weekdayWeeks: number;
  /** ...applied only when at least this many of those days are finished and charged-history days. */
  readonly weekdayMinPoints: number;
  /** 1st-of-month guard: applied when at least this many earlier 1sts are finished history days. */
  readonly monthStartMinPoints: number;
  /** A baseline under this (USD) has no meaningful %: only the $ floors apply. */
  readonly pctBaselineFloor: number;
  /** |amount| under this (USD) is zero: a service's first charge is its first day at or above it. */
  readonly zeroAmount: number;
  /** Each run re-evaluates this many latest finished days. */
  readonly reevaluateFinishedDays: number;
  /** Finished days in a finding's chart series (ending on its day). */
  readonly chartDays: number;
  /** Money comparisons are made on amounts rounded to this many decimals (micro-dollars), so float noise never decides a boundary. */
  readonly compareDecimals: number;
}

export const COST_ANOMALY_THRESHOLDS: CostAnomalyThresholds = Object.freeze({
  baselineDays: 14,
  minHistoryDays: 14,
  flag: Object.freeze({ minAbove: 5, minPct: 0.5 }),
  medium: Object.freeze({ minAbove: 25, minPct: 1.0 }),
  high: Object.freeze({ minAbove: 100, minPct: 2.0 }),
  noiseSpreads: 3,
  madScale: 1.4826,
  weekdayWeeks: 4,
  weekdayMinPoints: 2,
  monthStartMinPoints: 1,
  pctBaselineFloor: 0.01,
  zeroAmount: 0.005,
  reevaluateFinishedDays: 30,
  chartDays: 30,
  compareDecimals: 6,
});

/**
 * Credit evidence (founder ruling): one MONTHLY UnblendedCost read grouped by
 * RECORD_TYPE and SERVICE, covering this many full months before the current
 * one plus the month to date. Used ONLY for the cautious note below, never
 * to decide whether or how severely a day is flagged.
 */
export const CREDIT_EVIDENCE_FULL_MONTHS = 4;

/** The Cost Explorer RECORD_TYPE value of credit lines. */
export const CREDIT_RECORD_TYPE = 'Credit';

/** Shown next to a finding only when the credit read recorded Credit lines for its service. */
export const CREDIT_NOTE =
  'This service previously had credits recorded against it. The increase may reflect a change in credits rather than higher usage.';

/** The daily fallback runs at this minute of this UTC hour. */
export const COST_ANOMALY_DAILY_CRON = '0 20 * * *';
