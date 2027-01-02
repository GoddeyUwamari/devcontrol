/**
 * What a spend-alert recording pass may hold up (Alerts PR 1, AR-1): with an alert table
 * really locked, detection, the daily job, people's changes and unrelated queries go on.
 * Uses the application's own pool (50 connections), connected as devcontrol. Serial
 * (jest.serial-files.js): it locks whole tables and uses up to 54 connections. No AWS call.
 */
const savedOptions = process.env.PGOPTIONS;
process.env.PGOPTIONS = '-c role=devcontrol'; // read by node-pg when config/database builds its pool
jest.mock('../../config/load-env', () => ({ loadEnv: jest.fn(), LOCAL_STACK_ENV_FILE: '/nonexistent' }));
jest.mock('../../config/validateEnv', () => ({ validateEnv: jest.fn() }));

import express from 'express';
import http from 'http';
import { Pool, PoolClient } from 'pg';
import { installConnectionErrorHandling, installTenantTagReset, pool } from '../../config/database';
import { runCostAnomalyDaily } from '../../jobs/cost-anomaly-daily.job';
import type { AwsAccountRow } from '../../repositories/aws-accounts.repository';
import * as repo from '../../repositories/spend-alerts.repository';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { createCostAnomaliesRoutes } from '../../routes/cost-anomalies.routes';
import { authService } from '../auth.service';
import { trendPoints } from '../cost-anomalies/__tests__/fixtures';
import { runDetection } from '../cost-anomalies/detector';
import { createCostAnomalyPiggyback } from '../cost-anomalies/piggyback';
import { addDays } from '../cost-anomalies/rule';
import { withOrgTransaction } from '../github-app/db';
import { recordSpendAlerts, recordSpendAlertsSoon } from '../spend-alerts/recorder';

const config = {
  host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
};
const SWITCH = 'SPEND_ALERT_RECORDING_ENABLED';
const DETECTION = 'COST_ANOMALY_DETECTION_ENABLED';
const NOW = new Date('2026-12-31T20:00:00Z');
const SERVICE = 'Amazon RDS';
const LOCKED_MS = 6000;
/** Well under LOCKED_MS: whoever takes longer waited for the locked table, not for a limit. */
const SHORT_MS = 3500;

const admin = new Pool({ ...config, max: 3, options: '-c role=none' });
/** One connection only, so its next user is known. */
const single = installConnectionErrorHandling(installTenantTagReset(new Pool({ ...config, max: 1, options: '-c role=devcontrol' })));
const orgs: string[] = [];
const users: string[] = [];
let printed: jest.SpyInstance[] = [];
const said = (o: string) => printed.flatMap((p) => p.mock.calls.map((c) => c.map(String).join(' '))).filter((l) => l.includes('[spend-alerts]') && l.includes(o)).map((l) => l.replace(`[spend-alerts] org ${o}: `, ''));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timed = async (work: () => Promise<unknown>): Promise<number> => { const from = Date.now(); await work(); return Date.now() - from; };

/** A workspace with an AWS account of its own, made up from its id. */
async function workspace(): Promise<string> {
  const name = `sa-lim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const o = (await admin.query(`INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, 'pro', 'active') RETURNING id::text AS id`, [name])).rows[0].id;
  orgs.push(o);
  await admin.query(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, 'arn:aws:iam::' || $2::text || ':role/DevControlRole', $2, 'active', NOW())`, [o, accountOf(o)]);
  return o;
}
const accountOf = (o: string) => (BigInt(`0x${o.replace(/-/g, '')}`) % BigInt(100_000_000_000)).toString().padStart(12, '0');
const account = (o: string) => ({ id: o, org_id: o, account_id: accountOf(o), role_arn: 'r' }) as unknown as AwsAccountRow;
const input = (o: string) => ({ organizationId: o, awsAccountId: accountOf(o) });
const pass = (o: string, source: Pick<Pool, 'connect'> = pool) => recordSpendAlerts(input(o), { enabled: () => true, now: () => NOW, source });
async function recording(): Promise<string> {
  const o = await workspace();
  expect(await pass(o)).toEqual({ outcome: 'recording_started' });
  return o;
}
const finding = async (o: string, day: string, service = SERVICE) => (await admin.query(
  `INSERT INTO cost_anomaly_days (organization_id, aws_account_id, service, usage_day, severity, spend, baseline_median, above_amount, baseline_dates, rule_version, thresholds, checks, evidence, first_detected_at)
   VALUES ($1, $2, $3, $4, 'high', 300, 50, 250, ARRAY(SELECT generate_series($4::date - 14, $4::date - 1, '1 day')::date), 'v', '{}', '{}', '{}', clock_timestamp()) RETURNING id::text AS id`, [o, accountOf(o), service, day])).rows[0].id as string;
const alerts = async (o: string) => (await admin.query(
  `SELECT string_agg(to_char(d.usage_day, 'MM-DD'), ' ' ORDER BY d.usage_day) || ' ' || a.status AS s FROM spend_alerts a JOIN spend_alert_days d ON d.alert_id = a.id WHERE a.organization_id = $1 GROUP BY a.id ORDER BY 1`, [o])).rows.map((r) => r.s);
const detected = async (o: string) => (await admin.query(`SELECT count(*)::int AS n FROM cost_anomaly_runs WHERE organization_id = $1 AND kind = 'detection' AND outcome = 'ok'`, [o])).rows[0].n;

const END = '2026-12-27';
const later = [1, 2, 3, 4].map((k) => addDays(END, k));
const trend = () => trendPoints(later[3], { [SERVICE]: [...Array.from({ length: 59 }, (_, i) => 10 + ((i * 7) % 5) / 10), 500, 999, 999, 999, 999] },
  { [later[0]]: 'updating', [later[1]]: 'not_reported', [later[2]]: 'not_reported', [later[3]]: 'not_reported' });
/** The recorder exactly as the job wires it. */
const daily = (...list: string[]) => runCostAnomalyDaily({
  now: () => NOW, log: () => undefined, listOrganizations: async () => list, listAccounts: async (_s, o) => [account(o)], inAccount: ((_s: unknown, o: string, _c: unknown, fn: (a: AwsAccountRow) => unknown) => fn(account(o))) as never,
  fetchCredits: async () => [], fetchTrend: async (o) => ({ series: trend(), account: account(o), fetchedAt: NOW.toISOString() }),
});

/** Another session holds `lock` while `work` runs, for LOCKED_MS at most; answers whether it still held it when `work` ended. */
async function whileHeld(lock: string, work: () => Promise<void>): Promise<boolean> {
  const c = await admin.connect();
  let held = true;
  const end = async () => { if (held) { held = false; await c.query('ROLLBACK'); } };
  await c.query(`BEGIN; ${lock}`);
  const timer = setTimeout(() => void end(), LOCKED_MS);
  try {
    await work();
    return held;
  } finally {
    clearTimeout(timer);
    await end();
    c.release();
  }
}
const locked = (table: string, work: () => Promise<void>) => whileHeld(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`, work);

beforeAll(async () => {
  await ensureSharedFixtureTable(admin, 'aws_accounts');
  await admin.query('GRANT SELECT, UPDATE ON organizations, aws_accounts TO devcontrol; GRANT SELECT ON users, organization_memberships TO devcontrol');
});
beforeEach(() => {
  process.env[SWITCH] = 'true';
  process.env[DETECTION] = 'true';
  printed = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'error').mockImplementation(() => undefined)];
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env[SWITCH];
  delete process.env[DETECTION];
});
afterAll(async () => {
  await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgs]);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [users]);
  await admin.end();
  await single.end();
  await pool.end();
  if (savedOptions === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = savedOptions;
});

describe('while another session has an alert table locked', () => {
  it('the daily job still detects for every workspace; the next pass records what was missed', async () => {
    const list = [await recording(), await recording()];
    let took = 0;
    const held = await locked('spend_alerts', async () => {
      took = await timed(async () => expect(await daily(...list)).toMatchObject({ ran: true, summary: { detectionRuns: 2, creditReads: 2, errors: 0 } }));
      expect([await detected(list[0]), await detected(list[1])]).toEqual([1, 1]);
    });
    expect({ held, short: took < SHORT_MS }).toEqual({ held: true, short: true });
    for (const o of list) {
      expect(said(o).slice(1)).toEqual(['nothing recorded (55P03)']);
      expect(await alerts(o)).toEqual([]);
      expect(await pass(o)).toMatchObject({ outcome: 'ok', opened: 1, daysAdded: 1 });
      expect(await alerts(o)).toEqual(['12-27 active']);
    }
  }, 30_000);

  it('a detection run on the same account stays short', async () => {
    const o = await recording();
    let took = 0;
    const held = await locked('spend_alerts', async () => {
      const stuck = pass(o);
      await sleep(200);
      took = await timed(async () =>
        expect(await runDetection({ source: pool, now: () => NOW, log: () => undefined }, { organizationId: o, account: account(o), series: trend(), fetchedAt: NOW.toISOString(), trigger: 'daily' })).toMatchObject({ outcome: 'ok', inserted: 1 }));
      expect(await stuck).toEqual({ outcome: 'failed', code: '55P03' });
    });
    expect({ held, short: took < SHORT_MS }).toEqual({ held: true, short: true });
  }, 30_000);

  it("a person's change to the very finding being recorded stays short, and is recorded afterwards", async () => {
    const o = await recording();
    const id = await finding(o, '2026-12-26');
    const u = (await admin.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Pat Placeholder') RETURNING id::text AS id`, [`sa-lim-${Date.now()}@example.com`])).rows[0].id;
    users.push(u);
    await admin.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'member', NOW(), true)`, [o, u]);
    jest.spyOn(authService, 'verifyToken').mockReturnValue({ userId: u, email: 'x@example.com', organizationId: o, role: 'member', type: 'access' } as never);
    const server = http.createServer(express().use(express.json()).use('/f', createCostAnomaliesRoutes()));
    await new Promise<void>((r) => server.listen(0, r));
    let took = 0;
    try {
      // The history table: a pass reaches it only after it has locked the finding.
      const held = await locked('spend_alert_events', async () => {
        const stuck = pass(o);
        await sleep(200);
        took = await timed(async () => expect((await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/f/${id}/resolve`,
          { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(200));
        expect(await stuck).toEqual({ outcome: 'failed', code: '55P03' });
      });
      expect({ held, short: took < SHORT_MS }).toEqual({ held: true, short: true });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    await finding(o, '2026-12-27');
    await sleep(1200); // the change's own background pass
    await pass(o);
    expect(await alerts(o)).toEqual(['12-27 active']);
  }, 30_000);

  it('50 changes do not use up the pool: an unrelated query works, and all are recorded afterwards', async () => {
    const o = await recording();
    for (const d of ['2026-12-20', '2026-12-23', '2026-12-26']) await finding(o, d);
    let took = 0;
    const held = await locked('spend_alerts', async () => {
      for (let i = 0; i < 50; i += 1) recordSpendAlertsSoon(input(o));
      await sleep(100);
      expect(pool.totalCount - pool.idleCount).toBe(50); // every connection is in use at this moment
      took = await timed(async () => expect((await pool.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }]));
    });
    expect({ held, short: took < SHORT_MS }).toEqual({ held: true, short: true });
    for (let i = 0; i < 100 && pool.totalCount > pool.idleCount; i += 1) await sleep(50);
    await pass(o);
    expect(await alerts(o)).toEqual(['12-20 active', '12-23 active', '12-26 active']);
  }, 30_000);
});

describe('the limits', () => {
  const now = (c: Pick<PoolClient, 'query'>) => c.query(`SELECT pg_backend_pid() AS pid, current_setting('lock_timeout') AS lock, current_setting('statement_timeout') AS statement, current_setting('idle_in_transaction_session_timeout') AS idle`).then((r) => r.rows[0]);
  const nextUser = async () => { const c = await single.connect(); try { return await now(c); } finally { c.release(); } };
  const start = repo.startRecording;

  it.each([
    ['the lock that keeps a workspace active', (o: string) => `SELECT 1 FROM organizations WHERE id = '${o}' FOR UPDATE`],
    ["the detector's lock on the account", (o: string) => `SELECT pg_advisory_xact_lock(hashtextextended('cost_anomaly:${o}:${accountOf(o)}', 0))`],
  ])('cover the wait for %s', async (_name, lock) => {
    const o = await recording();
    let took = 0;
    const held = await whileHeld(lock(o), async () => { took = await timed(async () => expect(await pass(o)).toEqual({ outcome: 'failed', code: '55P03' })); });
    expect({ held, short: took < SHORT_MS }).toEqual({ held: true, short: true });
  }, 30_000);

  it('are 1 s, 5 s and 10 s during a pass, and the next user of the connection has none of them, whether the pass worked or gave up', async () => {
    const o = await recording();
    const before = await nextUser();
    expect(before).toMatchObject({ lock: '0', statement: '0', idle: '0' });
    const during: unknown[] = [];
    jest.spyOn(repo, 'startRecording').mockImplementation(async (client, ...rest) => { during.push(await now(client)); return start(client, ...rest); });
    expect(await pass(o, single)).toMatchObject({ outcome: 'ok' });
    expect(during).toEqual([{ pid: before.pid, lock: '1s', statement: '5s', idle: '10s' }]);
    expect(await nextUser()).toEqual(before);
    await locked('spend_alerts', async () => { expect(await pass(o, single)).toEqual({ outcome: 'failed', code: '55P03' }); });
    expect(await nextUser()).toEqual(before);
  }, 30_000);

  it('a connection the idle limit ends leaves the pool, and the process goes on', async () => {
    const o = await recording();
    await finding(o, '2026-12-26');
    const before = await nextUser();
    const spy = jest.spyOn(repo, 'startRecording').mockImplementation(async (client, ...rest) => {
      await client.query(`SET LOCAL idle_in_transaction_session_timeout = '100ms'`); // not 10 s of test time
      await sleep(500);
      return start(client, ...rest);
    });
    expect(await pass(o, single)).toMatchObject({ outcome: 'failed' });
    spy.mockRestore();
    expect(single.totalCount).toBe(0);
    expect((await nextUser()).pid).not.toBe(before.pid);
    expect(await alerts(o)).toEqual([]);
    expect(await pass(o, single)).toMatchObject({ outcome: 'ok', opened: 1 });
  });
});

describe('a detection run that holds the account for longer than a pass waits', () => {
  it("does no harm: the change whose pass gave up is recorded right after that run, with the run's own findings", async () => {
    const o = await recording();
    await finding(o, '2026-09-01'); // older than the run's trend
    await finding(o, '2026-12-20', 'Another service'); // read and locked by the run, and not in its trend
    await pass(o);
    expect(await alerts(o)).toEqual(['09-01 active', '12-20 active']);
    let run: Promise<unknown> = Promise.resolve();
    await whileHeld(`SELECT 1 FROM cost_anomaly_days WHERE organization_id = '${o}' AND usage_day = '2026-12-20' FOR UPDATE`, async () => {
      run = new Promise((onDone) => { createCostAnomalyPiggyback({ now: () => NOW, log: () => undefined, onDone })({ organizationId: o, account: account(o), series: trend(), fetchedAt: NOW.toISOString() } as never); });
      await sleep(300);
      await withOrgTransaction(pool, o, async (c) => {
        const { rows } = await c.query(`SELECT id::text AS id FROM cost_anomaly_days WHERE organization_id = $1 AND usage_day = '2026-09-01'`, [o]);
        await c.query(`UPDATE cost_anomaly_days SET status = 'resolved' WHERE organization_id = $1 AND id = $2`, [o, rows[0].id]);
      });
      expect(await pass(o)).toEqual({ outcome: 'failed', code: '55P03' });
      expect(await alerts(o)).toEqual(['09-01 active', '12-20 active']);
    });
    expect(await run).toMatchObject({ outcome: 'ok', inserted: 1 });
    expect(await alerts(o)).toEqual(['09-01 closed', '12-20 active', '12-27 active']);
  }, 30_000);
});
