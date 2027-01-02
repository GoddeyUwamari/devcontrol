/**
 * Spend-alert recording around its migration (202701071200, Alerts PR 1), and with more
 * than one AWS account. Serial (jest.serial-files.js): it commits the rollback and the
 * migration, and takes off the key that allows one AWS connection per workspace; both are
 * put back. The application's work runs as devcontrol. Cost Explorer is a fake; no AWS call is made.
 */
const savedOptions = process.env.PGOPTIONS;
process.env.PGOPTIONS = '-c role=devcontrol'; // read by node-pg when config/database builds its pool
jest.mock('../../config/load-env', () => ({ loadEnv: jest.fn(), LOCAL_STACK_ENV_FILE: '/nonexistent' }));
jest.mock('../../config/validateEnv', () => ({ validateEnv: jest.fn() }));

import express from 'express';
import * as fs from 'fs';
import http from 'http';
import * as path from 'path';
import { Client, Pool } from 'pg';
import { pool } from '../../config/database';
import * as subscription from '../../middleware/subscription.middleware';
import { runCostAnomalyDaily } from '../../jobs/cost-anomaly-daily.job';
import type { AwsAccountRow } from '../../repositories/aws-accounts.repository';
import * as repo from '../../repositories/spend-alerts.repository';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { createCostAnomaliesRoutes } from '../../routes/cost-anomalies.routes';
import { authService } from '../auth.service';
import { runInAwsAccount } from '../aws-account-selection';
import { trendPoints } from '../cost-anomalies/__tests__/fixtures';
import { createCostAnomalyPiggyback } from '../cost-anomalies/piggyback';
import { addDays } from '../cost-anomalies/rule';
import { withOrgClient } from '../github-app/db';
import { recordSpendAlerts } from '../spend-alerts/recorder';

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const FILE = '202701071200_create_spend_alerts.sql';
const MIGRATION = fs.readFileSync(path.join(ADMIN_DIR, FILE), 'utf8');
const ROLLBACK = `SET LOCAL spend_alerts.delete_recorded_alerts = 'yes';\n${fs.readFileSync(path.join(ADMIN_DIR, FILE.replace('.sql', '_rollback.sql')), 'utf8')}`;
const SWITCH = 'SPEND_ALERT_RECORDING_ENABLED';
const DETECTION = 'COST_ANOMALY_DETECTION_ENABLED';
const TABLE = /spend_alert/;
const NOW = new Date('2026-12-31T20:00:00Z');
const SERVICE = 'Amazon RDS';
const [A, B, C] = ['111122223333', '444455556666', '999999999999']; // placeholders

const admin = new Pool({
  max: 3, host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres', options: '-c role=none',
});
const orgs: string[] = [];
const users: string[] = [];
const statements: string[] = [];
let printed: jest.SpyInstance[] = [];
const lines = () => printed.flatMap((p) => p.mock.calls.map((c) => c.map(String).join(' ')));
const aboutAlerts = () => lines().filter((l) => l.includes('[spend-alerts]'));

async function schema(sql: string): Promise<void> {
  const c = await admin.connect();
  try {
    await c.query(`BEGIN;\n${sql}\n;COMMIT`);
  } catch (error) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { c.release(); }
}
const present = async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_class WHERE relname ~ '^spend_alert' AND relkind = 'r' AND relnamespace = 'public'::regnamespace`)).rows[0].n;

async function workspace(...accounts: [string, string][]): Promise<string> {
  const name = `sa-roll-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const o = (await admin.query(`INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, 'pro', 'active') RETURNING id::text AS id`, [name])).rows[0].id;
  orgs.push(o);
  for (const [account, status] of accounts) await connection(o, account, status);
  return o;
}
async function connection(o: string, account: string, status = 'active'): Promise<string> {
  await admin.query('DELETE FROM aws_accounts WHERE account_id = $1', [account]);
  return (await admin.query(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, 'arn:aws:iam::' || $2::text || ':role/DevControlRole', $2, $3, NOW()) RETURNING id::text AS id`, [o, account, status])).rows[0].id;
}
const finding = async (o: string, account: string, day: string) => (await admin.query(
  `INSERT INTO cost_anomaly_days (organization_id, aws_account_id, service, usage_day, severity, spend, baseline_median, above_amount, baseline_dates, rule_version, thresholds, checks, evidence, first_detected_at)
   VALUES ($1, $2, $3, $4, 'high', 300, 50, 250, ARRAY(SELECT generate_series($4::date - 14, $4::date - 1, '1 day')::date), 'v', '{}', '{}', '{}', clock_timestamp()) RETURNING id::text AS id`, [o, account, SERVICE, day])).rows[0].id as string;
const alerts = async (o: string) => (await admin.query(
  `SELECT a.aws_account_id AS account, a.status, string_agg(to_char(d.usage_day, 'MM-DD'), ' ' ORDER BY d.usage_day) AS days
     FROM spend_alerts a JOIN spend_alert_days d ON d.alert_id = a.id WHERE a.organization_id = $1 GROUP BY a.id ORDER BY 1, 3`, [o])).rows.map((r) => `${r.account} ${r.days} ${r.status}`);
const END = '2026-12-27';
const later = [1, 2, 3, 4].map((k) => addDays(END, k));
const trend = () => trendPoints(later[3], { [SERVICE]: [...Array.from({ length: 59 }, (_, i) => 10 + ((i * 7) % 5) / 10), 500, 999, 999, 999, 999] },
  { [later[0]]: 'updating', [later[1]]: 'not_reported', [later[2]]: 'not_reported', [later[3]]: 'not_reported' });
/** A cost request's detection, with the recorder exactly as server.ts wires it. */
const afterCostRequest = (o: string, account: string) => new Promise((onDone) => {
  createCostAnomalyPiggyback({ now: () => NOW, onDone })({ organizationId: o, account: { account_id: account } as AwsAccountRow, series: trend(), fetchedAt: NOW.toISOString() } as never);
});
const daily = (o: string) => runCostAnomalyDaily({
  now: () => NOW, listOrganizations: async () => [o], fetchCredits: async () => [],
  fetchTrend: async () => ({ series: trend(), fetchedAt: NOW.toISOString(), account: (await admin.query('SELECT * FROM aws_accounts WHERE org_id = $1', [o])).rows[0] }),
});

beforeAll(async () => {
  await ensureSharedFixtureTable(admin, 'aws_accounts');
  await admin.query('GRANT SELECT, UPDATE ON organizations, aws_accounts TO devcontrol; GRANT SELECT ON users, organization_memberships TO devcontrol');
  await admin.query('ALTER TABLE aws_accounts DROP CONSTRAINT IF EXISTS aws_accounts_org_id_key');
});
beforeEach(() => {
  const original = Client.prototype.query as (...a: unknown[]) => unknown;
  statements.length = 0;
  jest.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: any[]) {
    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
    if (typeof text === 'string') statements.push(text);
    return original.apply(this, args) as never;
  } as never);
  printed = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'error').mockImplementation(() => undefined)];
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env[SWITCH];
  delete process.env[DETECTION];
});
afterAll(async () => {
  if ((await present()) === 0) await schema(MIGRATION);
  await admin.query(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'restored-by-spend-alerts-rollout-test') ON CONFLICT (migration_name) DO NOTHING`, [FILE]);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
  await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgs]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [users]);
  await admin.query('ALTER TABLE aws_accounts ADD CONSTRAINT aws_accounts_org_id_key UNIQUE (org_id)');
  await admin.end();
  await pool.end();
  if (savedOptions === undefined) delete process.env.PGOPTIONS; else process.env.PGOPTIONS = savedOptions;
});

describe('deployed before the migration', () => {
  beforeAll(async () => { await schema(ROLLBACK); });

  it.each([['off', undefined, 0], ['on', 'true', 1]])('switch %s: a cost request, the daily job and a person’s change all work', async (_name, value, saidPerPass) => {
    if (value) process.env[SWITCH] = value;
    process.env[DETECTION] = 'true';
    expect(await present()).toBe(0);
    const o = await workspace([A, 'active']);
    expect(await afterCostRequest(o, A)).toMatchObject({ outcome: 'ok', inserted: 1 });
    expect(aboutAlerts()).toEqual(Array(saidPerPass).fill(`[spend-alerts] org ${o}: nothing recorded (tables_missing)`));
    expect(await daily(o)).toMatchObject({ ran: true, summary: { detectionSkipped: 1, creditReads: 1, errors: 0 } });

    const u = (await admin.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Pat Placeholder') RETURNING id::text AS id`, [`sa-roll-${Date.now()}@example.com`])).rows[0].id;
    users.push(u);
    await admin.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'member', NOW(), true)`, [o, u]);
    jest.spyOn(authService, 'verifyToken').mockReturnValue({ userId: u, email: 'x@example.com', organizationId: o, role: 'member', type: 'access' } as never);
    const server = http.createServer(express().use(express.json()).use('/f', createCostAnomaliesRoutes()));
    await new Promise<void>((r) => server.listen(0, r));
    try {
      const { id } = (await admin.query('SELECT id FROM cost_anomaly_days WHERE organization_id = $1', [o])).rows[0];
      const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/f/${id}/resolve`, { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(200);
      await new Promise((r) => setTimeout(r, 300)); // the pass in the background
      expect((await admin.query('SELECT status FROM cost_anomaly_days WHERE id = $1', [id])).rows[0].status).toBe('resolved');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(aboutAlerts()).toHaveLength(3 * saidPerPass);
    // Off: not one statement names a table that isn't there.
    expect(statements.filter((s) => TABLE.test(s) && !/pg_class/.test(s)).length > 0).toBe(value === 'true');
  });

  it('the migration gives up within its limits while another session writes to one of its tables, and applies nothing; a reader does not hold it up', async () => {
    const other = await admin.connect();
    try {
      await other.query('BEGIN');
      await other.query('LOCK TABLE users IN ROW EXCLUSIVE MODE');
      const started = Date.now();
      await expect(schema(MIGRATION)).rejects.toThrow(/lock timeout/);
      expect(Date.now() - started).toBeLessThan(4500);
      expect(await present()).toBe(0);
      await other.query('ROLLBACK');
      await other.query('BEGIN');
      await other.query('LOCK TABLE users, organizations, cost_anomaly_days IN ACCESS SHARE MODE');
      await schema(MIGRATION);
      expect(await present()).toBe(4);
      await other.query('ROLLBACK');
      await schema(ROLLBACK);
    } finally { other.release(); }
  }, 20_000);

  it('once the migration is applied, the same process records', async () => {
    await schema(MIGRATION);
    process.env[SWITCH] = 'true';
    process.env[DETECTION] = 'true';
    const o = await workspace([A, 'active']);
    await afterCostRequest(o, A);
    expect(aboutAlerts()).toEqual([`[spend-alerts] org ${o}: recording started for an AWS account`]);
    expect(await alerts(o)).toEqual([]); // found before recording started
    await finding(o, A, '2026-12-29');
    await daily(o);
    expect(await alerts(o)).toEqual([`${A} 12-29 active`]);
  });
});

describe('the demo workspace', () => {
  it('records nothing, not even a start, even if its plan read as a paid one (here because only one demo workspace may exist)', async () => {
    const name = `sa-demo-${Date.now()}`;
    const o = (await admin.query(`INSERT INTO organizations (name, slug, display_name, is_demo) VALUES ($1, $1, $1, true) RETURNING id::text AS id`, [name])).rows[0].id;
    orgs.push(o);
    jest.spyOn(subscription, 'getOrganizationEntitlement').mockResolvedValue({ effectiveTier: 'enterprise' } as never);
    expect(await recordSpendAlerts({ organizationId: o, awsAccountId: A }, { enabled: () => true })).toEqual({ outcome: 'not_entitled' });
    expect((await admin.query('SELECT 1 FROM spend_alert_recording WHERE organization_id = $1', [o])).rowCount).toBe(0);
  });
});

describe('more than one AWS account', () => {
  const deps = { enabled: () => true, now: () => NOW };
  const pass = (o: string, connectionId: string, account: string) =>
    runInAwsAccount(pool, o, connectionId, () => recordSpendAlerts({ organizationId: o, awsAccountId: account }, deps));

  it('each account has its own start and its own alerts; only an explicit "all" counts both', async () => {
    const o = await workspace();
    const ids = { [A]: await connection(o, A), [B]: await connection(o, B) };
    expect(await pass(o, ids[A], A)).toEqual({ outcome: 'recording_started' });
    await finding(o, A, '2026-12-26');
    await finding(o, B, '2026-12-27'); // found before B's own start
    expect(await pass(o, ids[B], B)).toEqual({ outcome: 'recording_started' });
    await finding(o, B, '2026-12-28');
    await pass(o, ids[A], A);
    await pass(o, ids[B], B);
    expect(await alerts(o)).toEqual([`${A} 12-26 active`, `${B} 12-28 active`]);

    // With none chosen, as the bell will ask: no error, and the workspace's two alerts.
    await withOrgClient(pool, o, async (c) => {
      expect(await repo.countAlerts(c, o, repo.ALL_ACCOUNTS, ['active'])).toBe(2);
      expect(await repo.countAlerts(c, o, { awsAccountId: A }, ['active'])).toBe(1);
      expect((await repo.daysToCompare(c, o, B, '2026-01-01')).map((d) => d.usageDay)).toEqual(['2026-12-28']);
      const [alertOfA] = (await c.query('SELECT id FROM spend_alerts WHERE aws_account_id = $1', [A])).rows;
      await repo.closeAlert(c, o, B, alertOfA.id, 'aws_revised'); // the wrong account changes nothing
      await expect(c.query(
        `INSERT INTO spend_alert_days (organization_id, aws_account_id, service, usage_day, alert_id, finding_status, severity_now, spend, baseline_median, above_amount, first_detected_at)
         VALUES ($1, $2, $3, '2026-12-27', $4, 'open', 'high', 1, 1, 1, now())`, [o, B, SERVICE, alertOfA.id])).rejects.toMatchObject({ code: '23503' });
    });
    expect(await alerts(o)).toEqual([`${A} 12-26 active`, `${B} 12-28 active`]);

    // A pass with none chosen is refused by the findings' own rule, and logs a code.
    expect(await recordSpendAlerts({ organizationId: o, awsAccountId: A }, deps)).toEqual({ outcome: 'failed', code: 'DC409' });
  });

  it('after another account replaces it, its alerts stay as they were: readable, still open, never closed by mistake', async () => {
    const o = await workspace();
    const old = await connection(o, A);
    await pass(o, old, A);
    await finding(o, A, '2026-12-26');
    await pass(o, old, A);
    await admin.query(`UPDATE aws_accounts SET status = 'disconnected' WHERE id = $1`, [old]);
    await connection(o, C);
    await withOrgClient(pool, o, async (c) => {
      expect((await c.query('SELECT 1 FROM cost_anomaly_days')).rowCount).toBe(0); // the findings are hidden now
      expect(await repo.countAlerts(c, o, { awsAccountId: A }, ['active'])).toBe(1);
    });
    expect(await recordSpendAlerts({ organizationId: o, awsAccountId: A }, deps)).toMatchObject({ outcome: 'ok', closed: 0, refreshed: 0 });
    expect(await alerts(o)).toEqual([`${A} 12-26 active`]);
  });

  it.each([
    ['overwritten with another account', `UPDATE aws_accounts SET account_id = '${C}', role_arn = 'arn:aws:iam::${C}:role/DevControlRole' WHERE id = $1`],
    ['deleted', 'DELETE FROM aws_accounts WHERE id = $1'],
  ])('connection row %s: a person can still acknowledge and resolve the old account’s alert; nothing new is created for it (alp-6, al1-2)', async (_name, replace) => {
    const o = await workspace();
    await admin.query('DELETE FROM aws_accounts WHERE account_id = $1', [C]);
    const old = await connection(o, A);
    await pass(o, old, A);
    await finding(o, A, '2026-12-26');
    await finding(o, A, '2026-12-28');
    await pass(o, old, A);
    await finding(o, A, '2026-12-29'); // has no alert day yet
    expect((await admin.query(replace, [old])).rowCount).toBe(1);
    // Another workspace, which now has that very account connected.
    const other = await workspace([A, 'active']);
    const person = (await admin.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Pat Placeholder') RETURNING id::text AS id`, [`sa-old-${Date.now()}@example.com`])).rows[0].id;
    users.push(person);
    const [alert] = (await admin.query(`SELECT alert_id::text AS id FROM spend_alert_days WHERE organization_id = $1 AND usage_day = '2026-12-26'`, [o])).rows;
    // One statement as the application in one workspace: rows changed, or the refusal.
    const as = (workspaceId: string, sql: string, values: unknown[] = []) =>
      withOrgClient(pool, workspaceId, (c) => c.query(sql, values).then((r) => r.rowCount, (e) => e.code as string));
    await withOrgClient(pool, o, async (c) => expect((await c.query('SELECT current_user::text AS u')).rows).toEqual([{ u: 'devcontrol' }]));

    const event = `INSERT INTO spend_alert_events (organization_id, alert_id, event, actor_type, actor_user_id, from_status, to_status) VALUES ($1, $2, $3, 'user', $4, $5, $3)`;
    const acknowledge = `UPDATE spend_alerts SET status = 'acknowledged', updated_at = now() WHERE organization_id = $1 AND aws_account_id = $2 AND id = $3`;
    const resolve = `UPDATE spend_alerts SET status = 'resolved', resolved_at = now(), updated_at = now() WHERE organization_id = $1 AND aws_account_id = $2 AND id = $3`;
    expect({ acknowledge: await as(o, acknowledge, [o, A, alert.id]), resolve: await as(o, resolve, [o, A, alert.id]) }).toEqual({ acknowledge: 1, resolve: 1 });
    expect([await as(o, event, [o, alert.id, 'acknowledged', person, 'active']), await as(o, event, [o, alert.id, 'resolved', person, 'acknowledged'])]).toEqual([1, 1]);
    expect(await alerts(o)).toEqual([`${A} 12-26 resolved`, `${A} 12-28 active`]);
    expect(await as(o, 'UPDATE spend_alert_days SET updated_at = now() WHERE organization_id = $1 AND aws_account_id = $2', [o, A])).toBe(2);

    // Its figures can be read.
    await withOrgClient(pool, o, async (c) => {
      expect((await repo.daysToCompare(c, o, A, '2026-01-01')).map((d) => [d.usageDay, Number(d.spend), Number(d.above)]).sort()).toEqual([['2026-12-26', 300, 250], ['2026-12-28', 300, 250]]);
      expect(await repo.resolvedByPeople(c, o, { awsAccountId: A })).toMatchObject({ resolved: 1 });
    });

    // Nothing new for the account. The start is a made-up second one: the refusal comes before the key is looked at.
    const newDay = `INSERT INTO spend_alert_days (organization_id, aws_account_id, service, usage_day, alert_id, finding_status, severity_now, spend, baseline_median, above_amount, first_detected_at)
      VALUES ($1, $2, $3, '2026-12-29', $4, 'open', 'high', 1, 1, 1, now())`;
    const newAlert = 'INSERT INTO spend_alerts (organization_id, aws_account_id, service) VALUES ($1, $2, $3)';
    const newStart = 'INSERT INTO spend_alert_recording (organization_id, aws_account_id) VALUES ($1, $2)';
    const fresh = await workspace(); // never connected, so no start exists to collide with
    expect([await as(o, newAlert, [o, A, SERVICE]), await as(o, newDay, [o, A, SERVICE, alert.id]), await as(o, newStart, [o, A]), await as(fresh, newStart, [fresh, A])])
      .toEqual(['42501', '42501', '42501', '42501']);

    // Nor can a row be moved to another account or workspace: no right on those columns.
    for (const t of ['spend_alert_recording', 'spend_alerts', 'spend_alert_days']) {
      for (const change of [`aws_account_id = '${C}'`, `aws_account_id = aws_account_id`, `organization_id = '${other}'`]) expect([t, change, await as(o, `UPDATE ${t} SET ${change}`)]).toEqual([t, change, '42501']);
    }

    // The other workspace reads and changes none of it, and can't add to it.
    for (const t of ['spend_alert_recording', 'spend_alerts', 'spend_alert_days', 'spend_alert_events']) expect([t, await as(other, `SELECT 1 FROM ${t} WHERE organization_id = $1`, [o])]).toEqual([t, 0]);
    expect([await as(other, acknowledge, [o, A, alert.id]), await as(other, resolve, [o, A, alert.id]), await as(other, 'UPDATE spend_alerts SET updated_at = now()'), await as(other, 'UPDATE spend_alert_days SET updated_at = now()')]).toEqual([0, 0, 0, 0]);
    expect([await as(other, newAlert, [o, A, SERVICE]), await as(other, newDay, [o, A, SERVICE, alert.id]), await as(other, newStart, [o, A]), await as(other, event, [o, alert.id, 'acknowledged', null, 'active'])]).toEqual(['42501', '42501', '42501', '42501']);
    expect(await alerts(o)).toEqual([`${A} 12-26 resolved`, `${A} 12-28 active`]);
  });
});
