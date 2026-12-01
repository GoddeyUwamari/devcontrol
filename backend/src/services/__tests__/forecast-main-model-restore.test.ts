/**
 * F1 round 6 (founder direction, 2026-12-01): the Forecast's projection uses
 * MAIN's model math (forecast-ml.service.ts at 1a3d0d50: linear regression,
 * 7-day moving average, Holt smoothing α .3 β .1, ensemble .25 / .25 / .50,
 * each component floored at $0 and the weighted sum floored again), with ONE
 * input change: the models read the non-negative series from
 * forecastProjectionSeries() (round 5), not main's floored `total`.
 * Kept from F1 (not projection math): the moving-average trend needs two full
 * windows (stage-a D9, founder ruling round 6), UTC date steps, and a
 * non-finite value fails the forecast.
 *
 * MAIN_REFERENCE below is main's projection code copied verbatim (values only;
 * blob a74dac2f922f4fb57b33f807e2aa3e8635001105). Every fixture here has 86
 * finished days, where the D9 guard changes nothing.
 * Cost Explorer is a stub; no AWS, database or model call.
 */
jest.mock('../aws-cost.service', () => ({ __esModule: true, default: { fetchCostTrend: jest.fn() } }));

import type { Pool } from 'pg';
import awsCostService from '../aws-cost.service';
import { CostForecastService } from '../cost-forecast.service';
import { costReportStates } from '../cost-trend-report-state';
import { forecastProjectionSeries } from '../forecast-history';
import { ForecastMLService } from '../forecast-ml.service';
import { forecastFacts } from '../forecast-ai-validation';
import type { CostForecast } from '../../types/forecast.types';

const NOW = new Date('2026-11-30T14:10:00.000Z');
const fetchCostTrend = awsCostService.fetchCostTrend as jest.Mock;
const day = (d: Date) => new Date(d).toISOString().slice(0, 10);
const cents = (n: number) => Math.round(n * 100) / 100;

// ---- main's projection math (1a3d0d50), verbatim but for the date arithmetic -------------------
const MAIN_REFERENCE = {
  linearRegression(values: number[], forecastDays: number): number[] {
    const n = values.length;
    let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
    for (let i = 0; i < n; i++) {
      sumX += i;
      sumY += values[i];
      sumXY += i * values[i];
      sumXX += i * i;
    }
    const slope = (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX);
    const intercept = (sumY - slope * sumX) / n;
    const out: number[] = [];
    for (let i = 1; i <= forecastDays; i++) out.push(Math.max(0, intercept + slope * (n + i - 1)));
    return out;
  },
  movingAverage(values: number[], forecastDays: number, window = 7): number[] {
    const recentValues = values.slice(-window);
    const average = recentValues.reduce((a, b) => a + b, 0) / recentValues.length;
    const prevWindow = values.slice(-window * 2, -window);
    const prevAverage = prevWindow.reduce((a, b) => a + b, 0) / prevWindow.length;
    const trend = (average - prevAverage) / window;
    const out: number[] = [];
    for (let i = 1; i <= forecastDays; i++) out.push(Math.max(0, average + (trend * i)));
    return out;
  },
  exponentialSmoothing(values: number[], forecastDays: number, alpha = 0.3, beta = 0.1): number[] {
    const n = values.length;
    let level = values[0];
    let trend = (values[n - 1] - values[0]) / n;
    for (let i = 1; i < n; i++) {
      const prevLevel = level;
      level = alpha * values[i] + (1 - alpha) * (level + trend);
      trend = beta * (level - prevLevel) + (1 - beta) * trend;
    }
    const out: number[] = [];
    for (let i = 1; i <= forecastDays; i++) out.push(Math.max(0, level + (trend * i)));
    return out;
  },
  ensemble(values: number[], forecastDays: number): number[] {
    const lr = MAIN_REFERENCE.linearRegression(values, forecastDays);
    const ma = MAIN_REFERENCE.movingAverage(values, forecastDays);
    const es = MAIN_REFERENCE.exponentialSmoothing(values, forecastDays);
    const weights = { lr: 0.25, ma: 0.25, es: 0.50 };
    const out: number[] = [];
    for (let i = 0; i < forecastDays; i++) {
      const value = lr[i] * weights.lr + ma[i] * weights.ma + es[i] * weights.es;
      out.push(Math.max(0, value));
    }
    return out;
  },
};

// ---- fixtures: the round 5 / review accounts ------------------------------------------------------
/** Sep 1 .. Nov 30 (the 90d read). net(day) = null: no line items. Report states from the real rule at NOW. */
function trend(net: (d: string, i: number) => number | null) {
  const days: string[] = [];
  for (let t = Date.parse('2026-09-01T00:00:00Z'); t <= Date.parse('2026-11-30T00:00:00Z'); t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
  const nets = days.map((d, i) => net(d, i));
  const states = costReportStates(days.map((d, i) => ({ lastDay: d, lineItems: nets[i] === null ? 0 : 3, estimated: null })), NOW);
  return days.map((d, i) => ({ date: d, total: Math.max(0, nets[i] ?? 0), netTotal: nets[i] ?? 0, lineItems: nets[i] === null ? 0 : 3, reportState: states[i] }));
}
/** The approved mock's account: first charge Sep 4, about $0.61 a day, Nov 5 $1.38, Nov 29 still updating. */
const ordinary = (i: number) => Math.round((0.61 + 0.09 * Math.sin(i * 1.7) + 0.0004 * (i - 45)) * 10000) / 10000;
const account = (days: Record<string, number> = {}) => trend((d, i) => {
  if (d < '2026-09-04' || d > '2026-11-29') return null;
  if (d in days) return days[d];
  if (d === '2026-11-05') return 1.38;
  if (d === '2026-11-29') return 0.21;
  return ordinary(i);
});
const allNegative = () => trend((d, i) => (d < '2026-09-04' || d > '2026-11-29' ? null : -0.5 - 0.1 * Math.sin(i)));
const MOCK = { '2026-11-13': -0.08 };

async function forecastOf(t: ReturnType<typeof trend>): Promise<CostForecast> {
  fetchCostTrend.mockResolvedValue(t);
  return new CostForecastService({} as Pool).generateForecast('org-test', '90d', NOW);
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  fetchCostTrend.mockReset();
});
afterEach(() => jest.restoreAllMocks());

/**
 * The regression table (f1-fix-round-6.md §4). 30 / 90 = main's models (the
 * 1a3d0d50 file itself, transpiled) fed the same non-negative series; spikes =
 * the round 5 spike days (unchanged: the spike rule does not read the model).
 */
const TABLE: Array<[string, () => ReturnType<typeof trend>, number, number, string[]]> = [
  ['no credit', () => account(), 18.08, 51.41, ['2026-11-05']],
  ['approved mock (Nov 13 −$0.08)', () => account(MOCK), 18.51, 55.41, ['2026-11-05']],
  ['−$25 Nov 13', () => account({ '2026-11-13': -25 }), 18.51, 55.41, ['2026-11-05']],
  ['−$25 Nov 18', () => account({ ...MOCK, '2026-11-18': -25 }), 20.81, 76.17, ['2026-11-05']],
  ['−$25 Nov 22', () => account({ ...MOCK, '2026-11-22': -25 }), 15.58, 43.47, ['2026-11-05']],
  ['−$25 Nov 23', () => account({ ...MOCK, '2026-11-23': -25 }), 15.27, 40.26, ['2026-11-05']],
  ['−$25 Nov 24', () => account({ ...MOCK, '2026-11-24': -25 }), 15.21, 37.57, ['2026-11-05']],
  ['−$25 Nov 25', () => account({ ...MOCK, '2026-11-25': -25 }), 13.7, 29.38, ['2026-11-05']],
  ['−$25 Nov 26', () => account({ ...MOCK, '2026-11-26': -25 }), 11.52, 21.21, ['2026-11-05']],
  ['−$25 Nov 27', () => account({ ...MOCK, '2026-11-27': -25 }), 10.96, 20.35, ['2026-11-05']],
  ['−$25 Nov 28', () => account({ ...MOCK, '2026-11-28': -25 }), 9.96, 19.63, ['2026-11-05']],
  ['+$25 Nov 13', () => account({ '2026-11-13': 25 }), 17.64, 62.26, ['2026-11-13']],
  ['$0 day Nov 28', () => account({ ...MOCK, '2026-11-28': 0 }), 9.96, 19.63, ['2026-11-05']],
  ['several days below $0', () => account({ '2026-10-10': -5, '2026-11-13': -25, '2026-11-20': -0.5, '2026-11-27': -0.08 }), 12.6, 29.27, ['2026-11-05']],
  ['all days below $0', allNegative, 0, 0, []],
  // $3 falling 10c a day from Sep 4 (the round 5 floor fixture): the series reaches $0 by early October.
  ['falling to below $0', () => trend((d) => (d < '2026-09-04' || d > '2026-11-29' ? null : 3 - ((Date.parse(`${d}T00:00:00Z`) - Date.parse('2026-09-04T00:00:00Z')) / 86_400_000) * 0.1)), 0, 0.02,
    // Its first 20 days are above 2 × the series' $0.54 average (the round 5 rule), highest first.
    Array.from({ length: 20 }, (_, k) => `2026-09-${String(4 + k).padStart(2, '0')}`)],
];

describe('round 6: main\'s model math on the non-negative series', () => {
  it.each(TABLE)('%s: the projection equals main\'s models fed forecastProjectionSeries()', async (_name, fixture, p30, p90) => {
    const f = await forecastOf(fixture());
    const reference = MAIN_REFERENCE.ensemble(forecastProjectionSeries(f.historicalData).map((p) => p.value), f.predictions.length);
    expect(f.predictions.length).toBe(91); // 90-day horizon + 1 lead day (history ends Nov 28, today Nov 30)
    f.predictions.forEach((p, i) => expect(Object.is(p.value, reference[i])).toBe(true));
    // Pinned from the 1a3d0d50 file itself (scratch probe in the round 6 report), not from MAIN_REFERENCE.
    expect([cents(f.predicted30Day), cents(f.predicted90Day)]).toEqual([p30, p90]);
  });

  it.each(TABLE)('%s: projection ≥ $0 every day (never −0); spike days are the round 5 ones', async (_name, fixture, _p30, _p90, spikes) => {
    const f = await forecastOf(fixture());
    expect(f.predictions.every((p) => p.value >= 0 && !Object.is(p.value, -0))).toBe(true);
    expect(forecastFacts(f).evidence.find((e) => e.kind === 'spike')?.dates ?? []).toEqual(spikes);
  });

  it.each(TABLE)('%s: the history and Daily range keep each finished day\'s real net', async (_name, fixture) => {
    const t = fixture();
    const f = await forecastOf(t);
    const net = new Map(t.map((p) => [p.date, p.netTotal]));
    const finished = f.historicalData.filter((p) => p.actual !== false);
    expect(finished.length).toBe(86);
    finished.forEach((p) => expect(p.value).toBe(net.get(day(p.date))));
    expect(f.dailyRange.low).toBe(Math.min(...finished.map((p) => p.value)));
    expect(f.dailyRange.high).toBe(Math.max(...finished.map((p) => p.value)));
  });

  it('+$25 on Nov 13 no longer collapses the projection (round 5: $4.47 for both windows)', async () => {
    const none = await forecastOf(account());
    const charge = await forecastOf(account({ '2026-11-13': 25 }));
    expect(charge.predicted30Day).toBeGreaterThan(0.9 * none.predicted30Day);
    expect(charge.predicted90Day).toBeGreaterThan(none.predicted90Day);
    expect(cents(charge.predicted90Day)).not.toBe(4.47);
    expect(charge.predictions.every((p) => p.value > 0.1)).toBe(true);
  });

  it('a $0 day on Nov 28 no longer drops the 90-day total to $11.01', async () => {
    const f = await forecastOf(account({ ...MOCK, '2026-11-28': 0 }));
    expect(cents(f.predicted90Day)).not.toBe(11.01);
    expect(f.predicted90Day).toBeGreaterThan(15);
  });

  it('a credit day still gives exactly the forecast of the same account with $0 that day (round 5)', async () => {
    const credit = await forecastOf(account({ ...MOCK, '2026-11-28': -25 }));
    const zero = await forecastOf(account({ ...MOCK, '2026-11-28': 0 }));
    expect(credit.predictions.map((p) => p.value)).toEqual(zero.predictions.map((p) => p.value));
  });
});

describe('ForecastMLService: per-component floors, then the ensemble floor (main)', () => {
  const series = (values: number[]) => values.map((value, i) => ({ date: new Date(Date.UTC(2026, 8, 4 + i)), value, actual: true }));
  // A late +$25 day: the linear part rises, Holt's level jumps and then reads the return to ~$0.61 as a fall that crosses $0.
  const spiky = series(Array.from({ length: 86 }, (_, i) => (i === 70 ? 25 : ordinary(i))));
  const ml = new ForecastMLService();
  const run = (m: 'linear_regression' | 'moving_average' | 'exponential_smoothing' | 'ensemble') => ml.generateForecast(spiky, 365, m).predictions.map((p) => p.value);

  it('each component is floored at $0 on its own, and the floor is reached in this fixture', () => {
    const es = run('exponential_smoothing');
    expect(es.every((v) => v >= 0 && !Object.is(v, -0))).toBe(true);
    expect(es.some((v) => v === 0)).toBe(true);
    for (const m of ['linear_regression', 'moving_average'] as const) expect(run(m).every((v) => v >= 0 && !Object.is(v, -0))).toBe(true);
  });

  it('the ensemble is max(0, .25 × LR + .25 × MA + .50 × ES) of the FLOORED components', () => {
    const [lr, ma, es, ens] = [run('linear_regression'), run('moving_average'), run('exponential_smoothing'), run('ensemble')];
    ens.forEach((v, i) => expect(Object.is(v, Math.max(0, lr[i] * 0.25 + ma[i] * 0.25 + es[i] * 0.5))).toBe(true));
    // Each method equals main's on the same values.
    const values = spiky.map((p) => p.value);
    expect(lr).toEqual(MAIN_REFERENCE.linearRegression(values, 365));
    expect(ma).toEqual(MAIN_REFERENCE.movingAverage(values, 365));
    expect(es).toEqual(MAIN_REFERENCE.exponentialSmoothing(values, 365));
    expect(ens).toEqual(MAIN_REFERENCE.ensemble(values, 365));
  });
});
