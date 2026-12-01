/**
 * F1 forecast truth (forecast/stage-a.md, founder rulings 2026-11-30): the
 * Forecast's math contract.
 *   - History is each finished day's NET amount (netTotal); negative days stay
 *     negative; the floored `total` is never read.
 *   - Days before the first charge are not history (not $0 days, not counted,
 *     not in the daily range); a $0 day after it is real history.
 *   - Finished days only, strictly before today; the last finished day comes
 *     from the data, not from "yesterday".
 *   - The projection is floored at $0; the history is not.
 *   - next 30 days = today .. today+29; next 90 days = today .. today+89, each
 *     summed on its own from the same daily projection.
 * Cost Explorer is a stub (fetchCostTrend); no AWS, database or model call.
 */
jest.mock('../aws-cost.service', () => ({ __esModule: true, default: { fetchCostTrend: jest.fn() } }));

import type { Pool } from 'pg';
import awsCostService from '../aws-cost.service';
import { CostForecastService, InsufficientForecastHistoryError } from '../cost-forecast.service';
import { costReportStates } from '../cost-trend-report-state';
import { ForecastNetUnknownError, forecastHistoryPoints, type ForecastTrendInput } from '../forecast-history';
import { ForecastMLService } from '../forecast-ml.service';
import { ForecastController } from '../../controllers/forecast.controller';

const NOW = new Date('2026-11-30T14:10:00.000Z');
const fetchCostTrend = awsCostService.fetchCostTrend as jest.Mock;
const day = (d: Date) => d.toISOString().slice(0, 10);

interface Charge { net: number; floored?: number }
/**
 * A daily trend `from`..Nov 30 (90 days back, as the 90d read): `charge(day)`
 * is the day's net (and optionally the floored `total`); null = no Cost
 * Explorer line items. Report states come from the real rule at NOW, unless
 * `states` overrides one.
 */
function trend(from: string, charge: (d: string) => Charge | null, states: Record<string, string> = {}) {
  const days: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse('2026-11-30T00:00:00Z'); t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
  const real = costReportStates(days.map((d) => ({ lastDay: d, lineItems: charge(d) === null ? 0 : 1, estimated: null })), NOW);
  return days.map((d, i) => {
    const c = charge(d);
    return {
      date: d,
      total: c ? (c.floored ?? Math.max(0, c.net)) : 0,
      netTotal: c ? c.net : 0,
      lineItems: c ? 3 : 0,
      reportState: states[d] ?? real[i],
    };
  });
}

const generate = (period: '30d' | '90d' = '90d') => new CostForecastService({} as Pool).generateForecast('org-test', period, NOW);

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  fetchCostTrend.mockReset();
});
afterEach(() => jest.restoreAllMocks());

describe('history basis: net, never the floored total', () => {
  it('a credit day stays negative (net −$0.08), not $0 and not the floored total', async () => {
    // $0.60 a day; Nov 13 is a credit day: net −$0.08, floored total $0.52 (another category's charges).
    fetchCostTrend.mockResolvedValue(trend('2026-09-01', (d) => (d <= '2026-11-29' ? (d === '2026-11-13' ? { net: -0.08, floored: 0.52 } : { net: 0.6 }) : null)));
    const f = await generate();
    const credit = f.historicalData.find((p) => day(p.date) === '2026-11-13')!;
    expect(credit.value).toBe(-0.08);
    expect(credit.actual).toBe(true);
    expect(f.dailyRange.low).toBe(-0.08);
    expect(day(f.dailyRange.lowDate)).toBe('2026-11-13');
    expect(f.basis).toBe('net');
    // The total and average are the net ones.
    const nets = f.historicalData.filter((p) => p.actual).map((p) => p.value);
    expect(f.historicalTotal).toBeCloseTo(nets.reduce((s, v) => s + v, 0), 9);
    expect(f.historicalAverage).toBeCloseTo(f.historicalTotal / nets.length, 9);
    expect(nets.every((v) => v === 0.6 || v === -0.08)).toBe(true);
  });

  it('a final day after the first charge without a known net fails the forecast; never read as total', () => {
    const t = trend('2026-11-01', (d) => (d <= '2026-11-29' ? { net: 1 } : null));
    (t[5] as { netTotal: number | null }).netTotal = null;
    expect(() => forecastHistoryPoints(t as ForecastTrendInput[], NOW, 90)).toThrow(ForecastNetUnknownError);
  });

  it('the API answers an unknown net with the generic 500, not "not enough history"', async () => {
    const t = trend('2026-11-01', (d) => (d <= '2026-11-29' ? { net: 1 } : null));
    (t[5] as { netTotal: number | null }).netTotal = null;
    fetchCostTrend.mockResolvedValue(t);
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    await new ForecastController({} as Pool).getForecast({ user: { organizationId: 'org-test' }, query: {} } as never, { json, status } as never);
    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({ success: false, error: 'Failed to generate forecast' });
  });
});

describe('first charge', () => {
  // A new account: Cost Explorer returns Sep 1 .. Oct 31 as final periods with no line items, then charges from Nov 1.
  const newAccount = () => trend('2026-09-01', (d) => (d >= '2026-11-01' && d <= '2026-11-29' ? { net: d === '2026-11-10' ? 0 : 1.5 } : null));

  it('days before the first charge are not history: not $0 days, not counted, not the start date', async () => {
    fetchCostTrend.mockResolvedValue(newAccount());
    const f = await generate();
    expect(day(f.historyUsed.startDate)).toBe('2026-11-01');
    expect(day(f.historicalStartDate)).toBe('2026-11-01');
    expect(f.historicalData.some((p) => day(p.date) < '2026-11-01')).toBe(false);
    // Nov 1 .. Nov 28 finished (Nov 29 is still updating at Nov 30).
    expect(f.historyUsed.finishedDays).toBe(28);
  });

  it('days before the first charge do not set the daily range', async () => {
    fetchCostTrend.mockResolvedValue(newAccount());
    const f = await generate();
    // The only $0 day in range is Nov 10, a real $0 day after the first charge.
    expect(f.dailyRange.low).toBe(0);
    expect(day(f.dailyRange.lowDate)).toBe('2026-11-10');
    expect(f.dailyRange.high).toBe(1.5);
  });

  it('a $0 day after the first charge is real history (actual, counted)', async () => {
    // A day with no line items in the middle of charged days is a real $0 day too.
    fetchCostTrend.mockResolvedValue(trend('2026-09-01', (d) => (d >= '2026-11-01' && d <= '2026-11-29' && d !== '2026-11-12' ? { net: 1 } : null)));
    const f = await generate();
    const zero = f.historicalData.find((p) => day(p.date) === '2026-11-12')!;
    expect(zero).toEqual({ date: new Date('2026-11-12T00:00:00.000Z'), value: 0, actual: true });
    expect(f.historyUsed.finishedDays).toBe(28);
    expect(f.dailyRange.low).toBe(0);
  });

  it('an account with no line items at all has no history: the "not enough finished days" state with 0', async () => {
    fetchCostTrend.mockResolvedValue(trend('2026-09-01', () => null));
    const err = await generate().catch((e) => e);
    expect(err).toBeInstanceOf(InsufficientForecastHistoryError);
    expect(err.finishedDays).toBe(0);
  });

  it('6 charged finished days after 80 empty ones is still not enough (the empty days never count)', async () => {
    // Charged Nov 23-29; Nov 29 is still updating, so Nov 23-28 are the 6 finished days.
    fetchCostTrend.mockResolvedValue(trend('2026-09-01', (d) => (d >= '2026-11-23' && d <= '2026-11-29' ? { net: 1 } : null)));
    const err = await generate().catch((e) => e);
    expect(err).toBeInstanceOf(InsufficientForecastHistoryError);
    expect(err.finishedDays).toBe(6);
  });
});

describe('finished days', () => {
  it('still-updating and not-reported days are not history; the end is the last finished day from the data', async () => {
    // Charged through Nov 27; Nov 27 still updating (3-day window); Nov 28-30 not reported.
    fetchCostTrend.mockResolvedValue(trend('2026-09-01', (d) => (d <= '2026-11-27' ? { net: 2 } : null)));
    const f = await generate();
    expect(day(f.historicalEndDate)).toBe('2026-11-26');
    expect(day(f.historyUsed.endDate)).toBe('2026-11-26');
    expect(f.historicalData.some((p) => day(p.date) >= '2026-11-27')).toBe(false);
  });

  it('the last finished day is Nov 28 at Nov 30 when Nov 29 is still updating (not assumed to be yesterday)', async () => {
    fetchCostTrend.mockResolvedValue(trend('2026-09-01', (d) => (d <= '2026-11-29' ? { net: 1 } : null), { '2026-11-29': 'updating' }));
    const f = await generate();
    expect(day(f.historicalEndDate)).toBe('2026-11-28');
    // Nov 29 is predicted (it continues the line) but is not in the 30-day total, which starts today.
    expect(day(f.predictionStartDate)).toBe('2026-11-29');
    expect(day(f.forecastStartDate)).toBe('2026-11-30');
  });

  it('today is never a finished day, even when Cost Explorer calls it final', async () => {
    // Every period final (an account that stopped spending long ago would look like this); today still excluded.
    const t = trend('2026-09-01', (d) => (d <= '2026-10-01' ? { net: 1 } : null)).map((p) => ({ ...p, reportState: 'final' }));
    fetchCostTrend.mockResolvedValue(t);
    const f = await generate();
    expect(day(f.historicalEndDate)).toBe('2026-11-29');
    expect(day(f.next30Days.start)).toBe('2026-11-30');
  });
});

describe('projection floor', () => {
  it('a falling net history projects to $0, never below; the history keeps its negative days', async () => {
    // Net falls by 10c a day from $3 to well below $0 (credits outgrow charges).
    const start = Date.parse('2026-09-01T00:00:00Z');
    fetchCostTrend.mockResolvedValue(trend('2026-09-01', (d) => (d <= '2026-11-29' ? { net: 3 - ((Date.parse(`${d}T00:00:00Z`) - start) / 86_400_000) * 0.1 } : null)));
    const f = await generate();
    expect(f.predictions.every((p) => p.value >= 0 && !Object.is(p.value, -0))).toBe(true);
    // Main's per-component floors (round 6): Holt's floored part keeps a sub-cent residue that the
    // unfloored linear part used to cancel; 30 days $0.0020 ($0.00), 90 days $0.0153 ($0.02).
    expect(f.predicted30Day).toBeLessThan(0.005);
    expect(Math.round(f.predicted90Day * 100) / 100).toBe(0.02);
    // The history is untouched by the floor.
    expect(f.historicalData.filter((p) => p.value < 0).length).toBeGreaterThan(50);
    expect(f.dailyRange.low).toBeLessThan(-5);
  });

  it('the ML projection is never below $0: an all-negative history gives $0 a day, history values unchanged', () => {
    const history = Array.from({ length: 20 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 1 + i)), value: -1 - (i % 3), actual: true }));
    const before = history.map((p) => p.value);
    const { predictions } = new ForecastMLService().generateForecast(history, 30);
    expect(predictions.every((p) => p.value === 0)).toBe(true);
    expect(history.map((p) => p.value)).toEqual(before);
  });

  it('7 to 14 points: every value finite (the moving-average trend needs two full windows)', () => {
    for (let n = 7; n <= 14; n++) {
      const history = Array.from({ length: n }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 1 + i)), value: 1 + i * 0.1, actual: true }));
      const { predictions } = new ForecastMLService().generateForecast(history, 90);
      expect([n, predictions.every((p) => Number.isFinite(p.value))]).toEqual([n, true]);
    }
  });

  it('predictions step whole UTC days from the last finished day', () => {
    const history = Array.from({ length: 10 }, (_, i) => ({ date: new Date(Date.UTC(2026, 10, 1 + i)), value: 1, actual: true }));
    const { predictions } = new ForecastMLService().generateForecast(history, 120);
    predictions.forEach((p, i) => expect(p.date.toISOString()).toBe(new Date(Date.UTC(2026, 10, 11 + i)).toISOString()));
  });
});

describe('forecast windows', () => {
  // Rising, so windows that differ by a day (or 3 x 30 vs 90) sum to different totals.
  const rising = () => trend('2026-09-01', (d) => (d <= '2026-11-29' ? { net: 0.5 + (Date.parse(`${d}T00:00:00Z`) - Date.parse('2026-09-01T00:00:00Z')) / 86_400_000 * 0.01 } : null));
  const inWindow = (f: { predictions: { date: Date; value: number }[] }, start: Date, end: Date) => f.predictions.filter((p) => p.date >= start && p.date <= end);

  it('next 30 days is today .. today+29, and predicted30Day is exactly the projection on those days', async () => {
    fetchCostTrend.mockResolvedValue(rising());
    const f = await generate();
    expect(day(f.next30Days.start)).toBe('2026-11-30');
    expect(day(f.next30Days.end)).toBe('2026-12-29');
    expect(f.next30Days.days).toBe(30);
    const days = inWindow(f, f.next30Days.start, f.next30Days.end);
    expect(days).toHaveLength(30);
    expect(f.predicted30Day).toBe(days.reduce((s, p) => s + p.value, 0));
  });

  it('next 90 days is today .. today+89, summed on its own: not 3 x the 30-day amount, rounded or not', async () => {
    fetchCostTrend.mockResolvedValue(rising());
    const f = await generate();
    expect(day(f.next90Days.start)).toBe('2026-11-30');
    expect(day(f.next90Days.end)).toBe('2027-02-27');
    const days = inWindow(f, f.next90Days.start, f.next90Days.end);
    expect(days).toHaveLength(90);
    expect(f.predicted90Day).toBe(days.reduce((s, p) => s + p.value, 0));
    expect(f.predicted90Day).not.toBeCloseTo(f.predicted30Day * 3, 2);
    expect(f.predicted90Day).not.toBeCloseTo(Math.round(f.predicted30Day * 100) / 100 * 3, 2);
    expect(f.predictedQuarter).toBe(f.predicted90Day);
  });

  it('the 30d period still answers a complete 90-day window', async () => {
    fetchCostTrend.mockResolvedValue(rising());
    const f = await generate('30d');
    expect(inWindow(f, f.next90Days.start, f.next90Days.end)).toHaveLength(90);
  });

  it('the response carries no growth, trend, seasonality, year or accuracy figure', async () => {
    fetchCostTrend.mockResolvedValue(rising());
    const f = await generate() as unknown as Record<string, unknown>;
    for (const field of ['growthRate', 'trend', 'seasonality', 'predictedYear', 'accuracy']) {
      expect([field, field in f]).toEqual([field, false]);
    }
  });
});

describe('deploy order: the pre-F1 page against this backend (one compatibility release)', () => {
  /**
   * The pre-F1 page (1a3d0d50) renders `{forecast.confidence}%`, buckets
   * `forecast.volatility` (< 30 Low, < 60 Medium, else High) and reads
   * `forecast.confidenceInterval.upper - .lower` unguarded while drawing.
   * These three are the pre-F1 formulas, kept DEPRECATED for one release.
   */
  const rising = () => trend('2026-09-01', (d) => (d <= '2026-11-29' ? { net: 0.5 + (Date.parse(`${d}T00:00:00Z`) - Date.parse('2026-09-01T00:00:00Z')) / 86_400_000 * 0.01 } : null));
  const oldPageReads = (f: Record<string, any>) => ({
    confidenceText: `${f.confidence}%`,
    volatilityLabel: f.volatility < 30 ? 'Low' : f.volatility < 60 ? 'Medium' : 'High',
    band: (f.confidenceInterval.upper - f.confidenceInterval.lower) / 90,
  });

  it('confidence, volatility and confidenceInterval are finite numbers, as the pre-F1 page reads them', async () => {
    fetchCostTrend.mockResolvedValue(rising());
    const f = JSON.parse(JSON.stringify(await generate()));
    const read = oldPageReads(f);
    expect(read.confidenceText).toBe('85%');
    expect(read.confidenceText).not.toContain('undefined');
    expect(Number.isFinite(f.volatility)).toBe(true);
    expect(['Low', 'Medium', 'High']).toContain(read.volatilityLabel);
    expect(Number.isFinite(read.band)).toBe(true);
    expect(f.confidenceInterval.lower).toBeGreaterThanOrEqual(0);
    expect(f.confidenceInterval.upper).toBeGreaterThanOrEqual(f.confidenceInterval.lower);
  });

  it('the pre-F1 formulas: volatility = σ / mean × 100 (capped at 100); band = mean projection ± 1.96σ of the history', async () => {
    // $1 on even days of the month, $3 on odd ones: a spread history (volatility about 50, "Medium").
    fetchCostTrend.mockResolvedValue(trend('2026-09-01', (d) => (d <= '2026-11-29' ? { net: Number(d.slice(8, 10)) % 2 === 0 ? 1 : 3 } : null)));
    const f = await generate();
    const values = f.historicalData.map((p) => p.value);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    const sd = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length);
    expect(f.volatility).toBeCloseTo((sd / mean) * 100, 9);
    const avgPrediction = f.predictions.reduce((s, p) => s + p.value, 0) / f.predictions.length;
    expect(f.confidenceInterval.upper).toBeCloseTo(avgPrediction + 1.96 * sd, 9);
    expect(f.confidenceInterval.lower).toBeCloseTo(Math.max(0, avgPrediction - 1.96 * sd), 9);
  });

  it('a net-negative or all-$0 history never sends NaN (JSON null) for the deprecated fields', async () => {
    for (const net of [0, -0.2]) {
      fetchCostTrend.mockResolvedValue(trend('2026-09-01', (d) => (d <= '2026-11-29' ? { net } : null)));
      const f = JSON.parse(JSON.stringify(await generate()));
      expect([net, f.volatility, f.confidenceInterval.lower, f.confidenceInterval.upper].every((v) => typeof v === 'number' && Number.isFinite(v))).toBe(true);
    }
  });

  it('the forecast alone is not marked as checked text; ForecastAIService marks it (forecast-ai-validation.test.ts)', async () => {
    fetchCostTrend.mockResolvedValue(rising());
    expect((await generate()).aiTextChecked).toBe(false);
  });
});
