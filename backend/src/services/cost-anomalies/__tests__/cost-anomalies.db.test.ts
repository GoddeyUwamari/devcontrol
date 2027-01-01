/**
 * Spend anomalies against the real database, AS THE devcontrol ROLE (row
 * level security forced on all four tables applies exactly as in
 * production): detection writes, idempotency (repeat, retry after a failure,
 * concurrent runs), revisions that withdraw and re-qualify a day, statuses
 * that survive, tenant isolation on every table, the daily fallback's Cost
 * Explorer request counts and credit evidence, and the piggyback. No AWS call
 * is made: Cost Explorer reads are injected fakes. Placeholder account ids.
 */
import { Pool, PoolClient } from 'pg';
import { installTenantTagReset } from '../../../config/database';
import * as repo from '../../../repositories/cost-anomalies.repository';
import { listCostAnomalyDailyOrganizations, runCostAnomalyDaily } from '../../../jobs/cost-anomaly-daily.job';
import type { AwsAccountRow } from '../../../repositories/aws-accounts.repository';
import type { CostTrendPoint } from '../../aws-cost.service';
import { DetectionResult, runDetection } from '../detector';
import { createCostAnomalyPiggyback } from '../piggyback';
import { addDays } from '../rule';
import { ensureSharedFixtureTable } from '../../../routes/__tests__/shared-fixture-tables';
import { datesEnding, ninetyDayReadAt, steady, trendPoints, Values } from './fixtures';

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const admin = new Pool({ ...dbConfig(), max: 3 });
const app = installTenantTagReset(new Pool({ ...dbConfig(), max: 8, options: '-c role=devcontrol' }));
/** Each workspace's connected AWS account: the database refuses a row of any other (202701061300). Made up, starting 0. */
const accounts = new Map<string, string>();
const accountOf = (organizationId: string): string => accounts.get(organizationId)!;
const connected = (organizationId: string) => ({ account_id: accountOf(organizationId) }) as AwsAccountRow;
const END = '2026-11-27'; // the last finished day; four later days are still updating / not reported
const NOW = new Date('2026-12-01T20:00:00Z');
const orgIds: string[] = [];
const userIds: string[] = [];
const suffix = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const logs: string[] = [];
/**
 * Every detection in this file runs on the fixtures' clock: UTC day 2026-12-01, the day
 * the daily job's fakes (now: () => NOW) also run on. One shared clock, so "already ran
 * today" never depends on the date the suite runs (review B-2). It ticks 1 ms per read
 * so run rows keep a strict order (latestRuns, ORDER BY finished_at) and never leaves
 * NOW's UTC day.
 */
let tick = 0;
const fixtureClock = () => new Date(NOW.getTime() + (tick += 1));
const deps = { source: app, now: fixtureClock, log: (l: string) => logs.push(l) };

async function grant(sql: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await admin.query(sql);
      return;
    } catch (error: any) {
      if (attempt >= 5 || error?.code !== 'XX000') throw error;
    }
  }
}

async function org(tier = 'pro'): Promise<string> {
  const s = suffix();
  const { rows } = await admin.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, $2, 'active') RETURNING id::text AS id`,
    [`ca-db-${s}`, tier]
  );
  const organizationId: string = rows[0].id;
  orgIds.push(organizationId);
  accounts.set(organizationId, (BigInt(`0x${organizationId.replace(/-/g, '')}`) % BigInt(100_000_000_000)).toString().padStart(12, '0'));
  await admin.query(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, 'arn:aws:iam::' || $2::text || ':role/DevControlRole', $2, 'active', NOW())`,
    [organizationId, accountOf(organizationId)]);
  return organizationId;
}

async function user(): Promise<string> {
  const { rows } = await admin.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'CA Test') RETURNING id::text AS id`, [`ca-db-${suffix()}@example.com`]);
  userIds.push(rows[0].id);
  return rows[0].id;
}

/** A 90-day-like trend ending on END (finished) plus four later days not finished. */
function trend(services: Record<string, Values>): CostTrendPoint[] {
  const later = [1, 2, 3, 4].map((k) => addDays(END, k));
  const padded = Object.fromEntries(Object.entries(services).map(([k, v]) => [k, [...v, 999, 999, 999, 999]]));
  return trendPoints(later[3], padded, { [later[0]]: 'updating', [later[1]]: 'not_reported', [later[2]]: 'not_reported', [later[3]]: 'not_reported' });
}

/** 60 finished days of $10 with spikes on the given days-before-END (0 = END). */
function spiky(spikes: Record<number, number>): Values {
  const s: Values = Array.from({ length: 60 }, (_, i) => 10 + ((i * 7) % 5) / 10);
  for (const [back, amount] of Object.entries(spikes)) s[59 - Number(back)] = amount;
  return s;
}

const detect = (organizationId: string, series: CostTrendPoint[], trigger: 'piggyback' | 'daily' = 'piggyback') =>
  runDetection(deps, { organizationId, account: connected(organizationId), series, fetchedAt: NOW.toISOString(), trigger });

async function days(organizationId: string) {
  const { rows } = await admin.query(
    `SELECT id::text AS id, service, to_char(usage_day, 'YYYY-MM-DD') AS day, status, status_before_withdrawal AS before, severity, spend::float8 AS spend,
            withdrawn_at IS NOT NULL AS withdrawn, withdrawn_spend::float8 AS withdrawn_spend, first_detected_at, revised_at, last_evaluated_at, aws_account_id AS account
       FROM cost_anomaly_days WHERE organization_id = $1 ORDER BY aws_account_id, service, usage_day`,
    [organizationId]
  );
  return rows;
}

async function history(organizationId: string) {
  const { rows } = await admin.query(
    `SELECT d.service, to_char(d.usage_day, 'YYYY-MM-DD') AS day, h.actor_type, h.actor_user_id::text AS actor_user_id, h.from_status, h.to_status, h.reason
       FROM cost_anomaly_status_history h JOIN cost_anomaly_days d ON d.id = h.anomaly_day_id
      WHERE h.organization_id = $1 ORDER BY h.seq`,
    [organizationId]
  );
  return rows;
}

async function runs(organizationId: string) {
  const { rows } = await admin.query(
    `SELECT kind, run_trigger, outcome, error_code, flagged_days, inserted_days, withdrawn_days, requalified_days, to_char(finished_through, 'YYYY-MM-DD') AS finished_through
       FROM cost_anomaly_runs WHERE organization_id = $1 ORDER BY finished_at, id`,
    [organizationId]
  );
  return rows;
}

async function asUser(organizationId: string, fn: (c: PoolClient) => Promise<unknown>) {
  const c = await app.connect();
  try {
    await c.query("SELECT set_config('app.current_organization_id', $1, false)", [organizationId]);
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  await ensureSharedFixtureTable(admin, 'aws_accounts');
  // Production's devcontrol reads organizations (plan gates, demo check); the CI-built database grants only what admin migrations grant.
  // UPDATE as in production (the app updates this table): the write guard's FOR KEY SHARE needs it.
  await grant('GRANT SELECT, UPDATE ON organizations TO devcontrol');
});

afterAll(async () => {
  await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  await app.end();
  await admin.end();
});

describe('detection writes one record per (organization, account, service, day)', () => {
  it('flags, stores the evidence, records history and the run', async () => {
    const a = await org();
    const result = await detect(a, trend({ Spiky: spiky({ 0: 45, 3: 160 }), Flat: spiky({}) }));
    expect(result).toMatchObject({ outcome: 'ok', flagged: 2, inserted: 2, withdrawn: 0, requalified: 0 });
    const stored = await days(a);
    expect(stored.map((d) => [d.service, d.day, d.status, d.severity])).toEqual([
      ['Spiky', addDays(END, -3), 'open', 'high'],
      ['Spiky', END, 'open', 'medium'],
    ]);
    const full = (await admin.query(
      `SELECT spend::float8 AS spend, baseline_median::float8 AS baseline, to_json(baseline_dates) AS dates, rule_version, thresholds, checks, evidence, first_detected_at, last_evaluated_at
         FROM cost_anomaly_days WHERE organization_id = $1 AND usage_day = $2`, [a, END])).rows[0];
    expect(full.spend).toBe(45);
    expect(full.dates).toEqual(datesEnding(addDays(END, -1), 14));
    expect(full.rule_version).toBe('spend-median14-v1');
    expect(full.thresholds).toMatchObject({ flag: { minAbove: 5, minPct: 0.5 } });
    expect(Object.keys(full.checks).sort()).toEqual(['dollarFloor', 'monthStart', 'noise', 'percentFloor', 'sameWeekday']);
    expect(full.evidence.chart).toHaveLength(30);
    expect(full.evidence.first).toMatchObject({ spend: 45, severity: 'medium' });
    expect(full.first_detected_at).toBeInstanceOf(Date);
    expect(await history(a)).toEqual([
      expect.objectContaining({ actor_type: 'system', actor_user_id: null, from_status: null, to_status: 'open', reason: 'detected' }),
      expect.objectContaining({ actor_type: 'system', from_status: null, to_status: 'open', reason: 'detected' }),
    ]);
    expect(await runs(a)).toEqual([
      { kind: 'detection', run_trigger: 'piggyback', outcome: 'ok', error_code: null, flagged_days: 2, inserted_days: 2, withdrawn_days: 0, requalified_days: 0, finished_through: END },
    ]);
  });

  it('a new service with too little history is recorded per service with its count and expected start; never "no anomalies"', async () => {
    const a = await org();
    const young: Values = Array.from({ length: 60 }, (_, i) => (i < 54 ? null : 30));
    await detect(a, trend({ Old: spiky({}), Young: young }));
    const run = (await admin.query(`SELECT services_too_new, services_seen, services_evaluated FROM cost_anomaly_runs WHERE organization_id = $1`, [a])).rows[0];
    expect(run).toEqual({
      services_too_new: [{ service: 'Young', historyDays: 6, firstEvaluableDay: addDays(addDays(END, -5), 14) }],
      services_seen: 2,
      services_evaluated: 1,
    });
  });

  it('an account id that is not 12 digits is skipped and nothing is written', async () => {
    const a = await org();
    expect(await runDetection(deps, { organizationId: a, account: { account_id: null }, series: trend({ X: spiky({ 0: 45 }) }), fetchedAt: NOW.toISOString(), trigger: 'daily' }))
      .toEqual({ outcome: 'skipped', reason: 'account_id_unknown' });
    expect(await days(a)).toEqual([]);
    expect(await runs(a)).toEqual([]);
  });
});

describe('idempotency: repeated runs, retries and concurrent runs', () => {
  it('a repeated run with the same data changes no status, adds no row or history, and marks nothing revised', async () => {
    const a = await org();
    const series = trend({ S: spiky({ 0: 45, 5: 70 }) });
    await detect(a, series);
    const before = await days(a);
    const historyBefore = await history(a);
    for (let i = 0; i < 3; i += 1) expect(await detect(a, series)).toMatchObject({ outcome: 'ok', flagged: 2, inserted: 0, revised: 0 });
    const after = await days(a);
    expect(after.map(({ last_evaluated_at: _l, ...d }) => d)).toEqual(before.map(({ last_evaluated_at: _l, ...d }) => d));
    expect(after.every((d) => d.revised_at === null)).toBe(true);
    expect(await history(a)).toEqual(historyBefore);
    expect((await runs(a)).length).toBe(4);
  });

  it('a person\'s status survives every re-run', async () => {
    const a = await org();
    const u = await user();
    const series = trend({ S: spiky({ 0: 45, 5: 70 }) });
    await detect(a, series);
    const [older, latest] = await days(a);
    await asUser(a, (c) => repo.changeStatusByUser(c, a, older.id, u, 'acknowledged', ['open'], 'looking'));
    await asUser(a, (c) => repo.changeStatusByUser(c, a, latest.id, u, 'not_anomaly', ['open', 'acknowledged', 'resolved'], null));
    await detect(a, series);
    await detect(a, series, 'daily');
    expect((await days(a)).map((d) => d.status)).toEqual(['acknowledged', 'not_anomaly']);
    expect((await history(a)).filter((h) => h.actor_type === 'user')).toEqual([
      expect.objectContaining({ actor_user_id: u, from_status: 'open', to_status: 'acknowledged', reason: 'acknowledged' }),
      expect.objectContaining({ actor_user_id: u, from_status: 'open', to_status: 'not_anomaly', reason: 'not_anomaly' }),
    ]);
  });

  it('a run that fails part-way writes nothing but a failed run; the retry gives exactly one clean result', async () => {
    const a = await org();
    const series = trend({ S: spiky({ 0: 45, 5: 70 }) });
    let armed = true;
    const failing = {
      connect: async () => {
        const c = await app.connect();
        const query = c.query.bind(c);
        (c as any).query = (text: any, values?: any) => {
          if (armed && typeof text === 'string' && text.includes('INSERT INTO cost_anomaly_runs') && Array.isArray(values) && values[7] === 'ok') {
            return Promise.reject(Object.assign(new Error('injected'), { code: '57014' }));
          }
          return query(text, values);
        };
        return c;
      },
    };
    const failed = await runDetection({ ...deps, source: failing as never }, { organizationId: a, account: connected(a), series, fetchedAt: NOW.toISOString(), trigger: 'daily' });
    expect(failed).toEqual({ outcome: 'failed', errorCode: 'detection_failed' });
    expect(await days(a)).toEqual([]);
    expect(await history(a)).toEqual([]);
    expect((await runs(a)).map((r) => [r.outcome, r.error_code])).toEqual([['failed', 'detection_failed']]);
    armed = false;
    expect(await detect(a, series)).toMatchObject({ outcome: 'ok', inserted: 2 });
    expect(await detect(a, series)).toMatchObject({ outcome: 'ok', inserted: 0 });
    expect((await days(a)).length).toBe(2);
    expect((await history(a)).length).toBe(2);
  });

  it('concurrent runs never duplicate a record or a history entry', async () => {
    const a = await org();
    const series = trend({ S: spiky({ 0: 45, 5: 70, 9: 33 }), T: spiky({ 2: 400 }) });
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => detect(a, series, i % 2 ? 'daily' : 'piggyback')));
    expect(results.every((r) => r.outcome === 'ok')).toBe(true);
    expect(results.reduce((n, r) => n + (r as Extract<DetectionResult, { outcome: 'ok' }>).inserted, 0)).toBe(4);
    const stored = await days(a);
    expect(stored.length).toBe(4);
    expect(new Set(stored.map((d) => `${d.service}${d.day}`)).size).toBe(4);
    expect((await history(a)).length).toBe(4);
  });

  it('the database refuses a second row for the same identity even outside the detector', async () => {
    const a = await org();
    await detect(a, trend({ S: spiky({ 0: 45 }) }));
    await expect(admin.query(
      `INSERT INTO cost_anomaly_days (organization_id, aws_account_id, service, usage_day, severity, spend, baseline_median, above_amount, baseline_dates, rule_version, thresholds, checks, evidence)
       SELECT organization_id, aws_account_id, service, usage_day, severity, spend, baseline_median, above_amount, baseline_dates, rule_version, thresholds, checks, evidence
         FROM cost_anomaly_days WHERE organization_id = $1`, [a])).rejects.toMatchObject({ code: '23505' });
  });
});

describe('revisions: withdraw, re-qualify, never delete', () => {
  it('a day that no longer qualifies is withdrawn with the revised spend; it re-qualifies with its status and history', async () => {
    const a = await org();
    const u = await user();
    await detect(a, trend({ S: spiky({ 2: 45 }) }));
    const [day] = await days(a);
    await asUser(a, (c) => repo.changeStatusByUser(c, a, day.id, u, 'acknowledged', ['open'], null));

    // AWS revises that day down (a late credit): it no longer qualifies.
    expect(await detect(a, trend({ S: spiky({ 2: 11 }) }))).toMatchObject({ withdrawn: 1 });
    const [withdrawn] = await days(a);
    expect(withdrawn).toMatchObject({ id: day.id, status: 'withdrawn', before: 'acknowledged', withdrawn: true, withdrawn_spend: 11, spend: 45 });
    // Still withdrawn on the next run; the revised spend follows AWS.
    await detect(a, trend({ S: spiky({ 2: 12 }) }));
    expect((await days(a))[0]).toMatchObject({ status: 'withdrawn', withdrawn_spend: 12 });

    // Revised back up: the same row qualifies again, with the person's status.
    expect(await detect(a, trend({ S: spiky({ 2: 50 }) }))).toMatchObject({ requalified: 1, inserted: 0 });
    const [back] = await days(a);
    expect(back).toMatchObject({ id: day.id, status: 'acknowledged', before: null, withdrawn: false, withdrawn_spend: null, spend: 50 });
    expect(back.first_detected_at).toEqual(day.first_detected_at);
    expect(back.revised_at).not.toBeNull();
    expect((await history(a)).map((h) => [h.actor_type, h.from_status, h.to_status, h.reason])).toEqual([
      ['system', null, 'open', 'detected'],
      ['user', 'open', 'acknowledged', 'acknowledged'],
      ['system', 'acknowledged', 'withdrawn', 'no_longer_qualifies'],
      ['system', 'withdrawn', 'acknowledged', 'requalified'],
    ]);
  });

  it('an open day withdrawn and re-qualified comes back open', async () => {
    const a = await org();
    await detect(a, trend({ S: spiky({ 1: 60 }) }));
    await detect(a, trend({ S: spiky({}) }));
    expect((await days(a))[0]).toMatchObject({ status: 'withdrawn', before: 'open' });
    await detect(a, trend({ S: spiky({ 1: 60 }) }));
    expect((await days(a))[0]).toMatchObject({ status: 'open', before: null });
  });

  it('a still-flagged day whose figures AWS revised keeps its status and is marked revised', async () => {
    const a = await org();
    await detect(a, trend({ S: spiky({ 1: 60 }) }));
    await detect(a, trend({ S: spiky({ 1: 140 }) }));
    const [d] = await days(a);
    expect(d).toMatchObject({ status: 'open', spend: 140, severity: 'high' });
    expect(d.revised_at).not.toBeNull();
  });

  it('a day whose window is now missing data, and days older than the 30-day window, are left exactly as they are', async () => {
    const a = await org();
    await detect(a, trend({ S: spiky({ 1: 60, 40: 70 }) }));
    // The 40-days-back spike is outside the 30 re-evaluated days: never written.
    expect((await days(a)).map((d) => d.day)).toEqual([addDays(END, -1)]);
    const before = await days(a);
    // A later series where a day inside that window is missing (not finished): the day cannot be evaluated.
    const gappy = trend({ S: spiky({ 1: 11 }) }).filter((p) => p.date !== addDays(END, -5));
    await detect(a, gappy);
    expect((await days(a)).map(({ last_evaluated_at: _l, ...d }) => d)).toEqual(before.map(({ last_evaluated_at: _l, ...d }) => d));
  });
});

describe('tenant isolation', () => {
  it('a run for one organization never touches another organization\'s identical identity', async () => {
    const a = await org();
    const b = await org();
    const u = await user();
    await detect(b, trend({ S: spiky({ 0: 45 }) }));
    const [bDay] = await days(b);
    await asUser(b, (c) => repo.changeStatusByUser(c, b, bDay.id, u, 'resolved', ['open', 'acknowledged'], null));
    // As after an account moved from B to A: the same account, service and day in both.
    await admin.query('UPDATE cost_anomaly_days SET aws_account_id = $2 WHERE organization_id = $1', [b, accountOf(a)]);
    await detect(a, trend({ S: spiky({ 0: 45 }) }));
    await detect(a, trend({ S: spiky({}) })); // withdraws A's day
    expect((await days(a))[0]).toMatchObject({ status: 'withdrawn' });
    expect((await days(b))[0]).toMatchObject({ id: bDay.id, status: 'resolved', withdrawn: false });
    expect((await history(b)).length).toBe(2);
  });

  it('a person in one organization cannot change another organization\'s finding (not found, nothing changes)', async () => {
    const a = await org();
    const b = await org();
    const u = await user();
    await detect(b, trend({ S: spiky({ 0: 45 }) }));
    const [bDay] = await days(b);
    for (const [to, from] of [['acknowledged', ['open']], ['resolved', ['open', 'acknowledged']], ['not_anomaly', ['open', 'acknowledged', 'resolved']]] as const) {
      expect(await asUser(a, (c) => repo.changeStatusByUser(c, a, bDay.id, u, to, [...from], null))).toEqual({ notFound: true });
      // Even naming B explicitly on a connection tagged for A finds nothing: row level security.
      expect(await asUser(a, (c) => repo.changeStatusByUser(c, b, bDay.id, u, to, [...from], null))).toEqual({ notFound: true });
    }
    expect((await days(b))[0].status).toBe('open');
  });

  const TABLES = ['cost_anomaly_runs', 'cost_anomaly_days', 'cost_anomaly_status_history', 'cost_anomaly_credit_evidence'];
  const PRIVILEGES: Record<string, string[]> = {
    cost_anomaly_runs: ['INSERT', 'SELECT'],
    cost_anomaly_days: ['INSERT', 'SELECT', 'UPDATE'],
    cost_anomaly_status_history: ['INSERT', 'SELECT'],
    cost_anomaly_credit_evidence: ['INSERT', 'SELECT', 'UPDATE'],
  };

  describe('row level security, forced, as the non-owner devcontrol role', () => {
    let a: string;
    let b: string;
    beforeAll(async () => {
      a = await org();
      b = await org();
      for (const o of [a, b]) {
        await detect(o, trend({ S: spiky({ 0: 45 }) }));
        await runCostAnomalyDaily({
          source: app, enabled: () => true, now: () => NOW, log: () => undefined,
          listOrganizations: async () => [o],
          listAccounts: async () => [connected(o)],
          inAccount: async (_source, _org, _connection, fn) => fn(connected(o)),
          fetchTrend: async () => ({ series: trend({ S: spiky({ 0: 45 }) }), account: connected(o), fetchedAt: NOW.toISOString() }),
          fetchCredits: async () => [{ month: '2026-10-01', recordType: 'Credit', service: 'S', amount: -50 }],
        });
      }
    });

    const tagged = async <T>(org: string | null, fn: (c: PoolClient) => Promise<T>) => {
      const c = await app.connect();
      try {
        if (org) await c.query("SELECT set_config('app.current_organization_id', $1, false)", [org]);
        return await fn(c);
      } finally {
        c.release();
      }
    };
    const fails = async (c: PoolClient, sql: string, params: unknown[] = []) => {
      await c.query('BEGIN');
      try {
        await c.query(sql, params);
        return 'allowed';
      } catch (e: any) {
        return e.code;
      } finally {
        await c.query('ROLLBACK');
      }
    };

    it.each(TABLES)('%s: postgres-owned, forced, exactly the privileges the application uses, connected as devcontrol (no superuser, no BYPASSRLS)', async (t) => {
      const who = await tagged(null, async (c) => (await c.query(`SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`)).rows[0]);
      expect(who).toEqual({ u: 'devcontrol', rolsuper: false, rolbypassrls: false });
      const { rows } = await admin.query(
        `SELECT pg_get_userbyid(relowner) AS owner, relrowsecurity AS rls, relforcerowsecurity AS force,
                ARRAY(SELECT p FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
                       WHERE has_table_privilege('devcontrol', c.oid, p) ORDER BY p) AS privileges
           FROM pg_class c WHERE c.oid = ('public.' || $1)::regclass`, [t]);
      expect(rows[0]).toEqual({ owner: 'postgres', rls: true, force: true, privileges: PRIVILEGES[t] });
    });

    it.each(TABLES)('%s: tagged for A only A is visible; untagged sees nothing', async (t) => {
      const seen = await tagged(a, async (c) => (await c.query(`SELECT DISTINCT organization_id::text AS o FROM ${t} WHERE organization_id = ANY($1)`, [[a, b]])).rows);
      expect(seen).toEqual([{ o: a }]);
      expect(await tagged(null, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n)).toBe(0);
      expect(await tagged(a, async (c) => (await c.query(`SELECT count(*)::int AS n FROM ${t} WHERE organization_id = $1`, [b])).rows[0].n)).toBe(0);
    });

    it.each(TABLES)('%s: writes into or across to B fail or change nothing; DELETE, TRUNCATE and owner operations fail', async (t) => {
      await tagged(a, async (c) => {
        // Move A's rows to B: refused by the policy's WITH CHECK (or by the missing UPDATE privilege).
        expect(await fails(c, `UPDATE ${t} SET organization_id = $1 WHERE organization_id = $2`, [b, a])).toBe('42501');
        if (PRIVILEGES[t].includes('UPDATE')) {
          const touched = await tagged(a, async (c2) => {
            await c2.query('BEGIN');
            try {
              return (await c2.query(`UPDATE ${t} SET organization_id = organization_id WHERE organization_id = $1`, [b])).rowCount;
            } finally {
              await c2.query('ROLLBACK');
            }
          });
          expect(touched).toBe(0);
        }
        expect(await fails(c, `DELETE FROM ${t} WHERE organization_id = $1`, [a])).toBe('42501');
        expect(await fails(c, `TRUNCATE ${t}`)).toBe('42501');
        expect(await fails(c, `ALTER TABLE ${t} NO FORCE ROW LEVEL SECURITY`)).toBe('42501');
        expect(await fails(c, `ALTER TABLE ${t} DISABLE ROW LEVEL SECURITY`)).toBe('42501');
      });
    });

    it('inserting a row for B while tagged for A is refused on every table', async () => {
      const bDay = (await days(b))[0].id;
      const bRun = (await admin.query(`SELECT id::text AS id FROM cost_anomaly_runs WHERE organization_id = $1 LIMIT 1`, [b])).rows[0].id;
      await tagged(a, async (c) => {
        expect(await fails(c, `INSERT INTO cost_anomaly_runs (organization_id, aws_account_id, kind, run_trigger, utc_day, started_at, finished_at, outcome, rule_version)
                               VALUES ($1, $2, 'detection', 'daily', '2026-12-01', now(), now(), 'ok', 'v')`, [b, accountOf(b)])).toBe('42501');
        expect(await fails(c, `INSERT INTO cost_anomaly_days (organization_id, aws_account_id, service, usage_day, severity, spend, baseline_median, above_amount, baseline_dates, rule_version, thresholds, checks, evidence)
                               VALUES ($1, $2, 'X', '2026-11-01', 'low', 1, 1, 1, ARRAY(SELECT generate_series('2026-10-18'::date, '2026-10-31', '1 day')::date), 'v', '{}', '{}', '{}')`, [b, accountOf(b)])).toBe('42501');
        expect(await fails(c, `INSERT INTO cost_anomaly_status_history (organization_id, anomaly_day_id, actor_type, to_status, reason) VALUES ($1, $2, 'system', 'withdrawn', 'x')`, [b, bDay])).toBe('42501');
        expect(await fails(c, `INSERT INTO cost_anomaly_credit_evidence (organization_id, aws_account_id, service, credit_lines_recorded, months_from, months_to, read_run_id, checked_at)
                               VALUES ($1, $2, 'X', false, '2026-08-01', '2026-12-02', $3, now())`, [b, accountOf(b), bRun])).toBe('42501');
        // A's own history row naming B's finding: the composite foreign key refuses it.
        expect(await fails(c, `INSERT INTO cost_anomaly_status_history (organization_id, anomaly_day_id, actor_type, to_status, reason) VALUES ($1, $2, 'system', 'withdrawn', 'x')`, [a, bDay])).toBe('23503');
      });
    });

    it('a withdrawal attempted for B from a connection tagged for A changes nothing', async () => {
      const [bDay] = await days(b);
      await tagged(a, async (c) => {
        await c.query('BEGIN');
        try {
          expect(await repo.withdrawDay(c, b, bDay.id, 0)).toBe(false);
          expect(await repo.withdrawDay(c, a, bDay.id, 0)).toBe(false);
        } finally {
          await c.query('COMMIT');
        }
      });
      expect((await days(b))[0]).toMatchObject({ status: 'open', withdrawn: false });
    });
  });
});

describe('daily fallback: Cost Explorer requests per organization per day, credit evidence', () => {
  const fakes = (mine: string[]) => {
    const calls = { trend: [] as string[], credits: [] as string[] };
    const account = (o: string) => ({ ...connected(o), id: 'acct', role_arn: `arn:aws:iam::${accountOf(o)}:role/DevControlRole`, region: 'us-east-1' }) as AwsAccountRow;
    let creditFails = false;
    return {
      calls,
      failCredits: () => { creditFails = true; },
      deps: {
        source: app,
        enabled: () => true,
        now: () => NOW,
        log: (l: string) => logs.push(l),
        listOrganizations: async (src: any) => (await listCostAnomalyDailyOrganizations(src)).filter((id) => mine.includes(id)),
        listAccounts: async (_source: unknown, o: string) => [account(o)],
        // The check itself is tested with real connections (aws-account-selection.db.test.ts).
        inAccount: async <T>(_source: unknown, o: string, _connection: string, fn: (a: AwsAccountRow) => Promise<T>): Promise<T> => fn(account(o)),
        fetchTrend: async (o: string) => {
          calls.trend.push(o);
          return { series: trend({ A: spiky({ 0: 30 }), B: spiky({ 0: 25 }), C: spiky({}) }), account: account(o), fetchedAt: NOW.toISOString() };
        },
        fetchCredits: async (o: string) => {
          calls.credits.push(o);
          if (creditFails) throw new Error('AccessDenied');
          return [
            { month: '2026-08-01', recordType: 'Credit', service: 'A', amount: -300 },
            { month: '2026-09-01', recordType: 'Credit', service: 'A', amount: -300 },
            { month: '2026-10-01', recordType: 'Credit', service: 'B', amount: -120 },
            { month: '2026-11-01', recordType: 'Usage', service: 'A', amount: 280 },
            { month: '2026-11-01', recordType: 'Usage', service: 'C', amount: 300 },
          ];
        },
      },
    };
  };

  it('at most 1 trend read + 1 credit read per Pro organization per day; none for free plans or a second run', async () => {
    const pro = await org('pro');
    const ent = await org('enterprise');
    const free = await org('free');
    const starter = await org('starter');
    const f = fakes([pro, ent, free, starter]);
    const first = await runCostAnomalyDaily(f.deps);
    expect(first).toMatchObject({ ran: true, summary: { organizations: 2, detectionRuns: 2, creditReads: 2, errors: 0 } });
    expect(f.calls.trend.sort()).toEqual([pro, ent].sort());
    expect(f.calls.credits.sort()).toEqual([pro, ent].sort());
    const second = await runCostAnomalyDaily(f.deps);
    expect(second).toMatchObject({ ran: true, summary: { detectionRuns: 0, detectionSkipped: 2, creditReads: 0, creditSkipped: 2 } });
    expect(f.calls.trend.length).toBe(2);
    expect(f.calls.credits.length).toBe(2);
    expect(await days(free)).toEqual([]);
    expect(await runs(free)).toEqual([]);
  });

  describe('a workspace deleted during the run (soft-delete PR 1)', () => {
    const markDeleted = (id: string) => admin.query('UPDATE organizations SET deleted_at = NOW() WHERE id = $1', [id]);
    const clean = { ran: true, summary: { organizations: 1, errors: 0 } };

    it('before the first read: no Cost Explorer read, no row', async () => {
      const pro = await org('pro');
      const f = fakes([pro]);
      expect(await runCostAnomalyDaily({ ...f.deps, listAccounts: async () => { await markDeleted(pro); return f.deps.listAccounts(null, pro); } }))
        .toMatchObject({ ...clean, summary: { ...clean.summary, detectionRuns: 0, creditReads: 0 } });
      expect(f.calls).toEqual({ trend: [], credits: [] });
      expect(await runs(pro)).toEqual([]);
    });

    it.each([['succeeds', false], ['fails', true]])('during the trend read, which then %s: no credit read, no row', async (_label, fails) => {
      const pro = await org('pro');
      const f = fakes([pro]);
      expect(await runCostAnomalyDaily({ ...f.deps, fetchTrend: async (o: string) => {
        const read = await f.deps.fetchTrend(o);
        await markDeleted(pro);
        if (fails) throw new Error('AccessDenied');
        return read;
      } })).toMatchObject(clean);
      expect(f.calls).toEqual({ trend: [pro], credits: [] });
      expect(await days(pro)).toEqual([]);
      expect(await runs(pro)).toEqual([]);
    });

    it('between the two reads: the credit read is not made', async () => {
      const pro = await org('pro');
      const f = fakes([pro]);
      // The detection's own log line is the first thing after its transaction commits.
      const deleting: Promise<unknown>[] = [];
      let deletedOnce = false;
      const source = { connect: async () => {
        if (!deletedOnce && (await runs(pro)).length === 1) { deletedOnce = true; deleting.push(markDeleted(pro)); await Promise.all(deleting); }
        return app.connect();
      } } as never;
      expect(await runCostAnomalyDaily({ ...f.deps, source })).toMatchObject({ ...clean, summary: { ...clean.summary, detectionRuns: 1, creditReads: 0 } });
      expect(f.calls).toEqual({ trend: [pro], credits: [] });
      expect((await runs(pro)).map((r) => r.kind)).toEqual(['detection']);
    });

    it.each([['succeeds', false], ['fails', true]])('during the credit read, which then %s: no credit row', async (_label, fails) => {
      const pro = await org('pro');
      const f = fakes([pro]);
      expect(await runCostAnomalyDaily({ ...f.deps, fetchCredits: async (o: string) => {
        const read = await f.deps.fetchCredits(o);
        await markDeleted(pro);
        if (fails) throw new Error('AccessDenied');
        return read;
      } })).toMatchObject(clean);
      expect((await runs(pro)).map((r) => r.kind)).toEqual(['detection']);
    });

    it('the detector itself, as the listener after a cost fetch calls it, writes nothing', async () => {
      const pro = await org('pro');
      await markDeleted(pro);
      expect(await detect(pro, trend({ S: spiky({ 0: 45 }) }))).toEqual({ outcome: 'skipped', reason: 'workspace_not_active' });
      expect(await days(pro)).toEqual([]);
      expect(await runs(pro)).toEqual([]);
    });
  });

  it('a detection already done today by the piggyback costs the fallback no trend read', async () => {
    const pro = await org('pro');
    await detect(pro, trend({ A: spiky({}) }));
    const f = fakes([pro]);
    await runCostAnomalyDaily(f.deps);
    expect(f.calls.trend).toEqual([]);
    expect(f.calls.credits).toEqual([pro]);
  });

  it('credits ending: several services jump together; credit evidence is recorded for those with Credit lines, by month', async () => {
    const pro = await org('pro');
    const f = fakes([pro]);
    await runCostAnomalyDaily(f.deps);
    expect((await days(pro)).map((d) => [d.service, d.status])).toEqual([['A', 'open'], ['B', 'open']]);
    const ev = await asUser(pro, async (c) => ({
      A: await repo.creditEvidenceRow(c, pro, accountOf(pro), 'A'),
      B: await repo.creditEvidenceRow(c, pro, accountOf(pro), 'B'),
      C: await repo.creditEvidenceRow(c, pro, accountOf(pro), 'C'),
      runs: await repo.latestRuns(c, pro),
    })) as any;
    expect(ev.A).toMatchObject({ creditLinesRecorded: true, lastCreditMonth: '2026-09-01' });
    expect(ev.B).toMatchObject({ creditLinesRecorded: true, lastCreditMonth: '2026-10-01' });
    expect(ev.C).toMatchObject({ creditLinesRecorded: false, lastCreditMonth: null });
    const read = ev.runs.latestOk.find((r: repo.RunView) => r.kind === 'credit_evidence');
    expect(read).toMatchObject({ monthsFrom: '2026-08-01', monthsTo: '2026-12-02' });
    expect(ev.A.readRunId).toBe(read.id);
  });

  it('a failed credit read is recorded failed (evidence unknown) and not retried the same day', async () => {
    const pro = await org('pro');
    const f = fakes([pro]);
    f.failCredits();
    expect(await runCostAnomalyDaily(f.deps)).toMatchObject({ summary: { creditReads: 1, errors: 1 } });
    expect((await runs(pro)).filter((r) => r.kind === 'credit_evidence')).toEqual([
      expect.objectContaining({ outcome: 'failed', error_code: 'credit_read_failed' }),
    ]);
    await runCostAnomalyDaily(f.deps);
    expect(f.calls.credits).toEqual([pro]);
    expect((await admin.query(`SELECT count(*)::int AS n FROM cost_anomaly_credit_evidence WHERE organization_id = $1`, [pro])).rows[0].n).toBe(0);
  });

  it('a failed trend read is recorded failed and not retried by the fallback the same day', async () => {
    const pro = await org('pro');
    const f = fakes([pro]);
    const deps2 = { ...f.deps, fetchTrend: async (o: string) => { f.calls.trend.push(o); throw new Error('ThrottlingException'); } };
    await runCostAnomalyDaily(deps2);
    await runCostAnomalyDaily(deps2);
    expect(f.calls.trend).toEqual([pro]);
    expect((await runs(pro)).filter((r) => r.kind === 'detection')).toEqual([expect.objectContaining({ outcome: 'failed', error_code: 'trend_read_failed' })]);
  });

  it('flag off: no organization is read, no Cost Explorer call, no table touched', async () => {
    const connect = jest.fn();
    const f = fakes([]);
    expect(await runCostAnomalyDaily({ ...f.deps, enabled: () => false, source: { connect } as never })).toEqual({ ran: false, reason: 'feature_off' });
    expect(connect).not.toHaveBeenCalled();
    expect(f.calls).toEqual({ trend: [], credits: [] });
  });

  it('a second process skips while one holds the run lock', async () => {
    const holder = await admin.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(hashtextextended('cost_anomaly_daily', 0))`);
      const f = fakes([]);
      expect(await runCostAnomalyDaily(f.deps)).toEqual({ ran: false, reason: 'lock_held' });
    } finally {
      await holder.query(`SELECT pg_advisory_unlock(hashtextextended('cost_anomaly_daily', 0))`);
      holder.release();
    }
  });
});

describe('piggyback: detection after a real 90-day trend fetch', () => {
  const fetched = (organizationId: string) => ({
    organizationId,
    account: connected(organizationId),
    series: trend({ S: spiky({ 0: 45 }) }),
    fetchedAt: NOW.toISOString(),
  });
  const run = (listener: ReturnType<typeof createCostAnomalyPiggyback>, organizationId: string) => listener(fetched(organizationId));

  it('runs for a Pro organization, in the background, on its own connection', async () => {
    const pro = await org('pro');
    const done = new Promise((resolve) => run(createCostAnomalyPiggyback({ ...deps, enabled: () => true, onDone: resolve }), pro));
    expect(await done).toMatchObject({ outcome: 'ok', inserted: 1 });
    expect((await runs(pro)).map((r) => r.run_trigger)).toEqual(['piggyback']);
  });

  it('does nothing for a plan below Pro', async () => {
    const starter = await org('starter');
    const done = new Promise((resolve) => run(createCostAnomalyPiggyback({ ...deps, enabled: () => true, onDone: resolve }), starter));
    expect(await done).toEqual({ outcome: 'not_entitled' });
    expect(await runs(starter)).toEqual([]);
  });

  it('flag off: returns at once and never connects', async () => {
    const connect = jest.fn();
    const onDone = jest.fn();
    run(createCostAnomalyPiggyback({ ...deps, source: { connect } as never, enabled: () => false, onDone }), await org('pro'));
    await new Promise((r) => setTimeout(r, 50));
    expect(connect).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('an account id it cannot use: skipped, nothing written', async () => {
    const pro = await org('pro');
    const done = new Promise((resolve) => createCostAnomalyPiggyback({ ...deps, enabled: () => true, onDone: resolve })({ ...fetched(pro), account: { account_id: 'unknown' } as AwsAccountRow }));
    expect(await done).toEqual({ outcome: 'skipped', reason: 'account_id_unknown' });
  });
});

describe('status history order under contention (review N-2)', () => {
  it('a person\'s change committed while a detection waits on the account lock comes before that detection\'s withdrawal', async () => {
    const a = await org();
    const u = await user();
    await detect(a, trend({ S: spiky({ 2: 45 }) }));
    const [day] = await days(a);
    const key = `cost_anomaly:${a}:${accountOf(a)}`;
    const holder = await admin.connect();
    let held = false;
    try {
      await holder.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
      held = true;
      // A revision that withdraws the day: its transaction begins, then waits on the account lock.
      const revising = detect(a, trend({ S: spiky({ 2: 11 }) }));
      const waiting = async () => (await admin.query(
        `SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted
            AND classid::bigint = ((hashtextextended($1, 0) >> 32) & 4294967295) AND objid::bigint = (hashtextextended($1, 0) & 4294967295)`,
        [key])).rows[0].n > 0;
      for (const until = Date.now() + 20_000; !(await waiting());) {
        if (Date.now() > until) throw new Error('the detection never waited on the account lock');
        await new Promise((r) => setTimeout(r, 25));
      }
      // Meanwhile a person acknowledges the day, and commits.
      await asUser(a, (c) => repo.changeStatusByUser(c, a, day.id, u, 'acknowledged', ['open'], null));
      await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]);
      held = false;
      expect(await revising).toMatchObject({ outcome: 'ok', withdrawn: 1 });
    } finally {
      if (held) await holder.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]).catch(() => undefined);
      holder.release();
    }
    // What the API shows (historyFor): the order the changes happened, and times that agree with it.
    const shown = (await asUser(a, (c) => repo.historyFor(c, a, [day.id]))) as repo.HistoryRow[];
    expect(shown.map((h) => [h.actor === 'system' ? 'system' : 'user', h.from, h.to])).toEqual([
      ['system', null, 'open'],
      ['user', 'open', 'acknowledged'],
      ['system', 'acknowledged', 'withdrawn'],
    ]);
    const times = shown.map((h) => Date.parse(h.at));
    expect([...times].sort((x, y) => x - y)).toEqual(times);
  });
});

describe('AWS lag (review S-1): late-posting credits raise nothing and leave no withdrawn trail', () => {
  it('a credit-funded account whose credits post 2 days late: two runs, the real report states, no finding, no history', async () => {
    const a = await org();
    const EC2 = 'Amazon Elastic Compute Cloud - Compute';
    // $0.02 on the read's first day, then credits cover EC2 ($0.00 net); the last two days before
    // "today" show the gross $40 until the credits post (fetch 2: those days are $0.00 net).
    const creditFunded = (_d: string, b: number) => ({ [EC2]: b === 0 ? 5 : b <= 2 ? 40 : b === 90 ? 0.02 : 0 });
    const at = (iso: string) => {
      const fetchedAt = new Date(iso);
      return runDetection(deps, { organizationId: a, account: connected(a), series: ninetyDayReadAt(fetchedAt, creditFunded), fetchedAt: fetchedAt.toISOString(), trigger: 'piggyback' });
    };
    expect(await at('2026-12-01T20:00:00Z')).toMatchObject({ outcome: 'ok', flagged: 0, inserted: 0, withdrawn: 0 });
    expect(await at('2026-12-04T20:00:00Z')).toMatchObject({ outcome: 'ok', flagged: 0, inserted: 0, withdrawn: 0 });
    expect(await days(a)).toEqual([]);
    expect(await history(a)).toEqual([]);
    expect((await runs(a)).map((r) => [r.outcome, r.flagged_days, r.finished_through])).toEqual([['ok', 0, '2026-11-27'], ['ok', 0, '2026-11-30']]);
  });
});

describe('logs carry codes and counts only', () => {
  it('no amount or service name reaches a log line', () => {
    expect(logs.length).toBeGreaterThan(10);
    for (const line of logs) {
      expect(line).not.toMatch(/\$|Spiky|Amazon|AccessDenied|ThrottlingException|injected/);
    }
  });
});
