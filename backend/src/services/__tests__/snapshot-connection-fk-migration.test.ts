/**
 * Admin migration 202701061200_add_snapshot_connection_fk (M8 V1-B, D1): the database refuses a
 * risk snapshot that names another workspace's AWS connection.
 *
 * Every change is made in a transaction that is rolled back. The lock cap uses other connections
 * holding the tables, and changes nothing. Serial (jest.serial-files.js): it takes ACCESS
 * EXCLUSIVE locks. The unique index the key needs is 202611111200's, which CI's bootstrap skips
 * because aws_accounts comes later: created here, in the same transaction, when absent.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { pool } from '../../config/database';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const NAME = '202701061200_add_snapshot_connection_fk';
const MIGRATION_SQL = fs.readFileSync(path.join(ADMIN_DIR, `${NAME}.sql`), 'utf8');
const ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, `${NAME}_rollback.sql`), 'utf8');
const code = (sql: string) => sql.replace(/--[^\n]*/g, '');
const [A, B, C] = ['111122223333', '123456789012', '444455556666'];

const connect = async (): Promise<Client> => {
  const client = new Client({
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
  });
  await client.connect();
  return client;
};

beforeAll(async () => { await ensureSharedFixtureTable(pool, 'aws_accounts'); });
afterAll(async () => { await pool.end(); });

describe('static shape', () => {
  it.each([['migration', MIGRATION_SQL], ['rollback', ROLLBACK_SQL]])('%s: both 5 s limits first and never lifted, one ordered LOCK before any change, never CASCADE', (_n, sql) => {
    const text = code(sql).trim();
    expect(text).toMatch(/^SET LOCAL lock_timeout = '5s';\s*SET LOCAL statement_timeout = '5s';\s*DO \$\$/);
    expect(text.match(/_timeout/g)).toHaveLength(2);
    expect(text.match(/LOCK TABLE/g)).toHaveLength(1);
    expect(text).toContain('LOCK TABLE public.aws_accounts, public.risk_score_history IN ACCESS EXCLUSIVE MODE;');
    expect(text.slice(0, text.indexOf('LOCK TABLE'))).not.toMatch(/ALTER TABLE|CREATE |DROP |UPDATE |DELETE /);
    expect(text).not.toMatch(/\bCASCADE\b/);
  });

  it('administrative; listed in the README; the rollback is never selected', () => {
    const files: string[] = getMigrationFiles(ADMIN_DIR);
    expect(files).toContain(`${NAME}.sql`);
    expect(files).not.toContain(`${NAME}_rollback.sql`);
    expect(fs.readFileSync(path.join(ADMIN_DIR, 'README.md'), 'utf8')).toContain(`## Classification -- \`${NAME}.sql\``);
  });
});

it.each([['migration', MIGRATION_SQL], ['rollback', ROLLBACK_SQL]])('%s: gives up within 5 s in total when each table is blocked in turn', async (_n, sql) => {
  const blockers = await Promise.all([connect(), connect()]);
  const runner = await connect();
  const timers: NodeJS.Timeout[] = [];
  const released: Promise<unknown>[] = [];
  try {
    for (const [i, table] of ['aws_accounts', 'risk_score_history'].entries()) await blockers[i].query(`BEGIN; LOCK TABLE ${table} IN ACCESS SHARE MODE`);
    // Neither wait reaches 5 s on its own, so lock_timeout alone would never fire.
    released.push(...blockers.map((blocker, i) => new Promise((resolve) => {
      timers.push(setTimeout(() => resolve(blocker.query('ROLLBACK')), 3000 * (i + 1)));
    })));
    const startedAt = Date.now();
    await runner.query('BEGIN');
    const error = await runner.query(sql).then(() => null, (e) => e);
    const waited = Date.now() - startedAt;
    await runner.query('ROLLBACK');
    expect(error?.code).toBe('57014');
    expect(waited).toBeGreaterThan(4500);
    expect(waited).toBeLessThan(5800);
  } finally {
    timers.forEach(clearTimeout);
    await Promise.all([...blockers.map((b) => b.end()), runner.end()]);
  }
}, 30_000);

describe('applied to existing data, used, rolled back', () => {
  let client: Client;
  let savepoints = 0;
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  /** The SQLSTATE and message of a refused statement, or 'allowed'; undone either way. */
  const outcome = async (text: string, values?: unknown[]): Promise<{ code: string; message: string }> => {
    const name = `s${(savepoints += 1)}`;
    await q(`SAVEPOINT ${name}`);
    const result = await q(text, values).then(() => ({ code: 'allowed', message: '' }), (e) => ({ code: e.code, message: e.message }));
    await q(`ROLLBACK TO SAVEPOINT ${name}`);
    return result;
  };
  const workspace = async (): Promise<string> => {
    const name = `v1b-fk-${process.pid}-${Date.now()}-${(savepoints += 1)}`;
    return (await q('INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id', [name])).rows[0].id;
  };
  const connection = async (org: string, account: string, status: string, connectedAt: string): Promise<string> =>
    (await q(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, 'arn:x', $2, $3, $4) RETURNING id::text AS id`, [org, account, status, connectedAt])).rows[0].id;
  let day = 0;
  const INSERT = `INSERT INTO risk_score_history (organization_id, snapshot_date, overall_score, grade, encryption_score, public_access_score, backup_score,
                                                  compliance_score, resource_management_score, aws_connection_id, created_at)
                  VALUES ($1, DATE '2026-01-01' + $2::int, 50, 'C', 50, 50, 50, 50, 50, $3, $4)`;
  const values = (org: string, conn: string | null, at = '2026-06-01') => [org, (day += 1), conn, at];
  const snapshots = async (org: string) => (await q('SELECT aws_connection_id::text AS c FROM risk_score_history WHERE organization_id = $1 ORDER BY snapshot_date', [org])).rows.map((r) => r.c);
  const keys = async () => (await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'risk_score_history_connection_fk'`)).rows.map((r) => r.def);

  beforeEach(async () => {
    client = await connect();
    await q('BEGIN');
    await q('DELETE FROM aws_accounts WHERE account_id = ANY($1)', [[A, B, C]]);
    await q('CREATE UNIQUE INDEX IF NOT EXISTS aws_accounts_id_org_uidx ON aws_accounts (id, org_id)');
    // The stamping trigger would fill the column in; these tests say what each row holds.
    await q('ALTER TABLE risk_score_history DISABLE TRIGGER USER');
  });
  afterEach(async () => {
    await q('ROLLBACK');
    await client.end();
  });

  it("refuses another workspace's connection and an unknown one, on insert and update; allows its own and none", async () => {
    const [mine, other] = [await workspace(), await workspace()];
    const [own, foreign] = [await connection(mine, A, 'active', '2026-01-01'), await connection(other, B, 'active', '2026-01-01')];
    expect((await outcome(INSERT, values(mine, foreign))).code).toBe('allowed'); // before the migration
    await q(MIGRATION_SQL);
    expect((await outcome(INSERT, values(mine, foreign))).code).toBe('23503');
    expect((await outcome(INSERT, values(mine, '00000000-0000-4000-8000-000000000000'))).code).toBe('23503');
    await q(INSERT, values(mine, own));
    await q(INSERT, values(mine, null));
    expect((await outcome('UPDATE risk_score_history SET aws_connection_id = $2 WHERE organization_id = $1', [mine, foreign])).code).toBe('23503');
    expect((await outcome('DELETE FROM aws_accounts WHERE id = $1', [own])).code).toBe('23503');
    expect((await outcome('DELETE FROM aws_accounts WHERE id = $1', [foreign])).code).toBe('allowed');
    // Retiring a connection, which is what the application does, still works.
    expect((await outcome(`UPDATE aws_accounts SET status = 'disconnected' WHERE id = $1`, [own])).code).toBe('allowed');
    expect(await keys()).toEqual(['FOREIGN KEY (aws_connection_id, organization_id) REFERENCES aws_accounts(id, org_id)']);
  });

  it('backfills only where the workspace has had one connection, active, and only from when it was connected', async () => {
    const [sole, moved, ended] = [await workspace(), await workspace(), await workspace()];
    const own = await connection(sole, A, 'active', '2026-05-01');
    await q('ALTER TABLE aws_accounts DROP CONSTRAINT IF EXISTS aws_accounts_org_id_key');
    await connection(moved, B, 'disconnected', '2026-01-01');
    await connection(moved, C, 'active', '2026-05-01');
    await connection(ended, 'ph-ended', 'disconnected', '2026-01-01');
    for (const org of [sole, moved, ended]) for (const at of ['2026-04-01', '2026-06-01']) await q(INSERT, values(org, null, at));
    await q(MIGRATION_SQL);
    expect([await snapshots(sole), await snapshots(moved), await snapshots(ended)]).toEqual([[null, own], [null, null], [null, null]]);
  });

  it('applies again unchanged; rolls back to no key and the same rows; applies after the rollback', async () => {
    const org = await workspace();
    const own = await connection(org, A, 'active', '2026-01-01');
    await q(INSERT, values(org, null));
    await q(MIGRATION_SQL);
    await q(MIGRATION_SQL);
    expect(await keys()).toHaveLength(1);
    await q(ROLLBACK_SQL);
    expect(await keys()).toEqual([]);
    expect(await snapshots(org)).toEqual([own]);
    await q(ROLLBACK_SQL);
    await q(MIGRATION_SQL);
    expect(await keys()).toHaveLength(1);
  });

  it("refuses, applying nothing, when a snapshot already names another workspace's connection", async () => {
    const [mine, other] = [await workspace(), await workspace()];
    const foreign = await connection(other, B, 'active', '2026-01-01');
    await q(INSERT, values(mine, foreign));
    const refused = await outcome(MIGRATION_SQL);
    expect(refused).toMatchObject({ code: 'P0001', message: expect.stringMatching(/^1 snapshot\(s\) name a connection that is not their workspace's/) });
    expect(refused.message).not.toContain(foreign);
    expect(await keys()).toEqual([]);
  });

  it('neither file touches a key of the same name that this migration did not add', async () => {
    await q('ALTER TABLE risk_score_history ADD CONSTRAINT risk_score_history_connection_fk CHECK (true)');
    expect((await outcome(MIGRATION_SQL)).message).toMatch(/was not added by this migration/);
    expect((await outcome(ROLLBACK_SQL)).message).toMatch(/no marker/);
    expect(await keys()).toHaveLength(1);
  });
});
