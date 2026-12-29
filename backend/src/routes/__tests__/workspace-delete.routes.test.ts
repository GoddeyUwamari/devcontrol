/**
 * Deleting a workspace (soft-delete PR 1), over HTTP (real authenticate
 * middleware, real database), with STS, the permission probes and the discovery
 * kickoff stubbed. The real delete route is refused by FD-18, which the first
 * test pins; the deletes below go to the real controller on a test-only app:
 *   - the delete and the retirement of its AWS connection are one transaction;
 *   - connect against delete, in both orders;
 *   - lock timeout, deadlock, two deletes at once, a service insert in flight;
 *   - the 400 / 503 / 500 answers, and FD-6's 409.
 * The production constraints are in aws-account-in-use.production-constraints.test.ts.
 * Placeholders only.
 */
import express from 'express';
import http from 'http';
import { Pool, PoolClient } from 'pg';
import awsRoutes, { connectTestHooks, resetConnectTestHooks } from '../aws.routes';
import organizationRoutes from '../organizations.routes';
import { pool as appPool } from '../../config/database';
import { organizationController } from '../../controllers/organization.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { requireOwner } from '../../middleware/rbac.middleware';
import { authService } from '../../services/auth.service';
import { organizationService } from '../../services/organization.service';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import { AWS_CONNECTION_LOCK_KEY_SQL, lockConnectionShared } from '../../services/aws-connection-fence';
import * as fence from '../../services/aws-connection-fence';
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
const suffix = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const accountIdFor = () => String(100000000000 + Math.floor(Math.random() * 899999999999));
const roleArn = (accountId: string) => `arn:aws:iam::${accountId}:role/DevControlRole`;

interface Workspace { orgId: string; userId: string }

async function workspace(): Promise<Workspace> {
  const s = `ws-delete-${suffix()}`;
  const orgId = (await pool.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [s])).rows[0].id;
  orgIds.push(orgId);
  const userId = (await pool.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'WS Delete') RETURNING id`, [`${s}@example.com`])).rows[0].id;
  userIds.push(userId);
  await pool.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'owner', NOW(), true)`, [orgId, userId]);
  return { orgId, userId };
}

async function seedConnection(orgId: string, accountId = accountIdFor(), status = 'active'): Promise<string> {
  await pool.query(
    `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, status, connected_at) VALUES ($1, $2, $3, 'ext-placeholder', $4, NOW())`,
    [orgId, roleArn(accountId), accountId, status]);
  return accountId;
}

const state = async (orgId: string) => (await pool.query(
  `SELECT o.deleted_at, a.status, a.disconnected_at, a.disconnect_requested_at, a.disconnect_requested_by
     FROM organizations o LEFT JOIN aws_accounts a ON a.org_id = o.id WHERE o.id = $1`, [orgId])).rows[0];
const UNCHANGED = { deleted_at: null, status: 'active', disconnected_at: null, disconnect_requested_at: null, disconnect_requested_by: null };

let server: http.Server;
let baseUrl: string;
let closureServer: http.Server;
let closureBaseUrl: string;
let discover: jest.SpyInstance;
const savedPlatformAccountId = process.env.AWS_ACCOUNT_ID;

/** One request as the workspace's owner. The token names the workspace, so concurrent requests can differ. */
async function request(ws: Workspace, method: string, path: string, body?: unknown, base = baseUrl) {
  const res = await fetch(`${base}${path}`, {
    method, headers: { Authorization: `Bearer ${ws.orgId}|${ws.userId}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
/** The real route, where FD-18 refuses. */
const delOnRealRoute = (ws: Workspace) => request(ws, 'DELETE', `/organizations/${ws.orgId}`);
/** The real controller, on the test-only app. */
const del = (ws: Workspace) => request(ws, 'DELETE', `/organizations/${ws.orgId}`, undefined, closureBaseUrl);
const connect = (ws: Workspace, accountId = accountIdFor()) => request(ws, 'POST', '/aws/accounts', { roleArn: roleArn(accountId) });

async function listen(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  const listening = http.createServer(app);
  await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
  const address = listening.address();
  return { server: listening, baseUrl: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api` };
}

/**
 * Test-only: closure is refused in production by FD-18; this exercises #457's controller paths for when closure is re-enabled.
 */
function closureTestApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.delete('/api/organizations/:id', authenticate, requireOwner, organizationController.deleteOrganization.bind(organizationController));
  return app;
}

beforeAll(async () => {
  process.env.AWS_ACCOUNT_ID = '123456789012';
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await ensureSharedFixtureTable(pool, 'aws_connect_sessions');
  const app = express();
  app.use(express.json());
  app.use('/api/aws', awsRoutes);
  app.use('/api/organizations', organizationRoutes);
  ({ server, baseUrl } = await listen(app));
  ({ server: closureServer, baseUrl: closureBaseUrl } = await listen(closureTestApp()));
});

afterAll(async () => {
  if (savedPlatformAccountId === undefined) delete process.env.AWS_ACCOUNT_ID;
  else process.env.AWS_ACCOUNT_ID = savedPlatformAccountId;
  for (const s of [server, closureServer]) await new Promise<void>((resolve) => s.close(() => resolve()));
  for (const table of ['aws_accounts', 'aws_connect_sessions']) await pool.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds]);
  await pool.query('DELETE FROM services WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  await pool.end();
});

let logged: string[];
beforeEach(() => {
  logged = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); });
  }
  jest.spyOn(authService, 'verifyToken').mockImplementation(((token: string) => {
    const [organizationId, userId] = token.split('|');
    return { userId, email: 'ws-delete@example.com', organizationId, role: 'owner', type: 'access' };
  }) as never);
  mockStsSend.mockReset().mockResolvedValue({ Credentials: { AccessKeyId: 'ASIAEXAMPLE', SecretAccessKey: 'secret-example', SessionToken: 'token-example' } });
  discover = jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({
    job_id: 'stub', resources_discovered: 0, resources_updated: 0, resources_deleted: 0, errors: [], warnings: [],
  } as any);
  let clock = 0;
  connectTestHooks.roleCheckPolicy = {
    maxElapsedMs: 20_000, attemptTimeoutMs: 5_000, baseDelayMs: 1_000, maxDelayMs: 8_000,
    random: () => 0.999999, now: () => clock, sleep: async (ms: number) => { clock += ms; },
  };
  // The policy compare too: nothing here reaches AWS.
  connectTestHooks.iam = { send: jest.fn(async () => { throw new Error('stubbed') }) } as never;
  const probe = (reply = {}) => ({ send: jest.fn(async () => reply) });
  connectTestHooks.probeClients = {
    ec2: probe({ Regions: [{ RegionName: 'us-east-1', OptInStatus: 'opt-in-not-required' }] }),
    s3: probe(), lambda: probe(), cloudWatch: probe(), costExplorer: probe(), resourceExplorer: probe(),
  } as never;
});
afterEach(() => {
  resetConnectTestHooks();
  jest.restoreAllMocks();
});

async function until(condition: () => Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const waitersForConnectionLock = async (orgId: string) => (await pool.query(
  `SELECT count(*)::int AS n FROM pg_locks l WHERE l.locktype = 'advisory' AND NOT l.granted
      AND ((l.classid::bigint << 32) | l.objid::bigint) = (SELECT ${AWS_CONNECTION_LOCK_KEY_SQL})`, [orgId])).rows[0].n as number;
/** Whether a session waits for another's transaction to end (a row lock) behind `pid`. */
const waitsBehind = async (pid: number) => (await pool.query(
  `SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))`, [pid])).rows[0].n > 0;
const pidOf = async (c: PoolClient) => (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;

/** The next app connections run `intercept` on each statement before it is sent; it may throw or wait. */
function interceptSql(intercept: (sql: string, client: PoolClient) => unknown): void {
  const connectReal = appPool.connect.bind(appPool) as () => Promise<PoolClient>;
  jest.spyOn(appPool, 'connect').mockImplementation((async () => {
    const client = await connectReal();
    const real = client.query;
    const release = client.release;
    client.query = (async (...args: unknown[]) => {
      await intercept(typeof args[0] === 'string' ? args[0] : (args[0] as { text: string }).text, client);
      return (real as (...a: unknown[]) => unknown).apply(client, args);
    }) as never;
    client.release = ((err?: Error) => { client.query = real; client.release = release; return release.call(client, err); }) as never;
    return client;
  }) as never);
}

describe('DELETE /api/organizations/:id on the real route', () => {
  it('is refused by FD-18: the exact 409, the delete service is never called, nothing changed', async () => {
    const ws = await workspace();
    await seedConnection(ws.orgId);
    const deleteService = jest.spyOn(organizationService, 'deleteOrganization');
    expect(await delOnRealRoute(ws)).toEqual({ status: 409, body: {
      success: false, code: 'WORKSPACE_CLOSURE_UNAVAILABLE',
      error: 'Closing a workspace in the app is temporarily unavailable. Nothing was changed. To close your workspace, contact support at support@getdevcontrol.com.' } });
    expect(deleteService).not.toHaveBeenCalled();
    expect(await state(ws.orgId)).toEqual(UNCHANGED);
  });
});

describe('DELETE /api/organizations/:id: one transaction', () => {
  it('deletes the workspace and retires its connection at the same instant, naming who asked', async () => {
    const ws = await workspace();
    await seedConnection(ws.orgId);
    // Other workspaces, one mid-disconnect: only the deleted workspace's own connection may change.
    const others = [await workspace(), await workspace()];
    await seedConnection(others[0].orgId);
    await seedConnection(others[1].orgId, undefined, 'disconnecting');
    const otherRows = async () => (await pool.query('SELECT * FROM aws_accounts WHERE org_id = ANY($1) ORDER BY org_id', [others.map((o) => o.orgId)])).rows;
    const before = await otherRows();
    expect(before).toHaveLength(2);
    expect(await del(ws)).toEqual({ status: 200, body: { success: true, message: 'Organization deleted successfully' } });
    const after = await state(ws.orgId);
    expect(after).toMatchObject({ status: 'disconnected', disconnect_requested_by: ws.userId });
    expect(after.deleted_at).not.toBeNull();
    for (const at of [after.disconnected_at, after.disconnect_requested_at]) expect(at.getTime()).toBe(after.deleted_at.getTime());
    expect(await otherRows()).toEqual(before);
    expect(await state(others[0].orgId)).toEqual(UNCHANGED);
  });

  it.each([
    ['the connection is retired', /UPDATE aws_accounts/],
    ['the workspace is marked deleted', /UPDATE organizations SET deleted_at/],
    ['the commit', /^COMMIT$/],
  ])('a failure at the point where %s leaves both unchanged, and answers 500 without the error text', async (_label, pattern) => {
    const ws = await workspace();
    await seedConnection(ws.orgId);
    let hit = 0;
    interceptSql((sql) => { if (pattern.test(sql)) { hit += 1; throw new Error('planted secret failure text'); } });
    const result = await del(ws);
    expect(hit).toBeGreaterThan(0);
    expect(result).toEqual({
      status: 500,
      body: { success: false, error: `DevControl couldn't close this workspace. Try again. If it keeps happening, contact support with the reference. Reference: ${result.body.reference}.`, reference: expect.stringMatching(/^DC-[B-Z]{12}$/) },
    });
    expect(await state(ws.orgId)).toEqual(UNCHANGED);
    expect(logged.join('\n')).not.toContain('planted secret');
  });

  it('succeeds with no connection', async () => {
    const ws = await workspace();
    expect((await del(ws)).status).toBe(200);
    expect(await state(ws.orgId)).toMatchObject({ deleted_at: expect.any(Date), status: null });
  });

  it('with services: 400 with the same text as before, nothing changed', async () => {
    const ws = await workspace();
    await seedConnection(ws.orgId);
    await pool.query(`INSERT INTO services (name, template, owner, organization_id) VALUES ($1, 'api', '', $2)`, [`svc-${suffix()}`, ws.orgId]);
    expect(await del(ws)).toEqual({
      status: 400, body: { success: false, error: 'Cannot delete organization with 1 active services. Please delete all services first.' } });
    expect(await state(ws.orgId)).toEqual(UNCHANGED);
  });
});

describe('delete under concurrency', () => {
  it('two deletes at once: both take turns, and the second changes nothing', async () => {
    const ws = await workspace();
    await seedConnection(ws.orgId);
    const holder = await pool.connect();
    let both: Array<ReturnType<typeof del>>;
    try {
      await holder.query('BEGIN');
      await lockConnectionShared(holder, ws.orgId);
      both = [del(ws), del(ws)];
      await until(async () => (await waitersForConnectionLock(ws.orgId)) === 2, 'both deletes to wait');
      await holder.query('COMMIT');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect((await Promise.all(both!)).map((r) => r.status)).toEqual([200, 200]);
    const after = await state(ws.orgId);
    // One transaction wrote everything: a second pass would have moved one of these times.
    expect(after.disconnected_at.getTime()).toBe(after.deleted_at.getTime());
  }, 30_000);

  it('deleting again changes no timestamp', async () => {
    const ws = await workspace();
    await seedConnection(ws.orgId);
    await organizationService.deleteOrganization(ws.orgId, ws.userId);
    const first = await state(ws.orgId);
    await organizationService.deleteOrganization(ws.orgId, ws.userId);
    expect(await state(ws.orgId)).toEqual(first);
  });

  it('a write holding the connection lock too long: 503 WORKSPACE_BUSY, nothing changed', async () => {
    const ws = await workspace();
    await seedConnection(ws.orgId);
    const real = fence.withConnectionChange;
    jest.spyOn(fence, 'withConnectionChange').mockImplementation((p, o, fn) => real(p, o, fn, { lockTimeoutMs: 200 }));
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await lockConnectionShared(holder, ws.orgId);
      expect(await del(ws)).toEqual({ status: 503, body: {
        success: false, code: 'WORKSPACE_BUSY', error: 'This workspace is busy right now. Nothing was changed. Please try again in a minute.' } });
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await state(ws.orgId)).toEqual(UNCHANGED);
  }, 30_000);

  it('a real deadlock that aborts the delete: 503 WORKSPACE_BUSY, nothing changed', async () => {
    const ws = await workspace();
    await seedConnection(ws.orgId);
    const other = await pool.connect();
    try {
      // The other side holds the workspace row and then asks for the connection lock: the reverse of the
      // documented order. It waits longer before checking for a deadlock, so Postgres aborts the delete.
      await other.query('BEGIN');
      await other.query(`SET LOCAL deadlock_timeout = '30s'`);
      await other.query('SELECT 1 FROM organizations WHERE id = $1 FOR KEY SHARE', [ws.orgId]);
      const pid = await pidOf(other);
      const deleting = del(ws);
      await until(() => waitsBehind(pid), 'the delete to wait for the workspace row');
      const locked = lockConnectionShared(other, ws.orgId);
      expect(await deleting).toMatchObject({ status: 503, body: { code: 'WORKSPACE_BUSY' } });
      await locked;
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      other.release();
    }
    expect(await state(ws.orgId)).toEqual(UNCHANGED);
  }, 30_000);

  it('a service insert in flight is waited for and counted', async () => {
    const ws = await workspace();
    await seedConnection(ws.orgId);
    const writer = await pool.connect();
    let deleting: ReturnType<typeof del>;
    try {
      await writer.query('BEGIN');
      await writer.query(`INSERT INTO services (name, template, owner, organization_id) VALUES ($1, 'api', '', $2)`, [`svc-${suffix()}`, ws.orgId]);
      const pid = await pidOf(writer);
      deleting = del(ws);
      await until(() => waitsBehind(pid), 'the delete to wait for the insert');
      await writer.query('COMMIT');
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined);
      writer.release();
    }
    expect((await deleting!).status).toBe(400);
    expect(await state(ws.orgId)).toEqual(UNCHANGED);
  }, 30_000);
});

describe('connect against delete', () => {
  it('delete commits while connect waits: no connection is saved, 401 MEMBERSHIP_REVOKED, no scan', async () => {
    const ws = await workspace();
    let reachedLock!: () => void;
    const lockHeld = new Promise<void>((resolve) => { reachedLock = resolve; });
    let letDelete!: () => void;
    const gate = new Promise<void>((resolve) => { letDelete = resolve; });
    // Held before the delete locks the organization row: connect's external ID insert references that row
    // and would wait there instead of for the connection lock.
    interceptSql(async (sql) => {
      if (/FROM organizations WHERE id = \$1 FOR UPDATE/.test(sql)) { reachedLock(); await gate; }
    });
    const deleting = del(ws);
    await lockHeld;
    const connecting = connect(ws);
    await until(async () => (await waitersForConnectionLock(ws.orgId)) === 1, 'connect to wait for the delete');
    letDelete();
    expect((await deleting).status).toBe(200);
    expect(await connecting).toEqual({
      status: 401, body: { success: false, error: 'Organization membership is not active', code: 'MEMBERSHIP_REVOKED' } });
    expect(await state(ws.orgId)).toMatchObject({ deleted_at: expect.any(Date), status: null });
    expect(discover).not.toHaveBeenCalled();
  }, 30_000);

  it.each([
    ['connect', '/aws/accounts', false],
    ['Check again', '/aws/accounts/check-again', true],
  ])('%s: deleted between two attempts of the role check, the role is not assumed again', async (_label, path, connected) => {
    const ws = await workspace();
    if (connected) await seedConnection(ws.orgId);
    mockStsSend.mockImplementationOnce(async () => {
      await pool.query('UPDATE organizations SET deleted_at = NOW() WHERE id = $1', [ws.orgId]);
      throw Object.assign(new Error('slow down'), { name: 'ThrottlingException' });
    });
    expect(await request(ws, 'POST', path, { roleArn: roleArn(accountIdFor()) })).toEqual({
      status: 401, body: { success: false, error: 'Organization membership is not active', code: 'MEMBERSHIP_REVOKED' } });
    expect(mockStsSend).toHaveBeenCalledTimes(1);
    expect((await state(ws.orgId)).status).toBe(connected ? 'active' : null);
  }, 30_000);

  it('connect commits while delete waits: the new connection is retired', async () => {
    const ws = await workspace();
    let reachedCommit!: () => void;
    const atCommit = new Promise<void>((resolve) => { reachedCommit = resolve; });
    let letCommit!: () => void;
    const gate = new Promise<void>((resolve) => { letCommit = resolve; });
    let connectClient: PoolClient | undefined;
    interceptSql(async (sql, client) => {
      if (/INSERT INTO aws_accounts/.test(sql)) connectClient = client;
      if (sql === 'COMMIT' && client === connectClient) { connectClient = undefined; reachedCommit(); await gate; }
    });
    const connecting = connect(ws);
    await atCommit;
    const deleting = del(ws);
    await until(async () => (await waitersForConnectionLock(ws.orgId)) === 1, 'the delete to wait for connect');
    letCommit();
    expect((await connecting).status).toBe(201);
    expect((await deleting).status).toBe(200);
    expect(await state(ws.orgId)).toMatchObject({ deleted_at: expect.any(Date), status: 'disconnected' });
  }, 30_000);
});

describe('FD-6: an AWS account already connected to a workspace', () => {
  const IN_USE = { status: 409, body: {
    success: false, code: 'AWS_ACCOUNT_IN_USE',
    message: 'This AWS account is connected to another DevControl workspace. Disconnect it there first, or contact us.' } };

  it.each([['live', false], ['deleted', true]])('owned by a %s workspace: the same 409, and no trace of that workspace or the account', async (_label, deleteFirst) => {
    const owner = await workspace();
    const accountId = await seedConnection(owner.orgId);
    if (deleteFirst) expect((await del(owner)).status).toBe(200);
    const before = await state(owner.orgId);
    const ws = await workspace();
    logged = [];
    expect(await connect(ws, accountId)).toEqual(IN_USE);
    const text = logged.join('\n');
    for (const secret of [owner.orgId, owner.userId, accountId, 'Key (account_id)']) expect(text).not.toContain(secret);
    expect(text).toContain(ws.orgId);
    expect((await pool.query('SELECT count(*)::int AS n FROM aws_accounts WHERE org_id = $1', [ws.orgId])).rows[0].n).toBe(0);
    expect(await state(owner.orgId)).toEqual(before);
    expect(discover).not.toHaveBeenCalled();
  });

  it('is never answered to someone whose role check failed', async () => {
    const owner = await workspace();
    const accountId = await seedConnection(owner.orgId);
    mockStsSend.mockRejectedValue(Object.assign(new Error('denied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }));
    const result = await connect(await workspace(), accountId);
    expect(result.body.code).toBe('ROLE_NOT_ASSUMABLE');
  });

  it('any other unique violation stays SAVE_FAILED', async () => {
    const ws = await workspace();
    interceptSql((sql) => {
      if (/INSERT INTO aws_accounts/.test(sql)) throw Object.assign(new Error('duplicate'), { code: '23505', constraint: 'some_other_key' });
    });
    expect(await connect(ws)).toMatchObject({ status: 500, body: { code: 'SAVE_FAILED' } });
  });
});
