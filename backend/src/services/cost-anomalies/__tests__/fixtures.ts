/**
 * Synthetic Cost Explorer trend fixtures for the spend-anomaly tests. Ports
 * of anomalies/stage-a-files/sim.py (same formulas, same dates) plus the
 * PR-1 additions. Placeholder service names only; no account data.
 */
import type { CostTrendPoint } from '../../aws-cost.service';
import { costReportStates, CostReportState, isProvisional } from '../../cost-trend-report-state';
import { addDays } from '../rule';

/** sim.py wobble(i, amp): deterministic noise in [-amp, +amp]. */
export const wobble = (i: number, amp: number) => amp * ((((((i * 7919) % 101) + 101) % 101) / 50.0) - 1.0); // Python's % is never negative
/** sim.py round(x, 4). */
export const r4 = (x: number) => Math.round(x * 1e4) / 1e4;

/** One value per day (null = no group that day), oldest first, the last on `end`. */
export type Values = Array<number | null>;

export function datesEnding(end: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) => addDays(end, -(n - 1 - i)));
}

/** UTC weekday, Python style: Monday 0 .. Sunday 6. */
export const pyWeekday = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;

/**
 * Trend points for several services, every day 'final' unless listed in
 * `states`. `services` maps a raw SERVICE name to its values (aligned to the
 * same dates).
 */
export function trendPoints(end: string, services: Record<string, Values>, states: Record<string, CostReportState> = {}): CostTrendPoint[] {
  const n = Math.max(...Object.values(services).map((v) => v.length));
  return datesEnding(end, n).map((date, i) => {
    const byService = Object.entries(services)
      .filter(([, values]) => values[i] !== null && values[i] !== undefined)
      .map(([service, values]) => ({ service, amount: values[i] as number }));
    const net = byService.reduce((s, x) => s + x.amount, 0);
    return {
      date,
      compute: 0, storage: 0, database: 0, network: 0, other: Math.max(0, net), total: Math.max(0, net),
      byService,
      netTotal: net,
      lineItems: byService.length,
      reportState: states[date] ?? 'final',
      estimated: null,
    };
  });
}

/**
 * The same points, each stamped with the report state the REAL costReportStates()
 * gives at `now`, exactly as aws-cost.service.ts queryCostTrend() stamps a fetched
 * series (lastDay = the point's date, lineItems = its SERVICE groups, Estimated
 * recorded only). Never hand-written states: the AWS-lag tests (review S-1) run on
 * what the service would really hand the detector.
 */
export function withRealStates(points: CostTrendPoint[], now: Date): CostTrendPoint[] {
  const states = costReportStates(points.map((p) => ({ lastDay: p.date.slice(0, 10), lineItems: p.lineItems ?? 0, estimated: p.estimated ?? null })), now);
  return points.map((p, i) => ({ ...p, reportState: states[i], provisional: isProvisional(states[i]) }));
}

/**
 * The 91 daily points of a 90-day read made at `now` (today-90 .. today), each day's
 * SERVICE groups from `day(date, daysBeforeToday)`, with the real report states.
 */
export function ninetyDayReadAt(now: Date, day: (date: string, back: number) => Record<string, number>): CostTrendPoint[] {
  const today = now.toISOString().slice(0, 10);
  const dates = datesEnding(today, 91);
  const names = [...new Set(dates.flatMap((d, i) => Object.keys(day(d, 90 - i))))].sort();
  const services: Record<string, Values> = Object.fromEntries(names.map((n) => [n, dates.map((d, i) => day(d, 90 - i)[n] ?? null)]));
  return withRealStates(trendPoints(today, services), now);
}

// ---------------------------------------------------------------- sim.py fixtures (T = 2026-11-28, a Saturday)
export const SIM_END = '2026-11-28';
const N = 45;
const series = (n: number, f: (i: number) => number) => Array.from({ length: n }, (_, i) => r4(f(i)));

export const steady = (): Values => series(N, (i) => 10 + wobble(i, 0.5));
export const weekly = (): Values => datesEnding(SIM_END, N).map((d, i) => r4((pyWeekday(d) < 5 ? 20 : 5) + wobble(i, 0.5)));

export const SIM_FIXTURES: Record<string, { values: () => Values; end?: string }> = {
  F1_steady: { values: steady },
  F2a_weekly_monday: { values: () => weekly().slice(0, -5), end: '2026-11-23' },
  F2b_weekly_weekend_spike: { values: () => { const s = weekly(); s[s.length - 1] = 15; return s; } },
  F3a_one_spike: { values: () => { const s = steady(); s[s.length - 1] = 35; return s; } },
  F3b_big_spike: { values: () => { const s = steady(); s[s.length - 1] = 140; return s; } },
  F4_spike_in_window: { values: () => { const s = steady(); s[s.length - 6] = 60; s[s.length - 1] = 25; return s; } },
  F5a_contamination: { values: () => { const s = steady(); s[s.length - 6] = 100; s[s.length - 1] = 22; return s; } },
  F5b_contamination_two: { values: () => { const s = steady(); s[s.length - 9] = 100; s[s.length - 5] = 100; s[s.length - 1] = 22; return s; } },
  F6_new_service: { values: () => [...Array(N - 5).fill(null), 50, 52, 49, 51, 90] },
  F7a_tiny: { values: () => { const s = series(N, (i) => 0.1 + wobble(i, 0.03)); s[s.length - 1] = 0.3; return s; } },
  F7b_tiny_005_020: { values: () => { const s: Values = Array(N).fill(0.05); s[N - 1] = 0.2; return s; } },
  F8a_credit_day_in_window: { values: () => { const s = steady(); s[s.length - 4] = -40; s[s.length - 1] = 10.6; return s; } },
  F8b_credit_day_is_T: { values: () => { const s = steady(); s[s.length - 1] = -40; return s; } },
  F8c_credits_run_out: { values: () => [...Array(5).fill(null), 0.01, ...Array.from({ length: N - 6 }, (_, k) => (k === N - 7 ? 10 : 0))] },
  F9_no_charge_days: { values: () => { const s = steady(); for (const k of [3, 7, 8, 12]) s[N - k] = 0; s[N - 1] = 10.4; return s; } },
  F10_weekly_job: { values: () => datesEnding(SIM_END, N).map((d) => (pyWeekday(d) === 5 ? 30 : 0)) },
  F11_step_change: { values: () => { const s = steady(); for (let k = -7; k < 0; k++) s[N + k] = 20 + wobble(k, 0.5); return s; } },
  F12_noisy: { values: () => series(N, (i) => 40 + wobble(i, 24)) },
  F13_large_small_pct: { values: () => { const s = series(N, (i) => 2000 + wobble(i, 40)); s[N - 1] = 2300; return s; } },
};

/** monthly.py: 95 days ending 2026-12-01, $30 on each 1st, $0.50 otherwise. */
export const MONTHLY_END = '2026-12-01';
export const monthlyFee = (onT = 30): Values => {
  const d = datesEnding(MONTHLY_END, 95);
  const s: Values = d.map((x) => (x.endsWith('-01') ? 30 : 0.5));
  s[s.length - 1] = onT;
  return s;
};

/** A small deterministic PRNG (mulberry32) for the ICP-sized account. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * An ICP-sized account: about $1,000/day across 15 services over the 90-day
 * window (87 finished days + today-3 .. today updating/not reported), with
 * day-to-day noise, weekday/weekend patterns, a noisy service, small
 * services, monthly fees and tax on the 1st, and a Savings Plan fee.
 */
export function icpAccount(end: string, seed = 20261201): { points: CostTrendPoint[]; services: string[] } {
  const rand = prng(seed);
  const dates = datesEnding(end, 91);
  const u = (amp: number) => 1 + amp * (2 * rand() - 1);
  const wk = (d: string) => pyWeekday(d) < 5;
  const first = (d: string) => d.endsWith('-01');
  const specs: Array<[string, (d: string) => number]> = [
    ['Amazon Elastic Compute Cloud - Compute', () => 360 * u(0.08)],
    ['Amazon Relational Database Service', () => 210 * u(0.05)],
    ['Amazon Simple Storage Service', () => 70 * u(0.1)],
    ['EC2 - Other', () => 60 * u(0.12)],
    ['Amazon Elastic Container Service', (d) => (wk(d) ? 75 : 45) * u(0.1)],
    ['AWS Lambda', (d) => (wk(d) ? 40 : 18) * u(0.2)],
    ['Amazon CloudFront', () => 35 * u(0.35)],
    ['Amazon DynamoDB', () => 30 * u(0.15)],
    ['Amazon ElastiCache', () => 28 * u(0.02)],
    ['Elastic Load Balancing', () => 22 * u(0.06)],
    ['AmazonCloudWatch', () => 18 * u(0.25)],
    ['Amazon Virtual Private Cloud', () => 12 * u(0.1)],
    ['AWS Key Management Service', () => 1.2 * u(0.3)],
    ['AWS Support (Business)', (d) => (first(d) ? 290 : 0)],
    ['Tax', (d) => (first(d) ? 210 * u(0.05) : 0)],
  ];
  const services: Record<string, Values> = {};
  for (const [name, f] of specs) services[name] = dates.map((d) => r4(f(d)));
  const states: Record<string, CostReportState> = {
    [dates[87]]: 'updating', [dates[88]]: 'not_reported', [dates[89]]: 'not_reported', [dates[90]]: 'not_reported',
  };
  return { points: trendPoints(end, services, states), services: specs.map(([n]) => n) };
}
