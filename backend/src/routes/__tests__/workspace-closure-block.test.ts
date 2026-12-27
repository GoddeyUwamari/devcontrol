/**
 * FD-18: no customer can close a workspace in the app for now.
 *
 * Drives the real organization routes over HTTP with real signed
 * tokens against live Postgres, as a direct API caller would. Every row of
 * every workspace-scoped table is compared before and after, and everything the
 * request sends out of the process is recorded. Controls prove that the same
 * fixture WOULD close without the refusal and that each recorder records, so
 * neither check is vacuous.
 */
import express from 'express';
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';
import jwt from 'jsonwebtoken';
import cron from 'node-cron';
import nodemailer from 'nodemailer';
import { randomInt, randomUUID } from 'crypto';
import { Client, Pool } from 'pg';
import organizationRoutes from '../organizations.routes';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import { SUPPORT_EMAIL } from '../../config/weekly-email-paths';
import {
  WORKSPACE_CLOSURE_UNAVAILABLE_CODE,
  WORKSPACE_CLOSURE_UNAVAILABLE_MESSAGE,
  refuseWorkspaceClosure,
} from '../../middleware/workspace-closure.middleware';
import { AlertNotificationService } from '../../services/alert-notification.service';
import { auditEvents } from '../../services/auditEvents.service';
import { EmailService, emailService } from '../../services/email.service';
import * as founderAlerts from '../../services/founder-alerts.service';
import { onboardingEvents } from '../../services/onboardingEvents';
import { authService } from '../../services/auth.service';
import { organizationService } from '../../services/organization.service';
import { pool as appPool } from '../../config/database';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});

const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
type Role = (typeof ROLES)[number];
const REFUSAL = {
  success: false,
  code: WORKSPACE_CLOSURE_UNAVAILABLE_CODE,
  error: WORKSPACE_CLOSURE_UNAVAILABLE_MESSAGE,
};

const orgIds: string[] = [];
const userIds: string[] = [];
let app: express.Express;
let server: http.Server;
let baseUrl: string;
let scopedTables: { table: string; column: string }[];

interface Workspace {
  orgId: string;
  users: Record<Role, string>;
}

async function createWorkspace(): Promise<Workspace> {
  const tag = randomUUID();
  const org = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, max_services, max_users)
     VALUES ($1, $1, $1, 'pro', 10, 20) RETURNING id`,
    [`fd18-${tag}`]
  );
  const orgId: string = org.rows[0].id;
  orgIds.push(orgId);
  const users = {} as Record<Role, string>;
  for (const role of ROLES) {
    const user = await pool.query(
      `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'unused', 'FD18 User') RETURNING id`,
      [`fd18-${role}-${tag}@example.com`]
    );
    users[role] = user.rows[0].id;
    userIds.push(users[role]);
    await pool.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active)
       VALUES ($1, $2, $3, NOW(), true)`,
      [orgId, users[role], role]
    );
  }
  await pool.query(
    `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status, connected_at)
     VALUES ($1, $2, $3, 'placeholder-external-id', 'us-east-1', 'active', NOW())`,
    [orgId, 'arn:aws:iam::000000000000:role/placeholder', String(randomInt(1e11, 1e12))]
  );
  await pool.query(
    `INSERT INTO scheduled_reports
       (organization_id, name, report_type, schedule_type, schedule_time, schedule_day_of_week, delivery_email, enabled, next_run_at)
     VALUES ($1, 'Weekly', 'cost_summary', 'weekly', '09:00', 1, true, true, NOW() + INTERVAL '1 day')`,
    [orgId]
  );
  return { orgId, users };
}

/** Every row the workspace has, in every table with a workspace column, plus its own row and its users. */
async function snapshot({ orgId, users }: Workspace): Promise<Record<string, string[]>> {
  const rows = async (sql: string, params: unknown[]) =>
    (await pool.query<{ row: string }>(sql, params)).rows.map((r) => r.row).sort();
  const result: Record<string, string[]> = {
    organizations: await rows('SELECT to_jsonb(t)::text AS row FROM organizations t WHERE id = $1', [orgId]),
    users: await rows('SELECT to_jsonb(t)::text AS row FROM users t WHERE id = ANY($1)', [Object.values(users)]),
  };
  for (const { table, column } of scopedTables) {
    result[table] = await rows(
      `SELECT to_jsonb(t)::text AS row FROM "${table}" t WHERE "${column}"::text = $1`,
      [orgId]
    );
  }
  return result;
}

function token(userId: string, organizationId: string, role: string): string {
  return jwt.sign(
    { userId, email: 'claimed@example.com', organizationId, role, type: 'access' },
    (authService as unknown as { jwtSecret: string }).jwtSecret,
    { expiresIn: '1h', jwtid: randomUUID() }
  );
}

async function call(bearer: string | null, method: string, urlPath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as { error?: string; data: { length: number; displayName?: string } } };
}

interface SideEffects {
  /** Every statement on every database connection of the process, sorted. */
  sql: string[];
  /** Every email, notification, webhook, connection, event or job started. */
  outbound: string[];
}

let recording: SideEffects | null = null;

/**
 * Passes every query and TCP connection of the process through, noting it while
 * recording. Installed once for the file: the app's request lease keeps a
 * reference to client.query, so a wrapper put in and taken out per recording
 * would outlive its recording there.
 */
function installRecorder(): void {
  const query = Client.prototype.query as (...args: unknown[]) => unknown;
  (Client.prototype as { query: unknown }).query = function recordedQuery(this: unknown, ...args: unknown[]) {
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text;
    recording?.sql.push(String(text).replace(/\s+/g, ' ').trim());
    return query.apply(this, args);
  };

  const own = [(server.address() as { port: number }).port, parseInt(process.env.DB_PORT || '5432')];
  const connect = net.Socket.prototype.connect as (...args: unknown[]) => unknown;
  (net.Socket.prototype as { connect: unknown }).connect = function recordedConnect(this: unknown, ...args: unknown[]) {
    const first = (Array.isArray(args[0]) ? args[0][0] : args[0]) as { port?: unknown } | number;
    const port = Number(typeof first === 'object' ? first.port : first);
    if (!own.includes(port)) recording?.outbound.push(`connection to port ${port}`);
    return connect.apply(this, args);
  };
  // `net` is shared by every test file this worker runs.
  uninstallRecorder = () => {
    (net.Socket.prototype as { connect: unknown }).connect = connect;
  };
}
let uninstallRecorder = (): void => undefined;

/**
 * Runs `action` and records what it does besides answering. Two layers for
 * what goes out: the TCP connections (webhooks, Slack, SMTP, Stripe, AWS queues
 * and topics all need one) and the senders themselves, which give up before
 * connecting when they are not configured, as here. An audit row or a job kept
 * in the database is SQL. The senders are stubbed: nothing is ever sent.
 */
async function recordSideEffects(action: () => Promise<unknown>): Promise<SideEffects> {
  const effects: SideEffects = { sql: [], outbound: [] };
  const { outbound } = effects;
  const spies: jest.SpyInstance[] = [];
  const stub = (target: object, method: string, label: string, result?: unknown) => {
    spies.push(jest.spyOn(target as Record<string, () => unknown>, method).mockImplementation(() => {
      outbound.push(label);
      return result;
    }));
  };

  for (const method of Object.getOwnPropertyNames(EmailService.prototype).filter((name) => name.startsWith('send'))) {
    stub(EmailService.prototype, method, `email: ${method}`, Promise.resolve(true));
  }
  stub(nodemailer, 'createTransport', 'smtp', { sendMail: async () => undefined });
  stub(AlertNotificationService.prototype, 'sendAlert', 'alert', Promise.resolve([]));
  stub(founderAlerts, 'notifySignupAlert', 'founder alert', Promise.resolve('skipped'));
  stub(founderAlerts, 'notifyAwsConnectedAlert', 'founder alert', Promise.resolve('skipped'));
  stub(onboardingEvents, 'emit', 'onboarding event', true);
  stub(cron, 'schedule', 'scheduled job');
  // Live updates to open browser tabs: any use of the socket server counts.
  app.set('wsServer', new Proxy({}, {
    get: (_target, method) => () => { outbound.push(`websocket: ${String(method)}`); },
  }));

  recording = effects;
  try {
    await action();
    // Fire-and-forget work the answer did not wait for.
    await new Promise((resolve) => setTimeout(resolve, 150));
  } finally {
    recording = null;
    app.set('wsServer', undefined);
    spies.forEach((spy) => spy.mockRestore());
  }
  effects.sql.sort();
  return effects;
}

beforeAll(async () => {
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  const { rows } = await pool.query(
    `SELECT c.table_name AS table, c.column_name AS column
     FROM information_schema.columns c
     JOIN information_schema.tables t USING (table_schema, table_name)
     WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
       AND c.column_name IN ('organization_id', 'org_id')
       -- Request metering: any authenticated call may add a row, whatever it does.
       AND c.table_name <> 'api_usage'
     ORDER BY 1, 2`
  );
  scopedTables = rows;
  app = express();
  app.use(express.json());
  app.use('/api/organizations', organizationRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/organizations`;
  installRecorder();
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  uninstallRecorder();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.query('DELETE FROM scheduled_reports WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM audit_logs WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  await pool.end();
  await appPool.end();
});

describe('the refusal', () => {
  it('says closure is temporarily unavailable and gives the existing support address', () => {
    expect(WORKSPACE_CLOSURE_UNAVAILABLE_MESSAGE).toMatch(/temporarily unavailable/);
    expect(WORKSPACE_CLOSURE_UNAVAILABLE_MESSAGE).toContain(SUPPORT_EMAIL);
    // No promise about time, erasure or billing.
    expect(WORKSPACE_CLOSURE_UNAVAILABLE_MESSAGE).not.toMatch(/\d|hour|day|soon|delet|eras|bill|refund/i);
  });

  it.each([
    ['owner', 409],
    ['admin', 403],
    ['member', 403],
    ['viewer', 403],
  ] as const)('%s: refused with %i, and no row of the workspace changes and nothing is sent', async (role, status) => {
    const workspace = await createWorkspace();
    const closure = jest.spyOn(organizationService, 'deleteOrganization');
    const before = await snapshot(workspace);
    expect(before.organizations).toHaveLength(1);
    expect(before.organization_memberships).toHaveLength(4);
    expect(before.aws_accounts).toHaveLength(1);
    expect(before.scheduled_reports).toHaveLength(1);

    const bearer = token(workspace.users[role], workspace.orgId, role);
    // Signing in and nothing else: the same caller, turned away at an unknown id.
    const signInOnly = await recordSideEffects(async () => {
      expect((await call(bearer, 'DELETE', `/${randomUUID()}`)).status).toBe(404);
    });
    let res!: Awaited<ReturnType<typeof call>>;
    const effects = await recordSideEffects(async () => {
      res = await call(bearer, 'DELETE', `/${workspace.orgId}`);
    });

    expect(res.status).toBe(status);
    expect(effects.outbound).toEqual([]);
    // No audit write, queued job or anything else beyond signing in.
    expect(effects.sql.length).toBeGreaterThan(0);
    expect(effects.sql).toEqual(signInOnly.sql);
    expect(effects.sql.filter((text) => !/^SELECT\b/i.test(text) && !/^INSERT INTO api_usage\b/.test(text))).toEqual([]);
    if (role === 'owner') expect(res.body).toEqual(REFUSAL);
    else expect(res.body.error).toBe('Insufficient permissions');
    expect(closure).not.toHaveBeenCalled();
    expect(await snapshot(workspace)).toEqual(before);
  });

  it('cannot be talked out of it by a query, a body or a repeat', async () => {
    const workspace = await createWorkspace();
    const owner = token(workspace.users.owner, workspace.orgId, 'owner');
    const before = await snapshot(workspace);
    for (const [suffix, body] of [
      ['?force=true&confirm=true', undefined],
      ['', { force: true, confirm: true, role: 'owner' }],
      ['/', undefined],
      ['', undefined],
    ] as const) {
      const res = await call(owner, 'DELETE', `/${workspace.orgId}${suffix}`, body);
      expect(res).toEqual({ status: 409, body: REFUSAL });
    }
    expect(await snapshot(workspace)).toEqual(before);
  });

  // No list of names could cover every switch someone might add, so nothing at
  // all may be consulted: not the request (headers, query, body, role) and not
  // the environment.
  it('reads nothing from the request or the environment, and cannot pass the request on', () => {
    const reads: string[] = [];
    const trap = (label: string) => new Proxy({}, {
      get: (_target, key) => { reads.push(`${label}.${String(key)}`); return undefined; },
      has: (_target, key) => { reads.push(`${key as string} in ${label}`); return false; },
      ownKeys: () => { reads.push(`keys of ${label}`); return []; },
    });
    const next = jest.fn();
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const env = jest.replaceProperty(process, 'env', trap('env') as NodeJS.ProcessEnv);
    try {
      (refuseWorkspaceClosure as (...args: unknown[]) => void)(trap('req'), res, next);
    } finally {
      env.restore();
    }

    expect(reads).toEqual([]);
    expect(next).not.toHaveBeenCalled();
    expect(res.status.mock.calls).toEqual([[409]]);
    expect(res.json.mock.calls).toEqual([[REFUSAL]]);
  });

  // The same for a switch read when the module loads, or kept in the database.
  it('has no condition, no other dependency, and no condition around where it is mounted', () => {
    const read = (file: string) =>
      fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');

    const refusal = read('middleware/workspace-closure.middleware.ts');
    expect([...refusal.matchAll(/\bfrom '([^']+)'/g)].map((match) => match[1])).toEqual([
      'express',
      '../config/weekly-email-paths',
    ]);
    expect(refusal).not.toMatch(/\?|&&|\|\||\b(if|switch|for|while|try|async|await|next|process|globalThis|require)\b|\bimport\s*\(/);

    expect(read('routes/organizations.routes.ts')).toMatch(
      /^router\.delete\(\s*'\/:id',\s*requireOwnOrg,\s*requireOwner,\s*refuseWorkspaceClosure,\s*organizationController\.deleteOrganization\.bind\(organizationController\)\s*\);$/m
    );
  });
});

describe('callers without the right to close it gain nothing', () => {
  it('no token 401, a forged owner claim 403, another workspace\'s owner 404', async () => {
    const workspace = await createWorkspace();
    const other = await createWorkspace();
    const before = [await snapshot(workspace), await snapshot(other)];

    const anonymous = await call(null, 'DELETE', `/${workspace.orgId}`);
    const forged = await call(token(workspace.users.viewer, workspace.orgId, 'owner'), 'DELETE', `/${workspace.orgId}`);
    const outsider = await call(token(other.users.owner, other.orgId, 'owner'), 'DELETE', `/${workspace.orgId}`);

    expect([anonymous.status, forged.status, outsider.status]).toEqual([401, 403, 404]);
    for (const res of [anonymous, forged, outsider]) {
      expect(JSON.stringify(res.body)).not.toContain(WORKSPACE_CLOSURE_UNAVAILABLE_CODE);
    }
    expect([await snapshot(workspace), await snapshot(other)]).toEqual(before);
  });
});

describe('the rest of the workspace still works', () => {
  it('after a refused closure: read, rename, change a role, remove a member', async () => {
    const { orgId, users } = await createWorkspace();
    const owner = token(users.owner, orgId, 'owner');
    expect((await call(owner, 'DELETE', `/${orgId}`)).status).toBe(409);

    expect((await call(owner, 'GET', `/${orgId}`)).status).toBe(200);
    expect((await call(owner, 'GET', `/${orgId}/members`)).body.data).toHaveLength(4);
    const renamed = await call(owner, 'PATCH', `/${orgId}`, { displayName: 'Still open' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.displayName).toBe('Still open');
    expect((await call(owner, 'PATCH', `/${orgId}/members/${users.viewer}/role`, { role: 'member' })).status).toBe(200);
    expect((await call(owner, 'DELETE', `/${orgId}/members/${users.member}`)).status).toBe(200);
    expect((await call(owner, 'GET', `/${orgId}/members`)).body.data).toHaveLength(3);
  });
});

describe('the block covers every way in', () => {
  it('control: the recorder sees an email, a connection, an event, a job, a socket update and an audit write', async () => {
    const { orgId, users } = await createWorkspace();
    const effects = await recordSideEffects(async () => {
      await emailService.sendInvitationEmail({} as Parameters<typeof emailService.sendInvitationEmail>[0]);
      nodemailer.createTransport({});
      await AlertNotificationService.prototype.sendAlert({} as Parameters<AlertNotificationService['sendAlert']>[0]);
      await founderAlerts.notifySignupAlert({} as founderAlerts.SignupAlertInput);
      // Refused or not, the attempt is what counts.
      await fetch('http://127.0.0.1:65535/').catch(() => undefined);
      onboardingEvents.emit('fd18');
      cron.schedule('* * * * *', () => undefined);
      app.get('wsServer').broadcast('fd18', {});
      await auditEvents.record({
        organizationId: orgId,
        actorId: users.owner,
        action: 'organization_membership.removed',
        resourceType: 'organization_membership',
      });
    });
    expect(effects.outbound).toEqual([
      'email: sendInvitationEmail', 'smtp', 'alert', 'founder alert', 'connection to port 65535',
      'onboarding event', 'scheduled job', 'websocket: broadcast',
    ]);
    expect(effects.sql.some((text) => /^INSERT INTO audit_logs\b/.test(text))).toBe(true);
  });

  it('control: the kept closure code would have closed this workspace', async () => {
    const workspace = await createWorkspace();
    const before = await snapshot(workspace);
    await organizationService.deleteOrganization(workspace.orgId, ...([workspace.users.owner] as unknown as []));
    const after = await snapshot(workspace);
    expect(after.organizations).not.toEqual(before.organizations);
    expect(JSON.parse(after.organizations[0]).deleted_at).not.toBeNull();
  });

  // A new caller or writer must decide about FD-18 before this list grows.
  it('only the refused route reaches the closure code, and only that code closes a workspace', () => {
    const src = path.join(__dirname, '..', '..');
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter(
      (file) => file.endsWith('.ts') && !file.includes('__tests__')
    );
    const matching = (pattern: RegExp) =>
      files.filter((file) => pattern.test(fs.readFileSync(path.join(src, file), 'utf8'))).sort();

    expect(matching(/\bdeleteOrganization\b/)).toEqual([
      'controllers/organization.controller.ts',
      'routes/organizations.routes.ts',
      'services/organization.service.ts',
    ]);
    expect(matching(/UPDATE\s+organizations\b[^;`']*?\bdeleted_at\s*=(?!\s*NULL)/i)).toEqual([
      'services/organization.service.ts',
    ]);
    expect(matching(/DELETE\s+FROM\s+organizations\b/i)).toEqual([]);

    const routes = fs.readFileSync(path.join(src, 'routes/organizations.routes.ts'), 'utf8');
    expect(routes.match(/organizationController\.deleteOrganization/g)).toHaveLength(1);
  });
});
