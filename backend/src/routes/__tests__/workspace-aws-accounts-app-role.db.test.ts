/**
 * Connect and workspace closure as the app's own database role (multi-account S2-1
 * review: test gap, L-1). Every app connection here is `devcontrol`, not the superuser
 * the other route tests use, so row level security and the grants apply:
 *   - two workspaces: neither route reads or changes the other's row, even when the
 *     statement itself is aimed at the other workspace;
 *   - workspace_aws_accounts missing, or not writable: the fixed message with a
 *     reference, one log line with the same reference, and nothing partly written.
 * Closure goes to the real controller on a test-only app: the route is refused by FD-18.
 *
 * Serial (jest.serial-files.js): it renames the table and puts it back, and lends
 * devcontrol the privileges production gives it but CI's bootstrap does not, taking back
 * what it lent. Placeholders only.
 */
import express from 'express';
import http from 'http';
import { Client, Pool } from 'pg';
import awsRoutes, { connectTestHooks, resetConnectTestHooks } from '../aws.routes';
import { pool as appPool } from '../../config/database';
import { organizationController } from '../../controllers/organization.controller';
import { authenticate } from '../../middleware/auth.middleware';
import { requireOwner } from '../../middleware/rbac.middleware';
import { authService } from '../../services/auth.service';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import { requestLogContext } from '../../utils/request-log-context';
import { ensureSharedFixtureTable } from './shared-fixture-tables';

const mockStsSend = jest.fn();
jest.mock('@aws-sdk/client-sts', () => ({
  STSClient: jest.fn().mockImplementation(() => ({ send: (...args: unknown[]) => mockStsSend(...args) })),
  AssumeRoleCommand: jest.fn().mockImplementation((input: unknown) => input),
}));

/** Fixtures and checks, as the superuser; also what renames the table. */
const admin = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});

/** What the two routes need beyond the admin migrations' grants. Never workspace_aws_accounts: its own grants are under test. */
const PRODUCTION_PRIVILEGES: Record<string, string[]> = {
  organizations: ['SELECT', 'UPDATE'],
  users: ['SELECT'],
  organization_memberships: ['SELECT'],
  aws_accounts: ['SELECT', 'INSERT', 'UPDATE'],
  aws_connect_sessions: ['SELECT', 'DELETE'],
  audit_logs: ['SELECT', 'INSERT'],
  analytics_events: ['SELECT', 'INSERT'],
  services: ['SELECT'],
};
const lent: string[] = [];

type Rewrite = (sql: string, values: unknown[]) => [string, unknown[]] | null;
/** Changes a statement on its way to the database; null leaves it. */
let rewrite: Rewrite = () => null;
const realQuery = Client.prototype.query as unknown as (...args: unknown[]) => unknown;

const orgIds: string[] = [];
const userIds: string[] = [];
const savedPlatformAccountId = process.env.AWS_ACCOUNT_ID;
const newAccountId = () => String(100000000000 + Math.floor(Math.random() * 899999999999));
let server: http.Server;
let baseUrl: string;
let discover: jest.SpyInstance;
let logged: string[];

interface Workspace { orgId: string; userId: string }

async function workspace(): Promise<Workspace> {
  const s = `wa-role-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const orgId = (await admin.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [s])).rows[0].id;
  orgIds.push(orgId);
  const userId = (await admin.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'WA Role') RETURNING id`, [`${s}@example.com`])).rows[0].id;
  userIds.push(userId);
  await admin.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'owner', NOW(), true)`, [orgId, userId]);
  return { orgId, userId };
}
async function request(ws: Workspace, method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method, headers: { Authorization: `Bearer ${ws.orgId}|${ws.userId}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
const connect = (ws: Workspace, accountId: string, nickname?: string) =>
  request(ws, 'POST', '/aws/accounts', { roleArn: `arn:aws:iam::${accountId}:role/DevControlRole`, nickname });
const close = (ws: Workspace) => request(ws, 'DELETE', `/organizations/${ws.orgId}`);

/** Everything the two routes write for a workspace, except its workspace_aws_accounts rows. */
const written = async (ws: Workspace) => ({
  deletedAt: (await admin.query('SELECT deleted_at FROM organizations WHERE id = $1', [ws.orgId])).rows[0].deleted_at,
  connections: (await admin.query('SELECT * FROM aws_accounts WHERE org_id = $1', [ws.orgId])).rows,
  checks: (await admin.query('SELECT * FROM aws_connection_checks WHERE organization_id = $1', [ws.orgId])).rows,
  funnel: (await admin.query('SELECT event_name FROM analytics_events WHERE organization_id = $1', [ws.orgId])).rows,
  audit: (await admin.query('SELECT action FROM audit_logs WHERE organization_id = $1', [ws.orgId])).rows,
});
const NOTHING = { deletedAt: null, connections: [], checks: [], funnel: [], audit: [] };
const copies = async (ws: Workspace) => (await admin.query('SELECT * FROM workspace_aws_accounts WHERE organization_id = $1 ORDER BY aws_account_id', [ws.orgId])).rows;

/** `fn` on one app connection, tagged with `orgId` (null: no tag), rolled back. */
async function asApp<T>(orgId: string | null, fn: (q: (sql: string, values?: unknown[]) => Promise<any>) => Promise<T>): Promise<T> {
  const client = await appPool.connect();
  try {
    await client.query('BEGIN');
    if (orgId) await client.query(`SELECT set_config('app.current_organization_id', $1, true)`, [orgId]);
    return await fn((sql, values) => client.query(sql, values));
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

beforeAll(async () => {
  process.env.AWS_ACCOUNT_ID = '123456789012';
  // Before the app opens a connection: each one starts as devcontrol, and its statements pass `rewrite`.
  expect(appPool.totalCount).toBe(0);
  Object.assign((appPool as unknown as { options: object }).options, { options: '-c role=devcontrol' });
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const changed = typeof args[0] === 'string' ? rewrite(args[0], (Array.isArray(args[1]) ? args[1] : []) as unknown[]) : null;
    return realQuery.apply(this, changed ? [...changed, ...args.slice(2)] : args);
  } as never;

  await ensureSharedFixtureTable(admin, 'aws_accounts');
  await ensureSharedFixtureTable(admin, 'aws_connect_sessions');
  for (const [table, privileges] of Object.entries(PRODUCTION_PRIVILEGES)) {
    for (const privilege of privileges) {
      if ((await admin.query('SELECT has_table_privilege($1, $2, $3) AS held', ['devcontrol', table, privilege])).rows[0].held) continue;
      await admin.query(`GRANT ${privilege} ON ${table} TO devcontrol`);
      lent.push(`${privilege} ON ${table}`);
    }
  }

  const app = express();
  app.use(requestLogContext); // as server.ts does: the log line's route comes from it
  app.use(express.json());
  app.use('/api/aws', awsRoutes);
  app.delete('/api/organizations/:id', authenticate, requireOwner, organizationController.deleteOrganization.bind(organizationController));
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api`;
});

afterAll(async () => {
  Client.prototype.query = realQuery as never;
  if (savedPlatformAccountId === undefined) delete process.env.AWS_ACCOUNT_ID;
  else process.env.AWS_ACCOUNT_ID = savedPlatformAccountId;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const privilege of lent) await admin.query(`REVOKE ${privilege} FROM devcontrol`);
  for (const table of ['aws_accounts', 'aws_connect_sessions']) await admin.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [orgIds]);
  await admin.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [orgIds]);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  await admin.end();
});

beforeEach(() => {
  rewrite = () => null;
  logged = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? a.stack : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); });
  }
  jest.spyOn(authService, 'verifyToken').mockImplementation(((token: string) => {
    const [organizationId, userId] = token.split('|');
    return { userId, email: 'wa-role@example.com', organizationId, role: 'owner', type: 'access' };
  }) as never);
  mockStsSend.mockReset().mockResolvedValue({ Credentials: { AccessKeyId: 'ASIAEXAMPLE', SecretAccessKey: 'secret-example', SessionToken: 'token-example' } });
  discover = jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({ errors: [], warnings: [] } as never);
  connectTestHooks.iam = { send: jest.fn(async () => { throw new Error('stubbed') }) } as never;
  const probe = () => ({ send: jest.fn(async () => ({})) });
  connectTestHooks.probeClients = { ec2: probe(), s3: probe(), lambda: probe(), cloudWatch: probe(), costExplorer: probe(), resourceExplorer: probe() } as never;
});
afterEach(() => { rewrite = () => null; resetConnectTestHooks(); jest.restoreAllMocks(); });

describe('as devcontrol, with two workspaces', () => {
  it('the app connects as devcontrol, which row level security applies to', async () => {
    expect((await appPool.query(
      `SELECT current_user AS who, rolsuper, rolbypassrls, row_security_active('workspace_aws_accounts') AS applies FROM pg_roles WHERE rolname = current_user`)).rows)
      .toEqual([{ who: 'devcontrol', rolsuper: false, rolbypassrls: false, applies: true }]);
  });

  it('connect and closure work, each on its own workspace only, and nothing is refused on the way', async () => {
    const [a, b] = [await workspace(), await workspace()];
    const [accountA, accountB] = [newAccountId(), newAccountId()];
    expect((await connect(a, accountA, 'A')).status).toBe(201);
    const aBefore = await copies(a);
    expect((await connect(b, accountB, 'B')).status).toBe(201);
    expect(await copies(a)).toEqual(aBefore);
    const bBefore = [await copies(b), await written(b)];
    expect(bBefore[0]).toEqual([expect.objectContaining({ aws_account_id: accountB, state: 'connected', is_primary: true, nickname: 'B' })]);
    expect((await close(a)).status).toBe(200);
    expect(await copies(a)).toEqual([expect.objectContaining({ aws_account_id: accountA, state: 'disconnected', is_primary: false })]);
    expect([await copies(b), await written(b)]).toEqual(bBefore);
    // A privilege missing from the list above would only show here: some writes are fail-soft.
    expect(logged.filter((line) => /42501|permission denied/.test(line))).toEqual([]);
  });

  it('one workspace cannot read, change or add the other\'s rows; without a workspace nothing is visible', async () => {
    const [a, b] = [await workspace(), await workspace()];
    await connect(a, newAccountId());
    await connect(b, newAccountId());
    const before = await copies(b);
    for (const [tag, visible] of [[a.orgId, [a.orgId]], [null, []]] as const) {
      expect((await asApp(tag, (q) => q('SELECT organization_id FROM workspace_aws_accounts'))).rows.map((r: any) => r.organization_id)).toEqual(visible);
    }
    expect((await asApp(a.orgId, (q) => q(`UPDATE workspace_aws_accounts SET nickname = 'taken' WHERE organization_id = $1`, [b.orgId]))).rowCount).toBe(0);
    await expect(asApp(a.orgId, (q) => q(
      `INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source) VALUES ($1, $2, 'billing_visible', 'billing')`, [b.orgId, newAccountId()])))
      .rejects.toMatchObject({ code: '42501' });
    expect(await copies(b)).toEqual(before);
  });

  it('closure whose statement lost its workspace condition still retires only its own row', async () => {
    const [a, b] = [await workspace(), await workspace()];
    await connect(a, newAccountId());
    await connect(b, newAccountId());
    const before = await copies(b);
    let hit = 0;
    rewrite = (sql, values) => {
      if (!/UPDATE workspace_aws_accounts/.test(sql)) return null;
      hit += 1;
      return [sql.replace('organization_id = $1', '$1::uuid IS NOT NULL'), values];
    };
    expect((await close(a)).status).toBe(200);
    expect(hit).toBe(1);
    expect((await copies(a)).map((r) => r.state)).toEqual(['disconnected']);
    expect(await copies(b)).toEqual(before);
  });

  it('connect whose statement names the other workspace is refused and saves nothing in either', async () => {
    const [a, b] = [await workspace(), await workspace()];
    let hit = 0;
    rewrite = (sql, values) => {
      if (!/INSERT INTO workspace_aws_accounts/.test(sql)) return null;
      hit += 1;
      return [sql, [b.orgId, ...values.slice(1)]];
    };
    expect(await connect(a, newAccountId())).toMatchObject({ status: 500, body: { code: 'SAVE_FAILED' } });
    expect(hit).toBe(1);
    for (const ws of [a, b]) expect([await copies(ws), await written(ws)]).toEqual([[], NOTHING]);
  });
});

describe.each([
  ['missing', '42P01',
    'ALTER TABLE workspace_aws_accounts RENAME TO workspace_aws_accounts_set_aside',
    'ALTER TABLE workspace_aws_accounts_set_aside RENAME TO workspace_aws_accounts'],
  ['not writable', '42501',
    'REVOKE INSERT, UPDATE ON workspace_aws_accounts FROM devcontrol',
    'GRANT INSERT, UPDATE ON workspace_aws_accounts TO devcontrol'],
])('as devcontrol, with workspace_aws_accounts %s', (_label, sqlstate, breakIt, restoreIt) => {
  async function whileBroken<T>(fn: () => Promise<T>): Promise<T> {
    await admin.query(breakIt);
    try { return await fn(); } finally { await admin.query(restoreIt); }
  }
  /** The one log line, with the reference the customer was given; and nothing else of the error or the request, anywhere. */
  function expectLogged(ws: Workspace, reference: string, surface: string, route: string, secrets: string[]) {
    expect(reference).toMatch(/^DC-[BCDFGHJKLMNPQRSTVWXZ]{12}$/);
    const lines = logged.filter((line) => line.includes(reference));
    expect(lines).toHaveLength(1);
    // An internal error's line ends with the stack frame it came from, and nothing else.
    const [line, frame] = lines[0].replace(/ time=\S+Z /, ' time=T ').split(/(?<=\)) (?=at )/);
    expect(line).toBe(
      `[ErrorReference] reference=${reference} surface=${surface} code=internal time=T route=${route} org=${ws.orgId} detail=error (code=${sqlstate})`);
    expect(frame).toMatch(/^at [^\n]+:\d+:\d+\)?$/);
    for (const text of [...secrets, 'workspace_aws_accounts', 'does not exist', 'permission denied', 'secret-example', 'token-example', 'ASIAEXAMPLE']) {
      expect(logged.join('\n')).not.toContain(text);
    }
  }

  it('connect: the fixed message with its reference, one log line, nothing saved', async () => {
    const ws = await workspace();
    const accountId = newAccountId();
    const result = await whileBroken(() => connect(ws, accountId, 'Secret nickname'));
    const { reference } = result.body;
    expect(result).toEqual({ status: 500, body: {
      success: false, code: 'SAVE_FAILED', reference,
      message: `Your AWS account was validated, but DevControl couldn't save the connection. Try again. If it keeps happening, contact support with the reference. Reference: ${reference}.` } });
    expectLogged(ws, reference, 'aws_connect_save', 'POST /api/aws/accounts', [accountId, 'Secret nickname']);
    expect([await copies(ws), await written(ws)]).toEqual([[], NOTHING]);
    expect(discover).not.toHaveBeenCalled();
    // With the table back, the same connect works.
    expect((await connect(ws, accountId)).status).toBe(201);
  });

  it('closure: the fixed message with its reference, one log line, the workspace open and its connection live', async () => {
    const ws = await workspace();
    const accountId = newAccountId();
    expect((await connect(ws, accountId, 'Secret nickname')).status).toBe(201);
    const before = [await copies(ws), await written(ws)];
    const result = await whileBroken(() => close(ws));
    const { reference } = result.body;
    expect(result).toEqual({ status: 500, body: { success: false, reference, error: `DevControl couldn't close this workspace. Try again. If it keeps happening, contact support with the reference. Reference: ${reference}.` } });
    expectLogged(ws, reference, 'workspace_closure', 'DELETE /api/organizations/:id', [accountId, 'Secret nickname']);
    expect([await copies(ws), await written(ws)]).toEqual(before);
    expect(before[1]).toMatchObject({ deletedAt: null, connections: [{ status: 'active' }] });
  });
});
