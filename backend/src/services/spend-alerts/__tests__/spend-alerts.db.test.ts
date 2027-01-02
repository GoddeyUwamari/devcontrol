/**
 * Spend-alert recording against the real database, AS THE devcontrol ROLE (row level
 * security and column privileges apply as in production). Findings are written by the
 * administrator at chosen times; the last block goes through the real detector, the
 * daily job and the route. No AWS call: trends are fakes. Made-up account ids.
 */
import express from 'express';
import http from 'http';
import { Pool, PoolClient } from 'pg';
import { installTenantTagReset } from '../../../config/database';
import { runCostAnomalyDaily } from '../../../jobs/cost-anomaly-daily.job';
import type { AwsAccountRow } from '../../../repositories/aws-accounts.repository';
import * as findingsRepo from '../../../repositories/cost-anomalies.repository';
import * as repo from '../../../repositories/spend-alerts.repository';
import { createCostAnomaliesRoutes } from '../../../routes/cost-anomalies.routes';
import { ensureSharedFixtureTable } from '../../../routes/__tests__/shared-fixture-tables';
import { authService } from '../../auth.service';
import type { CostTrendPoint } from '../../aws-cost.service';
import { trendPoints } from '../../cost-anomalies/__tests__/fixtures';
import { createCostAnomalyPiggyback } from '../../cost-anomalies/piggyback';
import { addDays } from '../../cost-anomalies/rule';
import { withOrgClient, withOrgTransaction } from '../../github-app/db';
import { recordSpendAlerts } from '../recorder';

const config = {
  host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
};
const admin = new Pool({ ...config, max: 3 });
const app = installTenantTagReset(new Pool({ ...config, max: 12, options: '-c role=devcontrol' }));
const NOW = new Date('2026-12-31T20:00:00Z');
const SERVICE = 'Amazon Elastic Compute Cloud - Compute';
const logs: string[] = [];
const deps = { source: app, enabled: () => true, now: () => NOW, log: (l: string) => logs.push(l) };
const orgs: string[] = [];
const users: string[] = [];
const accounts = new Map<string, string>();
const accountOf = (o: string) => accounts.get(o) as string;
const tag = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function workspace(columns: Record<string, unknown> = {}): Promise<string> {
  const name = `sa-${tag()}`;
  const row: Record<string, unknown> = { name, slug: name, display_name: name, subscription_tier: 'pro', subscription_status: 'active', ...columns };
  const keys = Object.keys(row);
  const { rows } = await admin.query(`INSERT INTO organizations (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id::text AS id`, Object.values(row));
  const id: string = rows[0].id;
  orgs.push(id);
  accounts.set(id, (BigInt(`0x${id.replace(/-/g, '')}`) % BigInt(100_000_000_000)).toString().padStart(12, '0'));
  await admin.query(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, 'arn:aws:iam::' || $2::text || ':role/DevControlRole', $2, 'active', NOW())`, [id, accountOf(id)]);
  return id;
}

async function person(organizationId: string, role = 'member'): Promise<string> {
  const { rows } = await admin.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Pat Placeholder') RETURNING id::text AS id`, [`sa-${tag()}@example.com`]);
  users.push(rows[0].id);
  await admin.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, $3, NOW(), true)`, [organizationId, rows[0].id, role]);
  return rows[0].id;
}

/** A finding, first detected now unless said otherwise. */
async function finding(o: string, day: string, f: { service?: string; severity?: string; status?: string; above?: number; detected?: string } = {}): Promise<void> {
  const above = f.above ?? 200;
  await admin.query(
    `INSERT INTO cost_anomaly_days (organization_id, aws_account_id, service, usage_day, status, severity, spend, baseline_median, above_amount, baseline_dates, rule_version, thresholds, checks, evidence, first_detected_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 50, $8, ARRAY(SELECT generate_series($4::date - 14, $4::date - 1, '1 day')::date), 'v', '{}', '{}', '{}', COALESCE($9::timestamptz, clock_timestamp()))`,
    [o, accountOf(o), f.service ?? SERVICE, day, f.status ?? 'open', f.severity ?? 'high', above + 50, above, f.detected ?? null]);
}
async function settle(o: string, day: string, status: string, service = SERVICE): Promise<void> {
  const done = await admin.query(
    status === 'withdrawn'
      ? `UPDATE cost_anomaly_days SET status_before_withdrawal = status, status = 'withdrawn', withdrawn_at = now(), withdrawn_spend = 1 WHERE organization_id = $1 AND usage_day = $2 AND service = $3`
      : `UPDATE cost_anomaly_days SET status = '${status}', status_before_withdrawal = NULL, withdrawn_at = NULL, withdrawn_spend = NULL WHERE organization_id = $1 AND usage_day = $2 AND service = $3`, [o, day, service]);
  expect(done.rowCount).toBe(1);
}
const pass = (o: string, over = {}) => recordSpendAlerts({ organizationId: o, awsAccountId: accountOf(o) }, { ...deps, ...over });
/** A workspace whose recording has started. */
async function recording(): Promise<string> {
  const o = await workspace();
  expect(await pass(o)).toEqual({ outcome: 'recording_started' });
  return o;
}
async function alerts(o: string) {
  return (await admin.query(
    `SELECT a.status, a.closed_reason AS reason, a.email_state AS email, a.service, string_agg(to_char(d.usage_day, 'MM-DD'), ' ' ORDER BY d.usage_day) AS days
       FROM spend_alerts a JOIN spend_alert_days d ON d.alert_id = a.id WHERE a.organization_id = $1 GROUP BY a.id ORDER BY a.service, min(d.usage_day)`, [o])).rows;
}
const short = async (o: string) => (await alerts(o)).map((a) => `${a.days}: ${a.status}${a.reason ? ` (${a.reason})` : ''}`);
async function events(o: string): Promise<string[]> {
  return (await admin.query(
    `SELECT concat_ws(' ', event, CASE WHEN to_status IS NOT NULL THEN concat(from_status, '>', to_status) END, reason, to_char(usage_day, 'MM-DD')) AS e, actor_type FROM spend_alert_events WHERE organization_id = $1 ORDER BY seq`, [o])).rows
    .map((r) => `${r.actor_type === 'system' ? '' : `${r.actor_type}: `}${r.e}`);
}
const OK = { outcome: 'ok', opened: 0, daysAdded: 0, refreshed: 0, closed: 0, reopened: 0 };

beforeAll(async () => {
  await ensureSharedFixtureTable(admin, 'aws_accounts');
  // As in production; another suite may be granting at the same moment.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await admin.query('GRANT SELECT, UPDATE ON organizations TO devcontrol');
      break;
    } catch (error: any) {
      if (attempt >= 5 || error?.code !== 'XX000') throw error;
    }
  }
});
afterAll(async () => {
  await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgs]);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgs]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [users]);
  await app.end();
  await admin.end();
});

describe('what becomes an alert', () => {
  it('the first pass only saves the start; nothing found before it ever becomes an alert', async () => {
    const o = await workspace();
    await finding(o, '2026-12-26');
    const before = Date.now();
    expect(await pass(o)).toEqual({ outcome: 'recording_started' });
    const started = (await admin.query('SELECT started_at FROM spend_alert_recording WHERE organization_id = $1', [o])).rows[0].started_at.getTime();
    expect(started).toBeGreaterThanOrEqual(before - 1000);
    expect(await pass(o)).toEqual(OK);
    // Raised to High after the start, but found before it.
    await finding(o, '2026-12-25', { detected: new Date(started - 1).toISOString() });
    expect(await pass(o)).toEqual(OK);
    expect(await alerts(o)).toEqual([]);
    await finding(o, '2026-12-27');
    expect(await pass(o)).toEqual({ ...OK, opened: 1, daysAdded: 1 });
    expect(await short(o)).toEqual(['12-27: active']);
  });

  it('High findings nobody has settled; consecutive days of one service are one alert; no email', async () => {
    const o = await recording();
    await finding(o, '2026-12-20');
    await finding(o, '2026-12-21', { status: 'acknowledged' });
    await finding(o, '2026-12-23');
    await finding(o, '2026-12-24', { severity: 'medium' });
    await finding(o, '2026-12-25', { status: 'resolved' });
    await finding(o, '2026-12-21', { service: 'Amazon RDS' });
    expect(await pass(o)).toEqual({ ...OK, opened: 3, daysAdded: 4 });
    expect((await alerts(o)).map((a) => [a.service, a.days, a.status, a.email])).toEqual([
      [SERVICE, '12-20 12-21', 'active', 'emails_off'], [SERVICE, '12-23', 'active', 'emails_off'], ['Amazon RDS', '12-21', 'active', 'emails_off'],
    ]);
    expect(await events(o)).toEqual(['recorded >active', 'recorded >active', 'recorded >active']);
    // The finding turns High later.
    await admin.query(`UPDATE cost_anomaly_days SET severity = 'high' WHERE organization_id = $1 AND usage_day = '2026-12-24'`, [o]);
    await pass(o);
    expect(await short(o)).toEqual(['12-20 12-21: active', '12-23 12-24: active', '12-21: active']);
  });

  it('a new day joins the alert beside it, the earlier of two; after a gap it opens another', async () => {
    const o = await recording();
    for (const d of ['2026-12-20', '2026-12-22', '2026-12-25']) await finding(o, d);
    await pass(o);
    await finding(o, '2026-12-21');
    expect(await pass(o)).toEqual({ ...OK, daysAdded: 1 });
    expect(await short(o)).toEqual(['12-20 12-21: active', '12-22: active', '12-25: active']);
    expect((await events(o)).slice(3)).toEqual(['day_added 12-21']);
  });

  it('passes at the same moment, and repeated ones, record once', async () => {
    const o = await recording();
    await finding(o, '2026-12-26');
    await finding(o, '2026-12-27');
    const results = await Promise.all(Array.from({ length: 6 }, () => pass(o)));
    expect(results.filter((r) => r.outcome === 'ok' && r.opened === 1)).toHaveLength(1);
    expect(results.every((r) => r.outcome === 'ok')).toBe(true);
    await pass(o);
    expect(await short(o)).toEqual(['12-26 12-27: active']);
    expect(await events(o)).toEqual(['recorded >active']);
  });
});

describe('what happens to an alert afterwards', () => {
  it('takes over revised figures and a lower severity, and stays', async () => {
    const o = await recording();
    await finding(o, '2026-12-26');
    await pass(o);
    await admin.query(`UPDATE cost_anomaly_days SET severity = 'medium', spend = 90.1234567891, above_amount = 40.1234567891 WHERE organization_id = $1`, [o]);
    expect(await pass(o)).toEqual({ ...OK, refreshed: 1 });
    expect((await admin.query('SELECT severity_recorded, severity_now, spend::text, above_amount::text AS above FROM spend_alert_days WHERE organization_id = $1', [o])).rows)
      .toEqual([{ severity_recorded: 'high', severity_now: 'medium', spend: '90.1234567891', above: '40.1234567891' }]);
    expect(await short(o)).toEqual(['12-26: active']);
    expect(await pass(o)).toEqual(OK);
  });

  it.each([['resolved', 'finding_resolved'], ['not_anomaly', 'finding_not_anomaly'], ['withdrawn', 'aws_revised']])('closes when its only day is %s', async (status, reason) => {
    const o = await recording();
    await finding(o, '2026-12-26');
    await pass(o);
    await settle(o, '2026-12-26', status);
    expect(await pass(o)).toEqual({ ...OK, refreshed: 1, closed: 1 });
    expect(await short(o)).toEqual([`12-26: closed (${reason})`]);
    expect(await events(o)).toEqual(['recorded >active', `closed active>closed ${reason}`]);
    expect(await pass(o)).toEqual(OK);
  });

  it('closes only when every day is settled; until then each settled day is noted', async () => {
    const o = await recording();
    for (const d of ['2026-12-25', '2026-12-26', '2026-12-27']) await finding(o, d);
    await pass(o);
    await settle(o, '2026-12-25', 'withdrawn');
    await pass(o);
    await settle(o, '2026-12-26', 'resolved');
    await pass(o);
    expect(await short(o)).toEqual(['12-25 12-26 12-27: active']);
    await settle(o, '2026-12-25', 'open');
    await pass(o);
    await settle(o, '2026-12-25', 'withdrawn');
    await settle(o, '2026-12-27', 'not_anomaly');
    await pass(o);
    expect(await short(o)).toEqual(['12-25 12-26 12-27: closed (finding_resolved)']);
    expect(await events(o)).toEqual(['recorded >active', 'day_settled aws_revised 12-25', 'day_settled finding_resolved 12-26', 'day_counts_again 12-25', 'closed active>closed finding_resolved']);
  });

  it.each(['active', 'acknowledged'])('reopens to %s when a day counts again', async (status) => {
    const o = await recording();
    await finding(o, '2026-12-26');
    await pass(o);
    await admin.query('UPDATE spend_alerts SET status = $2 WHERE organization_id = $1', [o, status]);
    await settle(o, '2026-12-26', 'withdrawn');
    await pass(o);
    await settle(o, '2026-12-26', 'open');
    expect(await pass(o)).toEqual({ ...OK, refreshed: 1, reopened: 1 });
    expect(await short(o)).toEqual([`12-26: ${status}`]);
    expect((await events(o)).slice(1)).toEqual([`closed ${status}>closed aws_revised`, `reopened closed>${status}`]);
  });

  // 90 days is how far back a pass looks (FINDING_CAN_CHANGE_DAYS).
  it.each([11, 45, 90])('reopens when a day %i days ago counts again', async (ago) => {
    const o = await recording();
    const day = addDays(NOW.toISOString().slice(0, 10), -ago);
    await finding(o, day);
    await pass(o);
    await settle(o, day, 'withdrawn');
    await pass(o);
    expect(await short(o)).toEqual([`${day.slice(5)}: closed (aws_revised)`]);
    await settle(o, day, 'open');
    expect(await pass(o)).toEqual({ ...OK, refreshed: 1, reopened: 1 });
    expect(await short(o)).toEqual([`${day.slice(5)}: active`]);
  });

  it('alerts are locked while they are compared: another session’s change to one waits for the pass', async () => {
    const o = await recording();
    await finding(o, '2026-12-26');
    await pass(o);
    let changed = false;
    let change: Promise<unknown> = Promise.resolve();
    const read = findingsRepo.findingsOf;
    // Called right after the alerts were read, inside the pass's transaction. Nothing else in this pass touches the alert.
    const spy = jest.spyOn(findingsRepo, 'findingsOf').mockImplementationOnce(async (...args) => {
      change = withOrgClient(app, o, (c) => c.query(`UPDATE spend_alerts SET status = 'acknowledged' WHERE organization_id = $1`, [o])).then(() => { changed = true; });
      await new Promise((r) => setTimeout(r, 300));
      expect(changed).toBe(false);
      return read(...args);
    });
    expect(await pass(o)).toEqual(OK);
    spy.mockRestore();
    await change;
    expect(await short(o)).toEqual(['12-26: acknowledged']);
  });

  it('a person’s "resolved" stands: figures follow, the status never changes, and the next High day is a new alert', async () => {
    const o = await recording();
    await finding(o, '2026-12-26');
    await pass(o);
    await admin.query(`UPDATE spend_alerts SET status = 'resolved', resolved_at = now() WHERE organization_id = $1`, [o]);
    await settle(o, '2026-12-26', 'withdrawn');
    await pass(o);
    await settle(o, '2026-12-26', 'open');
    await finding(o, '2026-12-27');
    await pass(o);
    expect(await short(o)).toEqual(['12-26: resolved', '12-27: active']);
  });

  it('a day beside one AWS revised away, or beside an alert closed in the same pass, opens a new alert', async () => {
    const o = await recording();
    await finding(o, '2026-12-25');
    await finding(o, '2026-12-26');
    await finding(o, '2026-12-21', { service: 'Amazon RDS' });
    await pass(o);
    await settle(o, '2026-12-26', 'withdrawn');
    await settle(o, '2026-12-21', 'resolved', 'Amazon RDS');
    await finding(o, '2026-12-27');
    await finding(o, '2026-12-22', { service: 'Amazon RDS' });
    await pass(o);
    expect(await short(o)).toEqual(['12-25 12-26: active', '12-27: active', '12-21: closed (finding_resolved)', '12-22: active']);
  });

  it('a missed pass can end differently, as recorder.ts says: two alerts for one, or none for a finding settled meanwhile', async () => {
    for (const [passInBetween, expected] of [[true, ['12-20 12-21: active']], [false, ['12-20: closed (finding_resolved)', '12-21: active']]] as const) {
      const o = await recording();
      await finding(o, '2026-12-20');
      await pass(o);
      await finding(o, '2026-12-21');
      if (passInBetween) await pass(o);
      await settle(o, '2026-12-20', 'resolved');
      await finding(o, '2026-12-25');
      await settle(o, '2026-12-25', 'resolved');
      await pass(o);
      expect([passInBetween, await short(o)]).toEqual([passInBetween, expected]);
    }
  });

  it('an old open alert still follows its finding', async () => {
    const o = await recording();
    await finding(o, '2026-06-01');
    await pass(o);
    await settle(o, '2026-06-01', 'resolved');
    await pass(o);
    expect(await short(o)).toEqual(['06-01: closed (finding_resolved)']);
  });

  it('only alerts a person resolved count toward the average', async () => {
    const o = await recording();
    for (const d of ['2026-12-20', '2026-12-22', '2026-12-24']) await finding(o, d);
    await pass(o);
    const ids = (await admin.query('SELECT a.id FROM spend_alerts a JOIN spend_alert_days d ON d.alert_id = a.id WHERE a.organization_id = $1 ORDER BY d.usage_day', [o])).rows.map((r) => r.id);
    await admin.query(`UPDATE spend_alerts SET recorded_at = now() - interval '10 days' WHERE organization_id = $1`, [o]);
    await admin.query(`UPDATE spend_alerts SET status = 'resolved', resolved_at = recorded_at + interval '2 hours' WHERE id = $1`, [ids[0]]);
    await settle(o, '2026-12-22', 'withdrawn');
    await pass(o);
    await withOrgClient(app, o, async (c) => {
      const mine = { awsAccountId: accountOf(o) };
      expect(await repo.resolvedByPeople(c, o, mine)).toEqual({ resolved: 1, averageSeconds: 7200 });
      expect(await repo.countAlerts(c, o, mine, ['active'])).toBe(1);
      expect(await repo.countAlerts(c, o, repo.ALL_ACCOUNTS, ['active', 'closed', 'resolved'])).toBe(3);
      for (const bad of [undefined, null, {}, { awsAccountId: '' }, 'all']) await expect(repo.countAlerts(c, o, bad as never, ['active'])).rejects.toThrow(/one AWS account, or ALL_ACCOUNTS/);
    });
  });
});

describe('who is recorded', () => {
  it.each([
    ['a lower plan', { subscription_tier: 'starter' }, 'not_entitled'],
    ['a payment hold', { billing_lifecycle_state: 'restricted', stripe_subscription_id: 'sub_placeholder' }, 'not_entitled'],
    ['a deleted workspace', { deleted_at: new Date() }, 'workspace_not_active'],
    ['an inactive workspace', { is_active: false }, 'workspace_not_active'],
  ])('%s records nothing, not even a start', async (_name, columns, outcome) => {
    const o = await workspace(columns);
    await finding(o, '2026-12-26');
    expect(await pass(o)).toEqual({ outcome });
    expect((await admin.query('SELECT 1 FROM spend_alert_recording WHERE organization_id = $1', [o])).rows).toEqual([]);
  });

  it('after a pause, what was found meanwhile is recorded (alp-7)', async () => {
    const o = await recording();
    await admin.query(`UPDATE organizations SET subscription_tier = 'free' WHERE id = $1`, [o]);
    await finding(o, '2026-12-10');
    expect(await pass(o)).toEqual({ outcome: 'not_entitled' });
    await admin.query(`UPDATE organizations SET subscription_tier = 'pro' WHERE id = $1`, [o]);
    await pass(o);
    expect(await short(o)).toEqual(['12-10: active']);
  });

  it('switched off: no connection is even asked for', async () => {
    const connect = jest.fn();
    expect(await recordSpendAlerts({ organizationId: 'x', awsAccountId: 'y' }, { ...deps, source: { connect } as never, enabled: () => false })).toEqual({ outcome: 'off' });
    delete process.env.SPEND_ALERT_RECORDING_ENABLED;
    expect(await recordSpendAlerts({ organizationId: 'x', awsAccountId: 'y' }, { source: { connect } as never })).toEqual({ outcome: 'off' });
    expect(connect).not.toHaveBeenCalled();
  });
});

describe('isolation, as the application role', () => {
  let a = '';
  let b = '';
  let alertA = '';
  const as = <T>(o: string, fn: (c: PoolClient) => Promise<T>) => withOrgClient(app, o, fn);
  const refused = (o: string, sql: string, values: unknown[] = []) => as(o, (c) => c.query(sql, values).then((r) => `allowed ${r.rowCount}`, (e) => e.code as string));
  beforeAll(async () => {
    [a, b] = [await recording(), await recording()];
    for (const o of [a, b]) { await finding(o, '2026-12-26'); await pass(o); }
    alertA = (await admin.query('SELECT id::text AS id FROM spend_alerts WHERE organization_id = $1', [a])).rows[0].id;
  });
  const TABLES = ['spend_alert_recording', 'spend_alerts', 'spend_alert_days', 'spend_alert_events'];

  it('a workspace sees only its own rows; with no workspace, none', async () => {
    for (const t of TABLES) {
      expect([t, (await as(a, (c) => c.query(`SELECT DISTINCT organization_id::text AS o FROM ${t}`))).rows]).toEqual([t, [{ o: a }]]);
      const c = await app.connect();
      try { expect([t, (await c.query(`SELECT 1 FROM ${t}`)).rowCount]).toEqual([t, 0]); } finally { c.release(); }
    }
    // Asking for A's rows by name as B, through the repository.
    await as(b, async (c) => {
      expect(await repo.countAlerts(c, a, repo.ALL_ACCOUNTS, ['active'])).toBe(0);
      expect(await repo.daysToCompare(c, a, accountOf(a), '2026-01-01')).toEqual([]);
    });
  });

  it("B can't write into A: a row of A, A's alert, or a change to either", async () => {
    expect(await refused(b, 'INSERT INTO spend_alert_recording (organization_id, aws_account_id) VALUES ($1, $2)', [a, accountOf(a)])).toBe('42501');
    expect(await refused(b, 'INSERT INTO spend_alerts (organization_id, aws_account_id, service) VALUES ($1, $2, $3)', [a, accountOf(a), SERVICE])).toBe('42501');
    expect(await refused(b, `INSERT INTO spend_alert_events (organization_id, alert_id, event, actor_type, to_status) VALUES ($1, $2, 'recorded', 'system', 'active')`, [a, alertA])).toBe('42501');
    expect(await refused(b, `INSERT INTO spend_alert_events (organization_id, alert_id, event, actor_type, to_status) VALUES ($1, $2, 'recorded', 'system', 'active')`, [b, alertA])).toBe('23503');
    expect(await refused(b, `UPDATE spend_alerts SET status = 'acknowledged' WHERE id = $1`, [alertA])).toBe('allowed 0');
    await as(b, async (c) => {
      await repo.closeAlert(c, a, accountOf(a), alertA, 'aws_revised');
      await repo.insertSystemEvent(c, b, accountOf(b), alertA, { event: 'reopened', from: 'closed', to: 'active' });
    });
    expect([await short(a), await events(a), await events(b)]).toEqual([['12-26: active'], ['recorded >active'], ['recorded >active']]);
  });

  it('an account the workspace has no connection to is refused, even its neighbour’s', async () => {
    for (const account of [accountOf(b), '999999999999']) {
      expect(await refused(a, 'INSERT INTO spend_alert_recording (organization_id, aws_account_id) VALUES ($1, $2)', [a, account])).toBe('42501');
      expect(await refused(a, 'INSERT INTO spend_alerts (organization_id, aws_account_id, service) VALUES ($1, $2, $3)', [a, account, SERVICE])).toBe('42501');
      expect(await recordSpendAlerts({ organizationId: a, awsAccountId: account }, deps)).toEqual({ outcome: 'failed', code: '42501' });
    }
  });

  it("a day can't join an alert of another service, be in two alerts, or lack a finding", async () => {
    await finding(a, '2026-12-28', { severity: 'low' });
    await finding(a, '2026-12-28', { severity: 'low', service: 'Amazon RDS' });
    const day = (service: string, date: string) => refused(a,
      `INSERT INTO spend_alert_days (organization_id, aws_account_id, service, usage_day, alert_id, finding_status, severity_now, spend, baseline_median, above_amount, first_detected_at)
       VALUES ($1, $2, $3, $4, $5, 'open', 'high', 1, 1, 1, now())`, [a, accountOf(a), service, date, alertA]);
    expect(await day('Amazon RDS', '2026-12-28')).toBe('23503');
    expect(await day(SERVICE, '2026-12-29')).toBe('23503');
    expect(await day(SERVICE, '2026-12-26')).toBe('23505');
  });

  it("can't choose or move the start, backdate an alert or choose its status, change who it is about, rewrite history or delete", async () => {
    for (const sql of [
      `INSERT INTO spend_alert_recording (organization_id, aws_account_id, started_at) VALUES ('${a}', '${accountOf(a)}', '2020-01-01')`,
      `UPDATE spend_alert_recording SET started_at = '2020-01-01'`,
      `INSERT INTO spend_alerts (organization_id, aws_account_id, service, recorded_at) VALUES ('${a}', '${accountOf(a)}', 'S', '2020-01-01')`,
      // A new alert is always active: its status can't be chosen, not even as 'active'.
      ...['active', 'acknowledged'].map((status) => `INSERT INTO spend_alerts (organization_id, aws_account_id, service, status) VALUES ('${a}', '${accountOf(a)}', 'S', '${status}')`),
      `INSERT INTO spend_alerts (organization_id, aws_account_id, service, status, resolved_at) VALUES ('${a}', '${accountOf(a)}', 'S', 'resolved', now())`,
      `UPDATE spend_alerts SET recorded_at = '2020-01-01'`, `UPDATE spend_alerts SET service = 'S'`, `UPDATE spend_alerts SET aws_account_id = '999999999999'`,
      `UPDATE spend_alert_days SET alert_id = gen_random_uuid()`, `UPDATE spend_alert_events SET note = 'x'`,
      ...TABLES.flatMap((t) => [`DELETE FROM ${t}`, `TRUNCATE ${t} CASCADE`]),
    ]) expect([sql, await refused(a, sql)]).toEqual([sql, '42501']);
  });

  it('only a person resolves, only DevControl closes, and a system event names nobody', async () => {
    const u = await person(a);
    const event = (columns: string, values: string) => refused(a, `INSERT INTO spend_alert_events (organization_id, alert_id, event, actor_type${columns}) VALUES ('${a}', '${alertA}', ${values})`);
    expect(await event(', from_status, to_status', `'resolved', 'system', 'active', 'resolved'`)).toBe('23514');
    expect(await event(', from_status, to_status', `'closed', 'user', 'active', 'closed'`)).toBe('23514');
    expect(await event(', actor_user_id, to_status', `'recorded', 'system', '${u}', 'active'`)).toBe('23514');
    expect(await refused(a, `UPDATE spend_alerts SET status = 'closed' WHERE id = $1`, [alertA])).toBe('23514');
    expect(await refused(a, `UPDATE spend_alerts SET status = 'resolved' WHERE id = $1`, [alertA])).toBe('23514');
    // Everything a closed alert needs but the reason.
    expect(await refused(a, `UPDATE spend_alerts SET status = 'closed', status_before_close = 'active', closed_at = now() WHERE id = $1`, [alertA])).toBe('23514');
    // History says what changed: never from a status to the same one.
    expect(await event(', from_status, to_status', `'reopened', 'system', 'active', 'active'`)).toBe('23514');
  });
});

describe('a failure here stays here', () => {
  it('a broken pass is rolled back whole, logs one code and nothing else', async () => {
    const o = await recording();
    for (const d of ['2026-12-20', '2026-12-25']) await finding(o, d);
    const from = logs.length;
    const spy = jest.spyOn(repo, 'insertSystemEvent').mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(Object.assign(new Error(`Key (aws_account_id)=(${accountOf(o)}) ${SERVICE} 200.00 pat@example.com`), { code: '23505' }));
    expect(await pass(o)).toEqual({ outcome: 'failed', code: '23505' });
    spy.mockRestore();
    expect(await alerts(o)).toEqual([]);
    expect(logs.slice(from)).toEqual([`[spend-alerts] org ${o}: nothing recorded (23505)`]);
    expect(await recordSpendAlerts({ organizationId: o, awsAccountId: accountOf(o) }, { ...deps, source: { connect: async () => { throw new Error('secret host'); } } })).toEqual({ outcome: 'failed', code: 'unexpected' });
    await pass(o);
    expect(await short(o)).toEqual(['12-20: active', '12-25: active']);
  });
});

describe('the three call points, through the real detector', () => {
  const END = '2026-12-27';
  const trend = (spike: number): CostTrendPoint[] => {
    const later = [1, 2, 3, 4].map((k) => addDays(END, k));
    const values = [...Array.from({ length: 59 }, (_, i) => 10 + ((i * 7) % 5) / 10), spike, 999, 999, 999, 999];
    return trendPoints(later[3], { [SERVICE]: values }, { [later[0]]: 'updating', [later[1]]: 'not_reported', [later[2]]: 'not_reported', [later[3]]: 'not_reported' });
  };
  let tick = 0;
  const clock = () => new Date(NOW.getTime() + (tick += 1));
  const account = (o: string) => ({ id: o, org_id: o, account_id: accountOf(o), role_arn: 'r' }) as unknown as AwsAccountRow;
  const record = (input: { organizationId: string; awsAccountId: string }) => recordSpendAlerts(input, deps);
  const piggyback = (o: string, spike: number, recordAlerts = record as never) => new Promise((done) => {
    createCostAnomalyPiggyback({ source: app, now: clock, log: () => undefined, enabled: () => true, recordAlerts, onDone: done })(
      { organizationId: o, account: account(o), series: trend(spike), fetchedAt: NOW.toISOString() } as never);
  });
  const daily = (o: string, over = {}) => runCostAnomalyDaily({
    source: app, enabled: () => true, now: clock, log: () => undefined, listOrganizations: async () => [o], listAccounts: async () => [account(o)],
    inAccount: ((_s: unknown, _o: unknown, _c: unknown, fn: (x: AwsAccountRow) => unknown) => fn(account(o))) as never,
    fetchTrend: async () => ({ series: trend(500), account: account(o), fetchedAt: NOW.toISOString() }), fetchCredits: async () => [], recordAlerts: record as never, ...over,
  });
  const findings = async (o: string) => (await admin.query('SELECT status, severity FROM cost_anomaly_days WHERE organization_id = $1', [o])).rows;

  it('after a cost request: recorded, then closed when AWS lowers the figure, then reopened', async () => {
    const o = await recording();
    expect(await piggyback(o, 500)).toMatchObject({ outcome: 'ok', inserted: 1 });
    expect(await short(o)).toEqual(['12-27: active']);
    await piggyback(o, 10);
    expect(await short(o)).toEqual(['12-27: closed (aws_revised)']);
    await piggyback(o, 500);
    expect(await short(o)).toEqual(['12-27: active']);
  });

  it('a failing recorder leaves the detection run as it is; the daily run catches up although detection ran today', async () => {
    const o = await recording();
    const broken = ((input: never) => recordSpendAlerts(input, { ...deps, source: { connect: async () => { throw new Error('down'); } } })) as never;
    expect(await piggyback(o, 500, broken)).toMatchObject({ outcome: 'ok', inserted: 1 });
    expect([await findings(o), await alerts(o)]).toEqual([[{ status: 'open', severity: 'high' }], []]);
    expect(await daily(o)).toMatchObject({ ran: true, summary: { detectionSkipped: 1, detectionRuns: 0, creditReads: 1, errors: 0 } });
    expect(await short(o)).toEqual(['12-27: active']);
    const other = await recording();
    expect(await daily(other, { recordAlerts: broken })).toMatchObject({ ran: true, summary: { detectionRuns: 1, creditReads: 1, errors: 0 } });
    expect(await findings(other)).toHaveLength(1);
  });

  it("a person's change to a finding closes its alert at once, and stands when recording fails", async () => {
    const o = await recording();
    const u = await person(o);
    await finding(o, '2026-12-26');
    await finding(o, '2026-12-20');
    await pass(o);
    const verify = jest.spyOn(authService, 'verifyToken').mockReturnValue({ userId: u, email: 'x@example.com', organizationId: o, role: 'member', type: 'access' } as never);
    let recorded: Promise<unknown> = Promise.resolve();
    let broken = false;
    const router = createCostAnomaliesRoutes({ source: app, enabled: () => true,
      recordAlerts: (input) => { recorded = recordSpendAlerts(input, broken ? { ...deps, source: { connect: async () => { throw new Error('down'); } } } : deps); } });
    const server = http.createServer(express().use(express.json()).use('/f', router));
    await new Promise<void>((r) => server.listen(0, r));
    const ids = Object.fromEntries((await admin.query(`SELECT to_char(usage_day, 'MM-DD') AS d, id::text AS id FROM cost_anomaly_days WHERE organization_id = $1`, [o])).rows.map((r) => [r.d, r.id]));
    const act = (id: string, action: string) => fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/f/${id}/${action}`,
      { method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: '{}' });
    try {
      expect((await act(ids['12-26'], 'acknowledge')).status).toBe(200);
      await recorded;
      expect(await short(o)).toEqual(['12-20: active', '12-26: active']);
      expect((await act(ids['12-26'], 'resolve')).status).toBe(200);
      await recorded;
      expect(await short(o)).toEqual(['12-20: active', '12-26: closed (finding_resolved)']);
      broken = true;
      expect((await act(ids['12-20'], 'not-anomaly')).status).toBe(200);
      expect(await recorded).toEqual({ outcome: 'failed', code: 'unexpected' });
      expect((await admin.query(`SELECT status FROM cost_anomaly_days WHERE id = $1`, [ids['12-20']])).rows[0].status).toBe('not_anomaly');
      await pass(o);
      expect(await short(o)).toEqual(['12-20: closed (finding_not_anomaly)', '12-26: closed (finding_resolved)']);
    } finally {
      verify.mockRestore();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('a workspace deleted while a pass waits gets nothing', async () => {
    const o = await recording();
    await finding(o, '2026-12-26');
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE', [o]);
      const waiting = pass(o);
      await new Promise((r) => setTimeout(r, 150));
      await c.query('UPDATE organizations SET deleted_at = now() WHERE id = $1', [o]);
      await c.query('COMMIT');
      expect(await waiting).toEqual({ outcome: 'workspace_not_active' });
    } finally { c.release(); }
    expect(await alerts(o)).toEqual([]);
  });

  it("a pass waits for a detection run of the same account, and doesn't for another's", async () => {
    const [o, other] = [await recording(), await recording()];
    let waited = false;
    await withOrgTransaction(app, o, async (c) => {
      await findingsRepo.lockAccount(c, o, accountOf(o));
      const held = pass(o).then(() => { waited = true; });
      await pass(other);
      await new Promise((r) => setTimeout(r, 100));
      expect(waited).toBe(false);
      void held;
    });
    await pass(o);
    await new Promise((r) => setTimeout(r, 50));
    expect(waited).toBe(true);
  });
});

describe('the log', () => {
  it('no line written in this whole file holds an account, a service, an amount or an address', () => {
    expect(logs.length).toBeGreaterThan(5);
    for (const l of logs) {
      const rest = l.replace(/org [0-9a-f-]{36}:/, '');
      expect(rest).not.toMatch(/[0-9]{12}|amazon|@|\$|[0-9]\.[0-9]/i);
    }
    for (const account of accounts.values()) expect(logs.join('\n')).not.toContain(account);
  });
});
