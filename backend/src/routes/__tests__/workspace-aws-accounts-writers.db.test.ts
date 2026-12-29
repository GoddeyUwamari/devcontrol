/**
 * The two writers of workspace_aws_accounts (multi-account S2-1): connect, over
 * the real route (real authenticate middleware, real database; STS, IAM, the
 * permission probes and the discovery kickoff stubbed), and workspace deletion,
 * through the real service: the route is refused by FD-18. The migration, the
 * reconciliation and the application role are in
 * services/__tests__/workspace-aws-accounts-migration.test.ts. Placeholders only.
 */
import express from 'express';
import http from 'http';
import { Pool, PoolClient } from 'pg';
import awsRoutes, { connectTestHooks, resetConnectTestHooks } from '../aws.routes';
import { pool as appPool } from '../../config/database';
import { authService } from '../../services/auth.service';
import { organizationService } from '../../services/organization.service';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import { AWS_CONNECTION_LOCK_KEY_SQL, lockConnectionShared } from '../../services/aws-connection-fence';
import { ensureSharedFixtureTable } from './shared-fixture-tables';

const mockStsSend = jest.fn();
jest.mock('@aws-sdk/client-sts', () => ({
  STSClient: jest.fn().mockImplementation(() => ({ send: (...args: unknown[]) => mockStsSend(...args) })),
  AssumeRoleCommand: jest.fn().mockImplementation((input: unknown) => input),
}));

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});
const orgIds: string[] = [];
const userIds: string[] = [];
const savedPlatformAccountId = process.env.AWS_ACCOUNT_ID;
const newAccountId = () => String(100000000000 + Math.floor(Math.random() * 899999999999));
const roleArn = (accountId: string) => `arn:aws:iam::${accountId}:role/DevControlRole`;
let server: http.Server;
let baseUrl: string;
let discover: jest.SpyInstance;
let logged: string[];

interface Workspace { orgId: string; userId: string }

async function workspace(): Promise<Workspace> {
  const s = `wa-writers-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const orgId = (await pool.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [s])).rows[0].id;
  orgIds.push(orgId);
  const userId = (await pool.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'WA Writers') RETURNING id`, [`${s}@example.com`])).rows[0].id;
  userIds.push(userId);
  await pool.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'owner', NOW(), true)`, [orgId, userId]);
  return { orgId, userId };
}
async function connect(ws: Workspace, accountId: string, nickname?: unknown) {
  const res = await fetch(`${baseUrl}/accounts`, {
    method: 'POST', headers: { Authorization: `Bearer ${ws.orgId}|${ws.userId}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ roleArn: roleArn(accountId), nickname }) });
  return { status: res.status, body: (await res.json()) as any };
}
const close = (ws: Workspace) => organizationService.deleteOrganization(ws.orgId, ws.userId);

const copies = async (ws: Workspace) => (await pool.query('SELECT * FROM workspace_aws_accounts WHERE organization_id = $1 ORDER BY created_at, aws_account_id', [ws.orgId])).rows;
const connections = async (ws: Workspace) => (await pool.query('SELECT * FROM aws_accounts WHERE org_id = $1', [ws.orgId])).rows;
const deletedAt = async (ws: Workspace) => (await pool.query('SELECT deleted_at FROM organizations WHERE id = $1', [ws.orgId])).rows[0].deleted_at as Date | null;
const known = async (ws: Workspace, accountId: string, state: string, extra = '') => (await pool.query(
  `INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source${extra && ', first_connected_at, disconnected_at, nickname'})
   VALUES ($1, $2, $3, 'billing'${extra}) RETURNING id`, [ws.orgId, accountId, state])).rows[0].id as string;

/** The next app connections fail, or wait, where `intercept` says so. */
function interceptSql(intercept: (sql: string) => unknown): void {
  const connectReal = appPool.connect.bind(appPool) as () => Promise<PoolClient>;
  jest.spyOn(appPool, 'connect').mockImplementation((async () => {
    const client = await connectReal();
    const real = client.query;
    const release = client.release;
    client.query = (async (...args: unknown[]) => {
      await intercept(typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text);
      return (real as (...a: unknown[]) => unknown).apply(client, args);
    }) as never;
    client.release = ((err?: Error) => { client.query = real; client.release = release; return release.call(client, err); }) as never;
    return client;
  }) as never);
}
const waitersForConnectionLock = async (ws: Workspace) => (await pool.query(
  `SELECT count(*)::int AS n FROM pg_locks l WHERE l.locktype = 'advisory' AND NOT l.granted
      AND ((l.classid::bigint << 32) | l.objid::bigint) = (SELECT ${AWS_CONNECTION_LOCK_KEY_SQL})`, [ws.orgId])).rows[0].n as number;

beforeAll(async () => {
  process.env.AWS_ACCOUNT_ID = '123456789012';
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await ensureSharedFixtureTable(pool, 'aws_connect_sessions');
  const app = express();
  app.use(express.json());
  app.use('/api/aws', awsRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api/aws`;
});

afterAll(async () => {
  if (savedPlatformAccountId === undefined) delete process.env.AWS_ACCOUNT_ID;
  else process.env.AWS_ACCOUNT_ID = savedPlatformAccountId;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const table of ['aws_accounts', 'aws_connect_sessions']) await pool.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds]);
  await pool.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  await pool.end();
});

beforeEach(() => {
  logged = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); });
  }
  jest.spyOn(authService, 'verifyToken').mockImplementation(((token: string) => {
    const [organizationId, userId] = token.split('|');
    return { userId, email: 'wa-writers@example.com', organizationId, role: 'owner', type: 'access' };
  }) as never);
  mockStsSend.mockReset().mockResolvedValue({ Credentials: { AccessKeyId: 'ASIAEXAMPLE', SecretAccessKey: 'secret-example', SessionToken: 'token-example' } });
  discover = jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({ errors: [], warnings: [] } as never);
  let clock = 0;
  connectTestHooks.roleCheckPolicy = {
    maxElapsedMs: 20_000, attemptTimeoutMs: 5_000, baseDelayMs: 1_000, maxDelayMs: 8_000,
    random: () => 0.999999, now: () => clock, sleep: async (ms: number) => { clock += ms; },
  };
  connectTestHooks.iam = { send: jest.fn(async () => { throw new Error('stubbed') }) } as never;
  const probe = () => ({ send: jest.fn(async () => ({})) });
  connectTestHooks.probeClients = { ec2: probe(), s3: probe(), lambda: probe(), cloudWatch: probe(), costExplorer: probe(), resourceExplorer: probe() } as never;
});
afterEach(() => { resetConnectTestHooks(); jest.restoreAllMocks(); });

const SAVE_FAILED = { status: 500, body: { success: false, code: 'SAVE_FAILED', reference: expect.stringMatching(/^DC-[B-Z]{12}$/),
  message: expect.stringMatching(/^Your AWS account was validated, but DevControl couldn't save the connection\. Try again\. If it keeps happening, contact support with the reference\. Reference: DC-[B-Z]{12}\.$/) } };
const funnelAndAudit = async (ws: Workspace) => (await pool.query(
  `SELECT (SELECT count(*)::int FROM analytics_events WHERE organization_id = $1 AND event_name = 'aws_connection_completed') AS funnel,
          (SELECT count(*)::int FROM audit_logs WHERE organization_id = $1 AND action = 'aws_account.connected') AS audit`, [ws.orgId])).rows[0];

describe('connect', () => {
  it('T-40, T-44: saves the connection and its row together: connected, primary, the same nickname', async () => {
    const [named, unnamed, bystander] = [await workspace(), await workspace(), await workspace()];
    expect((await connect(bystander, newAccountId(), 'Bystander')).status).toBe(201);
    const before = await copies(bystander);
    for (const [ws, nickname] of [[named, 'Production'], [unnamed, undefined]] as const) {
      const accountId = newAccountId();
      const result = await connect(ws, accountId, nickname);
      expect(result.status).toBe(201);
      // The answer is unchanged: nothing about the new row is in it.
      expect(JSON.stringify(result.body)).not.toMatch(/is_primary|first_seen_source|first_connected_at/);
      const [connection] = await connections(ws);
      const rows = await copies(ws);
      expect(rows).toEqual([expect.objectContaining({
        aws_account_id: accountId, state: 'connected', is_primary: true, nickname: nickname ?? null, disconnected_at: null, first_seen_source: 'connect' })]);
      expect(connection.nickname).toBe(rows[0].nickname);
      // One transaction: both times are its NOW().
      expect(rows[0].first_connected_at).toEqual(connection.connected_at);
    }
    expect(await copies(bystander)).toEqual(before);
  });

  it('T-44: a 300-character nickname is refused as today, and saves neither row', async () => {
    const ws = await workspace();
    expect(await connect(ws, newAccountId(), 'n'.repeat(300))).toEqual(SAVE_FAILED);
    expect([await connections(ws), await copies(ws)]).toEqual([[], []]);
  });

  it('T-41, T-55: a failed write of the row saves no connection, records nothing, starts no scan and logs no account ID or nickname', async () => {
    const ws = await workspace();
    const accountId = newAccountId();
    interceptSql((sql) => { if (/INSERT INTO workspace_aws_accounts/.test(sql)) throw Object.assign(new Error(`planted ${accountId} Secret nickname`), { code: '23514' }); });
    expect(await connect(ws, accountId, 'Secret nickname')).toEqual(SAVE_FAILED);
    expect([await connections(ws), await copies(ws)]).toEqual([[], []]);
    expect(await funnelAndAudit(ws)).toEqual({ funnel: 0, audit: 0 });
    expect(discover).not.toHaveBeenCalled();
    expect(logged.join('\n')).not.toMatch(new RegExp(`${accountId}|Secret nickname`));
  });

  it('T-55: a connect and a closure that work log no account ID or nickname either', async () => {
    const ws = await workspace();
    const accountId = newAccountId();
    expect((await connect(ws, accountId, 'Secret nickname')).status).toBe(201);
    await close(ws);
    expect(logged.join('\n')).not.toMatch(new RegExp(`${accountId}|Secret nickname`));
    expect(await funnelAndAudit(ws)).toEqual({ funnel: 1, audit: 1 });
  });

  it('T-42: a refused connect writes no row: already connected, account in use, workspace closed, role check failed', async () => {
    const [owner, other, denied, gone] = [await workspace(), await workspace(), await workspace(), await workspace()];
    const accountId = newAccountId();
    expect((await connect(owner, accountId)).status).toBe(201);
    const before = await copies(owner);
    expect((await connect(owner, newAccountId())).body.code).toBe('ALREADY_CONNECTED');
    expect((await connect(other, accountId)).body.code).toBe('AWS_ACCOUNT_IN_USE');
    await close(gone);
    expect((await connect(gone, newAccountId())).status).toBe(401);
    mockStsSend.mockRejectedValue(Object.assign(new Error('no'), { name: 'AccessDenied' }));
    expect((await connect(denied, newAccountId())).status).toBeGreaterThanOrEqual(400);
    expect(await copies(owner)).toEqual(before);
    for (const ws of [other, denied, gone]) expect([await connections(ws), await copies(ws)]).toEqual([[], []]);
  });

  it('T-43: an account already known reuses its row and UUID: first time set or kept, end time cleared', async () => {
    const [billed, former] = [await workspace(), await workspace()];
    const [billedAccount, formerAccount] = [newAccountId(), newAccountId()];
    const billedId = await known(billed, billedAccount, 'billing_visible');
    const formerId = await known(former, formerAccount, 'disconnected', `, '2026-11-01T00:00:00Z', '2026-11-20T00:00:00Z', 'Old name'`);
    expect((await connect(billed, billedAccount, 'New')).status).toBe(201);
    expect((await connect(former, formerAccount, 'New')).status).toBe(201);
    expect(await copies(billed)).toEqual([expect.objectContaining({
      id: billedId, state: 'connected', is_primary: true, nickname: 'New', first_connected_at: (await connections(billed))[0].connected_at, first_seen_source: 'billing' })]);
    expect(await copies(former)).toEqual([expect.objectContaining({
      id: formerId, state: 'connected', is_primary: true, nickname: 'New', first_connected_at: new Date('2026-11-01T00:00:00Z'), disconnected_at: null })]);
  });

  it('primary rule: another known account that is not connected never keeps the new connection from being the primary', async () => {
    const ws = await workspace();
    await known(ws, newAccountId(), 'disconnected');
    await known(ws, newAccountId(), 'billing_visible');
    const accountId = newAccountId();
    expect((await connect(ws, accountId)).status).toBe(201);
    expect((await copies(ws)).filter((r) => r.is_primary).map((r) => r.aws_account_id)).toEqual([accountId]);
  });

  it('T-45: two connects at once: one connection and one matching row', async () => {
    const ws = await workspace();
    const holder = await pool.connect();
    let both: Array<ReturnType<typeof connect>>;
    try {
      // Admission lets one connect per workspace in per process; two processes would each let one in.
      await holder.query('BEGIN');
      await lockConnectionShared(holder, ws.orgId);
      connectTestHooks.slots = { tryAcquire: () => ({ ok: true, slot: { release: () => undefined } }) } as never;
      both = [connect(ws, newAccountId()), connect(ws, newAccountId())];
      const deadline = Date.now() + 10_000;
      while ((await waitersForConnectionLock(ws)) < 2) {
        if (Date.now() > deadline) throw new Error('timed out waiting for both connects');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await holder.query('COMMIT');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect((await Promise.all(both!)).map((r) => r.status).sort()).toEqual([201, 409]);
    const [connection] = await connections(ws);
    expect((await copies(ws)).map((r) => [r.aws_account_id, r.state, r.is_primary])).toEqual([[connection.account_id, 'connected', true]]);
  }, 30_000);
});

describe('workspace deletion', () => {
  it('T-34: retires the connection and its row at the same instant; other rows and workspaces are unchanged', async () => {
    const [ws, other] = [await workspace(), await workspace()];
    const accountId = newAccountId();
    await connect(ws, accountId, 'Production');
    await connect(other, newAccountId(), 'Other');
    const billed = newAccountId();
    await known(ws, billed, 'billing_visible');
    const [row] = await copies(ws);
    const before = [await copies(other), await connections(other)];
    await close(ws);
    const at = await deletedAt(ws);
    expect((await connections(ws))[0]).toMatchObject({ status: 'disconnected', disconnected_at: at });
    const after = await copies(ws);
    expect(after.find((r) => r.aws_account_id === accountId)).toEqual({ ...row, state: 'disconnected', is_primary: false, disconnected_at: at, updated_at: at });
    expect(after.find((r) => r.aws_account_id === billed)).toMatchObject({ state: 'billing_visible', disconnected_at: null });
    expect([await copies(other), await connections(other)]).toEqual(before);
    // Closing again changes nothing.
    await close(ws);
    expect(await copies(ws)).toEqual(after);
  });

  it.each([[/UPDATE aws_accounts/], [/UPDATE workspace_aws_accounts/], [/UPDATE organizations SET deleted_at/], [/^COMMIT$/]])(
    'T-34: a failure at %s leaves the workspace open, its connection live and its row connected', async (pattern) => {
      const ws = await workspace();
      await connect(ws, newAccountId());
      const before = [await copies(ws), await connections(ws)];
      let hit = 0;
      interceptSql((sql) => { if (pattern.test(sql)) { hit += 1; throw new Error('planted'); } });
      await expect(close(ws)).rejects.toThrow('planted');
      expect(hit).toBe(1);
      expect(await deletedAt(ws)).toBeNull();
      expect([await copies(ws), await connections(ws)]).toEqual(before);
    });

  it('a missing or already retired row never stops a workspace from closing', async () => {
    const ws = await workspace();
    await connect(ws, newAccountId());
    await pool.query('DELETE FROM workspace_aws_accounts WHERE organization_id = $1', [ws.orgId]);
    await close(ws);
    expect(await deletedAt(ws)).not.toBeNull();
    expect((await connections(ws))[0].status).toBe('disconnected');
    expect(await copies(ws)).toEqual([]);
  });

  it('T-45: a connect and a deletion at once end as a retired pair or as nothing, never one without the other', async () => {
    for (let i = 0; i < 5; i += 1) {
      const ws = await workspace();
      const [connected] = await Promise.all([connect(ws, newAccountId()), close(ws)]);
      expect([201, 401]).toContain(connected.status);
      expect(await deletedAt(ws)).not.toBeNull();
      const pair = [(await connections(ws)).map((r) => r.status), (await copies(ws)).map((r) => r.state)];
      expect(pair).toEqual(connected.status === 201 ? [['disconnected'], ['disconnected']] : [[], []]);
    }
  }, 30_000);
});
