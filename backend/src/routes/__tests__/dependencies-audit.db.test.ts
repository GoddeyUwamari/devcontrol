/**
 * Adding, editing and deleting a service dependency (PR 3a): each change and
 * its audit record commit together or not at all.
 *
 * Real routes, authenticate, role gate, body parser and sanitizer over an
 * in-process HTTP server and live Postgres. Every connection of the
 * application's own pool runs as `devcontrol`, the restricted role production
 * uses, so row level security applies as it does there; `admin` is the test
 * database's superuser, for setup and inspection only. Only
 * authService.verifyToken (to choose the caller) is stubbed.
 *
 * The audit insert is made to fail by PostgreSQL itself: audit_logs.ip_address
 * holds 45 characters, and this app trusts the test's X-Forwarded-For.
 */
import { randomUUID } from 'crypto';
import express from 'express';
import http from 'http';
import { Client, Pool } from 'pg';
import auditLogsRoutes from '../auditLogs.routes';
import dependenciesRoutes from '../dependencies.routes';
import { applyBodyParsing, applyInputSanitizer } from '../../middleware/body-parsing';
import { errorHandler } from '../../middleware/error-handler';
import { authService } from '../../services/auth.service';
import { pool } from '../../config/database';

// node-postgres reads this whenever a connection names no options of its own: the application pool's.
process.env.PGOPTIONS = '-c role=devcontrol';
const admin = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  max: 4,
  options: '-c application_name=dependencies-audit-admin',
});

// ── The driver, watched ──
// Right after each COMMIT or ROLLBACK, before release can clear anything, the connection's tag is read.
const driverQuery = Client.prototype.query as unknown as (this: Client, ...args: unknown[]) => unknown;
let tagsAfterTransaction: Promise<string>[] | null = null;
let failCommit = false;
/** When set, a statement it matches asks PostgreSQL for a table that isn't there, so the error and its text are the database's own. */
let breakQuery: RegExp | null = null;
Client.prototype.query = function (this: Client, ...args: unknown[]) {
  if (failCommit && args[0] === 'COMMIT') return Promise.reject(new Error('Connection terminated unexpectedly'));
  const sql = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text;
  if (breakQuery && sql && breakQuery.test(sql)) args = ['SELECT secret_column FROM no_such_table', ...args.slice(1).filter((arg) => typeof arg === 'function')];
  const result = driverQuery.apply(this, args);
  if (tagsAfterTransaction && (args[0] === 'COMMIT' || args[0] === 'ROLLBACK')) {
    const read = driverQuery.call(this, `SELECT COALESCE(current_setting('app.current_organization_id', true), '') AS tag`) as Promise<{ rows: { tag: string }[] }>;
    tagsAfterTransaction.push(read.then(({ rows }) => rows[0].tag));
  }
  return result;
} as unknown as typeof Client.prototype.query;

interface Person { orgId: string; userId: string; email: string }
interface AuditRow {
  action: string; user_id: string; organization_id: string; resource_type: string; resource_id: string;
  changes: { before?: Record<string, unknown>; after?: Record<string, unknown> }; metadata: Record<string, unknown>;
  ip_address: string | null; user_agent: string | null;
}

const orgIds: string[] = [];
const userIds: string[] = [];
const people = new Map<string, Person>();
let server: http.Server;
let baseUrl: string;
let errorSpy: jest.SpyInstance;
/** Two workspaces: `a` with an owner, an admin, a member and a viewer, `b` with an owner. */
let owner: Person;
let adminUser: Person;
let member: Person;
let viewer: Person;
let outsider: Person;
let gateway: string;
let auth: string;

async function createOrg(): Promise<string> {
  const { rows } = await admin.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $1, $1, 'enterprise', 'active') RETURNING id`,
    [`dep-audit-${randomUUID()}`]
  );
  orgIds.push(rows[0].id);
  return rows[0].id;
}

async function createPerson(orgId: string, role: string): Promise<Person> {
  const email = `dep-audit-${role}-${randomUUID()}@example.test`;
  const { rows } = await admin.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Dependency Auditor') RETURNING id`, [email]);
  const person = { orgId, userId: rows[0].id as string, email };
  userIds.push(person.userId);
  people.set(person.userId, person);
  await admin.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, $3, NOW(), true)`,
    [orgId, person.userId, role]
  );
  return person;
}

async function createService(orgId: string, name: string): Promise<string> {
  const { rows } = await admin.query(
    `INSERT INTO services (name, template, owner, status, organization_id) VALUES ($1, 'api', 'owner@example.test', 'active', $2) RETURNING id`,
    [name, orgId]
  );
  return rows[0].id;
}

/** A dependency written by setup, so it has no audit record of its own. */
async function seedDependency(type = 'runtime', fields: { description?: string | null; critical?: boolean } = {}): Promise<string> {
  const { rows } = await admin.query(
    `INSERT INTO service_dependencies (organization_id, source_service_id, target_service_id, dependency_type, description, is_critical, created_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'seed@example.test', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z') RETURNING id`,
    [owner.orgId, gateway, auth, type, fields.description ?? null, fields.critical ?? false]
  );
  return rows[0].id;
}

async function call(person: Person, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${person.userId}`, 'Content-Type': 'application/json', 'User-Agent': 'dep-audit-test', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const add = (person: Person, source: string, target: string, type = 'runtime', extra: Record<string, unknown> = {}, headers = {}) =>
  call(person, 'POST', '/dependencies', { source_service_id: source, target_service_id: target, dependency_type: type, ...extra }, headers);
const edit = (person: Person, id: string, changes: unknown, headers = {}) => call(person, 'PUT', `/dependencies/${id}`, changes, headers);
const remove = (person: Person, id: string, headers = {}) => call(person, 'DELETE', `/dependencies/${id}`, undefined, headers);
const AUDIT_INSERT_FAILS = { 'X-Forwarded-For': 'x'.repeat(46) };

const stored = async (id: string) => (await admin.query('SELECT * FROM service_dependencies WHERE id = $1', [id])).rows[0];
const storedIn = async (orgId: string) => (await admin.query('SELECT * FROM service_dependencies WHERE organization_id = $1 ORDER BY id', [orgId])).rows;
const records = async (orgId = owner.orgId): Promise<AuditRow[]> =>
  (await admin.query('SELECT * FROM audit_logs WHERE organization_id = $1 ORDER BY created_at, id', [orgId])).rows;

/** Resolves once `count` of the application's connections wait for a row of service_dependencies. */
async function waitForBlocked(count: number): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%service_dependencies%FOR UPDATE%'`
    );
    if (rows[0].n === count) return;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`never saw ${count} edits waiting for the row`);
}

/** Grants what production's devcontrol has and the CI-built schema does not, only where it is missing. */
async function grant(table: string, privileges: string[]): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const { rows } = await admin.query(
      `SELECT p FROM unnest($2::text[]) p WHERE NOT has_table_privilege('devcontrol', $1, p)`, [table, privileges]);
    if (rows.length === 0) return;
    try {
      await admin.query(`GRANT ${rows.map((row) => row.p).join(', ')} ON ${table} TO devcontrol`);
      return;
    } catch (error) {
      // Another suite granting on the same table at the same moment: "tuple concurrently updated".
      if (attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

beforeAll(async () => {
  await grant('service_dependencies', ['SELECT', 'INSERT', 'UPDATE', 'DELETE']);
  await grant('audit_logs', ['SELECT', 'INSERT']);
  await grant('services', ['SELECT', 'UPDATE']);
  for (const table of ['organizations', 'users', 'organization_memberships']) await grant(table, ['SELECT']);

  const app = express();
  app.set('trust proxy', true);
  applyBodyParsing(app);
  applyInputSanitizer(app);
  app.use('/api/dependencies', dependenciesRoutes);
  app.use('/api/audit-logs', auditLogsRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
});

beforeEach(async () => {
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  // The token is the caller's user id.
  jest.spyOn(authService, 'verifyToken').mockImplementation((token) => {
    const person = people.get(token)!;
    return { userId: person.userId, organizationId: person.orgId, email: person.email, role: 'owner', type: 'access' } as unknown as ReturnType<typeof authService.verifyToken>;
  });
  const [orgA, orgB] = [await createOrg(), await createOrg()];
  [owner, adminUser, member, viewer, outsider] = await Promise.all([
    createPerson(orgA, 'owner'), createPerson(orgA, 'admin'), createPerson(orgA, 'member'), createPerson(orgA, 'viewer'), createPerson(orgB, 'owner'),
  ]);
  gateway = await createService(orgA, 'api-gateway');
  auth = await createService(orgA, 'auth-service');
});

afterEach(() => {
  failCommit = false;
  breakQuery = null;
  tagsAfterTransaction = null;
  jest.restoreAllMocks();
});

afterAll(async () => {
  Client.prototype.query = driverQuery as unknown as typeof Client.prototype.query;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await admin.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1::uuid[])', [orgIds]);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [orgIds]);
  await admin.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [userIds]);
  await pool.end();
  await admin.end();
});

it('the application pool runs as devcontrol, which row level security restricts', async () => {
  const { rows } = await pool.query(
    `SELECT current_user::text AS name, rolsuper, rolbypassrls, row_security_active('service_dependencies') AS dependencies, row_security_active('audit_logs') AS audit
       FROM pg_roles WHERE rolname = current_user`);
  expect(rows).toEqual([{ name: 'devcontrol', rolsuper: false, rolbypassrls: false, dependencies: true, audit: true }]);
});

describe('each change has one record', () => {
  const names = () => ({ source_service_id: gateway, source_service_name: 'api-gateway', target_service_id: auth, target_service_name: 'auth-service' });

  it('add: who, where, which dependency and what was added', async () => {
    const { status, body } = await add(adminUser, gateway, auth, 'data', { description: 'reads users', is_critical: true }, { 'X-Forwarded-For': '203.0.113.9' });

    expect(status).toBe(201);
    expect(body.data).toMatchObject({ organization_id: owner.orgId, dependency_type: 'data', description: 'reads users', is_critical: true, created_by: adminUser.email });
    expect(await records()).toEqual([expect.objectContaining({
      action: 'service_dependency.created', user_id: adminUser.userId, organization_id: owner.orgId,
      resource_type: 'service_dependency', resource_id: body.data.id,
      changes: { after: { dependency_type: 'data', description: 'reads users', is_critical: true, metadata: {} } },
      metadata: { ...names(), dependency_type: 'data' },
      ip_address: '203.0.113.9', user_agent: 'dep-audit-test',
    })]);
  });

  it('edit: before and after of the changed fields only', async () => {
    const id = await seedDependency('runtime', { description: 'calls', critical: false });

    // The type is sent but is not a change.
    const { status, body } = await edit(owner, id, { dependency_type: 'runtime', description: 'calls login', is_critical: true });

    expect(status).toBe(200);
    expect(body.data).toMatchObject({ id, dependency_type: 'runtime', description: 'calls login', is_critical: true });
    expect(body.changed).toBe(true);
    const row = await stored(id);
    expect(row).toMatchObject({ dependency_type: 'runtime', description: 'calls login', is_critical: true });
    expect(row.updated_at.getTime()).toBeGreaterThan(row.created_at.getTime());
    expect(await records()).toEqual([expect.objectContaining({
      action: 'service_dependency.updated', user_id: owner.userId, organization_id: owner.orgId, resource_type: 'service_dependency', resource_id: id,
      changes: { before: { description: 'calls', is_critical: false }, after: { description: 'calls login', is_critical: true } },
      metadata: { ...names(), dependency_type: 'runtime' },
    })]);
  });

  it('edit of the type: the record names the new type, and holds both', async () => {
    const id = await seedDependency('runtime');
    expect((await edit(owner, id, { dependency_type: 'data' })).status).toBe(200);
    expect(await records()).toEqual([expect.objectContaining({
      changes: { before: { dependency_type: 'runtime' }, after: { dependency_type: 'data' } },
      metadata: { ...names(), dependency_type: 'data' },
    })]);
  });

  it('delete: what was deleted', async () => {
    const id = await seedDependency('deployment', { description: 'ships after', critical: true });

    expect((await remove(owner, id)).status).toBe(200);

    expect(await stored(id)).toBeUndefined();
    expect(await records()).toEqual([expect.objectContaining({
      action: 'service_dependency.deleted', user_id: owner.userId, organization_id: owner.orgId, resource_type: 'service_dependency', resource_id: id,
      changes: { before: {
        dependency_type: 'deployment', description: 'ships after', is_critical: true, metadata: {},
        created_by: 'seed@example.test', created_at: '2026-12-01T00:00:00.000Z',
      } },
      metadata: { ...names(), dependency_type: 'deployment' },
    })]);
  });

  it('keeps the names as they were, after a rename and after the service is deleted', async () => {
    const { id } = (await add(owner, gateway, auth)).body.data;
    await admin.query(`UPDATE services SET name = 'edge' WHERE id = $1`, [gateway]);
    await edit(owner, id, { is_critical: true });
    // The cascade removes the dependency. Known gap (pr3-8): it leaves no record.
    await admin.query('DELETE FROM services WHERE id = $1', [auth]);

    expect(await stored(id)).toBeUndefined();
    const { body } = await call(owner, 'GET', '/audit-logs');
    expect(body.data.map((row: any) => [row.action, row.metadata.source_service_name, row.metadata.target_service_name, row.user_email]).sort()).toEqual([
      ['service_dependency.created', 'api-gateway', 'auth-service', owner.email],
      ['service_dependency.updated', 'edge', 'auth-service', owner.email],
    ]);
  });
});

describe('a record that cannot be saved takes the change with it', () => {
  const failed = (verb: string) => ({ status: 500, body: { success: false, error: `Failed to ${verb} dependency`, code: 'DEPENDENCY_NOT_SAVED' } });
  /** PostgreSQL refused the audit insert, and nothing before it. */
  const expectAuditRefused = () => expect(errorSpy.mock.calls.flat()).toContainEqual(expect.objectContaining({ code: '22001' }));

  it('add: nothing is added', async () => {
    expect(await add(owner, gateway, auth, 'runtime', {}, AUDIT_INSERT_FAILS)).toEqual(failed('create'));
    expectAuditRefused();
    expect(await storedIn(owner.orgId)).toEqual([]);
    expect(await records()).toEqual([]);
  });

  it('edit: the dependency is as it was, updated_at included', async () => {
    const id = await seedDependency('runtime', { description: 'calls' });
    const before = await stored(id);
    expect(await edit(owner, id, { dependency_type: 'data', description: 'x', is_critical: true }, AUDIT_INSERT_FAILS)).toEqual(failed('update'));
    expectAuditRefused();
    expect(await stored(id)).toEqual(before);
    expect(await records()).toEqual([]);
  });

  it('delete: the dependency is still there', async () => {
    const id = await seedDependency();
    const before = await stored(id);
    expect(await remove(owner, id, AUDIT_INSERT_FAILS)).toEqual(failed('delete'));
    expectAuditRefused();
    expect(await stored(id)).toEqual(before);
    expect(await records()).toEqual([]);
  });

  it('a COMMIT with no answer is reported as unknown, never as not saved', async () => {
    const id = await seedDependency();
    failCommit = true;
    for (const answer of [await add(owner, gateway, auth, 'data'), await edit(owner, id, { is_critical: true }), await remove(owner, id)]) {
      expect(answer).toMatchObject({ status: 500, body: { success: false, code: 'DEPENDENCY_OUTCOME_UNKNOWN' } });
    }
  });
});

describe('two workspaces', () => {
  it('another workspace\'s dependency is not found: not read, edited or deleted, and nothing is recorded in either', async () => {
    const id = await seedDependency('runtime', { description: 'calls' });
    const before = await stored(id);
    const missing = { status: 404, body: { success: false, error: 'Dependency not found' } };

    expect(await call(outsider, 'GET', `/dependencies/${id}`)).toEqual(missing);
    expect(await edit(outsider, id, { is_critical: true })).toEqual(missing);
    expect(await remove(outsider, id)).toEqual(missing);

    expect((await call(outsider, 'GET', '/dependencies')).body.data).toEqual([]);
    expect(await stored(id)).toEqual(before);
    expect([...(await records()), ...(await records(outsider.orgId))]).toEqual([]);
  });

  it('another workspace\'s services cannot be used, in either place', async () => {
    const own = await createService(outsider.orgId, 'own');
    for (const [source, target] of [[own, auth], [gateway, own], [gateway, auth]]) {
      expect(await add(outsider, source, target)).toEqual({ status: 404, body: { success: false, error: 'Service not found' } });
    }
    expect([...(await storedIn(owner.orgId)), ...(await storedIn(outsider.orgId)), ...(await records()), ...(await records(outsider.orgId))]).toEqual([]);
  });

  it('each reads its own records only', async () => {
    const { id } = (await add(owner, gateway, auth)).body.data;
    await edit(owner, id, { is_critical: true });
    await remove(owner, id);
    const [c, d] = [await createService(outsider.orgId, 'c'), await createService(outsider.orgId, 'd')];
    await add(outsider, c, d);

    const theirs = (await call(outsider, 'GET', '/audit-logs')).body;
    expect(theirs).toMatchObject({ total: 1, data: [{ metadata: { source_service_name: 'c', target_service_name: 'd' } }] });
    expect(JSON.stringify(theirs)).not.toMatch(new RegExp(`api-gateway|auth-service|${id}|${owner.orgId}`));
    expect((await call(owner, 'GET', '/audit-logs')).body.total).toBe(3);
  });

  it('the policies alone keep them apart, with no workspace named in the statement', async () => {
    const id = await seedDependency();
    await add(owner, gateway, auth, 'data');
    const client = await pool.connect();
    try {
      await client.query(`SELECT set_config('app.current_organization_id', $1, false)`, [outsider.orgId]);
      expect((await client.query('SELECT id FROM service_dependencies WHERE id = $1', [id])).rowCount).toBe(0);
      expect((await client.query('UPDATE service_dependencies SET is_critical = true WHERE id = $1', [id])).rowCount).toBe(0);
      expect((await client.query('DELETE FROM service_dependencies WHERE id = $1', [id])).rowCount).toBe(0);
      expect((await client.query('SELECT id FROM audit_logs WHERE organization_id = $1', [owner.orgId])).rowCount).toBe(0);
      await expect(client.query(`INSERT INTO audit_logs (organization_id, action, resource_type) VALUES ($1, 'x', 'x')`, [owner.orgId]))
        .rejects.toMatchObject({ code: '42501' });
    } finally {
      client.release();
    }
    expect(await stored(id)).toMatchObject({ is_critical: false });
  });
});

describe('two people at once', () => {
  /** Runs `requests` while another transaction holds the dependency, so that all of them are waiting for it together. */
  async function whileHeld<T>(id: string, requests: () => Promise<T>[], waiting: number, meanwhile?: string): Promise<T[]> {
    const holder = await admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM service_dependencies WHERE id = $1 FOR UPDATE', [id]);
      const answers = Promise.all(requests());
      await waitForBlocked(waiting);
      if (meanwhile) await holder.query(meanwhile, [id]);
      await holder.query('COMMIT');
      return await answers;
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  }

  it('the same field: the last save wins, and the second record starts from what the first saved', async () => {
    const id = await seedDependency('runtime');
    const answers = await whileHeld(id, () => [edit(owner, id, { dependency_type: 'data' }), edit(adminUser, id, { dependency_type: 'deployment' })], 2);
    expect(answers.map((a) => a.status)).toEqual([200, 200]);

    const both = await records();
    expect(both).toHaveLength(2);
    const first = both.find((r) => r.changes.before!.dependency_type === 'runtime')!;
    const second = both.find((r) => r !== first)!;
    expect(second.changes.before).toEqual(first.changes.after);
    expect((await stored(id)).dependency_type).toBe(second.changes.after!.dependency_type);
    for (const record of both) {
      expect(record.user_id).toBe(record.changes.after!.dependency_type === 'data' ? owner.userId : adminUser.userId);
    }
  });

  it('different fields: both are kept, and each record holds its own', async () => {
    const id = await seedDependency('runtime', { description: 'calls' });
    await whileHeld(id, () => [edit(owner, id, { description: 'calls login' }), edit(adminUser, id, { is_critical: true })], 2);

    expect(await stored(id)).toMatchObject({ description: 'calls login', is_critical: true });
    const changes = Object.fromEntries((await records()).map((r) => [r.user_id, r.changes]));
    expect(changes).toEqual({
      [owner.userId]: { before: { description: 'calls' }, after: { description: 'calls login' } },
      [adminUser.userId]: { before: { is_critical: false }, after: { is_critical: true } },
    });
  });

  it('deleted while an edit waits: the edit is a 404 with no record', async () => {
    const id = await seedDependency();
    const [answer] = await whileHeld(id, () => [edit(owner, id, { is_critical: true })], 1, 'DELETE FROM service_dependencies WHERE id = $1');
    expect(answer.status).toBe(404);
    expect(await records()).toEqual([]);
  });

  it('two deletes: one 200, one 404, one record', async () => {
    const id = await seedDependency();
    const answers = await whileHeld(id, () => [remove(owner, id), remove(adminUser, id)], 2);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 404]);
    expect((await records()).map((r) => r.action)).toEqual(['service_dependency.deleted']);
  });
});

describe('an add holds both services until it is saved', () => {
  it.each([['source', () => gateway], ['target', () => auth]])('the %s service cannot be deleted in between', async (_which, service) => {
    // The add has written its row and waits to write its record, which refers to the acting user: another transaction holds that row.
    const holder = await admin.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE', [owner.userId]);
      const adding = add(owner, gateway, auth);
      for (let i = 0; ; i += 1) {
        const { rows } = await admin.query(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%INSERT INTO audit_logs%'`);
        if (rows[0].n === 1) break;
        if (i === 100) throw new Error('the add never waited to write its record');
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      // The lock a foreign key check takes (KEY SHARE) lets a rename through; the add's own (SHARE) does not.
      await expect(admin.query(`SELECT 1 FROM services WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [service()])).rejects.toMatchObject({ code: '55P03' });
      await holder.query('COMMIT');
      expect((await adding).status).toBe(201);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await records()).toHaveLength(1);
  });
});

describe('reading (3a-5)', () => {
  const DATABASE_TEXT = /syntax|uuid|relation|no_such_table|secret_column|column|SELECT|details|postgres|22P02|42P01/i;
  const notFound = (what: string) => ({ status: 404, body: { success: false, error: `${what} not found` } });

  it.each(['nope', '123', '%27%20OR%201=1', `${randomUUID()}x`, '%00'])('the id "%s" is answered as an id that doesn\'t exist', async (id) => {
    await seedDependency();
    for (const [path, what] of [['', 'Dependency'], ['/impact', 'Service']]) {
      const unknown = await call(owner, 'GET', `/dependencies${path}/${randomUUID()}`);
      expect(unknown).toEqual(notFound(what));
      expect(await call(owner, 'GET', `/dependencies${path}/${id}`)).toEqual(unknown);
    }
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('another workspace\'s dependency and service are answered as ones that don\'t exist, and its rows are in no read', async () => {
    const id = await seedDependency('runtime', { description: 'calls' });
    expect(await call(outsider, 'GET', `/dependencies/${id}`)).toEqual(await call(outsider, 'GET', `/dependencies/${randomUUID()}`));
    expect(await call(outsider, 'GET', `/dependencies/impact/${gateway}`)).toEqual(await call(outsider, 'GET', `/dependencies/impact/${randomUUID()}`));
    expect(await call(outsider, 'GET', `/dependencies?source_service_id=${gateway}`)).toEqual({ status: 200, body: { success: true, data: [], total: 0 } });
    expect((await call(outsider, 'GET', '/dependencies/graph')).body.data).toEqual({ nodes: [], edges: [] });
    expect((await call(outsider, 'GET', '/dependencies/cycles')).body.data).toEqual([]);
    // Their owner does read them.
    expect((await call(owner, 'GET', `/dependencies/${id}`)).body.data).toMatchObject({ id, source_service_name: 'api-gateway' });
    expect((await call(owner, 'GET', `/dependencies/impact/${gateway}`)).body.data).toMatchObject({ service_id: gateway, total_upstream: 1 });
  });

  const SERVICE_ID = 'Must be a service ID';
  const TYPE = 'Must be one of: runtime, data, deployment, shared-lib';
  const FLAG = 'Must be true or false';
  it.each([
    ['source_service_id', 'nope', SERVICE_ID], ['source_service_id', '', SERVICE_ID], ['target_service_id', 'nope', SERVICE_ID], ['target_service_id', '', SERVICE_ID],
    ['dependency_type', 'bogus', TYPE], ['dependency_type', '', TYPE], ['is_critical', 'yes', FLAG], ['is_critical', '', FLAG],
  ])('the filter %s=%s is 400 and named', async (name, value, rule) => {
    await seedDependency();
    const refused = { status: 400, body: { success: false, error: `Invalid ${name}. ${rule}` } };
    expect(await call(owner, 'GET', `/dependencies?${name}=${value}`)).toEqual(refused);
    // Sent twice, or as an object.
    expect(await call(owner, 'GET', `/dependencies?${name}=${value}&${name}=${value}`)).toEqual(refused);
    expect(await call(owner, 'GET', `/dependencies?${name}[a]=${value}`)).toEqual(refused);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('each filter still filters', async () => {
    const [plain, critical] = [await seedDependency('runtime'), await seedDependency('data', { critical: true })];
    const list = async (query: string) => (await call(owner, 'GET', `/dependencies${query}`)).body.data.map((row: { id: string }) => row.id).sort();
    const both = [plain, critical].sort();
    expect(await list('')).toEqual(both);
    expect(await list(`?source_service_id=${gateway}`)).toEqual(both);
    expect(await list(`?source_service_id=${auth}`)).toEqual([]);
    expect(await list(`?target_service_id=${auth}`)).toEqual(both);
    expect(await list(`?target_service_id=${gateway}`)).toEqual([]);
    expect(await list('?dependency_type=data')).toEqual([critical]);
    expect(await list('?is_critical=true')).toEqual([critical]);
    expect(await list('?is_critical=false')).toEqual([plain]);
    expect(await list('?is_critical=false&dependency_type=data')).toEqual([]);
  });

  it('is_critical=false lists this workspace\'s other dependencies only', async () => {
    const plain = await seedDependency('runtime');
    await seedDependency('data', { critical: true });
    const [from, to] = [await createService(outsider.orgId, 'their-api'), await createService(outsider.orgId, 'their-db')];
    const theirs = (await add(outsider, from, to)).body.data.id;
    const ids = async (person: Person) => (await call(person, 'GET', '/dependencies?is_critical=false')).body.data.map((row: { id: string }) => row.id);
    expect(await ids(owner)).toEqual([plain]);
    expect(await ids(outsider)).toEqual([theirs]);
  });

  it.each([
    ['source_service_id', () => gateway, () => auth, SERVICE_ID], ['target_service_id', () => auth, () => gateway, SERVICE_ID],
    ['dependency_type', () => 'runtime', () => 'data', TYPE], ['is_critical', () => 'true', () => 'false', FLAG],
  ])('the filter %s sent twice with valid values is 400, for either workspace', async (name, first, second, rule) => {
    await seedDependency();
    const refused = { status: 400, body: { success: false, error: `Invalid ${name}. ${rule}` } };
    for (const person of [owner, outsider]) {
      expect(await call(person, 'GET', `/dependencies?${name}=${first()}&${name}=${first()}`)).toEqual(refused);
      expect(await call(person, 'GET', `/dependencies?${name}=${first()}&${name}=${second()}`)).toEqual(refused);
    }
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it.each<[string, () => string, RegExp, string]>([
    ['list', () => '', /FROM service_dependencies/, 'Failed to fetch dependencies'],
    ['list with filters', () => `?source_service_id=${gateway}&dependency_type=data`, /FROM service_dependencies/, 'Failed to fetch dependencies'],
    ['one', () => `/${randomUUID()}`, /FROM service_dependencies/, 'Failed to fetch dependency'],
    ['graph, services', () => '/graph', /FROM services/, 'Failed to fetch dependency graph'],
    ['graph, dependencies', () => '/graph', /FROM service_dependencies/, 'Failed to fetch dependency graph'],
    ['impact, service', () => `/impact/${gateway}`, /FROM services/, 'Failed to fetch impact analysis'],
    ['impact, dependencies', () => `/impact/${gateway}`, /FROM service_dependencies/, 'Failed to fetch impact analysis'],
    ['loops', () => '/cycles', /FROM service_dependencies/, 'Failed to detect circular dependencies'],
  ])('a database error in %s is a fixed answer, with the error in the log only', async (_read, path, statement, error) => {
    breakQuery = statement;
    const answer = await call(owner, 'GET', `/dependencies${path()}`);
    expect(answer).toEqual({ status: 500, body: { success: false, error } });
    expect(JSON.stringify(answer.body)).not.toMatch(DATABASE_TEXT);
    // PostgreSQL's own error: no such table.
    expect(errorSpy.mock.calls.flat()).toContainEqual(expect.objectContaining({ code: '42P01' }));
  });
});

describe('changes that are refused or are none', () => {
  it('a service added as its own dependency is 400 in any letter case, and nothing is added in either workspace', async () => {
    const itself = { status: 400, body: { success: false, error: "A service can't depend on itself." } };
    const upper = gateway.toUpperCase();
    expect(upper).not.toBe(gateway);
    for (const person of [owner, outsider]) {
      for (const [source, target] of [[gateway, gateway], [upper, gateway], [gateway, upper], [upper, upper]]) {
        expect(await add(person, source, target)).toEqual(itself);
      }
    }
    expect([await storedIn(owner.orgId), await storedIn(outsider.orgId)]).toEqual([[], []]);
    expect([await records(), await records(outsider.orgId)]).toEqual([[], []]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('an edit into a duplicate is 409, changes nothing and records nothing', async () => {
    await seedDependency('runtime');
    const id = await seedDependency('data');
    const before = await stored(id);
    const message = 'This dependency already exists.';
    expect(await edit(owner, id, { dependency_type: 'runtime', is_critical: true })).toEqual({ status: 409, body: { success: false, error: message, message } });
    expect(await stored(id)).toEqual(before);
    expect(await records()).toEqual([]);
  });

  it('an already deleted dependency is 404 to edit and to delete, with no second record', async () => {
    const id = await seedDependency();
    await remove(owner, id);
    const missing = { status: 404, body: { success: false, error: 'Dependency not found' } };
    expect(await edit(owner, id, { is_critical: true })).toEqual(missing);
    expect(await remove(owner, id)).toEqual(missing);
    expect(await records()).toHaveLength(1);
  });

  it.each([
    ['the same values', { dependency_type: 'runtime', description: 'calls', is_critical: false, metadata: {} }],
    ['no field at all', {}],
    ['no body', undefined],
  ])('an edit with %s writes nothing and leaves "last edited" alone', async (_label, body) => {
    const id = await seedDependency('runtime', { description: 'calls' });
    const before = await stored(id);
    const { status, body: answer } = await edit(owner, id, body);
    expect(status).toBe(200);
    expect(answer.data).toMatchObject({ id, dependency_type: 'runtime', description: 'calls' });
    expect(answer.changed).toBe(false);
    expect(await stored(id)).toEqual(before);
    expect(await records()).toEqual([]);
  });

  it('no description is one value: empty and null are no change, and clearing one stores null', async () => {
    const id = await seedDependency('runtime', { description: null });
    await edit(owner, id, { description: '' });
    expect(await records()).toEqual([]);

    await edit(owner, id, { description: 'calls' });
    await edit(owner, id, { description: '' });
    expect((await stored(id)).description).toBeNull();
    expect((await records()).map((r) => r.changes)).toEqual([
      { before: { description: null }, after: { description: 'calls' } },
      { before: { description: 'calls' }, after: { description: null } },
    ]);
  });

  it('an edit cannot change either service', async () => {
    const other = await createService(owner.orgId, 'other');
    const id = await seedDependency();
    const before = await stored(id);
    const services = { source_service_id: other, target_service_id: other, organization_id: outsider.orgId, created_by: 'x' };
    expect((await edit(owner, id, services)).status).toBe(200);
    expect(await stored(id)).toEqual(before);
    expect(await records()).toEqual([]);

    expect((await edit(owner, id, { ...services, is_critical: true })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ source_service_id: gateway, target_service_id: auth, organization_id: owner.orgId, created_by: 'seed@example.test', is_critical: true });
    expect((await records())[0].changes).toEqual({ before: { is_critical: false }, after: { is_critical: true } });
  });

  it('a member and a viewer get the same 403 as before, and nothing changes', async () => {
    const id = await seedDependency();
    const before = await stored(id);
    for (const [person, role] of [[member, 'member'], [viewer, 'viewer']] as const) {
      const refused = { status: 403, body: { success: false, error: 'Insufficient permissions', required: ['owner', 'admin'], current: role } };
      expect(await add(person, gateway, auth, 'data')).toEqual(refused);
      expect(await edit(person, id, { is_critical: true })).toEqual(refused);
      expect(await remove(person, id)).toEqual(refused);
    }
    expect(await storedIn(owner.orgId)).toEqual([before]);
    expect(await records()).toEqual([]);
  });

  it.each([
    ['an unknown type', { dependency_type: 'bogus' }],
    ['an empty type', { dependency_type: '' }],
    ['a null type', { dependency_type: null }],
    ['critical as text', { is_critical: 'true' }],
    ['critical as null', { is_critical: null }],
    ['a description that is not text', { description: { a: 1 } }],
    ['metadata that is not an object', { metadata: [1] }],
  ])('an edit with %s is 400', async (_label, body) => {
    const id = await seedDependency();
    const before = await stored(id);
    expect(await edit(owner, id, { description: 'valid', ...body })).toMatchObject({ status: 400, body: { success: false } });
    expect(await stored(id)).toEqual(before);
    expect(await records()).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('an id that is no id is 404, not a server failure', async () => {
    expect((await edit(owner, 'not-an-id', { is_critical: true })).status).toBe(404);
    expect((await remove(owner, 'not-an-id')).status).toBe(404);
    expect(await add(owner, 'not-an-id', auth)).toEqual({ status: 404, body: { success: false, error: 'Service not found' } });
    expect(await add(owner, gateway, 'not-an-id')).toEqual({ status: 404, body: { success: false, error: 'Service not found' } });
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe('the workspace tag ends with the transaction', () => {
  /** The tag on every connection the pool holds, and whether any is still in a transaction. */
  async function poolState() {
    const clients = await Promise.all(Array.from({ length: pool.totalCount }, () => pool.connect()));
    try {
      return await Promise.all(clients.map(async (client) => {
        const { rows } = await client.query(`SELECT COALESCE(current_setting('app.current_organization_id', true), '') AS tag, now() AS began`);
        const later = await client.query(`SELECT now() > $1 AS idle`, [rows[0].began]);
        return { tag: rows[0].tag, idle: later.rows[0].idle };
      }));
    } finally {
      clients.forEach((client) => client.release());
    }
  }

  it.each<[string, () => Promise<{ status: number }>, number]>([
    ['add', () => add(owner, gateway, auth), 201],
    ['add, duplicate', async () => { await seedDependency(); return add(owner, gateway, auth); }, 409],
    ['add, another workspace\'s service', async () => add(owner, gateway, await createService(outsider.orgId, 'x')), 404],
    ['add, audit insert fails', () => add(owner, gateway, auth, 'runtime', {}, AUDIT_INSERT_FAILS), 500],
    ['edit', async () => edit(owner, await seedDependency(), { is_critical: true }), 200],
    ['edit, no change', async () => edit(owner, await seedDependency(), {}), 200],
    ['edit, duplicate', async () => { await seedDependency(); return edit(owner, await seedDependency('data'), { dependency_type: 'runtime' }); }, 409],
    ['edit, not found', () => edit(owner, randomUUID(), { is_critical: true }), 404],
    ['edit, audit insert fails', async () => edit(owner, await seedDependency(), { is_critical: true }, AUDIT_INSERT_FAILS), 500],
    ['delete', async () => remove(owner, await seedDependency()), 200],
    ['delete, not found', () => remove(owner, randomUUID()), 404],
    ['delete, audit insert fails', async () => remove(owner, await seedDependency(), AUDIT_INSERT_FAILS), 500],
  ])('%s', async (_label, request, status) => {
    tagsAfterTransaction = [];
    expect((await request()).status).toBe(status);
    // Gone when the transaction ends, not only when the connection is given back.
    expect(await Promise.all(tagsAfterTransaction)).toEqual(['']);
    tagsAfterTransaction = null;

    const connections = await poolState();
    expect(connections.length).toBeGreaterThan(0);
    for (const connection of connections) expect(connection).toEqual({ tag: '', idle: true });
  });

  it('a connection whose COMMIT failed is not used again', async () => {
    const id = await seedDependency();
    failCommit = true;
    expect((await edit(owner, id, { is_critical: true })).status).toBe(500);
    failCommit = false;
    for (const connection of await poolState()) expect(connection).toEqual({ tag: '', idle: true });
    expect(await stored(id)).toMatchObject({ is_critical: false });
    expect(await records()).toEqual([]);
  });
});
