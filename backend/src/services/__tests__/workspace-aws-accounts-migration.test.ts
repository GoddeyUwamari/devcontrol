/**
 * Admin migration 202701041200_create_workspace_aws_accounts (multi-account S2-1),
 * its rollback, and the two founder-run files in scripts/sql/: the
 * reconciliation (the migration's own block) and the consistency query.
 *
 * Static: the shape of the files, and that the block is the same, byte for byte.
 * Dynamic: every test runs in ONE rolled-back transaction, with aws_accounts in
 * production's shape (three full unique constraints, two live indexes,
 * connected_at without a time zone). The writers are tested in
 * routes/__tests__/workspace-aws-accounts-writers.db.test.ts. Placeholders only.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { recordConnectedAccount, retireConnection } from '../../repositories/aws-accounts.repository';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const DATABASE_DIR = path.join(__dirname, '../../../../database');
const ADMIN_DIR = path.join(DATABASE_DIR, 'migrations-admin');
const NAME = '202701041200_create_workspace_aws_accounts';
const read = (...file: string[]) => fs.readFileSync(path.join(DATABASE_DIR, ...file), 'utf8');
const MIGRATION_SQL = read('migrations-admin', `${NAME}.sql`);
const ROLLBACK_SQL = read('migrations-admin', `${NAME}_rollback.sql`);
const RECONCILE_FILE = read('../scripts/sql', 'reconcile_workspace_aws_accounts.sql');
const CONSISTENCY_FILE = read('../scripts/sql', 'workspace_aws_accounts_consistency.sql');

const withoutComments = (sql: string) => sql.replace(/--[^\n]*/g, '');
function blockOf(sql: string): string {
  const parts = sql.split(/^-- (?:>>>|<<<) reconciliation block$/m);
  if (parts.length !== 3) throw new Error('expected one marked reconciliation block');
  return parts[1];
}
const BLOCK = blockOf(MIGRATION_SQL);
/** The query alone: the tests run it inside their own transaction. */
const CONSISTENCY_SQL = withoutComments(CONSISTENCY_FILE).replace('BEGIN READ ONLY;', '').replace("SET LOCAL TimeZone = 'UTC';", '').replace('ROLLBACK;', '');

const ACCOUNTS = { a: '111111111111', b: '222222222222', c: '333333333333', d: '444444444444', other: '555555555555', demo: '111122223333' };
const MUST_BE_ZERO = ['connection_without_row', 'state_differs', 'nickname_differs', 'row_without_connection',
  'deleted_workspace_not_retired', 'workspace_without_one_primary', 'demo_row_in_new_table'] as const;

interface Db {
  q(text: string, values?: unknown[]): Promise<any[]>;
  client: Client;
  notices: string[];
}

/** `fn` in a transaction that is always rolled back, starting without the new table and with production's aws_accounts. */
async function rehearse(fn: (db: Db) => Promise<void>, { awsAccounts = true, connectedAtType = 'TIMESTAMP' } = {}): Promise<void> {
  const client = new Client({
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
  });
  const notices: string[] = [];
  client.on('notice', (n) => { if (n.message) notices.push(n.message); });
  await client.connect();
  const q = async (text: string, values?: unknown[]) => (await client.query(text, values)).rows;
  try {
    await q('BEGIN');
    await q("SET LOCAL lock_timeout = '10s'");
    await q(ROLLBACK_SQL);
    await q('DROP TABLE IF EXISTS public.aws_accounts CASCADE');
    if (awsAccounts) {
      await q(`
        CREATE TABLE public.aws_accounts (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID, role_arn TEXT NOT NULL, account_id VARCHAR(32), nickname VARCHAR(255),
          connected_at ${connectedAtType}, status VARCHAR(32) DEFAULT 'active', external_id VARCHAR(64), region VARCHAR(32) DEFAULT 'us-east-1',
          disconnect_requested_at TIMESTAMPTZ, disconnect_requested_by UUID, disconnecting_at TIMESTAMPTZ, disconnected_at TIMESTAMPTZ,
          CONSTRAINT aws_accounts_org_id_key UNIQUE (org_id), CONSTRAINT aws_accounts_account_id_unique UNIQUE (account_id));
        -- On its own: CREATE TABLE would merge two identical constraints into one.
        ALTER TABLE public.aws_accounts ADD CONSTRAINT aws_accounts_org_id_unique UNIQUE (org_id);
        CREATE UNIQUE INDEX aws_accounts_live_org_uidx ON public.aws_accounts (org_id) WHERE status IN ('active', 'disconnecting');
        CREATE UNIQUE INDEX aws_accounts_live_account_uidx ON public.aws_accounts (account_id) WHERE status IN ('active', 'disconnecting');`);
    }
    await fn({ q, client, notices });
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

const failure = async (db: Db, sql: string, values?: unknown[]): Promise<string> => {
  await db.q('SAVEPOINT f');
  try {
    await db.q(sql, values);
    await db.q('RELEASE SAVEPOINT f');
    return 'allowed';
  } catch (error: any) {
    await db.q('ROLLBACK TO SAVEPOINT f');
    return `${error.code} ${error.message}`;
  }
};

let sequence = 0;
async function workspace(db: Db, { closed = false, demo = false } = {}): Promise<string> {
  const name = `wa-mig-${process.pid}-${(sequence += 1)}`;
  return (await db.q(
    `INSERT INTO organizations (name, slug, display_name, is_demo, deleted_at) VALUES ($1, $1, $1, $2, CASE WHEN $3 THEN TIMESTAMPTZ '2026-12-20 10:00Z' END) RETURNING id::text AS id`,
    [name, demo, closed]))[0].id;
}
async function connection(db: Db, org: string, account: string | null, { status = 'active' as string | null, nickname = null as string | null, ended = null as string | null } = {}): Promise<void> {
  await db.q(
    `INSERT INTO aws_accounts (org_id, role_arn, account_id, nickname, status, connected_at, disconnected_at)
     VALUES ($1, 'arn:aws:iam::' || coalesce($2, '') || ':role/DevControlRole', $2, $3, $4, '2026-12-01 09:30:00', $5)`,
    [org, account, nickname, status, ended]);
}
const rowsOf = (db: Db, org: string) => db.q(
  `SELECT aws_account_id, state, nickname, is_primary, first_connected_at, disconnected_at, first_seen_source
     FROM workspace_aws_accounts WHERE organization_id = $1 ORDER BY aws_account_id`, [org]);
const everything = async (db: Db) => ({
  accounts: await db.q('SELECT * FROM aws_accounts ORDER BY id'), copy: await db.q('SELECT * FROM workspace_aws_accounts ORDER BY id'),
});
/** Runs the block; the two counts it reports. */
async function reconcile(db: Db): Promise<[number, number]> {
  db.notices.length = 0;
  await db.q(BLOCK);
  const counts = db.notices.map((n) => /^reconciled: (\d+) set to disconnected, (\d+) added or corrected$/.exec(n)).find(Boolean);
  if (!counts) throw new Error(`no counts reported: ${db.notices.join(' | ')}`);
  return [Number(counts[1]), Number(counts[2])];
}
/** The "must all be 0" counts that are not 0; [] is a pass. */
async function mismatches(db: Db): Promise<string[]> {
  const [row] = await db.q(CONSISTENCY_SQL);
  expect(row.sees_all_rows).toBe(true);
  return MUST_BE_ZERO.filter((name) => Number(row[name]) !== 0).map((name) => `${name}=${row[name]}`);
}
const CONNECTED_AT = new Date('2026-12-01T09:30:00Z');
const copyOf = (account: string, extra = {}) => ({
  aws_account_id: account, state: 'connected', nickname: null, is_primary: true, first_connected_at: CONNECTED_AT, disconnected_at: null, first_seen_source: 'backfill', ...extra });

describe('the files', () => {
  const sql = withoutComments(MIGRATION_SQL);

  it('start with the 3 s lock timeout; the migration creates one table and never writes or alters an existing one', () => {
    for (const file of [MIGRATION_SQL, ROLLBACK_SQL]) expect(withoutComments(file).trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
    expect([...sql.matchAll(/\bCREATE TABLE\s+([\w.]+)/gi)].map((m) => m[1])).toEqual(['public.workspace_aws_accounts']);
    expect([...sql.matchAll(/\b(?:ALTER TABLE|INSERT INTO|UPDATE|DELETE FROM|DROP TABLE|TRUNCATE)\s+(public\.\w+)/g)].map((m) => m[1]).filter((t) => t !== 'public.workspace_aws_accounts')).toEqual([]);
    expect(sql).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.workspace_aws_accounts TO devcontrol;');
  });

  it('the rerun file holds the migration block byte for byte, rolls back unless told to commit, and is out of the runner\'s reach', () => {
    expect(blockOf(RECONCILE_FILE)).toBe(BLOCK);
    expect(BLOCK).toContain('ON CONFLICT (organization_id, aws_account_id) DO UPDATE');
    expect(RECONCILE_FILE).toMatch(/\\if :do_commit\n {2}COMMIT;\n[^\n]*\n\\else\n {2}ROLLBACK;/);
    expect(RECONCILE_FILE).toMatch(/\\if :\{\?commit\}\n\\else\n {2}\\set commit no\n\\endif/);
    for (const dir of ['migrations', 'migrations-admin']) {
      expect((getMigrationFiles(path.join(DATABASE_DIR, dir)) as string[]).filter((f) => /reconcile|consistency/.test(f))).toEqual([]);
    }
  });

  it('the consistency query is read-only', () => {
    const query = withoutComments(CONSISTENCY_FILE).trim();
    expect(query.startsWith('BEGIN READ ONLY;')).toBe(true);
    expect(query.endsWith('ROLLBACK;')).toBe(true);
    expect(query).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|COMMIT)\b/);
  });

  it('the migration is administrative and documented; the rollback never uses CASCADE and is never selected', () => {
    const adminFiles: string[] = getMigrationFiles(ADMIN_DIR);
    expect(adminFiles).toContain(`${NAME}.sql`);
    expect(adminFiles).not.toContain(`${NAME}_rollback.sql`);
    expect(getMigrationFiles(path.join(DATABASE_DIR, 'migrations'))).not.toContain(`${NAME}.sql`);
    expect(withoutComments(ROLLBACK_SQL)).not.toMatch(/\bCASCADE\b/);
    const readme = read('migrations-admin', 'README.md');
    expect(readme).toContain(`**\`${NAME}.sql\`**`);
    expect(readme).toContain(`## Classification -- \`${NAME}.sql\``);
  });
});

describe('the table', () => {
  it('owner, forced row security, one policy, exact grants, marker, demo trigger', () => rehearse(async (db) => {
    await db.q(MIGRATION_SQL);
    const [state] = await db.q(`
      SELECT pg_get_userbyid(c.relowner) = current_user AS owned_by_runner, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
             ARRAY(SELECT x FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) x
                    WHERE has_table_privilege('devcontrol', c.oid, x) ORDER BY x) AS devcontrol,
             (SELECT count(*)::int FROM aclexplode(c.relacl) a WHERE a.grantee = 0) AS public_grants,
             starts_with(obj_description(c.oid, 'pg_class'), '[${NAME}]') AS marked,
             (SELECT count(*)::int FROM pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'demo_workspace_refuse_row') AS demo_trigger
        FROM pg_class c WHERE c.oid = 'public.workspace_aws_accounts'::regclass`);
    expect(state).toEqual({ owned_by_runner: true, rls: true, force: true, policies: 1, devcontrol: ['INSERT', 'SELECT', 'UPDATE'], public_grants: 0, marked: true, demo_trigger: 1 });
  }));

  it('T-52: refuses a second primary, a primary that is not connected, an end time on a live row, a malformed ID, an unknown state or source, a duplicate, a demo row', () => rehearse(async (db) => {
    await db.q(MIGRATION_SQL);
    const org = await workspace(db);
    const insert = (columns: Record<string, unknown>, target = org) => {
      const row: Record<string, unknown> = { organization_id: target, aws_account_id: ACCOUNTS.b, state: 'connected', first_seen_source: 'connect', ...columns };
      return failure(db, `INSERT INTO workspace_aws_accounts (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
    };
    expect(await insert({ aws_account_id: ACCOUNTS.a, is_primary: true })).toBe('allowed');
    expect(await insert({ is_primary: true })).toMatch(/^23505 .*workspace_aws_accounts_one_primary_uidx/);
    expect(await insert({ aws_account_id: ACCOUNTS.a })).toMatch(/^23505 .*workspace_aws_accounts_org_account_key/);
    const other = await workspace(db);
    for (const state of ['disconnected', 'billing_visible']) {
      expect(await insert({ state, is_primary: true }, other)).toMatch(/^23514 .*workspace_aws_accounts_primary_connected/);
    }
    expect(await insert({ disconnected_at: new Date() })).toMatch(/^23514 .*workspace_aws_accounts_disconnected_time/);
    for (const bad of [{ aws_account_id: '12345' }, { aws_account_id: 'abcdefabcdef' }, { state: 'gone' }, { first_seen_source: 'guess' }]) expect(await insert(bad)).toMatch(/^23514 /);
    expect(await insert({}, await workspace(db, { demo: true }))).toMatch(/^23514 .*not allowed for the demo organization/);
    // Two connected accounts are allowed by the table (only the primary is unique): M8's concern, not S2-1's.
    expect(await insert({})).toBe('allowed');
  }));

  it('refuses a second run, a missing aws_accounts column, and a run without superuser', () => rehearse(async (db) => {
    await db.q('SAVEPOINT fresh');
    await db.q('ALTER TABLE aws_accounts DROP COLUMN disconnected_at');
    expect(await failure(db, MIGRATION_SQL)).toMatch(/aws_accounts\.disconnected_at does not exist/);
    await db.q('ROLLBACK TO SAVEPOINT fresh');
    await db.q('SET LOCAL ROLE devcontrol');
    expect(await failure(db, MIGRATION_SQL)).toMatch(/run as a superuser/);
    await db.q('RESET ROLE');
    await db.q(MIGRATION_SQL);
    expect(await failure(db, MIGRATION_SQL)).toMatch(/workspace_aws_accounts already exists/);
  }));

  it('review L-2: it holds the lock that makes every write to organizations wait, as its README section says', () => rehearse(async (db) => {
    const held = async () => (await db.q(
      `SELECT count(*)::int AS n FROM pg_locks WHERE pid = pg_backend_pid() AND granted
          AND relation = 'public.organizations'::regclass AND mode = 'ShareRowExclusiveLock'`))[0].n;
    expect(await held()).toBe(0);
    await db.q(MIGRATION_SQL);
    expect(await held()).toBe(1);
    const section = read('migrations-admin', 'README.md').split(`## Classification -- \`${NAME}.sql\``)[1].split('\n## ')[0];
    expect(section).toContain('EVERY write to `organizations` waits');
  }));
});

describe('the backfill', () => {
  it('T-33, T-49: copies each open workspace\'s connection, leaves out the demo and closed ones, and never changes aws_accounts', () => rehearse(async (db) => {
    const [live, leaving, former, closed, never, demo] = [await workspace(db), await workspace(db), await workspace(db), await workspace(db, { closed: true }), await workspace(db), await workspace(db, { demo: true })];
    await connection(db, live, ACCOUNTS.a, { nickname: 'Production' });
    await connection(db, leaving, ACCOUNTS.b, { status: 'disconnecting' });
    await connection(db, former, ACCOUNTS.c, { status: 'disconnected', ended: '2026-12-10T08:00:00Z' });
    await connection(db, closed, ACCOUNTS.d, { status: 'disconnected', ended: '2026-12-20T10:00:00Z' });
    await connection(db, demo, ACCOUNTS.demo);
    const before = await db.q('SELECT * FROM aws_accounts ORDER BY id');
    await db.q(MIGRATION_SQL);
    expect(await db.q('SELECT * FROM aws_accounts ORDER BY id')).toEqual(before);
    expect(await rowsOf(db, live)).toEqual([copyOf(ACCOUNTS.a, { nickname: 'Production' })]);
    expect(await rowsOf(db, leaving)).toEqual([copyOf(ACCOUNTS.b)]);
    expect(await rowsOf(db, former)).toEqual([copyOf(ACCOUNTS.c, { state: 'disconnected', is_primary: false, disconnected_at: new Date('2026-12-10T08:00:00Z') })]);
    for (const org of [closed, never, demo]) expect(await rowsOf(db, org)).toEqual([]);
    expect(await mismatches(db)).toEqual([]);
    expect((await db.q(CONSISTENCY_SQL))[0]).toMatchObject({ demo_connection_left_out: '1', date_to_check: '0' });
    // T-47: a second run changes nothing, not even updated_at.
    const after = await everything(db);
    expect(await reconcile(db)).toEqual([0, 0]);
    expect(await everything(db)).toEqual(after);
  }));

  it.each([['TIMESTAMP'], ['TIMESTAMPTZ']])('T-56: connected_at as %s is the same moment, whatever the session time zone', (connectedAtType) => rehearse(async (db) => {
    const org = await workspace(db);
    await db.q("SET LOCAL TimeZone = 'UTC'");
    await connection(db, org, ACCOUNTS.a);
    await db.q("SET LOCAL TimeZone = 'America/Toronto'");
    await db.q(MIGRATION_SQL);
    expect((await rowsOf(db, org))[0].first_connected_at).toEqual(CONNECTED_AT);
  }, { connectedAtType }));

  it('T-51: without aws_accounts (CI bootstrap) the table is created empty', () => rehearse(async (db) => {
    await db.q(MIGRATION_SQL);
    expect(db.notices.join('\n')).toContain('nothing to reconcile');
    expect(await db.q('SELECT 1 FROM workspace_aws_accounts')).toEqual([]);
  }, { awsAccounts: false }));

  it('T-50: a missing or malformed account ID, a missing status or two live connections stop it, and nothing is changed', () => rehearse(async (db) => {
    await db.q(MIGRATION_SQL);
    const good = await workspace(db);
    await connection(db, good, ACCOUNTS.a);
    const cases: Array<[RegExp, () => Promise<void>]> = [
      [/missing or malformed account ID or status/, async () => connection(db, await workspace(db), null)],
      [/missing or malformed account ID or status/, async () => connection(db, await workspace(db), '12345')],
      [/missing or malformed account ID or status/, async () => connection(db, await workspace(db), ACCOUNTS.b, { status: null })],
      [/more than one live connection/, async () => {
        await db.q('ALTER TABLE aws_accounts DROP CONSTRAINT aws_accounts_org_id_key, DROP CONSTRAINT aws_accounts_org_id_unique');
        await db.q('DROP INDEX aws_accounts_live_org_uidx');
        await connection(db, good, ACCOUNTS.b);
      }],
    ];
    for (const [message, plant] of cases) {
      await db.q('SAVEPOINT planted');
      await plant();
      const result = await failure(db, BLOCK);
      expect(result).toMatch(message);
      expect(result).not.toMatch(/\d{12}/);
      expect(await db.q('SELECT 1 FROM workspace_aws_accounts')).toEqual([]);
      await db.q('ROLLBACK TO SAVEPOINT planted');
    }
    // The same faults in a closed workspace do not stop it.
    await connection(db, await workspace(db, { closed: true }), null, { status: null });
    expect(await reconcile(db)).toEqual([0, 1]);
  }));
});

describe('the repair', () => {
  /** Two open workspaces and a closed one, connected through the real writers' tables, all matching. */
  async function matching(db: Db) {
    const [one, two, closed, demo] = [await workspace(db), await workspace(db), await workspace(db, { closed: true }), await workspace(db, { demo: true })];
    await connection(db, one, ACCOUNTS.a, { nickname: 'Production' });
    await connection(db, two, ACCOUNTS.b);
    await connection(db, closed, ACCOUNTS.c, { status: 'disconnected', ended: '2026-12-20T10:00:00Z' });
    await connection(db, demo, ACCOUNTS.demo);
    await db.q(MIGRATION_SQL);
    await db.q(
      `INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_connected_at, disconnected_at, first_seen_source)
       VALUES ($1, $2, 'disconnected', $3, '2026-12-20T10:00:00Z', 'connect')`, [closed, ACCOUNTS.c, CONNECTED_AT]);
    expect(await mismatches(db)).toEqual([]);
    return { one, two, closed, demo };
  }
  type Orgs = Awaited<ReturnType<typeof matching>>;
  const set = (assignments: string, org: keyof Orgs) => (db: Db, orgs: Orgs) => db.q(`UPDATE workspace_aws_accounts SET ${assignments} WHERE organization_id = $1`, [orgs[org]]);

  // T-35: exactly these counts, then the block repairs it: every count 0, the other workspaces' rows untouched.
  it.each<[string, string[], (db: Db, orgs: Orgs) => Promise<unknown>]>([
    ['a missing row', ['connection_without_row=1'], (db, o) => db.q('DELETE FROM workspace_aws_accounts WHERE organization_id = $1', [o.one])],
    ['a live connection marked disconnected', ['state_differs=1'], set("state = 'disconnected', is_primary = false", 'one')],
    ['another nickname', ['nickname_differs=1'], set("nickname = 'Old name'", 'one')],
    ['a connected row without a connection', ['row_without_connection=1'], (db, o) => db.q(
      `INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source) VALUES ($1, $2, 'connected', 'connect')`, [o.one, ACCOUNTS.other])],
    ['a closed workspace not retired', ['row_without_connection=1', 'deleted_workspace_not_retired=1'], set("state = 'connected', is_primary = true, disconnected_at = NULL", 'closed')],
    ['no primary', ['workspace_without_one_primary=1'], set('is_primary = false', 'one')],
  ])('%s', (_label, counts, plant) => rehearse(async (db) => {
    const orgs = await matching(db);
    const untouched = await db.q('SELECT * FROM workspace_aws_accounts WHERE organization_id = $1', [orgs.two]);
    await plant(db, orgs);
    expect(await mismatches(db)).toEqual(counts);
    const [retired, written] = await reconcile(db);
    expect(retired + written).toBe(1);
    expect(await mismatches(db)).toEqual([]);
    expect((await rowsOf(db, orgs.one)).filter((r) => r.state === 'connected')).toEqual([copyOf(ACCOUNTS.a, { nickname: 'Production' })]);
    expect((await rowsOf(db, orgs.closed))[0]).toMatchObject({ state: 'disconnected', is_primary: false, disconnected_at: new Date('2026-12-20T10:00:00Z') });
    expect(await db.q('SELECT * FROM workspace_aws_accounts WHERE organization_id = $1', [orgs.two])).toEqual(untouched);
    expect(await reconcile(db)).toEqual([0, 0]);
  }));

  it('a demo row is reported, never repaired', () => rehearse(async (db) => {
    const { demo } = await matching(db);
    await db.q('ALTER TABLE workspace_aws_accounts DISABLE TRIGGER demo_workspace_refuse_row');
    await db.q(`INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, is_primary, first_seen_source) VALUES ($1, $2, 'connected', true, 'connect')`, [demo, ACCOUNTS.demo]);
    await db.q('ALTER TABLE workspace_aws_accounts ENABLE TRIGGER demo_workspace_refuse_row');
    expect(await mismatches(db)).toEqual(['demo_row_in_new_table=1']);
    expect(await reconcile(db)).toEqual([0, 0]);
  }));

  it('a billing_visible row stays as it is, unless that account is now connected: then the same row is corrected', () => rehearse(async (db) => {
    const { one } = await matching(db);
    const bill = (account: string) => db.q(
      `INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source) VALUES ($1, $2, 'billing_visible', 'billing') RETURNING id`, [one, account]);
    await bill(ACCOUNTS.other);
    const org = await workspace(db);
    const [{ id }] = await db.q(`INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source) VALUES ($1, $2, 'billing_visible', 'billing') RETURNING id`, [org, ACCOUNTS.d]);
    await connection(db, org, ACCOUNTS.d);
    expect(await reconcile(db)).toEqual([0, 1]);
    expect((await rowsOf(db, one)).find((r) => r.aws_account_id === ACCOUNTS.other)).toMatchObject({ state: 'billing_visible', is_primary: false });
    expect(await rowsOf(db, org)).toEqual([copyOf(ACCOUNTS.d, { first_seen_source: 'billing' })]);
    expect((await db.q('SELECT id FROM workspace_aws_accounts WHERE organization_id = $1', [org]))[0].id).toBe(id);
  }));

  it('T-47, T-48: after code without the writers connected, closed, and an account was switched by hand', () => rehearse(async (db) => {
    const { one, two } = await matching(db);
    const ids = await db.q('SELECT id FROM workspace_aws_accounts WHERE organization_id = ANY($1) ORDER BY id', [[one, two]]);
    // Old code connects a new workspace.
    const added = await workspace(db);
    await connection(db, added, ACCOUNTS.d);
    // Old code closes workspace two.
    await db.q(`UPDATE aws_accounts SET status = 'disconnected', disconnected_at = '2026-12-27T12:00:00Z' WHERE org_id = $1`, [two]);
    await db.q(`UPDATE organizations SET deleted_at = '2026-12-27T12:00:00Z' WHERE id = $1`, [two]);
    // A hand-made switch of workspace one, from account a to another.
    await db.q(`UPDATE aws_accounts SET account_id = $2, nickname = 'New' WHERE org_id = $1`, [one, ACCOUNTS.other]);

    expect(await reconcile(db)).toEqual([2, 2]);
    expect(await mismatches(db)).toEqual([]);
    expect(await rowsOf(db, added)).toEqual([copyOf(ACCOUNTS.d)]);
    expect(await rowsOf(db, two)).toEqual([copyOf(ACCOUNTS.b, { state: 'disconnected', is_primary: false, disconnected_at: new Date('2026-12-27T12:00:00Z') })]);
    // The former account: its end time is not known, so it stays empty. The new one is the primary.
    const former = copyOf(ACCOUNTS.a, { nickname: 'Production', state: 'disconnected', is_primary: false });
    expect(await rowsOf(db, one)).toEqual([former, copyOf(ACCOUNTS.other, { nickname: 'New' })]);
    expect(await reconcile(db)).toEqual([0, 0]);

    // Then old code closes workspace one too: the former account's end time is still not known.
    await db.q(`UPDATE aws_accounts SET status = 'disconnected', disconnected_at = '2026-12-28T12:00:00Z' WHERE org_id = $1`, [one]);
    await db.q(`UPDATE organizations SET deleted_at = '2026-12-28T12:00:00Z' WHERE id = $1`, [one]);
    expect(await reconcile(db)).toEqual([1, 0]);
    expect(await rowsOf(db, one)).toEqual([former, copyOf(ACCOUNTS.other, { nickname: 'New', state: 'disconnected', is_primary: false, disconnected_at: new Date('2026-12-28T12:00:00Z') })]);
    expect(await mismatches(db)).toEqual([]);
    expect(await reconcile(db)).toEqual([0, 0]);
    // Existing rows kept their UUIDs throughout.
    expect(await db.q('SELECT id FROM workspace_aws_accounts WHERE id = ANY($1) ORDER BY id', [ids.map((r) => r.id)])).toEqual(ids);
  }));

  it('a switch in a gap and then a closure, never reconciled in between: the former account still gets no guessed end time', () => rehearse(async (db) => {
    const { one } = await matching(db);
    await db.q(`UPDATE aws_accounts SET account_id = $2, status = 'disconnected', disconnected_at = '2026-12-28T12:00:00Z' WHERE org_id = $1`, [one, ACCOUNTS.other]);
    await db.q(`UPDATE organizations SET deleted_at = '2026-12-28T12:00:00Z' WHERE id = $1`, [one]);
    expect(await reconcile(db)).toEqual([1, 0]);
    expect(await rowsOf(db, one)).toEqual([copyOf(ACCOUNTS.a, { nickname: 'Production', state: 'disconnected', is_primary: false })]);
    expect(await mismatches(db)).toEqual([]);
  }));
});

describe('as the application role', () => {
  it('T-17, T-46: the writers work for the tagged workspace only; another workspace\'s rows are never seen, changed or written', () => rehearse(async (db) => {
    const [a, b] = [await workspace(db), await workspace(db)];
    await connection(db, b, ACCOUNTS.b, { nickname: 'B' });
    await db.q(MIGRATION_SQL);
    const user = (await db.q(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'WA') RETURNING id`, [`wa-mig-${process.pid}-${(sequence += 1)}@example.com`]))[0].id;
    await db.q('GRANT SELECT, INSERT, UPDATE ON aws_accounts TO devcontrol');
    const bRows = () => db.q('SELECT * FROM workspace_aws_accounts WHERE organization_id = $1', [b]);
    const before = await bRows();
    expect(before).toHaveLength(1);

    const tag = (org: string) => db.q("SELECT set_config('app.current_organization_id', $1, true)", [org]);
    await db.q('SET LOCAL ROLE devcontrol');
    expect(await db.q('SELECT 1 FROM workspace_aws_accounts')).toEqual([]);
    expect(await failure(db, `UPDATE workspace_aws_accounts SET nickname = 'x'`)).toBe('allowed'); // no rows without a workspace
    await tag(a);
    await recordConnectedAccount(db.client, a, ACCOUNTS.a, 'A');
    expect(await db.q('SELECT organization_id, aws_account_id, is_primary FROM workspace_aws_accounts')).toEqual([{ organization_id: a, aws_account_id: ACCOUNTS.a, is_primary: true }]);
    await db.q('SAVEPOINT refused');
    await expect(recordConnectedAccount(db.client, b, ACCOUNTS.other, 'x')).rejects.toMatchObject({ code: '42501' });
    await db.q('ROLLBACK TO SAVEPOINT refused');
    // A plain insert, and moving a's own row: ON CONFLICT above also needs the row to be visible, these do not.
    expect(await failure(db, `INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, first_seen_source) VALUES ($1, $2, 'connected', 'connect')`, [b, ACCOUNTS.other])).toMatch(/^42501 /);
    expect(await failure(db, 'UPDATE workspace_aws_accounts SET organization_id = $1', [b])).toMatch(/^42501 /);
    // Asked to retire b while tagged for a: b's copy is out of reach.
    await db.q('SAVEPOINT retire_b');
    await retireConnection(db.client, b, user);
    await db.q('RESET ROLE');
    expect(await bRows()).toEqual(before);
    await db.q('ROLLBACK TO SAVEPOINT retire_b');
    await db.q('SET LOCAL ROLE devcontrol');
    await tag(a);
    await retireConnection(db.client, a, user);
    expect(await db.q('SELECT state, is_primary FROM workspace_aws_accounts')).toEqual([{ state: 'disconnected', is_primary: false }]);
    expect(await failure(db, 'DELETE FROM workspace_aws_accounts')).toMatch(/^42501 /);
    // The consistency query proves nothing as this role, and says so.
    await db.q('RESET ROLE');
    await db.q('GRANT SELECT ON organizations TO devcontrol');
    await db.q('SET LOCAL ROLE devcontrol');
    expect((await db.q(CONSISTENCY_SQL))[0].sees_all_rows).toBe(false);
    await db.q('RESET ROLE');
    expect(await bRows()).toEqual(before);
  }));
});

describe('deletion and rollback', () => {
  it('T-54: closing keeps the rows; deleting them by workspace leaves the others identical', () => rehearse(async (db) => {
    const [gone, kept] = [await workspace(db), await workspace(db)];
    await connection(db, gone, ACCOUNTS.a);
    await connection(db, kept, ACCOUNTS.b);
    await db.q(MIGRATION_SQL);
    await db.q('UPDATE organizations SET deleted_at = NOW() WHERE id = $1', [gone]);
    expect(await rowsOf(db, gone)).toHaveLength(1);
    const before = await db.q('SELECT * FROM workspace_aws_accounts WHERE organization_id = $1', [kept]);
    await db.q('DELETE FROM workspace_aws_accounts WHERE organization_id = $1', [gone]);
    expect(await db.q('SELECT * FROM workspace_aws_accounts')).toEqual(before);
  }));

  it('T-36: drops only its marked table and ledger row; aws_accounts is identical; applying again passes the check', () => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, ACCOUNTS.a);
    await db.q(MIGRATION_SQL);
    await db.q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [`${NAME}.sql`]);
    const before = await db.q('SELECT * FROM aws_accounts');

    await db.q('SAVEPOINT refused');
    await db.q('CREATE TABLE wa_probe_spend (ref UUID, org UUID, FOREIGN KEY (ref, org) REFERENCES workspace_aws_accounts (id, organization_id))');
    expect(await failure(db, ROLLBACK_SQL)).toMatch(/^2BP01 /);
    await db.q('ROLLBACK TO SAVEPOINT refused');
    await db.q("COMMENT ON TABLE workspace_aws_accounts IS 'someone else''s table'");
    expect(await failure(db, ROLLBACK_SQL)).toMatch(/not created by the paired migration/);
    await db.q('ROLLBACK TO SAVEPOINT refused');

    await db.q(ROLLBACK_SQL);
    expect(await db.q(`SELECT to_regclass('public.workspace_aws_accounts') AS t, (SELECT count(*)::int FROM schema_migrations WHERE migration_name = $1) AS ledger`, [`${NAME}.sql`])).toEqual([{ t: null, ledger: 0 }]);
    expect(await db.q('SELECT * FROM aws_accounts')).toEqual(before);
    expect(await failure(db, ROLLBACK_SQL)).toMatch(/does not exist -- nothing to roll back/);

    await db.q(MIGRATION_SQL);
    expect(await mismatches(db)).toEqual([]);
    expect(await rowsOf(db, org)).toEqual([copyOf(ACCOUNTS.a)]);
  }));
});
