/**
 * The Forecast's history contract (F1, forecast/stage-a.md §6 and the founder
 * rulings of 2026-11-30). Pure: no AWS, database or clock reads beyond the
 * `now` it is given.
 *
 *   - Basis: each day's actual NET amount (`netTotal`, credits and refunds
 *     netted in, so it may be negative). Never the shared `total`, which floors
 *     each cost category at $0; `total` itself is not changed (other pages read it).
 *   - Finished days only: reportState 'final' (a point without one counts as
 *     final, as before), and strictly before today (UTC). Today is never a
 *     finished day, even when Cost Explorer calls it final.
 *   - First charge: days before the first finished day with at least one Cost
 *     Explorer line item are not history at all (never $0 days, never counted).
 *     A $0 day after it is a real $0 day and stays.
 *   - A finished day after the first charge whose net is unknown (an older
 *     cache entry without byService) fails the forecast (ForecastNetUnknownError):
 *     it is never replaced by the clamped `total` and never silently dropped.
 *   - Gaps between real days are filled with the real days' mean and labelled
 *     `actual: false` (an estimate, never counted as a finished day).
 */
import type { CostTrendPoint } from './aws-cost.service';
import type { TimeSeriesPoint } from '../types/forecast.types';

/** The trend point fields the Forecast reads. */
export type ForecastTrendInput = Pick<CostTrendPoint, 'date' | 'netTotal' | 'lineItems' | 'byService' | 'reportState'>;

/** A finished day after the first charge has no known net amount: the forecast is not computed. */
export class ForecastNetUnknownError extends Error {
  readonly code = 'FORECAST_NET_UNKNOWN';
  constructor(readonly day: string) {
    super(`Net amount unknown for finished day ${day}`);
    this.name = 'ForecastNetUnknownError';
  }
}

/** YYYY-MM-DD (UTC) of a date. */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/** Midnight UTC of a YYYY-MM-DD day. */
export const utcMidnight = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/** `day` plus `n` UTC days, as YYYY-MM-DD. */
export const addDays = (day: string, n: number): string => utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000));

/** At least one Cost Explorer line item for the day (lineItems, else byService for a point without it). */
function hasLineItem(point: ForecastTrendInput): boolean {
  if (typeof point.lineItems === 'number') return point.lineItems > 0;
  return Array.isArray(point.byService) && point.byService.length > 0;
}

/**
 * The Forecast's history from a daily cost trend: finished days from the first
 * charge, each at its net amount, plus labelled gap estimates between them.
 * Never extends past the last finished day.
 */
export function forecastHistoryPoints(trend: ReadonlyArray<ForecastTrendInput>, now: Date, days: number): TimeSeriesPoint[] {
  const today = utcDay(now);
  const finished = trend.filter((p) => (p.reportState ?? 'final') === 'final' && p.date.slice(0, 10) < today);
  const firstCharge = finished.findIndex(hasLineItem);
  if (firstCharge < 0) return [];

  const points: TimeSeriesPoint[] = finished.slice(firstCharge).map((p) => {
    const net = p.netTotal;
    if (typeof net !== 'number' || !Number.isFinite(net)) throw new ForecastNetUnknownError(p.date.slice(0, 10));
    return { date: utcMidnight(p.date.slice(0, 10)), value: net, actual: true };
  });

  return points.length < days ? fillGaps(points, days) : points;
}

/**
 * Fill the missing UTC days between the first and the last real day with the
 * real days' average, labelled `actual: false` (an estimate, never actual
 * spend). Never extends past the last real day.
 */
function fillGaps(data: TimeSeriesPoint[], targetDays: number): TimeSeriesPoint[] {
  if (data.length === 0) return [];
  const byDay = new Map(data.map((p) => [utcDay(p.date), p]));
  const avgValue = data.reduce((sum, p) => sum + p.value, 0) / data.length;
  const first = data[0].date.getTime();
  const last = data[data.length - 1].date.getTime();

  const filled: TimeSeriesPoint[] = [];
  for (let i = 0; i < targetDays; i++) {
    const date = new Date(first + i * 86_400_000);
    if (date.getTime() > last) break;
    filled.push(byDay.get(utcDay(date)) ?? { date, value: avgValue, actual: false });
  }
  return filled;
}

/**
 * The projection's input: the ONE non-negative daily series the Forecast's
 * trend models and its spike rule both read (F1 round 5, founder ruling
 * Option A). Each finished day is max(net, 0): a day below $0 (credits or
 * refunds larger than that day's charges) contributes $0 to the projection,
 * so it can neither bend the trend nor lower the spike baseline. Its real net
 * amount stays in the history itself (`points`, unchanged), and so on the
 * chart, the History used and Daily range cards and the net average. Filled
 * gap days (`actual: false`) are estimated again, as this series'
 * finished-day mean, the way fillGaps estimates them for the history.
 */
export function forecastProjectionSeries(points: ReadonlyArray<TimeSeriesPoint>): TimeSeriesPoint[] {
  // Math.max keeps a non-finite value non-finite (the projection then fails), and turns −0 into 0.
  const finished = points.filter((p) => p.actual !== false).map((p) => Math.max(0, p.value));
  const estimate = finished.length > 0 ? finished.reduce((sum, v) => sum + v, 0) / finished.length : 0;
  return points.map((p) => ({ ...p, value: p.actual === false ? estimate : Math.max(0, p.value) }));
}

/** The finished-day average of the projection series (forecastProjectionSeries): the spike rule's average; 0 with no finished day. */
export function forecastProjectionAverage(points: ReadonlyArray<TimeSeriesPoint>): number {
  const finished = forecastProjectionSeries(points).filter((p) => p.actual !== false);
  return finished.length > 0 ? finished.reduce((sum, p) => sum + p.value, 0) / finished.length : 0;
}

/** Measured facts about the finished days (estimates left out). */
export interface ForecastHistoryStats {
  finishedDays: number;
  startDate: Date;
  endDate: Date;
  total: number;
  average: number;
  low: { amount: number; date: Date };
  high: { amount: number; date: Date };
}

/** Facts from the actual (finished) days of a forecast history; null when there are none. */
export function forecastHistoryStats(points: ReadonlyArray<TimeSeriesPoint>): ForecastHistoryStats | null {
  const actual = points.filter((p) => p.actual !== false);
  if (actual.length === 0) return null;
  let low = actual[0];
  let high = actual[0];
  let total = 0;
  for (const p of actual) {
    total += p.value;
    if (p.value < low.value) low = p;
    if (p.value > high.value) high = p;
  }
  return {
    finishedDays: actual.length,
    startDate: actual[0].date,
    endDate: actual[actual.length - 1].date,
    total,
    average: total / actual.length,
    low: { amount: low.value, date: low.date },
    high: { amount: high.value, date: high.date },
  };
}
