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
const V1A_SQL = fs.readFileSync(path.join(ADMIN_DIR, '202701031200_add_aws_account_scope.sql'), 'utf8');
/** V1-A's read-only production check: its own account of the same rule. */
const CHECK_SQL = fs.readFileSync(path.join(__dirname, '../../../../scripts/sql/m8_v1a_account_readiness_check.sql'), 'utf8');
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
  it.each([
    ['migration', MIGRATION_SQL, "EXECUTE format('LOCK TABLE public.%I IN %s MODE', t, mode);"],
    ['rollback', ROLLBACK_SQL, 'LOCK TABLE public.aws_accounts, public.risk_score_history IN ACCESS EXCLUSIVE MODE;'],
  ])('%s: both 5 s limits first and never lifted, one ordered LOCK before any change, never CASCADE', (_n, sql, lock) => {
    const text = code(sql).trim();
    expect(text).toMatch(/^SET LOCAL lock_timeout = '5s';\s*SET LOCAL statement_timeout = '5s';\s*DO \$\$/);
    expect(text.match(/_timeout/g)).toHaveLength(2);
    expect(text.match(/LOCK TABLE/g)).toHaveLength(1);
    expect(text).toContain(lock);
    expect(text.slice(0, text.indexOf('LOCK TABLE'))).not.toMatch(/ALTER TABLE|CREATE |DROP |UPDATE |DELETE /);
    expect(text).not.toMatch(/\bCASCADE\b/);
  });

  it("the backfill decides by 202701031200's rule: the same connections, tables, pattern and traces", () => {
    /** What decides, with each file's own table name and notice taken out. */
    const rule = (sql: string) => {
      const text = code(sql).replace(/v1[ab]_sole_\w+/g, 'sole').replace(/RAISE NOTICE [^;]*;/g, '').replace(/\s+/g, ' ');
      const part = (pattern: RegExp) => { const m = pattern.exec(text); expect(m).not.toBeNull(); return m![0]; };
      return [
        part(/named CONSTANT text := '.*?';/), part(/FROM public\.aws_accounts WHERE org_id IS NOT NULL GROUP BY org_id HAVING .*?;/),
        part(/FOR t, col IN .*? END LOOP;/), part(/DELETE FROM sole s WHERE EXISTS .*?;/),
        // Which tables are locked, and in which order: V1-A adds the ones it changes.
        part(/AND \(k\.relname IN \('aws_accounts', .*?\)\)\) x/).replace("'aws_account_ref_key', ", ''), part(/ORDER BY x\.name <> 'aws_accounts', x\.name COLLATE "C" LOOP/),
      ];
    };
    expect(rule(MIGRATION_SQL)).toEqual(rule(V1A_SQL));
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
  const connection = async (org: string, account: string, status: string | null, connectedAt: string, roleAccount = account): Promise<string> =>
    (await q(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, $5, $2, $3, $4) RETURNING id::text AS id`,
      [org, account, status, connectedAt, `arn:aws:iam::${roleAccount}:role/DevControlRole`])).rows[0].id;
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

  it("backfills by V-7 only, and says of every workspace what V1-A's production check says; only from when it was connected", async () => {
    await q('ALTER TABLE aws_accounts DROP CONSTRAINT IF EXISTS aws_accounts_org_id_key');
    let account = 0;
    const next = () => `00000000${1000 + (account += 1)}`;
    const own: Record<string, string> = {};
    /** One connection, active, since 2026-05-01: what each case below departs from. */
    const sole = async (org: string) => { own[org] = await connection(org, next(), 'active', '2026-05-01'); };
    const names = (sql: string) => async (org: string) => { await sole(org); await q(sql, [org]); };
    const cases: Record<string, (org: string) => Promise<unknown>> = {
      sole,
      'sole, its own account named': async (org) => {
        await sole(org);
        await q(`INSERT INTO audit_logs (organization_id, action, resource_type, metadata) SELECT $1, 'x', 'x', jsonb_build_object('role', role_arn, 'account', account_id) FROM aws_accounts WHERE org_id = $1`, [org]);
      },
      'an earlier connection': async (org) => { await connection(org, next(), 'disconnected', '2026-01-01'); await sole(org); },
      'two active': async (org) => { await sole(org); await connection(org, next(), 'active', '2026-05-01'); },
      'ended': (org) => connection(org, next(), 'disconnected', '2026-01-01'),
      'no status': (org) => connection(org, next(), null, '2026-01-01'),
      'account not twelve digits': (org) => connection(org, `ph-${process.pid}`, 'active', '2026-01-01'),
      'never connected': async () => undefined,
      'a resource of another account': names(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region) VALUES ($1, 'arn:aws:sqs:us-east-1:${C}:q', 'q', 'sqs', 'us-east-1')`),
      'another account in a bucket name': names(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region) VALUES ($1, 'arn:aws:s3:::logs-${C}-us-east-1', 'b', 's3', 'us-east-1')`),
      'an old scan job of another account': names(`INSERT INTO resource_discovery_jobs (organization_id, status, aws_account_id) VALUES ($1, 'completed', '${C}')`),
      'another account in the audit log': names(`INSERT INTO audit_logs (organization_id, action, resource_type, metadata) VALUES ($1, 'x', 'x', '{"awsAccountId": "${C}"}')`),
      'another account in the workspace settings': names(`UPDATE organizations SET settings = '{"role": "arn:aws:iam::${C}:role/r"}' WHERE id = $1`),
      'another account in a snapshot': names(`INSERT INTO risk_score_history (organization_id, snapshot_date, overall_score, grade, encryption_score, public_access_score, backup_score, compliance_score, resource_management_score, compliance_issues, created_at)
        VALUES ($1, '2025-01-01', 50, 'C', 50, 50, 50, 50, 50, '{"note": "account ${C}"}', '2025-01-01')`),
    };
    const org: Record<string, string> = {};
    for (const [name, make] of Object.entries(cases)) {
      org[name] = await workspace();
      await make(org[name]);
      for (const at of ['2026-04-01', '2026-06-01']) await q(INSERT, values(org[name], null, at));
    }
    const report = CHECK_SQL.slice(CHECK_SQL.indexOf('\nWITH conn AS'), CHECK_SQL.indexOf("\\echo 'Report 3")).replace(/^SELECT w\.workspace,/m, 'SELECT w.org_id::text AS workspace,');
    const said = new Map((await q(report)).rows.map((r) => [r.workspace, r.backfill]));

    await q(MIGRATION_SQL);
    for (const [name, id] of Object.entries(org)) {
      const assign = name.startsWith('sole');
      expect([name, said.get(id)]).toEqual([name, assign ? 'assign' : 'leave unattributed']);
      const filled = (await q(`SELECT created_at >= '2026-05-01' AS since, aws_connection_id::text AS c FROM risk_score_history WHERE organization_id = $1 AND created_at >= '2026-01-01' ORDER BY created_at`, [id])).rows;
      expect([name, filled]).toEqual([name, [{ since: false, c: null }, { since: true, c: assign ? own[id] : null }]]);
    }
  });

  it('a role ARN of another account than the connection: nothing filled', async () => {
    const org = await workspace();
    await connection(org, A, 'active', '2026-01-01', C);
    await q(INSERT, values(org, null));
    await q(MIGRATION_SQL);
    expect(await snapshots(org)).toEqual([null]);
  });

  it('a remediation run of another connection: nothing filled', async () => {
    const org = await workspace();
    await connection(org, A, 'active', '2026-01-01');
    // A run needs its approval (a key and a trigger); what matters here is the connection it names.
    await q('SET LOCAL session_replication_role = replica');
    await q('INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, aws_connection_id) SELECT $1, x, x, gen_random_uuid() FROM gen_random_uuid() x', [org]);
    await q('SET LOCAL session_replication_role = origin');
    await q(INSERT, values(org, null));
    await q(MIGRATION_SQL);
    expect(await snapshots(org)).toEqual([null]);
  });

  it('a table of a workspace that the first pass did not lock (one created since) stops it, with nothing applied', async () => {
    const missed = MIGRATION_SQL.replace("AND (k.relname IN ('aws_accounts'", "AND k.relname <> 'audit_logs' AND (k.relname IN ('aws_accounts'");
    expect(missed).not.toBe(MIGRATION_SQL);
    expect((await outcome(missed)).message).toMatch(/^audit_logs was created after the locks were taken/);
    expect(await keys()).toEqual([]);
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
