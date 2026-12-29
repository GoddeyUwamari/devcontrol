/**
 * /api/cost-anomalies over HTTP against live Postgres. The application pool
 * here connects as the test superuser, which BYPASSES row level security: so
 * every cross-organization refusal below is proven by the routes' and the
 * repository's own organization filters (the RLS layer is proven separately,
 * as devcontrol, in cost-anomalies.db.test.ts).
 *
 * Only authService.verifyToken is stubbed (to choose the caller); the role
 * and plan a gate sees are the database's. Placeholder account ids only.
 */
import express from 'express';
import http from 'http';
import { Pool } from 'pg';
import { createCostAnomaliesRoutes } from '../cost-anomalies.routes';
import { errorHandler } from '../../middleware/error-handler';
import { authService } from '../../services/auth.service';
import { pool as appPool } from '../../config/database';
import { CREDIT_NOTE } from '../../config/cost-anomalies';
import { runDetection } from '../../services/cost-anomalies/detector';
import { addDays } from '../../services/cost-anomalies/rule';
import * as repo from '../../repositories/cost-anomalies.repository';
import { trendPoints, Values } from '../../services/cost-anomalies/__tests__/fixtures';

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const db = new Pool({ ...dbConfig(), max: 3 });
const ACCOUNT = '123456789012';
const OTHER_ACCOUNT = '111122223333';
/** An account ID as a member who is not an owner reads it (PR-P). */
const asViewer = (id: string) => `…${id.slice(-4)}`;
const END = '2026-11-27';
const FETCHED_AT = '2026-12-01T20:00:00.000Z';
const orgIds: string[] = [];
const userIds: string[] = [];
const suffix = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let enabled = true;
let server: http.Server;
let baseUrl = '';

type Org = { id: string; owner: string; member: string; viewer: string };

async function makeOrg(tier: string): Promise<Org> {
  const s = suffix();
  const id = (await db.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, $2, 'active') RETURNING id::text AS id`,
    [`ca-routes-${s}`, tier])).rows[0].id as string;
  orgIds.push(id);
  const users = {} as Record<'owner' | 'member' | 'viewer', string>;
  for (const role of ['owner', 'member', 'viewer'] as const) {
    const u = (await db.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'CA Route') RETURNING id::text AS id`, [`ca-routes-${role}-${suffix()}@example.com`])).rows[0].id;
    userIds.push(u);
    await db.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, $3, NOW(), true)`, [id, u, role]);
    users[role] = u;
  }
  return { id, ...users };
}

function trend(services: Record<string, Values>) {
  return trendPoints(END, services);
}
function spiky(spikes: Record<number, number>): Values {
  const s: Values = Array.from({ length: 60 }, (_, i) => 10 + ((i * 7) % 5) / 10);
  for (const [back, amount] of Object.entries(spikes)) s[59 - Number(back)] = amount;
  return s;
}
const flatZero = (jumpBack: number, to: number): Values => Array.from({ length: 60 }, (_, i) => (i === 0 ? 0.02 : i === 59 - jumpBack ? to : 0));

async function seed(orgId: string, services: Record<string, Values>, account = ACCOUNT) {
  const r = await runDetection({ source: db, now: () => new Date(), log: () => undefined }, {
    // The fixtures' fetch time (END + 4 days, 20:00 UTC), never the real date: which days count as finished follows it (AWS lag guard).
    organizationId: orgId, account: { account_id: account }, series: trend(services), fetchedAt: FETCHED_AT, trigger: 'daily',
  });
  if (r.outcome !== 'ok') throw new Error(`seed failed: ${JSON.stringify(r)}`);
}

async function dayIds(orgId: string): Promise<Array<{ id: string; service: string; day: string; status: string; account: string }>> {
  return (await db.query(
    `SELECT id::text AS id, service, to_char(usage_day, 'YYYY-MM-DD') AS day, status, aws_account_id AS account FROM cost_anomaly_days
      WHERE organization_id = $1 ORDER BY aws_account_id, service, usage_day`, [orgId])).rows;
}

function send(org: Org, userId: string, method: string, path: string, body?: unknown) {
  jest.spyOn(authService, 'verifyToken').mockReturnValue({
    userId, email: 'token-claim@example.com', organizationId: org.id, role: 'owner', type: 'access',
  } as unknown as ReturnType<typeof authService.verifyToken>);
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

let pro: Org;
let other: Org;
let free: Org;
let starter: Org;
let enterprise: Org;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/cost-anomalies', createCostAnomaliesRoutes({ enabled: () => enabled }));
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/cost-anomalies`;

  pro = await makeOrg('pro');
  other = await makeOrg('pro');
  free = await makeOrg('free');
  starter = await makeOrg('starter');
  enterprise = await makeOrg('enterprise');
  await seed(pro.id, { Steady: spiky({}), Spiky: spiky({ 0: 30, 1: 31, 2: 32, 8: 160 }), Credited: flatZero(1, 40), NoCredit: flatZero(1, 40) });
  await seed(pro.id, { Spiky: spiky({ 3: 70 }) }, OTHER_ACCOUNT);
  await seed(other.id, { Spiky: spiky({ 0: 30, 1: 31, 2: 32, 8: 160 }) });
  await seed(free.id, { Spiky: spiky({ 0: 30 }) });
  // A credit-evidence read for the pro organization: Credit lines for "Credited" only.
  const runId = (await db.query(
    `INSERT INTO cost_anomaly_runs (organization_id, aws_account_id, kind, run_trigger, utc_day, started_at, finished_at, outcome, rule_version, months_from, months_to)
     VALUES ($1, $2, 'credit_evidence', 'daily', CURRENT_DATE, now(), now(), 'ok', 'spend-median14-v1', '2026-08-01', '2026-12-02') RETURNING id::text AS id`,
    [pro.id, ACCOUNT])).rows[0].id;
  await repo.upsertCreditEvidence(db, pro.id, ACCOUNT, runId, { from: '2026-08-01', to: '2026-12-02' }, new Date(), [
    { service: 'Credited', creditLinesRecorded: true, lastCreditMonth: '2026-10-01' },
    { service: 'NoCredit', creditLinesRecorded: false, lastCreditMonth: null },
  ]);
});

afterEach(() => {
  enabled = true;
  jest.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.query('DELETE FROM audit_logs WHERE organization_id = ANY($1)', [orgIds]).catch(() => undefined);
  await db.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [orgIds]);
  await db.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await db.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  await db.end();
  await appPool.end();
});

const ROUTES = (id: string): Array<[string, string, unknown?]> => [
  ['GET', '/'],
  ['GET', `/${id}`],
  ['POST', `/${id}/acknowledge`, {}],
  ['POST', `/${id}/resolve`, {}],
  ['POST', `/${id}/not-anomaly`, {}],
];

describe('the Pro gate is enforced server-side on every route', () => {
  it.each(['free', 'starter'])('%s: every route answers 402 TIER_REQUIRED and changes nothing (flag on or off)', async (tier) => {
    const org = tier === 'free' ? free : starter;
    const before = await dayIds(free.id);
    const target = before[0]?.id ?? '00000000-0000-4000-8000-000000000000';
    for (const flag of [true, false]) {
      enabled = flag;
      for (const [method, path, body] of ROUTES(target)) {
        const res = await send(org, org.owner, method, path, body);
        expect({ path, status: res.status }).toEqual({ path, status: 402 });
        expect(await res.json()).toMatchObject({ code: 'TIER_REQUIRED', details: { requiredTier: 'pro' } });
      }
    }
    expect(await dayIds(free.id)).toEqual(before);
  });

  it('Pro and Enterprise pass the gate', async () => {
    expect((await send(pro, pro.viewer, 'GET', '/')).status).toBe(200);
    expect((await send(enterprise, enterprise.viewer, 'GET', '/')).status).toBe(200);
  });

  it('no token: 401 before anything else', async () => {
    const res = await fetch(`${baseUrl}/`);
    expect(res.status).toBe(401);
  });
});

describe('feature flag off', () => {
  it('every route answers 503 COST_ANOMALIES_NOT_ENABLED and no new table is touched', async () => {
    const source = { connect: jest.fn() };
    const app = express();
    app.use(express.json());
    app.use('/x', createCostAnomaliesRoutes({ enabled: () => false, source: source as never }));
    const s = http.createServer(app);
    await new Promise<void>((resolve) => s.listen(0, resolve));
    const url = `http://127.0.0.1:${(s.address() as { port: number }).port}/x`;
    try {
      const [d] = await dayIds(pro.id);
      for (const [method, path, body] of ROUTES(d.id)) {
        jest.spyOn(authService, 'verifyToken').mockReturnValue({ userId: pro.owner, email: 'x@example.com', organizationId: pro.id, role: 'owner', type: 'access' } as never);
        const res = await fetch(`${url}${path}`, { method, headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
        expect({ path, status: res.status, body: await res.json() }).toEqual({
          path, status: 503, body: { success: false, code: 'COST_ANOMALIES_NOT_ENABLED', error: 'Spend anomaly detection is not enabled.' },
        });
      }
      expect(source.connect).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });
});

describe('GET / (list)', () => {
  it('only the caller\'s organization; days and computed groups of consecutive days', async () => {
    const res = await send(pro, pro.viewer, 'GET', '/?period=30');
    expect(res.status).toBe(200);
    const { data } = await res.json();
    const mine = new Set((await dayIds(pro.id)).map((d) => d.id));
    expect(data.days.length).toBeGreaterThan(0);
    expect(data.days.every((d: { id: string }) => mine.has(d.id))).toBe(true);
    const spiky = data.groups.filter((g: any) => g.service === 'Spiky' && g.awsAccountId === asViewer(ACCOUNT));
    expect(spiky.map((g: any) => [g.firstDay, g.lastDay, g.dayIds.length, g.severity, g.status])).toEqual([
      [addDays(END, -2), END, 3, 'low', 'open'],
      [addDays(END, -8), addDays(END, -8), 1, 'high', 'open'],
    ]);
    expect(data.period).toEqual({ days: 30, fromDay: addDays(END, -29), throughDay: END });
    expect(data.coverage.map((c: any) => c.awsAccountId).sort()).toEqual([OTHER_ACCOUNT, ACCOUNT].map(asViewer).sort());
    expect(data.coverage.find((c: any) => c.awsAccountId === asViewer(ACCOUNT)).lastSuccessfulDetection).toMatchObject({ outcome: 'ok', finishedThrough: END });
  });

  it('filters: account, service, severity, period, status (withdrawn only when asked); bad input 400', async () => {
    const get = async (q: string) => (await (await send(pro, pro.viewer, 'GET', `/?${q}`)).json()).data;
    expect((await get(`account=${OTHER_ACCOUNT}`)).days.map((d: any) => [d.awsAccountId, d.service, d.usageDay])).toEqual([[asViewer(OTHER_ACCOUNT), 'Spiky', addDays(END, -3)]]);
    expect((await get('service=Credited')).days.map((d: any) => d.service)).toEqual(['Credited']);
    expect((await get('severity=high')).days.map((d: any) => d.usageDay)).toEqual([addDays(END, -8)]);
    expect((await get('period=7')).days.every((d: any) => d.usageDay >= addDays(END, -6))).toBe(true);
    expect((await get('period=7')).days.some((d: any) => d.usageDay === addDays(END, -8))).toBe(false);
    expect((await get('status=withdrawn')).days).toEqual([]);
    for (const bad of ['status=deleted', 'severity=critical', 'account=12', 'period=45', 'status=open&status=resolved', `service=${'x'.repeat(300)}`,
      'service=%00', 'service=Amazon%00EC2', 'service=a%1Fb', 'service=a%7Fb', 'status=open%00']) {
      expect((await send(pro, pro.viewer, 'GET', `/?${bad}`)).status).toBe(400);
    }
  });
});

describe('GET /:id (detail)', () => {
  it('the group\'s days with evidence, the 30-day chart, history; credit note only where Credit lines were recorded', async () => {
    const days = await dayIds(pro.id);
    const spikyLatest = days.find((d) => d.service === 'Spiky' && d.day === END && d.account === ACCOUNT)!;
    const { data } = await (await send(pro, pro.viewer, 'GET', `/${spikyLatest.id}`)).json();
    expect(data.group.days.map((d: any) => d.usageDay)).toEqual([addDays(END, -2), addDays(END, -1), END]);
    expect(data.day).toMatchObject({ id: spikyLatest.id, ruleVersion: 'spend-median14-v1', baselineDates: expect.arrayContaining([addDays(END, -14)]) });
    expect(Object.keys(data.day.checks).sort()).toEqual(['dollarFloor', 'monthStart', 'noise', 'percentFloor', 'sameWeekday']);
    expect(data.chart).toHaveLength(30);
    expect(data.chart[29]).toMatchObject({ date: END, spend: 30 });
    expect(data.history.length).toBe(3);
    // Spiky was not in the latest credit read: unknown, never "no credits".
    expect(data.creditEvidence).toEqual({ state: 'unknown' });
    expect(data.creditNote).toBeNull();

    const credited = days.find((d) => d.service === 'Credited')!;
    const c = (await (await send(pro, pro.viewer, 'GET', `/${credited.id}`)).json()).data;
    expect(c.day).toMatchObject({ baseline: 0, abovePct: null });
    expect(c.creditEvidence).toMatchObject({ state: 'recorded', lastCreditMonth: '2026-10-01' });
    expect(c.creditNote).toBe(CREDIT_NOTE);

    // Same $0 -> $40 jump, no Credit lines recorded: no note. Near-zero spend never implies credits.
    const noCredit = days.find((d) => d.service === 'NoCredit')!;
    const n = (await (await send(pro, pro.viewer, 'GET', `/${noCredit.id}`)).json()).data;
    expect(n.day).toMatchObject({ baseline: 0, abovePct: null });
    expect(n.creditEvidence.state).toBe('not_recorded');
    expect(n.creditNote).toBeNull();
  });

  it('another account (no credit read for it): evidence unknown, no note', async () => {
    const d = (await dayIds(pro.id)).find((x) => x.account === OTHER_ACCOUNT)!;
    const { data } = await (await send(pro, pro.viewer, 'GET', `/${d.id}`)).json();
    expect(data.creditEvidence).toEqual({ state: 'unknown' });
    expect(data.creditNote).toBeNull();
  });

  it('the latest credit read failed: evidence unknown and no note, even though an earlier read recorded credits', async () => {
    const org = await makeOrg('pro');
    await seed(org.id, { Credited: flatZero(1, 40) });
    const read = async (outcome: 'ok' | 'failed', minutesAgo: number) => (await db.query(
      `INSERT INTO cost_anomaly_runs (organization_id, aws_account_id, kind, run_trigger, utc_day, started_at, finished_at, outcome, error_code, rule_version, months_from, months_to)
       VALUES ($1, $2, 'credit_evidence', 'daily', CURRENT_DATE, now() - make_interval(mins => $3), now() - make_interval(mins => $3), $4, $5, 'spend-median14-v1', '2026-08-01', '2026-12-02')
       RETURNING id::text AS id`, [org.id, ACCOUNT, minutesAgo, outcome, outcome === 'failed' ? 'credit_read_failed' : null])).rows[0].id;
    const ok = await read('ok', 60);
    await repo.upsertCreditEvidence(db, org.id, ACCOUNT, ok, { from: '2026-08-01', to: '2026-12-02' }, new Date(), [
      { service: 'Credited', creditLinesRecorded: true, lastCreditMonth: '2026-10-01' },
    ]);
    const [d] = await dayIds(org.id);
    expect((await (await send(org, org.viewer, 'GET', `/${d.id}`)).json()).data.creditNote).toBe(CREDIT_NOTE);
    await read('failed', 1);
    const { data } = await (await send(org, org.viewer, 'GET', `/${d.id}`)).json();
    expect(data.creditEvidence).toEqual({ state: 'unknown' });
    expect(data.creditNote).toBeNull();
  });

  it('the history reader never returns another organization\'s history, even when handed its day id (review RV5)', async () => {
    const theirs = (await dayIds(other.id))[0].id;
    // This pool is a superuser (no row level security): only the query's own organization filter stands here.
    expect((await repo.historyFor(db, other.id, [theirs])).length).toBeGreaterThan(0);
    expect(await repo.historyFor(db, pro.id, [theirs])).toEqual([]);
  });

  it('another organization\'s id, an unknown id and a non-UUID all answer 404 with the same body', async () => {
    const theirs = (await dayIds(other.id))[0].id;
    for (const id of [theirs, '00000000-0000-4000-8000-000000000000', 'not-a-uuid', "1' OR '1'='1"]) {
      const res = await send(pro, pro.owner, 'GET', `/${encodeURIComponent(id)}`);
      expect({ id, status: res.status, body: await res.json() }).toEqual({ id, status: 404, body: { success: false, error: 'Not found' } });
    }
  });
});

describe('status actions', () => {
  it('acknowledge -> resolve -> not_anomaly, each recorded with the acting user', async () => {
    const org = await makeOrg('pro');
    await seed(org.id, { S: spiky({ 0: 45 }) });
    const [d] = await dayIds(org.id);
    const ack = await send(org, org.member, 'POST', `/${d.id}/acknowledge`, { note: 'checking the batch job' });
    expect(ack.status).toBe(200);
    expect((await ack.json()).data.day).toMatchObject({ id: d.id, status: 'acknowledged' });
    expect((await send(org, org.owner, 'POST', `/${d.id}/resolve`, {})).status).toBe(200);
    expect((await send(org, org.member, 'POST', `/${d.id}/not-anomaly`)).status).toBe(200);
    const { rows } = await db.query(
      `SELECT actor_type, actor_user_id::text AS actor, from_status, to_status, reason, note FROM cost_anomaly_status_history
        WHERE organization_id = $1 ORDER BY created_at, id`, [org.id]);
    expect(rows).toEqual([
      { actor_type: 'system', actor: null, from_status: null, to_status: 'open', reason: 'detected', note: null },
      { actor_type: 'user', actor: org.member, from_status: 'open', to_status: 'acknowledged', reason: 'acknowledged', note: 'checking the batch job' },
      { actor_type: 'user', actor: org.owner, from_status: 'acknowledged', to_status: 'resolved', reason: 'resolved', note: null },
      { actor_type: 'user', actor: org.member, from_status: 'resolved', to_status: 'not_anomaly', reason: 'not_anomaly', note: null },
    ]);
    expect((await db.query(`SELECT status_changed_by::text AS by FROM cost_anomaly_days WHERE id = $1`, [d.id])).rows[0].by).toBe(org.member);
  });

  it('invalid transitions answer 409 with the current status; a withdrawn finding refuses every action', async () => {
    const org = await makeOrg('pro');
    await seed(org.id, { S: spiky({ 0: 45 }), W: spiky({ 1: 45 }) });
    const [s, w] = await dayIds(org.id);
    expect((await send(org, org.owner, 'POST', `/${s.id}/resolve`)).status).toBe(200);
    const again = await send(org, org.owner, 'POST', `/${s.id}/acknowledge`);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: 'INVALID_TRANSITION', status: 'resolved' });
    // W's day is revised away by AWS: withdrawn.
    await seed(org.id, { S: spiky({ 0: 45 }), W: spiky({}) });
    expect((await dayIds(org.id)).find((d) => d.id === w.id)!.status).toBe('withdrawn');
    for (const action of ['acknowledge', 'resolve', 'not-anomaly']) {
      const res = await send(org, org.owner, 'POST', `/${w.id}/${action}`);
      expect({ action, status: res.status }).toEqual({ action, status: 409 });
    }
    // No route sets 'withdrawn' or any other status.
    for (const path of [`/${s.id}/withdraw`, `/${s.id}/open`, `/${s.id}/status`]) {
      expect((await send(org, org.owner, 'POST', path, { status: 'withdrawn' })).status).toBe(404);
    }
  });

  it('cross-organization acknowledge, resolve and not_anomaly answer 404 and change nothing', async () => {
    const theirs = await dayIds(other.id);
    for (const action of ['acknowledge', 'resolve', 'not-anomaly']) {
      const res = await send(pro, pro.owner, 'POST', `/${theirs[0].id}/${action}`);
      expect({ action, status: res.status, body: await res.json() }).toEqual({ action, status: 404, body: { success: false, error: 'Not found' } });
    }
    expect(await dayIds(other.id)).toEqual(theirs);
    expect((await db.query(`SELECT count(*)::int AS n FROM cost_anomaly_status_history WHERE organization_id = $1 AND actor_type = 'user'`, [other.id])).rows[0].n).toBe(0);
  });

  it('a viewer cannot change a status (403); a bad note is refused (400)', async () => {
    const [d] = await dayIds(pro.id);
    const res = await send(pro, pro.viewer, 'POST', `/${d.id}/acknowledge`);
    expect(res.status).toBe(403);
    expect((await send(pro, pro.member, 'POST', `/${d.id}/acknowledge`, { note: 'x'.repeat(501) })).status).toBe(400);
    expect((await send(pro, pro.member, 'POST', `/${d.id}/acknowledge`, { note: 42 })).status).toBe(400);
    for (const note of ['bad\u0000byte', '\u0000', 'bell\u0007', 'esc\u001b[0m', 'del\u007f']) {
      expect({ note, status: (await send(pro, pro.member, 'POST', `/${d.id}/acknowledge`, { note })).status }).toEqual({ note, status: 400 });
    }
    expect((await dayIds(pro.id))[0].status).toBe(d.status);
  });

  it('a note may carry line breaks and tabs', async () => {
    const org = await makeOrg('pro');
    await seed(org.id, { S: spiky({ 0: 45 }) });
    const [d] = await dayIds(org.id);
    expect((await send(org, org.member, 'POST', `/${d.id}/acknowledge`, { note: 'line one\nline two\r\n\tindented' })).status).toBe(200);
    expect((await db.query(`SELECT note FROM cost_anomaly_status_history WHERE anomaly_day_id = $1 AND actor_type = 'user'`, [d.id])).rows)
      .toEqual([{ note: 'line one\nline two\r\n\tindented' }]);
  });
});

describe('errors', () => {
  it('a database failure answers a generic 500, never its message', async () => {
    const source = { connect: async () => { throw new Error('password authentication failed for user "secret-host-name"'); } };
    const app = express();
    app.use(express.json());
    app.use('/x', createCostAnomaliesRoutes({ enabled: () => true, source: source as never }));
    const s = http.createServer(app);
    await new Promise<void>((resolve) => s.listen(0, resolve));
    const url = `http://127.0.0.1:${(s.address() as { port: number }).port}/x`;
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      jest.spyOn(authService, 'verifyToken').mockReturnValue({ userId: pro.owner, email: 'x@example.com', organizationId: pro.id, role: 'owner', type: 'access' } as never);
      const res = await fetch(`${url}/`, { headers: { Authorization: 'Bearer t' } });
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({ success: false, error: 'Something went wrong' });
      expect(text).not.toMatch(/secret|password/);
      expect(JSON.stringify(errors.mock.calls)).not.toMatch(/secret-host-name/);
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });
});
