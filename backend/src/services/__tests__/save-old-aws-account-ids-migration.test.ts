/**
 * Admin migration 202701051200_save_old_aws_account_ids (AI-guard older account
 * IDs, D-2) and its rollback: the trigger that saves an AWS account ID in
 * workspace_aws_accounts before its connection row loses it, and refuses a
 * malformed new one.
 *
 * Every test runs in ONE rolled-back transaction, with aws_accounts in
 * production's shape. What the guard does with the saved IDs is in
 * ai/__tests__/account-id-guard.db.test.ts. Placeholders only.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const NAME = '202701051200_save_old_aws_account_ids';
const TABLE_NAME = '202701041200_create_workspace_aws_accounts';
const read = (file: string) => fs.readFileSync(path.join(ADMIN_DIR, file), 'utf8');
const MIGRATION_SQL = read(`${NAME}.sql`);
const ROLLBACK_SQL = read(`${NAME}_rollback.sql`);
const withoutComments = (sql: string) => sql.replace(/--[^\n]*/g, '');

const A = '111122223333';
const B = '444455556666';
const C = '123456789012';
const role = (account: string) => `arn:aws:iam::${account}:role/DevControlRole`;

/** S2-1's reconciliation, as in the founder-run file: it stops on a malformed connection row. */
const RECONCILE_SQL = fs.readFileSync(path.join(ADMIN_DIR, '../../scripts/sql/reconcile_workspace_aws_accounts.sql'), 'utf8').split(/^-- (?:>>>|<<<) reconciliation block$/m)[1];

/**
 * The account-switch runbook's own check, A4 (account-switch-runbook-v2-r2.md, sha256 534f6bce), word for word: it finds
 * the trigger in the catalog by what it does, and stops the switch when either count is 0.
 */
const RUNBOOK_CHECK_SQL = `
  SELECT count(*) FILTER (WHERE (g.tgtype & 16) <> 0 AND (g.tgattr::text = '' OR NOT EXISTS (
           SELECT 1 FROM pg_attribute x WHERE x.attrelid = g.tgrelid AND x.attname IN ('org_id', 'account_id', 'role_arn')
              AND NOT (x.attnum = ANY (g.tgattr)))))::int AS on_change,
         count(*) FILTER (WHERE (g.tgtype & 8) <> 0)::int AS on_delete
    FROM pg_trigger g JOIN pg_proc f ON f.oid = g.tgfoid
   WHERE g.tgrelid = 'public.aws_accounts'::regclass AND NOT g.tgisinternal AND g.tgenabled IN ('O', 'A')
     AND (g.tgtype & 3) = 3 AND strpos(f.prosrc, 'workspace_aws_accounts') > 0`;

interface Db { q(text: string, values?: unknown[]): Promise<any[]>; notices: string[]; warnings: string[] }

async function rehearse(fn: (db: Db) => Promise<void>, { awsAccounts = true, apply = true } = {}): Promise<void> {
  const client = new Client({
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
  });
  const notices: string[] = [];
  const warnings: string[] = [];
  client.on('notice', (n) => {
    if (n.message) notices.push(n.message);
    if (n.severity === 'WARNING') warnings.push([n.message, n.detail, n.hint, n.where].filter(Boolean).join(' | '));
  });
  await client.connect();
  const q = async (text: string, values?: unknown[]) => (await client.query(text, values)).rows;
  try {
    await q('BEGIN');
    await q(ROLLBACK_SQL);
    await q("SET LOCAL lock_timeout = '10s'");
    await q('DROP TABLE IF EXISTS public.aws_accounts CASCADE');
    if (awsAccounts) {
      await q(`CREATE TABLE public.aws_accounts (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(), org_id UUID, role_arn TEXT NOT NULL, account_id VARCHAR(32), nickname VARCHAR(255),
          connected_at TIMESTAMP, status VARCHAR(32) DEFAULT 'active', external_id VARCHAR(64), region VARCHAR(32) DEFAULT 'us-east-1', disconnected_at TIMESTAMPTZ,
          CONSTRAINT aws_accounts_org_id_key UNIQUE (org_id), CONSTRAINT aws_accounts_account_id_unique UNIQUE (account_id))`);
    }
    if (apply) await q(MIGRATION_SQL);
    await fn({ q, notices, warnings });
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

/** The whole error a client and the server log would get, or 'allowed'. The transaction goes on either way. */
async function failure(db: Db, sql: string, values?: unknown[]): Promise<string> {
  await db.q('SAVEPOINT f');
  try {
    await db.q(sql, values);
    await db.q('RELEASE SAVEPOINT f');
    return 'allowed';
  } catch (error: any) {
    await db.q('ROLLBACK TO SAVEPOINT f');
    return [error.code, error.message, error.detail, error.hint, error.where].filter(Boolean).join(' | ');
  }
}

let sequence = 0;
async function workspace(db: Db, { closed = false, demo = false } = {}): Promise<string> {
  const name = `old-ids-${process.pid}-${(sequence += 1)}`;
  return (await db.q(
    `INSERT INTO organizations (name, slug, display_name, is_demo, deleted_at) VALUES ($1, $1, $1, $2, CASE WHEN $3 THEN now() END) RETURNING id::text AS id`,
    [name, demo, closed]))[0].id;
}
const connection = (db: Db, org: string | null, account: string | null, roleArn = role(account ?? '')) =>
  db.q('INSERT INTO aws_accounts (org_id, role_arn, account_id) VALUES ($1, $2, $3)', [org, roleArn, account]);
const point = (db: Db, org: string, account: string) => db.q('UPDATE aws_accounts SET account_id = $2, role_arn = $3 WHERE org_id = $1', [org, account, role(account)]);
const saved = async (db: Db, org: string) => (await db.q('SELECT aws_account_id FROM workspace_aws_accounts WHERE organization_id = $1 ORDER BY 1', [org])).map((r) => r.aws_account_id);
/** Every column but the generated id, the workspace and the two row times. */
const rows = (db: Db, org: string) => db.q(
  `SELECT aws_account_id, state, nickname, is_primary, first_connected_at, disconnected_at, first_seen_source
     FROM workspace_aws_accounts WHERE organization_id = $1 ORDER BY aws_account_id`, [org]);
/** What plan 6.1 lets the trigger write: the ID, as disconnected. Nothing it can't know is filled in. */
const onlyTheId = (account: string) => ({
  aws_account_id: account, state: 'disconnected', nickname: null, is_primary: false, first_connected_at: null, disconnected_at: null, first_seen_source: 'switch' });

describe('the files', () => {
  it('start with the 3 s lock timeout; the migration changes no table or row; the rollback never uses CASCADE', () => {
    for (const file of [MIGRATION_SQL, ROLLBACK_SQL]) expect(withoutComments(file).trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
    const outside = withoutComments(MIGRATION_SQL).replace(/CREATE FUNCTION[\s\S]*?END \$\$;/, '');
    expect(outside).not.toMatch(/\b(?:CREATE TABLE|ALTER TABLE|INSERT INTO|DELETE FROM|DROP|TRUNCATE|GRANT)\b/);
    expect(withoutComments(ROLLBACK_SQL)).not.toMatch(/CASCADE|DROP TABLE/);
  });

  it('is administrative, ordered after the table it writes, documented, and its rollback is never run by the runner', () => {
    const files: string[] = getMigrationFiles(ADMIN_DIR);
    expect(files.indexOf(`${NAME}.sql`)).toBeGreaterThan(files.indexOf(`${TABLE_NAME}.sql`));
    expect(files).not.toContain(`${NAME}_rollback.sql`);
    expect(fs.existsSync(path.join(ADMIN_DIR, '../migrations', `${NAME}.sql`))).toBe(false);
    expect(read('README.md')).toContain(`## Classification -- \`${NAME}.sql\``);
  });
});

describe('the trigger is the one plan 6.1 defines', () => {
  it("the runbook's catalog check recognises it, and stops without it, when it is off, or when it misses a change or a deletion", () => rehearse(async (db) => {
    const check = async () => (await db.q(RUNBOOK_CHECK_SQL))[0];
    expect(await check()).toEqual({ on_change: 1, on_delete: 1 });
    await db.q('ALTER TABLE aws_accounts DISABLE TRIGGER aws_accounts_save_old_account_id');
    expect(await check()).toEqual({ on_change: 0, on_delete: 0 });
    await db.q('DROP TRIGGER aws_accounts_save_old_account_id ON aws_accounts');
    expect(await check()).toEqual({ on_change: 0, on_delete: 0 });
    await db.q('CREATE TRIGGER t BEFORE UPDATE OF org_id, account_id, role_arn ON aws_accounts FOR EACH ROW EXECUTE FUNCTION save_old_aws_account_id()');
    expect(await check()).toEqual({ on_change: 1, on_delete: 0 });
    await db.q('DROP TRIGGER t ON aws_accounts');
    await db.q('CREATE TRIGGER t BEFORE DELETE OR UPDATE OF account_id ON aws_accounts FOR EACH ROW EXECUTE FUNCTION save_old_aws_account_id()');
    expect(await check()).toEqual({ on_change: 0, on_delete: 1 });
  }));

  it('definition, function and marks, exactly', () => rehearse(async (db) => {
    const triggers = await db.q(`SELECT tgname, tgenabled, pg_get_triggerdef(oid) AS definition, obj_description(oid, 'pg_trigger') AS comment
                                   FROM pg_trigger WHERE tgrelid = 'aws_accounts'::regclass AND NOT tgisinternal`);
    expect(triggers).toEqual([{
      tgname: 'aws_accounts_save_old_account_id', tgenabled: 'O',
      definition: 'CREATE TRIGGER aws_accounts_save_old_account_id BEFORE INSERT OR DELETE OR UPDATE OF org_id, account_id, role_arn ON public.aws_accounts FOR EACH ROW EXECUTE FUNCTION save_old_aws_account_id()',
      comment: expect.stringMatching(new RegExp(`^\\[${NAME}\\]`)),
    }]);
    const [fn] = await db.q(`SELECT prosecdef, proconfig, pg_get_userbyid(proowner) = current_user AS owned, has_function_privilege('devcontrol', oid, 'EXECUTE') AS app_may_call,
                                    prosrc LIKE '%workspace_aws_accounts%' AS names_table FROM pg_proc WHERE oid = 'save_old_aws_account_id()'::regprocedure`);
    expect(fn).toEqual({ prosecdef: true, proconfig: ['search_path=pg_catalog, pg_temp'], owned: true, app_may_call: false, names_table: true });
  }));
});

describe('what it saves', () => {
  it('a hand-made account change: the old ID, as disconnected, and nothing else', () => rehearse(async (db) => {
    const org = await workspace(db);
    const other = await workspace(db);
    await connection(db, org, A);
    await point(db, org, B);
    expect(await rows(db, org)).toEqual([onlyTheId(A)]);
    expect(await saved(db, other)).toEqual([]);
  }));

  it('a deleted row: the old ID, as disconnected, and nothing else', () => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, A);
    await db.q('DELETE FROM aws_accounts WHERE org_id = $1', [org]);
    expect(await db.q('SELECT 1 FROM aws_accounts WHERE org_id = $1', [org])).toEqual([]);
    expect(await rows(db, org)).toEqual([onlyTheId(A)]);
  }));

  it('several earlier accounts of one workspace: every one is kept, through changes, a change back and a deletion', () => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, A);
    await point(db, org, B);
    await point(db, org, C);
    expect(await saved(db, org)).toEqual([A, B].sort());
    await point(db, org, A);
    expect(await saved(db, org)).toEqual([A, B, C].sort());
    await db.q('DELETE FROM aws_accounts WHERE org_id = $1', [org]);
    expect(await saved(db, org)).toEqual([A, B, C].sort());
  }));

  it.each(['org_id', 'role_arn'])('a change of %s alone saves the old ID too, for the workspace that had it', (column) => rehearse(async (db) => {
    const org = await workspace(db);
    const next = await workspace(db);
    await connection(db, org, A);
    await db.q(`UPDATE aws_accounts SET ${column} = $2 WHERE org_id = $1`, [org, column === 'org_id' ? next : `${role(A)}2`]);
    expect(await rows(db, org)).toEqual([onlyTheId(A)]);
    expect(await saved(db, next)).toEqual([]);
  }));

  it('a row whose role is in another account (never written by connect): both accounts are saved', () => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, A, role(B));
    await point(db, org, A);
    expect(await rows(db, org)).toEqual([onlyTheId(A), onlyTheId(B)]);
  }));

  it('nothing when no account changes: other columns, or the same values again', () => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, A);
    await db.q("UPDATE aws_accounts SET status = 'disconnected', region = 'eu-west-1', nickname = 'n' WHERE org_id = $1", [org]);
    await point(db, org, A);
    expect(await saved(db, org)).toEqual([]);
  }));

  it.each(['connected', 'billing_visible', 'disconnected'])('an ID already there as %s: its row is left exactly as it is', (state) => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, A);
    await db.q(`INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, nickname, is_primary, first_seen_source) VALUES ($1, $2, $3, 'prod', $4, 'connect')`,
      [org, A, state, state === 'connected']);
    const before = await db.q('SELECT *, xmin::text FROM workspace_aws_accounts WHERE organization_id = $1', [org]);
    await point(db, org, B);
    await db.q('DELETE FROM aws_accounts WHERE org_id = $1', [org]);
    const after = await db.q('SELECT *, xmin::text FROM workspace_aws_accounts WHERE organization_id = $1 AND aws_account_id = $2', [org, A]);
    expect(after).toEqual(before);
  }));

  it("the runbook's order (record first, then change): the trigger adds nothing", () => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, A);
    await db.q(`INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, nickname, is_primary, first_connected_at, first_seen_source) VALUES ($1, $2, 'connected', 'prod', true, now(), 'connect')`, [org, A]);
    await db.q(`UPDATE workspace_aws_accounts SET state = 'disconnected', is_primary = false, disconnected_at = now() WHERE organization_id = $1`, [org]);
    const recorded = await rows(db, org);
    await point(db, org, B);
    expect(await rows(db, org)).toEqual(recorded);
  }));

  it('skipped: the demo, a closed workspace, a row without a workspace', () => rehearse(async (db) => {
    const before = await db.q('SELECT count(*)::int AS n FROM workspace_aws_accounts');
    const closed = await workspace(db, { closed: true });
    const demo = (await db.q('SELECT id::text AS id FROM organizations WHERE is_demo'))[0]?.id ?? await workspace(db, { demo: true });
    for (const [org, account] of [[closed, A], [demo, B], [null, C]] as const) await connection(db, org, account);
    await db.q("UPDATE aws_accounts SET role_arn = role_arn || '2'");
    await db.q('DELETE FROM aws_accounts');
    expect(await db.q('SELECT count(*)::int AS n FROM workspace_aws_accounts')).toEqual(before);
  }));

  it("works for the app's own role, whose grants and row security don't reach the trigger", () => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, A);
    await db.q('GRANT SELECT, UPDATE, DELETE ON aws_accounts TO devcontrol');
    await db.q('SET LOCAL ROLE devcontrol');
    await point(db, org, B);
    await db.q('RESET ROLE');
    expect(await saved(db, org)).toEqual([A]);
  }));
});

describe('when the ID cannot be saved', () => {
  const cases: Array<[string, (db: Db) => Promise<unknown>]> = [
    ['the table refuses the write', (db) => db.q('ALTER TABLE workspace_aws_accounts ADD CONSTRAINT planted CHECK (false) NOT VALID')],
    ['the table is gone', (db) => db.q('DROP TABLE workspace_aws_accounts')],
  ];
  it.each(cases)('%s: the change and the deletion are refused, and no message holds the ID or ARN', (_name, plant) => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, A);
    await plant(db);
    for (const sql of [`UPDATE aws_accounts SET account_id = '${B}' WHERE org_id = $1`, 'DELETE FROM aws_accounts WHERE org_id = $1']) {
      const message = await failure(db, sql, [org]);
      expect(message).toMatch(/^23000 \| the old AWS account ID could not be saved \(error \w{5}\), so the connection was not changed/);
      expect(message).not.toMatch(/\d{12}|arn:/);
    }
    expect(await db.q('SELECT account_id FROM aws_accounts WHERE org_id = $1', [org])).toEqual([{ account_id: A }]);
  }));

});

describe('a missing or malformed account ID (founder ruling M1)', () => {
  const SHORT = B.slice(0, 11); // a digit lost in a hand edit
  const BAD: Array<[string, string | null]> = [['missing', null], ['empty', ''], ['a digit short', SHORT], ['a digit long', `${B}4`], ['no number', 'not-an-id']];
  const REFUSED = /^23000 \| the new AWS account ID is missing or is not 12 digits, so the connection was not saved or changed/;
  const CORRECTED = /^aws_accounts: a missing or malformed AWS account ID was corrected to a valid one/;
  const DELETED = /^aws_accounts: a connection whose AWS account ID was missing or malformed was deleted/;
  /** Exactly one log line, with no ID (not even the short one) and no ARN. */
  const oneWarning = (db: Db, text: RegExp) => {
    expect(db.warnings).toEqual([expect.stringMatching(text)]);
    expect(db.warnings[0]).not.toMatch(/\d{11}|arn:|not-an-id/);
  };
  /** A connection row that was malformed before the trigger came, and the trigger then applied over it. */
  const withStuckRow = (value: string | null, roleArn: string, fn: (db: Db, org: string) => Promise<void>) => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, value, roleArn);
    await db.q(MIGRATION_SQL);
    expect(await saved(db, org)).toEqual([]);
    await fn(db, org);
  }, { apply: false });
  const NO_ACCOUNT_ROLE = 'placeholder-role';

  it.each(BAD)('as the new value (%s): refused on insert and on update, in every kind of workspace, with no ID in the error', (_name, value) => rehearse(async (db) => {
    const org = await workspace(db);
    const next = await workspace(db);
    const closed = await workspace(db, { closed: true });
    for (const id of [next, closed, null]) {
      const message = await failure(db, 'INSERT INTO aws_accounts (org_id, role_arn, account_id) VALUES ($1, $2, $3)', [id, role(A), value]);
      expect(message).toMatch(REFUSED);
      expect(message).not.toMatch(/\d{11}|arn:|not-an-id/);
    }
    await connection(db, org, A);
    const message = await failure(db, 'UPDATE aws_accounts SET account_id = $2 WHERE org_id = $1', [org, value]);
    expect(message).toMatch(REFUSED);
    expect(message).not.toMatch(/\d{11}|arn:|not-an-id/);
    expect(await db.q('SELECT org_id::text AS org, account_id FROM aws_accounts')).toEqual([{ org, account_id: A }]);
    expect(await saved(db, org)).toEqual([]);
    expect(db.warnings).toEqual([]);
  }));

  it.each(BAD)('already there (%s), corrected: the valid ID is saved, in this workspace only, with one log line', (_name, value) => withStuckRow(value, NO_ACCOUNT_ROLE, async (db, org) => {
    const other = await workspace(db);
    await connection(db, other, C);
    await point(db, org, A);
    expect(await rows(db, org)).toEqual([onlyTheId(A)]);
    expect(await db.q('SELECT account_id FROM aws_accounts WHERE org_id = $1', [org])).toEqual([{ account_id: A }]);
    expect(await db.q('SELECT count(*)::int AS n FROM workspace_aws_accounts WHERE aws_account_id = $1', [A])).toEqual([{ n: 1 }]);
    expect(await saved(db, other)).toEqual([]);
    oneWarning(db, CORRECTED);
    // From here on it is a normal row.
    await point(db, org, B);
    expect(await saved(db, org)).toEqual([A]);
    expect(db.warnings).toHaveLength(1);
  }));

  it.each(BAD)('already there (%s), deleted: the row goes, nothing is saved, one log line', (_name, value) => withStuckRow(value, NO_ACCOUNT_ROLE, async (db, org) => {
    const before = await db.q('SELECT * FROM workspace_aws_accounts ORDER BY id');
    await db.q('DELETE FROM aws_accounts WHERE org_id = $1', [org]);
    expect(await db.q('SELECT 1 FROM aws_accounts')).toEqual([]);
    expect(await db.q('SELECT * FROM workspace_aws_accounts ORDER BY id')).toEqual(before);
    oneWarning(db, DELETED);
  }));

  it.each(['corrected', 'deleted'])("%s, when the row's role names a valid account: that account is still saved, so it stays hidden", (how) => withStuckRow(SHORT, role(B), async (db, org) => {
    if (how === 'deleted') await db.q('DELETE FROM aws_accounts WHERE org_id = $1', [org]);
    else await point(db, org, A);
    expect(await rows(db, org)).toEqual((how === 'deleted' ? [B] : [A, B]).map(onlyTheId));
    oneWarning(db, how === 'deleted' ? DELETED : CORRECTED);
  }));

  it('corrected to an account the workspace already has: its row is left exactly as it is', () => withStuckRow(SHORT, NO_ACCOUNT_ROLE, async (db, org) => {
    await db.q(`INSERT INTO workspace_aws_accounts (organization_id, aws_account_id, state, nickname, is_primary, first_seen_source) VALUES ($1, $2, 'connected', 'prod', true, 'connect')`, [org, A]);
    const before = await db.q('SELECT *, xmin::text FROM workspace_aws_accounts');
    await point(db, org, A);
    expect(await db.q('SELECT *, xmin::text FROM workspace_aws_accounts')).toEqual(before);
  }));

  it('corrected and moved to another workspace at once: the ID is saved for the workspace that has the row now; never for the demo or a closed one', () => withStuckRow(SHORT, NO_ACCOUNT_ROLE, async (db, org) => {
    const next = await workspace(db);
    const closed = await workspace(db, { closed: true });
    await db.q('SAVEPOINT s');
    await db.q('UPDATE aws_accounts SET org_id = $2, account_id = $3 WHERE org_id = $1', [org, next, A]);
    expect([await saved(db, org), await saved(db, next)]).toEqual([[], [A]]);
    await db.q('ROLLBACK TO SAVEPOINT s');
    await db.q('UPDATE aws_accounts SET org_id = $2, account_id = $3 WHERE org_id = $1', [org, closed, A]);
    expect([await saved(db, org), await saved(db, closed)]).toEqual([[], []]);
  }));

  it('a correction whose ID cannot be saved is refused, and no message holds the ID', () => withStuckRow(SHORT, NO_ACCOUNT_ROLE, async (db, org) => {
    await db.q('ALTER TABLE workspace_aws_accounts ADD CONSTRAINT planted CHECK (false) NOT VALID');
    const message = await failure(db, 'UPDATE aws_accounts SET account_id = $2 WHERE org_id = $1', [org, A]);
    expect(message).toMatch(/^23000 \| the new AWS account ID could not be saved \(error 23514\), so the connection was not changed/);
    expect(message).not.toMatch(/\d{11}|arn:/);
    expect(db.warnings).toEqual([]);
  }));

  it('changing only the role or the workspace of such a row is refused; its other columns can change', () => withStuckRow(SHORT, NO_ACCOUNT_ROLE, async (db, org) => {
    expect(await failure(db, 'UPDATE aws_accounts SET role_arn = $2 WHERE org_id = $1', [org, role(A)])).toMatch(REFUSED);
    expect(await failure(db, 'UPDATE aws_accounts SET org_id = $2 WHERE org_id = $1', [org, await workspace(db)])).toMatch(REFUSED);
    expect(await failure(db, "UPDATE aws_accounts SET status = 'disconnected', account_id = account_id WHERE org_id = $1", [org])).toBe('allowed');
  }));

  it('valid is what the guard accepts: white space around 12 digits is not malformed, and the ID is saved without it', () => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, ` ${A} `, NO_ACCOUNT_ROLE);
    await point(db, org, B);
    expect(await rows(db, org)).toEqual([onlyTheId(A)]);
    expect(db.warnings).toEqual([]);
  }));

  it("S2-1's reconciliation stops on such a row, and completes after it is corrected or deleted", () => withStuckRow(SHORT, NO_ACCOUNT_ROLE, async (db, org) => {
    expect(await failure(db, RECONCILE_SQL)).toMatch(/STOP: a connection has a missing or malformed account ID/);
    await db.q('SAVEPOINT s');
    await point(db, org, A);
    expect(await failure(db, RECONCILE_SQL)).toBe('allowed');
    expect(await rows(db, org)).toMatchObject([{ aws_account_id: A, state: 'connected', is_primary: true }]);
    await db.q('ROLLBACK TO SAVEPOINT s');
    await db.q('DELETE FROM aws_accounts WHERE org_id = $1', [org]);
    expect(await failure(db, RECONCILE_SQL)).toBe('allowed');
    expect(await rows(db, org)).toEqual([]);
  }));

  it('the rollback works with such a row in the table, and changes no row', () => withStuckRow(SHORT, NO_ACCOUNT_ROLE, async (db) => {
    const before = await db.q('SELECT * FROM aws_accounts');
    await db.q(ROLLBACK_SQL);
    expect(await db.q('SELECT * FROM aws_accounts')).toEqual(before);
    await db.q(MIGRATION_SQL);
    expect(await db.q('SELECT * FROM aws_accounts')).toEqual(before);
  }));
});

describe('migration and rollback', () => {
  it('refuses a second run, a missing table, and a run without superuser', () => rehearse(async (db) => {
    expect(await failure(db, MIGRATION_SQL)).toMatch(/already exists -- this migration creates it/);
    await db.q(ROLLBACK_SQL);
    await db.q('SAVEPOINT s');
    await db.q('SET LOCAL ROLE devcontrol');
    expect(await failure(db, MIGRATION_SQL)).toMatch(/run as a superuser/);
    await db.q('ROLLBACK TO SAVEPOINT s');
    await db.q('DROP TABLE workspace_aws_accounts');
    expect(await failure(db, MIGRATION_SQL)).toMatch(/apply that first/);
  }));

  it('without aws_accounts (CI bootstrap): the function only; the rollback still works', () => rehearse(async (db) => {
    expect(db.notices.join('\n')).toContain('was created but not attached');
    await db.q(ROLLBACK_SQL);
    expect(await db.q("SELECT to_regprocedure('save_old_aws_account_id()') AS f")).toEqual([{ f: null }]);
  }, { awsAccounts: false }));

  it('rollback: trigger, function and ledger row go; saved IDs and connections stay; it can be applied again', () => rehearse(async (db) => {
    const org = await workspace(db);
    await connection(db, org, A);
    await point(db, org, B);
    await db.q(`INSERT INTO schema_migrations (migration_name, checksum) SELECT $1::text, 'x' WHERE NOT EXISTS (SELECT 1 FROM schema_migrations WHERE migration_name = $1::text)`, [`${NAME}.sql`]);
    const before = [await db.q('SELECT * FROM aws_accounts'), await db.q('SELECT * FROM workspace_aws_accounts')];
    await db.q(ROLLBACK_SQL);
    expect([await db.q('SELECT * FROM aws_accounts'), await db.q('SELECT * FROM workspace_aws_accounts')]).toEqual(before);
    expect((await db.q(RUNBOOK_CHECK_SQL))[0]).toEqual({ on_change: 0, on_delete: 0 });
    expect(await db.q('SELECT 1 FROM schema_migrations WHERE migration_name = $1', [`${NAME}.sql`])).toEqual([]);
    await point(db, org, C); // no longer saved: why no switch may follow a rollback
    expect(await saved(db, org)).toEqual([A]);
    expect(await failure(db, ROLLBACK_SQL)).toMatch(/nothing to roll back/);
    await db.q(MIGRATION_SQL);
    await point(db, org, B);
    expect(await saved(db, org)).toEqual([A, C].sort());
  }));

  it('the rollback refuses objects without the mark', () => rehearse(async (db) => {
    await db.q("COMMENT ON FUNCTION save_old_aws_account_id() IS 'mine'");
    expect(await failure(db, ROLLBACK_SQL)).toMatch(/no marker/);
  }));
});
