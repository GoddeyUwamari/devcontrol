/**
 * The spend-anomaly rule on synthetic fixtures (pure: no database, no AWS).
 * Stage A's 19 fixtures and F14 (anomalies/stage-a-files/rule-r-output.md,
 * monthly-output.txt) must give the same verdicts, baselines and amounts here,
 * plus the PR-1 additions: an ICP-sized account, credit days, credits ending,
 * tiny amounts, missing vs genuine $0 days, a new service, the 1st of the
 * month, exact boundaries, and fixtures that isolate each check.
 */
import { COST_ANOMALY_THRESHOLDS } from '../../../config/cost-anomalies';
import { addDays, DayEvaluation, evaluateDay, median, severityOf } from '../rule';
import { accountSeriesFrom, chartSeries, evaluateAccount } from '../series';
import {
  datesEnding, icpAccount, MONTHLY_END, monthlyFee, pyWeekday, SIM_END, SIM_FIXTURES, steady, trendPoints, Values,
} from './fixtures';

const S = 'Amazon Elastic Compute Cloud - Compute';

/** The service's evaluation on its last day, and how many other days of the series are flagged. */
function verdict(values: Values, end = SIM_END) {
  const series = accountSeriesFrom(trendPoints(end, { [S]: values }));
  const days = series.services.get(S)!;
  const all = series.finishedDays.map((d) => evaluateDay(days, d));
  const last = all[all.length - 1];
  const others = all.slice(0, -1).filter((e) => e.kind === 'evaluated' && e.flagged).length;
  return { last, others, all };
}

const evaluated = (e: DayEvaluation) => {
  if (e.kind !== 'evaluated') throw new Error(`not evaluated: ${e.reason}`);
  return e;
};

describe('stage-a fixtures: rule R verdicts reproduced exactly (rule-r-output.md)', () => {
  const cases: Array<[string, string | null, number, number | null, number | null, number | null]> = [
    // fixture, severity (null = not flagged), other flagged days, usual $, above $, pct %
    ['F1_steady', null, 0, 9.95, 0.42, 4],
    ['F2a_weekly_monday', null, 0, 19.88, 0.46, 2],
    ['F2b_weekly_weekend_spike', null, 0, 19.82, -4.82, -24],
    ['F3a_one_spike', 'medium', 0, 9.95, 25.05, 252],
    ['F3b_big_spike', 'high', 0, 9.95, 130.06, 1308],
    ['F4_spike_in_window', 'low', 1, 9.95, 15.05, 151],
    ['F5a_contamination', 'low', 1, 9.95, 12.05, 121],
    ['F5b_contamination_two', 'low', 2, 10.03, 11.97, 119],
    ['F7a_tiny', null, 0, 0.1, 0.2, 210],
    ['F7b_tiny_005_020', null, 0, 0.05, 0.15, 300],
    ['F8a_credit_day_in_window', null, 0, 9.91, 0.69, 7],
    ['F8b_credit_day_is_T', null, 0, 9.95, -49.95, -502],
    ['F8c_credits_run_out', 'low', 0, 0, 10, null],
    ['F9_no_charge_days', null, 0, 9.85, 0.55, 6],
    ['F10_weekly_job', null, 0, 0, 30, null],
    ['F11_step_change', 'low', 6, 10.41, 9.7, 93],
    ['F12_noisy', null, 0, 37.36, 20.4, 55],
    ['F13_large_small_pct', null, 0, 1995.6, 304.4, 15],
  ];

  it.each(cases)('%s', (name, severity, others, usual, above, pct) => {
    const fx = SIM_FIXTURES[name];
    const v = verdict(fx.values(), fx.end);
    const e = evaluated(v.last);
    expect({ flagged: e.flagged, severity: e.severity, others: v.others }).toEqual({ flagged: severity !== null, severity, others });
    // Stage A printed each amount with 2 decimals ({:.2f}): the raw value is within half a cent of it.
    expect(Math.abs(e.baseline - (usual as number))).toBeLessThanOrEqual(0.0051);
    expect(Math.abs(e.above - (above as number))).toBeLessThanOrEqual(0.0051);
    if (pct === null) expect(e.pct).toBeNull();
    else expect(Math.round((e.pct as number) * 100)).toBe(pct);
  });

  it('F6 new service (5 days): not evaluated, too little history', () => {
    const v = verdict(SIM_FIXTURES.F6_new_service.values());
    expect(v.last).toEqual({ kind: 'not_evaluated', day: SIM_END, reason: 'not_enough_history', historyDays: 4 });
  });

  it('why each no-flag fixture is not flagged: the checks that failed', () => {
    const failing = (name: string) => {
      const e = evaluated(verdict(SIM_FIXTURES[name].values(), SIM_FIXTURES[name].end).last);
      return Object.entries(e.checks).filter(([, c]) => !c.passed).map(([k]) => k);
    };
    expect(failing('F10_weekly_job')).toEqual(['sameWeekday']);
    expect(failing('F12_noisy')).toEqual(['noise']);
    expect(failing('F13_large_small_pct')).toEqual(['percentFloor', 'sameWeekday']);
    expect(failing('F7b_tiny_005_020')).toEqual(['dollarFloor', 'sameWeekday']);
  });

  it('F14: a monthly fee on each 1st is not flagged (1st-of-month check); $75 on that 1st is Medium', () => {
    const fee = evaluated(verdict(monthlyFee(30), MONTHLY_END).last);
    expect(fee.flagged).toBe(false);
    expect(fee.checks.monthStart).toMatchObject({ applied: true, passed: false, median: 30 });
    expect(fee.checks.monthStart.points.map((p) => p.date)).toEqual(['2026-09-01', '2026-10-01', '2026-11-01']);
    // Without the check it would have been Medium (usual $0.50, +$29.50): every other check passes.
    expect(Object.entries(fee.checks).filter(([, c]) => !c.passed).map(([k]) => k)).toEqual(['monthStart']);
    const high = evaluated(verdict(monthlyFee(75), MONTHLY_END).last);
    expect({ flagged: high.flagged, severity: high.severity, usual: high.baseline, monthAbove: high.checks.monthStart.above }).toEqual({
      flagged: true, severity: 'medium', usual: 0.5, monthAbove: 45,
    });
  });

  it('flagged days stay in later baselines (no exclusion): F5a T-5 is flagged and still in T\'s window', () => {
    const v = verdict(SIM_FIXTURES.F5a_contamination.values());
    const e = evaluated(v.last);
    const spikeDay = addDays(SIM_END, -5);
    expect(evaluated(v.all.find((x) => x.day === spikeDay)!).flagged).toBe(true);
    expect(e.baselineDates).toContain(spikeDay);
    expect(e.baselineAmounts).toContain(100);
  });
});

describe('the baseline is the MEDIAN of exactly the 14 finished days before', () => {
  it('median of an even count is the mean of the two middle values', () => {
    expect(median([1, 2, 3, 100])).toBe(2.5);
    expect(median([5, 1, 3])).toBe(3);
  });

  it('the window is T-14 .. T-1, in order, and never includes T', () => {
    const e = evaluated(verdict(steady()).last);
    expect(e.baselineDates).toEqual(datesEnding(addDays(SIM_END, -1), 14));
    expect(e.baselineAmounts).toHaveLength(14);
    expect(e.baseline).toBe(median(e.baselineAmounts));
  });

  it('a mean would hide F5b (two $100 days in the window); the median does not', () => {
    const e = evaluated(verdict(SIM_FIXTURES.F5b_contamination_two.values()).last);
    const mean = e.baselineAmounts.reduce((a, b) => a + b, 0) / 14;
    expect(e.spend - mean).toBeLessThan(0); // a mean baseline ($22.83) is above T ($22)
    expect(e.flagged).toBe(true);
  });
});

describe('credits and refunds', () => {
  it('a credit-dip day does not make the next normal day anomalous, nor any later day', () => {
    const s = steady();
    s[30] = -40; // a credit posted against the service
    s[31] = 10.2;
    const v = verdict(s);
    expect(v.all.filter((e) => e.kind === 'evaluated' && e.flagged)).toEqual([]);
    const next = evaluated(v.all[31]);
    expect(next.flagged).toBe(false);
    expect(next.baseline).toBeGreaterThan(9.5);
    // The credit day itself is never flagged (decreases never are).
    expect(evaluated(v.all[30]).flagged).toBe(false);
  });

  it('credits ending: several services jump from $0 net on the same day; each is flagged with pct n/a', () => {
    const n = 60;
    const jump = (to: number): Values => Array.from({ length: n }, (_, i) => (i < 5 ? null : i === 5 ? 0.02 : i < n - 1 ? 0 : to));
    const points = trendPoints(SIM_END, { A: jump(18), B: jump(42), C: jump(130), D: jump(6), E: jump(3) });
    const account = evaluateAccount(accountSeriesFrom(points));
    const last = Object.fromEntries(account.results.map((r) => [r.service, r.evaluations[r.evaluations.length - 1]]));
    expect(Object.fromEntries(Object.entries(last).map(([k, e]) => [k, e.kind === 'evaluated' ? e.severity : e.reason]))).toEqual({
      A: 'low', B: 'medium', C: 'high', D: 'low', E: null,
    });
    for (const e of Object.values(last)) expect(evaluated(e).pct).toBeNull();
  });
});

describe('tiny amounts', () => {
  it('$0.05 -> $0.20 is never flagged, on any day, at any severity', () => {
    const s: Values = Array(60).fill(0.05);
    for (let i = 40; i < 60; i++) s[i] = 0.2;
    const v = verdict(s);
    expect(v.all.filter((e) => e.kind === 'evaluated' && (e.flagged || e.severity !== null))).toEqual([]);
  });
});

describe('missing days vs genuine $0 days', () => {
  it('a finished day without the service is a genuine $0 in the window', () => {
    const s = steady();
    s[40] = null; // reported day, no group for this service
    const e = evaluated(verdict(s).last);
    expect(e.baselineAmounts).toContain(0);
    expect(e.baselineDates).toContain(addDays(SIM_END, -4));
  });

  it('a day missing from the series (or not finished) is never $0: T is not evaluated', () => {
    const points = trendPoints(SIM_END, { [S]: steady() }).filter((p) => p.date !== addDays(SIM_END, -4));
    const days = accountSeriesFrom(points).services.get(S)!;
    expect(evaluateDay(days, SIM_END)).toMatchObject({ kind: 'not_evaluated', reason: 'baseline_incomplete' });
    const updating = trendPoints(SIM_END, { [S]: steady() }, { [addDays(SIM_END, -4)]: 'updating' });
    expect(evaluateDay(accountSeriesFrom(updating).services.get(S)!, SIM_END)).toMatchObject({ kind: 'not_evaluated', reason: 'baseline_incomplete' });
  });

  it('updating and not-reported days are never evaluated or flagged, whatever their amount', () => {
    const s = steady();
    s.push(500, 900, 1200);
    const end = addDays(SIM_END, 3);
    const points = trendPoints(end, { [S]: s }, { [addDays(SIM_END, 1)]: 'updating', [addDays(SIM_END, 2)]: 'not_reported', [end]: 'not_reported' });
    const series = accountSeriesFrom(points);
    expect(series.finishedThrough).toBe(SIM_END);
    const account = evaluateAccount(series);
    expect(account.finishedThrough).toBe(SIM_END);
    expect(account.results[0].evaluations.map((e) => e.day)).not.toContain(addDays(SIM_END, 1));
    expect(account.results[0].evaluations.some((e) => e.kind === 'evaluated' && e.flagged)).toBe(false);
  });

  it('a point without byService (an older cache shape) is not a finished day', () => {
    const points = trendPoints(SIM_END, { [S]: steady() });
    delete (points[points.length - 1] as { byService?: unknown }).byService;
    expect(accountSeriesFrom(points).finishedThrough).toBe(addDays(SIM_END, -1));
  });
});

describe('a new service accumulating history', () => {
  const start = 30; // first charge on day index 30 of 60
  const values: Values = Array.from({ length: 60 }, (_, i) => (i < start ? null : 12 + (i % 3)));
  const end = SIM_END;
  const firstCharge = addDays(end, -(59 - start));

  it('days with fewer than 14 finished days of history are not evaluated; the 14th day after the first charge is', () => {
    const v = verdict(values, end);
    const byDay = new Map(v.all.map((e) => [e.day, e]));
    expect(byDay.get(addDays(firstCharge, 13))).toMatchObject({ kind: 'not_evaluated', reason: 'not_enough_history', historyDays: 13 });
    expect(byDay.get(addDays(firstCharge, 14))).toMatchObject({ kind: 'evaluated', historyDays: 14 });
  });

  it('is reported as too new with its day count and expected start date, then not once it has 14 days', () => {
    const young = trendPoints(end, { [S]: steady(), New: values.map((v, i) => (i < 50 ? null : v)) });
    const tooNew = evaluateAccount(accountSeriesFrom(young)).tooNew;
    expect(tooNew).toEqual([{ service: 'New', historyDays: 10, firstEvaluableDay: addDays(addDays(end, -9), 14) }]);
    expect(evaluateAccount(accountSeriesFrom(trendPoints(end, { New: values }))).tooNew).toEqual([]);
  });

  it('a service never charged is neither evaluated nor reported', () => {
    const account = evaluateAccount(accountSeriesFrom(trendPoints(end, { [S]: steady(), Zero: Array(45).fill(0.001) })));
    expect(account.results.map((r) => r.service)).toEqual([S]);
    expect(account.tooNew).toEqual([]);
    expect(account.servicesSeen).toBe(1);
  });
});

describe('thresholds: exact boundaries and severity that ADDS to the base rule', () => {
  const flat = (base: number, t: number): Values => { const s: Values = Array(45).fill(base); s[44] = t; return s; };

  it('exactly $5.00 and 50 % above is flagged Low; a cent or a hair less is not', () => {
    expect(evaluated(verdict(flat(10, 15)).last)).toMatchObject({ flagged: true, severity: 'low' });
    expect(evaluated(verdict(flat(10, 14.99)).last).flagged).toBe(false);
    expect(evaluated(verdict(flat(20, 29.99)).last).flagged).toBe(false); // +$9.99 but 49.95 %
    expect(evaluated(verdict(flat(0.1 + 0.2, 0.3 + 5)).last).flagged).toBe(true); // float noise never decides
  });

  it('Medium needs both $25 and 100 %; High both $100 and 200 %', () => {
    expect(evaluated(verdict(flat(25, 50)).last).severity).toBe('medium');
    expect(evaluated(verdict(flat(25, 49.99)).last).severity).toBe('low');
    expect(evaluated(verdict(flat(60, 100)).last).severity).toBe('low'); // +$40 but 67 %
    expect(evaluated(verdict(flat(50, 150)).last).severity).toBe('high');
    expect(evaluated(verdict(flat(50, 149.99)).last).severity).toBe('medium');
    expect(evaluated(verdict(flat(200, 500)).last).severity).toBe('medium'); // +$300 but 150 %
    expect(severityOf(100, null)).toBe('high');
    expect(severityOf(99.99, null)).toBe('medium');
  });

  it('a day clearing the High thresholds is still NOT flagged when a check fails (severity adds, never replaces)', () => {
    const weekly300 = datesEnding(SIM_END, 45).map((d) => (pyWeekday(d) === 5 ? 300 : 0));
    const e = evaluated(verdict(weekly300).last);
    expect(e.above).toBe(300);
    expect(e.pct).toBeNull();
    expect(e.flagged).toBe(false);
    expect(e.severity).toBeNull();
  });

  it('decreases are never flagged', () => {
    expect(evaluated(verdict(flat(500, 1)).last).flagged).toBe(false);
  });

  it('every threshold comes from the one config module', () => {
    expect(COST_ANOMALY_THRESHOLDS).toMatchObject({
      baselineDays: 14, minHistoryDays: 14, flag: { minAbove: 5, minPct: 0.5 }, medium: { minAbove: 25, minPct: 1 },
      high: { minAbove: 100, minPct: 2 }, noiseSpreads: 3, reevaluateFinishedDays: 30,
    });
    expect(Object.isFrozen(COST_ANOMALY_THRESHOLDS)).toBe(true);
  });
});

describe('each check, isolated (a fixture only that check blocks)', () => {
  // Weekdays $4, Saturdays $1, T a Saturday: the same-weekday median is $1.
  const lowWeekend = (weekday: number, saturday: number, t: number): Values => {
    const s: Values = datesEnding(SIM_END, 45).map((d) => (pyWeekday(d) === 5 ? saturday : weekday));
    s[44] = t;
    return s;
  };
  const failing = (values: Values) =>
    Object.entries(evaluated(verdict(values).last).checks).filter(([, c]) => !c.passed).map(([k]) => k);

  it('the $ floor alone: +$4.90 (122 %) over a $4 usual, well above its own weekday', () => {
    expect(failing(lowWeekend(4, 1, 8.9))).toEqual(['dollarFloor']);
  });

  it('the % floor alone: +$7 (35 %) over a $20 usual, well above its own weekday', () => {
    expect(failing(lowWeekend(20, 5, 27))).toEqual(['percentFloor']);
  });

  it('the noise check alone (F12) and the same-weekday check alone (F10)', () => {
    expect(failing(SIM_FIXTURES.F12_noisy.values())).toEqual(['noise']);
    expect(failing(SIM_FIXTURES.F10_weekly_job.values())).toEqual(['sameWeekday']);
  });

  it('the 1st of a month with no earlier 1st in the series: the check is not applied', () => {
    const s: Values = Array(20).fill(0.5);
    s[19] = 40;
    const e = evaluated(verdict(s, MONTHLY_END).last);
    expect(e.checks.monthStart).toMatchObject({ applied: false, passed: true });
    expect(e.flagged).toBe(true);
  });
});

describe('an ICP-sized account (~$1,000/day across 15 services) is not noisy', () => {
  it('no day of the 30 re-evaluated finished days is flagged, and every service is evaluated', () => {
    for (const seed of [20261201, 7, 99, 424242]) {
      const { points, services } = icpAccount('2026-12-01', seed);
      const account = evaluateAccount(accountSeriesFrom(points));
      const flagged = account.results.flatMap((r) => r.evaluations.filter((e) => e.kind === 'evaluated' && e.flagged).map((e) => `${r.service} ${e.day}`));
      expect({ seed, flagged }).toEqual({ seed, flagged: [] });
      expect(account.servicesSeen).toBe(services.length);
      expect(account.servicesEvaluated).toBe(services.length);
      expect(account.finishedThrough).toBe(addDays('2026-12-01', -4));
      const daily = points.filter((p) => p.reportState === 'final').map((p) => p.netTotal as number);
      expect(median(daily)).toBeGreaterThan(900);
      expect(median(daily)).toBeLessThan(1100);
    }
  });

  it('a real spike in that account is still found (and only it)', () => {
    const { points } = icpAccount('2026-12-01');
    const day = addDays('2026-12-01', -6);
    const p = points.find((x) => x.date === day)!;
    p.byService = p.byService!.map((s) => (s.service === 'Amazon DynamoDB' ? { ...s, amount: s.amount + 90 } : s));
    const account = evaluateAccount(accountSeriesFrom(points));
    const flagged = account.results.flatMap((r) => r.evaluations.filter((e) => e.kind === 'evaluated' && e.flagged).map((e) => [r.service, e.day, (e as any).severity]));
    expect(flagged).toEqual([['Amazon DynamoDB', day, 'medium']]);
  });
});

describe('the account evaluation', () => {
  it('re-evaluates exactly the latest 30 finished days of every charged service', () => {
    const account = evaluateAccount(accountSeriesFrom(trendPoints(SIM_END, { [S]: steady() })));
    expect(account.results[0].evaluations.map((e) => e.day)).toEqual(datesEnding(SIM_END, 30));
    expect(account.evaluatedFrom).toBe(addDays(SIM_END, -29));
  });

  it('service identity is the raw Cost Explorer SERVICE string', () => {
    const account = evaluateAccount(accountSeriesFrom(trendPoints(SIM_END, { 'Amazon Elastic Compute Cloud - Compute': steady(), 'EC2 - Other': steady() })));
    expect(account.results.map((r) => r.service)).toEqual(['Amazon Elastic Compute Cloud - Compute', 'EC2 - Other']);
  });

  it('the chart series is the 30 finished days ending on the day, with the rule\'s baseline per day', () => {
    const series = accountSeriesFrom(trendPoints(SIM_END, { [S]: SIM_FIXTURES.F3a_one_spike.values() }));
    const chart = chartSeries(series, S, SIM_END);
    expect(chart).toHaveLength(30);
    expect(chart[29]).toEqual({ date: SIM_END, spend: 35, baseline: evaluated(evaluateDay(series.services.get(S)!, SIM_END)).baseline });
    expect(chart[0].date).toBe(addDays(SIM_END, -29));
  });
});
