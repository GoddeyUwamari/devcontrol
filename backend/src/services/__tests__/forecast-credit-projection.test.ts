/**
 * F1 round 5 (founder ruling Option A, 2026-12-01): ONE non-negative series,
 * max(net, 0) per finished day (forecast-history.ts forecastProjectionSeries),
 * feeds the trend models AND the spike rule. A day below $0 contributes $0 to
 * the projection and never lowers the spike baseline. The history, the chart,
 * History used, Daily range and the net average keep each day's real net.
 * Review f1-final-recheck.md P-1 / P-2. Cost Explorer is a stub; no AWS,
 * database or model call.
 */
jest.mock('../aws-cost.service', () => ({ __esModule: true, default: { fetchCostTrend: jest.fn() } }));
jest.mock('../ai/model-client', () => ({ runModel: jest.fn() }));

import type { Pool } from 'pg';
import awsCostService from '../aws-cost.service';
import { runModel } from '../ai/model-client';
import { CostForecastService } from '../cost-forecast.service';
import { costReportStates } from '../cost-trend-report-state';
import { forecastHistoryStats, forecastProjectionAverage, forecastProjectionSeries } from '../forecast-history';
import { ForecastMLService } from '../forecast-ml.service';
import { ForecastAIService } from '../forecast-ai.service';
import { SPIKE_MULTIPLE, factsForPrompt, forecastFacts, recordedUsd, templateRisks } from '../forecast-ai-validation';
import type { CostForecast, TimeSeriesPoint } from '../../types/forecast.types';

const NOW = new Date('2026-11-30T14:10:00.000Z');
const fetchCostTrend = awsCostService.fetchCostTrend as jest.Mock;
const day = (d: Date) => d.toISOString().slice(0, 10);

/** Sep 1 .. Nov 30 (the 90d read). net(day) = null: no line items. Report states from the real rule at NOW. */
function trend(net: (d: string, i: number) => number | null) {
  const days: string[] = [];
  for (let t = Date.parse('2026-09-01T00:00:00Z'); t <= Date.parse('2026-11-30T00:00:00Z'); t += 86_400_000) days.push(new Date(t).toISOString().slice(0, 10));
  const nets = days.map((d, i) => net(d, i));
  const states = costReportStates(days.map((d, i) => ({ lastDay: d, lineItems: nets[i] === null ? 0 : 3, estimated: null })), NOW);
  return days.map((d, i) => ({ date: d, total: Math.max(0, nets[i] ?? 0), netTotal: nets[i] ?? 0, lineItems: nets[i] === null ? 0 : 3, reportState: states[i] }));
}

/**
 * The approved mock's account (review harness `mockTrend`): first charge Sep 4,
 * about $0.61 a day (varying $0.52 – $0.71), Nov 5 $1.38, Nov 29 still
 * updating. `days` overrides a day's net. No credit day unless given.
 */
const ordinary = (i: number) => Math.round((0.61 + 0.09 * Math.sin(i * 1.7) + 0.0004 * (i - 45)) * 10000) / 10000;
const account = (days: Record<string, number> = {}) => trend((d, i) => {
  if (d < '2026-09-04' || d > '2026-11-29') return null;
  if (d in days) return days[d];
  if (d === '2026-11-05') return 1.38;
  if (d === '2026-11-29') return 0.21;
  return ordinary(i);
});
/** The same account with each given day at max(net, 0): the forecast the projection must equal. */
const floored = (days: Record<string, number>) => account(Object.fromEntries(Object.entries(days).map(([d, v]) => [d, Math.max(0, v)])));

async function forecastOf(t: ReturnType<typeof trend>): Promise<CostForecast> {
  fetchCostTrend.mockResolvedValue(t);
  return new CostForecastService({} as Pool).generateForecast('org-test', '90d', NOW);
}
const cents = (n: number) => Math.round(n * 100) / 100;

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  fetchCostTrend.mockReset();
  (runModel as jest.Mock).mockReset();
});
afterEach(() => jest.restoreAllMocks());

describe('the projection series (forecast-history.ts)', () => {
  const p = (d: string, value: number, actual = true): TimeSeriesPoint => ({ date: new Date(`${d}T00:00:00.000Z`), value, actual });

  it('each finished day is max(net, 0); a positive day is unchanged; −0 and $0 read as 0', () => {
    const s = forecastProjectionSeries([p('2026-11-01', 0.61), p('2026-11-02', -25), p('2026-11-03', -0), p('2026-11-04', 0), p('2026-11-05', 1.38)]);
    expect(s.map((x) => x.value)).toEqual([0.61, 0, 0, 0, 1.38]);
    expect(s.every((x) => !Object.is(x.value, -0))).toBe(true);
    expect(s.map((x) => x.actual)).toEqual([true, true, true, true, true]);
    expect(s.map((x) => day(x.date))).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05']);
  });

  it('a filled gap day is this series\' finished-day mean (labelled an estimate), never the net mean', () => {
    // Net mean of the finished days is (1 - 3) / 2 = -1; the series' mean is (1 + 0) / 2 = 0.5.
    const s = forecastProjectionSeries([p('2026-11-01', 1), p('2026-11-02', -1, false), p('2026-11-03', -3)]);
    expect(s.map((x) => [x.value, x.actual])).toEqual([[1, true], [0.5, false], [0, true]]);
  });

  it('the history it is built from is not changed', () => {
    const history = [p('2026-11-01', 0.61), p('2026-11-02', -25)];
    forecastProjectionSeries(history);
    expect(history.map((x) => x.value)).toEqual([0.61, -25]);
  });

  it('a non-finite day stays non-finite (the projection then fails; it is never read as $0)', () => {
    expect(forecastProjectionSeries([p('2026-11-01', Number.NaN)])[0].value).toBeNaN();
  });

  it('its finished-day average leaves estimates out and counts days below $0 as $0', () => {
    expect(forecastProjectionAverage([p('2026-11-01', 1), p('2026-11-02', 9, false), p('2026-11-03', -3)])).toBe(0.5);
    expect(forecastProjectionAverage([])).toBe(0);
  });
});

describe('P-1: a day below $0 contributes $0 to the projection', () => {
  it('no credits: the forecast is the 33261b02 forecast (the series is the history itself)', async () => {
    const f = await forecastOf(account());
    expect(forecastProjectionSeries(f.historicalData)).toEqual(f.historicalData);
    // 33261b02 fed the history to the models unchanged; the same call gives the same predictions.
    const lead = 1; // history ends Nov 28, today Nov 30
    const old = new ForecastMLService().generateForecast(f.historicalData, 90 + lead, 'ensemble').predictions;
    expect(f.predictions).toEqual(old);
    // Values measured at 33261b02 (round 5 before/after probe).
    expect(cents(f.predicted30Day)).toBe(NO_CREDIT_30);
    expect(cents(f.predicted90Day)).toBe(NO_CREDIT_90);
  });

  // The review's fixtures (f1-final-recheck.md §3): the approved mock (Nov 13 −$0.08) with −$25 on one day.
  it.each([
    ['Nov 13', { '2026-11-13': -25 }, 243.72],
    ['Nov 18', { '2026-11-13': -0.08, '2026-11-18': -25 }, 842.37],
    ...[22, 23, 24, 25, 26, 27, 28].map((n) => [`Nov ${n}`, { '2026-11-13': -0.08, [`2026-11-${n}`]: -25 }, 0] as [string, Record<string, number>, number]),
  ])('−$25 on %s: the forecast is the one from the non-negative series, not the review\'s value', async (_name, days, reviewed) => {
    const credit = await forecastOf(account(days));
    const nonNegative = await forecastOf(floored(days));
    expect(credit.predictions.map((x) => x.value)).toEqual(nonNegative.predictions.map((x) => x.value));
    expect(credit.predicted30Day).toBe(nonNegative.predicted30Day);
    expect(credit.predicted90Day).toBe(nonNegative.predicted90Day);
    expect(cents(credit.predicted90Day)).not.toBe(reviewed);
    expect(credit.predicted30Day).toBeGreaterThan(0);
    expect(credit.predicted90Day).toBeGreaterThan(0);
  });


  it('the credit amount no longer matters: −$0.08, −$1, −$10, −$25 and −$500 on Nov 13 give one forecast', async () => {
    const totals = new Set<number>();
    for (const v of [-0.08, -1, -10, -25, -500]) totals.add((await forecastOf(account({ '2026-11-13': v }))).predicted90Day);
    expect(totals.size).toBe(1);
  });

  it('a +$25 charge on Nov 13 is a different forecast from the −$25 credit (a charge is spend; a credit is $0)', async () => {
    const charge = await forecastOf(account({ '2026-11-13': 25 }));
    const credit = await forecastOf(account({ '2026-11-13': -25 }));
    expect(Math.abs(charge.predicted90Day - credit.predicted90Day)).toBeGreaterThan(5);
    expect(cents(charge.predicted90Day)).toBe(CHARGE_90);
  });

  it('several days below $0: equal to the forecast from the non-negative series', async () => {
    const days = { '2026-10-10': -5, '2026-11-13': -25, '2026-11-20': -0.5, '2026-11-27': -0.08 };
    const credit = await forecastOf(account(days));
    const nonNegative = await forecastOf(floored(days));
    expect(credit.predicted30Day).toBe(nonNegative.predicted30Day);
    expect(credit.predicted90Day).toBe(nonNegative.predicted90Day);
  });

  it('an all-negative history projects $0.00, shown as an estimate (template text)', async () => {
    const f = await forecastOf(trend((d, i) => (d < '2026-09-04' || d > '2026-11-29' ? null : -0.5 - 0.1 * Math.sin(i))));
    expect(f.predictions.every((x) => x.value === 0 && !Object.is(x.value, -0))).toBe(true);
    expect([f.predicted30Day, f.predicted90Day]).toEqual([0, 0]);
    (runModel as jest.Mock).mockResolvedValue({ ok: false, reason: 'error_server' });
    const withText = await new ForecastAIService().analyzeForecast(f);
    expect(withText.aiSummary).toContain('are projected at an estimated $0.00, and the next 90 days at $0.00; the projection is never shown below $0.');
    // The history keeps its real net amounts.
    expect(f.dailyRange.high).toBeLessThan(0);
  });

  it('the final projection is floored at $0 even when the non-negative series falls to $0', async () => {
    // $3 falling 10c a day to below $0: the series is $3 .. $0 then $0 days; the linear part goes below $0.
    const start = Date.parse('2026-09-04T00:00:00Z');
    const f = await forecastOf(trend((d) => (d < '2026-09-04' || d > '2026-11-29' ? null : 3 - ((Date.parse(`${d}T00:00:00Z`) - start) / 86_400_000) * 0.1)));
    expect(f.predictions.every((x) => x.value >= 0 && !Object.is(x.value, -0))).toBe(true);
    // Round 6 (main's per-component floors): a sub-cent residue from the floored Holt part, $0.02 over 90 days.
    expect(Math.round(f.predicted90Day * 100) / 100).toBe(0.02);
  });
});

describe('the history keeps each day\'s real net amount', () => {
  it('−$25 on Nov 13: the history, Daily range, total and average are net; only the projection reads $0', async () => {
    const f = await forecastOf(account({ '2026-11-13': -25 }));
    const credit = f.historicalData.find((x) => day(new Date(x.date)) === '2026-11-13')!;
    expect([credit.value, credit.actual]).toEqual([-25, true]);
    expect(f.dailyRange.low).toBe(-25);
    expect(day(new Date(f.dailyRange.lowDate))).toBe('2026-11-13');
    expect(f.dailyRange.high).toBe(1.38);
    const stats = forecastHistoryStats(f.historicalData)!;
    expect(f.historicalTotal).toBe(stats.total);
    expect(f.historicalAverage).toBe(stats.average);
    expect(f.historyUsed.finishedDays).toBe(86);
    expect(cents(f.historicalAverage)).toBe(0.32);
  });
});

describe('P-2: the spike rule reads the same non-negative series', () => {
  it('−$25 on Nov 13: only the real spike (Nov 5) is a spike day, and the line quotes the non-negative average', async () => {
    const f = await forecastOf(account({ '2026-11-13': -25 }));
    const x = forecastFacts(f);
    expect(x.spikeAverage).toBe(forecastProjectionAverage(f.historicalData));
    expect(cents(x.spikeAverage)).toBe(0.61);
    expect(cents(x.average)).toBe(0.32);
    const spike = x.evidence.find((e) => e.kind === 'spike')!;
    expect([spike.count, spike.dates]).toEqual([1, ['2026-11-05']]);
    expect(templateRisks(x)).toContain('A single spike day (Nov 5, $1.38) was more than twice the average daily spend ($0.61), counting days below $0 as $0.');
    expect(templateRisks(x).join(' ')).not.toContain('$0.32');
    expect(factsForPrompt(x)).toContain('spike days, more than twice the average daily spend ($0.61), counting days below $0 as $0: 1; Nov 5 $1.38');
  });

  it('no credit day: the spike average is the net average and the spike list is the one 2 × the net average gives', async () => {
    const f = await forecastOf(account({ '2026-10-03': 2.5 }));
    const x = forecastFacts(f);
    expect(x.spikeAverage).toBe(x.average);
    const actual = f.historicalData.filter((p) => p.actual !== false);
    const old = actual.filter((p) => p.value > SPIKE_MULTIPLE * x.average).sort((a, b) => b.value - a.value).map((p) => day(new Date(p.date)));
    expect(x.evidence.find((e) => e.kind === 'spike')!.dates).toEqual(old);
    expect(old).toEqual(['2026-10-03', '2026-11-05']);
    // The quoted figure is the one 33261b02 quoted (the net average); only the words changed.
    expect(recordedUsd(x.average)).toBe('$0.64');
    expect(templateRisks(x)).toEqual(['2 spike days were more than twice the average daily spend ($0.64), counting days below $0 as $0; the highest was $2.50 on Oct 3.']);
  });

  it('a credit day creates no spike days anywhere in the last 30 days', async () => {
    for (let n = 1; n <= 28; n++) {
      const d = `2026-11-${String(n).padStart(2, '0')}`;
      if (d === '2026-11-05') continue;
      const x = forecastFacts(await forecastOf(account({ [d]: -25 })));
      expect([d, x.evidence.find((e) => e.kind === 'spike')?.dates]).toEqual([d, ['2026-11-05']]);
    }
  });

  it('an all-negative history has no spike days (the non-negative average is $0)', async () => {
    const x = forecastFacts(await forecastOf(trend((d, i) => (d < '2026-09-04' || d > '2026-11-29' ? null : -0.5 - 0.1 * Math.sin(i)))));
    expect(x.spikeAverage).toBe(0);
    expect(x.evidence.map((e) => e.kind)).toEqual(['credit']);
  });
});

// Values measured at 33261b02 with the same fixtures (f1-fix-round-5.md §4); no credit day is unchanged by rounds 5 and 6.
const NO_CREDIT_30 = 18.08;
const NO_CREDIT_90 = 51.41;
// A +$25 charge: $4.47 at 33261b02 and round 5 (components not floored one by one); round 6 restores
// main's per-component floors (f1-fix-round-6.md §4), so it is main's value on this series.
const CHARGE_90 = 62.26;
