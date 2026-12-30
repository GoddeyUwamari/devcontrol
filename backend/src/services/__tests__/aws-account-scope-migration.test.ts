/**
 * Admin migration 202701031200_add_aws_account_scope (M8 V1-A): the AWS account on every
 * AWS-derived row, enforced by the database.
 *
 * In ONE rolled-back transaction, on data from before the migration: the backfill rule (and
 * that the read-only production check says the same), inserts, updates, reads, workspace
 * isolation with row level security enabled and FORCED as devcontrol, and the rollback. The
 * lock cap uses other connections that hold three of the tables, and changes nothing.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { pool } from '../../config/database';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ROOT = path.join(__dirname, '../../../..');
const ADMIN_DIR = path.join(ROOT, 'database/migrations-admin');
const NAME = '202701031200_add_aws_account_scope';
const MIGRATION_SQL = fs.readFileSync(path.join(ADMIN_DIR, `${NAME}.sql`), 'utf8');
const ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, `${NAME}_rollback.sql`), 'utf8');
const CHECK_SQL = fs.readFileSync(path.join(ROOT, 'scripts/sql/m8_v1a_account_readiness_check.sql'), 'utf8');

const A = '111122223333';
const B = '123456789012';
const C = '444455556666';
const role = (account: string) => `arn:aws:iam::${account}:role/DevControlRole`;

const ADDED = [
  'account_security_findings', 'aws_resources', 'compliance_scans', 'cost_analysis_runs', 'cost_finding_detections',
  'cost_recommendations', 'framework_evaluation_runs', 'organization_security_hub_state', 'resource_health_evaluation_runs',
  'risk_score_history', 'security_hub_findings', 'soc2_control_evaluations', 'soc2_evidence_observations',
];
const ALREADY_KEYED = ['cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs', 'observability_collection_scopes', 'resource_telemetry_observations'];
const STAMPED = [...ADDED, 'resource_discovery_jobs'].sort();
const POLICED = [...STAMPED.filter((t) => t !== 'risk_score_history'), ...ALREADY_KEYED].sort();

const connect = async (): Promise<Client> => {
  const client = new Client({
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
  });
  await client.connect();
  return client;
};
const code = (sql: string) => sql.replace(/--[^\n]*/g, '');

beforeAll(async () => { await ensureSharedFixtureTable(pool, 'aws_accounts'); });
afterAll(async () => { await pool.end(); });

describe(`${NAME}: static shape`, () => {
  it.each([['migration', MIGRATION_SQL], ['rollback', ROLLBACK_SQL]])('%s: both 5 s limits, then one LOCK TABLE, before any other change', (_n, sql) => {
    const text = code(sql).trim();
    expect(text).toMatch(/^SET LOCAL lock_timeout = '5s';\s*SET LOCAL statement_timeout = '5s';\s*DO \$\$/);
    expect(text.match(/LOCK TABLE/g)).toHaveLength(1);
    const reset = text.indexOf('SET LOCAL statement_timeout = 0;');
    expect(reset).toBeGreaterThan(text.indexOf('LOCK TABLE'));
    expect(text.slice(0, reset)).not.toMatch(/ALTER TABLE|CREATE |DROP |UPDATE |DELETE /);
    // One fixed order, aws_accounts first.
    const locked = [...text.slice(text.indexOf('LOCK TABLE'), reset).matchAll(/public\.(\w+)(?=,|\s|\s*IN)/g)].map((m) => m[1]).filter((t) => t !== 'aws_accounts');
    expect([...new Set(locked)]).toEqual([...new Set([...STAMPED, ...ALREADY_KEYED])].sort());
  });

  it('never CASCADE; administrative; listed in the README; the rollback is never selected', () => {
    expect(code(MIGRATION_SQL)).not.toMatch(/\bCASCADE\b/);
    expect(code(ROLLBACK_SQL)).not.toMatch(/\bCASCADE\b/);
    const files: string[] = getMigrationFiles(ADMIN_DIR);
    expect(files).toContain(`${NAME}.sql`);
    expect(files).not.toContain(`${NAME}_rollback.sql`);
    expect(fs.readFileSync(path.join(ADMIN_DIR, 'README.md'), 'utf8')).toContain(`## Classification -- \`${NAME}.sql\``);
  });

  it('the production check is read only and prints counts, never an ID', () => {
    const sql = code(CHECK_SQL);
    expect(sql).toMatch(/BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;/);
    expect(sql.trim()).toMatch(/ROLLBACK;$/);
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT|COMMIT)\b/);
    const printed = sql.slice(sql.lastIndexOf("SELECT 'W'"), sql.lastIndexOf('FROM (SELECT org_id FROM conn'));
    for (const line of printed.split(/,\n/)) expect(line).toMatch(/AS (workspace|connections|active|trace_\w+|rows_\w+|backfill)\b/);
  });
});

describe(`${NAME}: the 5 s cap`, () => {
  it('gives up after 5 s in total when three tables are each blocked for longer than their turn, and applies nothing', async () => {
    const tables = ['account_security_findings', 'cost_recommendations', 'soc2_evidence_observations'];
    const blockers = await Promise.all(tables.map(connect));
    const runner = await connect();
    const timers: NodeJS.Timeout[] = [];
    const released: Promise<unknown>[] = [];
    try {
      for (const [i, blocker] of blockers.entries()) await blocker.query(`BEGIN; LOCK TABLE ${tables[i]} IN ACCESS SHARE MODE`);
      const before = (await runner.query(`SELECT count(*)::int AS n FROM pg_policy`)).rows[0].n;
      // Let go after 3, 6 and 9 s: no single wait reaches 5 s, so lock_timeout alone would never fire.
      released.push(...blockers.map((blocker, i) => new Promise((resolve) => {
        timers.push(setTimeout(() => resolve(blocker.query('ROLLBACK')), 3000 * (i + 1)));
      })));
      const startedAt = Date.now();
      await runner.query('BEGIN');
      const error = await runner.query(MIGRATION_SQL).then(() => null, (e) => e);
      const waited = Date.now() - startedAt;
      await runner.query('ROLLBACK');
      expect(error?.code).toBe('57014');
      expect(waited).toBeGreaterThan(4500);
      expect(waited).toBeLessThan(5800);
      expect((await runner.query(`SELECT count(*)::int AS n FROM pg_policy`)).rows[0].n).toBe(before);
    } finally {
      timers.forEach(clearTimeout);
      await Promise.all([...blockers.map((b) => b.end()), runner.end()]);
    }
  }, 30_000);
});

describe(`${NAME}: applied to existing data, used, rolled back`, () => {
  let client: Client;
  const org: Record<string, string> = {};
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  let savepoint = 0;
  /** The SQLSTATE of a refused statement, or 'allowed' (undone either way). */
  const outcome = async (text: string, values?: unknown[]): Promise<string> => {
    const name = `s${(savepoint += 1)}`;
    await q(`SAVEPOINT ${name}`);
    const result = await q(text, values).then((r) => `allowed ${r.rowCount}`, (e) => String(e.code));
    await q(`ROLLBACK TO SAVEPOINT ${name}`);
    return result;
  };
  /** As the application: devcontrol, tagged with the workspace and, if given, the account. */
  const as = async (organization: string, account = ''): Promise<void> => {
    await q('SET LOCAL ROLE devcontrol');
    await q(`SELECT set_config('app.current_organization_id', $1, true), set_config('app.current_aws_account_id', $2, true)`, [organization, account]);
  };
  const asOwner = async (): Promise<void> => {
    await q('RESET ROLE');
    await q(`SELECT set_config('app.current_organization_id', '', true), set_config('app.current_aws_account_id', '', true)`);
  };
  const count = async (table: string): Promise<number> => (await q(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  const rowsOf = async (table: string) =>
    (await q(`SELECT (to_jsonb(t) - 'aws_account_id')::text AS r FROM ${table} t WHERE organization_id = ANY($1) ORDER BY 1`, [Object.values(org)])).rows.map((r) => r.r);
  const accountsOf = async (table: string, organization: string) =>
    (await q(`SELECT DISTINCT aws_account_id AS a FROM ${table} WHERE organization_id = $1 ORDER BY 1`, [organization])).rows.map((r) => r.a);
  const catalog = async () => (await q(`
    SELECT string_agg(x, E'\\n' ORDER BY x) AS c FROM (
      SELECT 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS x FROM information_schema.columns WHERE table_schema = 'public'
      UNION ALL SELECT 'policy ' || tablename || '.' || policyname || ' ' || permissive || ' ' || cmd || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '') FROM pg_policies WHERE schemaname = 'public'
      UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'public'
      UNION ALL SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 't'
      UNION ALL SELECT 'function ' || oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace) s`)).rows[0].c;

  const seed = async (organization: string, n: string): Promise<void> => {
    await q(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, updated_at) VALUES ($1, $2, $3, 's3', 'us-east-1', '2026-01-01')`, [organization, `arn:aws:s3:::${n}`, n]);
    await q(`INSERT INTO cost_recommendations (organization_id, resource_id, resource_name, resource_type, issue, potential_savings, severity, status) VALUES ($1, $2, $2, 'EC2', 'idle', 5, 'LOW', 'ACTIVE')`, [organization, n]);
    await q(`INSERT INTO account_security_findings (organization_id, finding_key, category, severity, title, recommendation, resource_identifier) VALUES ($1, $2, 'iam', 'high', 't', 'r', 'i')`, [organization, n]);
    await q(`INSERT INTO cost_analysis_runs (organization_id, status, started_at, source) VALUES ($1, 'completed', now(), 'manual')`, [organization]);
    await q(`INSERT INTO risk_score_history (organization_id, snapshot_date, overall_score, grade, encryption_score, public_access_score, backup_score, compliance_score, resource_management_score, total_resources) VALUES ($1, '2026-01-01', 80, 'B', 1, 1, 1, 1, 1, 1)`, [organization]);
    await q(`INSERT INTO organization_security_hub_state (organization_id, capability_status, last_sync_status) VALUES ($1, 'ERROR', 'RUNNING')`, [organization]);
  };
  const SEEDED = ['aws_resources', 'cost_recommendations', 'account_security_findings', 'cost_analysis_runs', 'risk_score_history', 'organization_security_hub_state'];
  const connection = (organization: string, account: string, status = 'active') =>
    q(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, $2, $3, $4, '2026-01-01')`, [organization, role(account), account, status]);

  let before: Record<string, string[]>;
  let catalogBefore: string;

  beforeAll(async () => {
    client = await connect();
    await q('BEGIN');
    // Leftover rows of other suites must not take part: they would block the placeholders' UNIQUE(account_id).
    await q('DELETE FROM aws_accounts');
    // Production's grants, which the CI bootstrap does not make.
    await q('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO devcontrol');
    await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [`${NAME}.sql`]);
    await q(ROLLBACK_SQL);
    for (const name of ['single', 'switched', 'never', 'other']) {
      org[name] = (await q(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id`, [`v1a-${name}-${process.pid}-${Date.now()}`])).rows[0].id;
      await seed(org[name], name);
    }
    await connection(org.single, A);
    await connection(org.switched, B);
    await connection(org.other, '777788889999');
    // The one trace of the earlier account: an old scan job that names it.
    await q(`INSERT INTO resource_discovery_jobs (organization_id, status, aws_account_id) VALUES ($1, 'completed', $2)`, [org.switched, C]);
    await q(`INSERT INTO resource_discovery_jobs (organization_id, status) VALUES ($1, 'completed'), ($1, 'failed')`, [org.single]);
    before = Object.fromEntries(await Promise.all(SEEDED.map(async (t) => [t, await rowsOf(t)])));
    catalogBefore = await catalog();
  }, 60_000);

  afterAll(async () => {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  });

  it('backfill: the workspace with one connection gets its account; a switched or never connected one stays unattributed; the production check says the same', async () => {
    const report = CHECK_SQL.slice(CHECK_SQL.lastIndexOf('\nWITH conn AS')).replace(/ROLLBACK;\s*$/, '')
      .replace(/'W' \|\| row_number\(\) OVER \([^)]*\) AS workspace/, 'w.org_id::text AS workspace');
    const said = new Map((await q(report)).rows.map((r) => [r.workspace, r.backfill]));
    expect(Object.fromEntries(Object.entries(org).map(([n, id]) => [n, said.get(id)])))
      .toEqual({ single: 'assign', switched: 'leave unattributed', never: 'leave unattributed', other: 'assign' });

    await q(MIGRATION_SQL);
    for (const table of SEEDED) {
      expect([table, await accountsOf(table, org.single)]).toEqual([table, [A]]);
      expect([table, await accountsOf(table, org.switched)]).toEqual([table, [null]]);
      expect([table, await accountsOf(table, org.never)]).toEqual([table, [null]]);
    }
    expect(await accountsOf('resource_discovery_jobs', org.single)).toEqual([A]);
    expect(await accountsOf('resource_discovery_jobs', org.switched)).toEqual([C]);
    // Nothing else in any row changed, updated_at included.
    for (const table of SEEDED) expect(await rowsOf(table)).toEqual(before[table]);
  });

  it('safe to run again', async () => {
    const once = await catalog();
    await q(MIGRATION_SQL);
    expect(await catalog()).toBe(once);
    for (const table of SEEDED) expect(await rowsOf(table)).toEqual(before[table]);
  });

  it('every listed table has the default, and two restrictive policies where it has row level security', async () => {
    const defaults = (await q(`SELECT table_name::text AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'aws_account_id' AND column_default LIKE '%current_aws_account_scope()%' ORDER BY 1`)).rows.map((r) => r.t);
    expect(defaults).toEqual(STAMPED);
    const policies = (await q(`SELECT tablename::text AS t, count(*)::int AS n FROM pg_policies WHERE permissive = 'RESTRICTIVE' AND policyname LIKE '%\\_aws\\_account\\_scope%' GROUP BY 1 ORDER BY 1`)).rows;
    expect(policies).toEqual(POLICED.map((t) => ({ t, n: 2 })));
  });

  it('single-account workspaces, no account chosen: every row is read as before', async () => {
    for (const name of ['single', 'switched', 'never']) {
      await as(org[name]);
      for (const table of SEEDED.filter((t) => t !== 'risk_score_history')) expect([name, table, await count(table)]).toEqual([name, table, 1]);
      await asOwner();
    }
  });

  describe('two accounts in one workspace', () => {
    const insert = `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region) VALUES ($1, $2, 'x', 's3', 'us-east-1')`;
    const insertInto = `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, aws_account_id) VALUES ($1, 'arn:aws:s3:::y', 'y', 's3', 'us-east-1', $2)`;

    beforeAll(async () => {
      // What V1-D does: the one-connection constraint and today's key without the account go.
      await q('ALTER TABLE aws_accounts DROP CONSTRAINT aws_accounts_org_id_key');
      await q('ALTER TABLE aws_resources DROP CONSTRAINT IF EXISTS aws_resources_organization_id_resource_arn_key');
      const old = (await q(`SELECT indexrelid::regclass::text AS i FROM pg_index WHERE indrelid = 'aws_resources'::regclass AND indisunique AND pg_get_indexdef(indexrelid) ~ '\\(organization_id, resource_arn\\)'`)).rows;
      for (const { i } of old) await q(`DROP INDEX ${i}`);
      await connection(org.single, C);
    });

    it('inserts: the chosen account is stamped, the same ARN lives in both; another account, NULL and no choice are refused', async () => {
      for (const account of [A, C]) {
        await as(org.single, account);
        await q(insert, [org.single, 'arn:aws:s3:::shared']);
        await asOwner();
      }
      expect((await q(`SELECT aws_account_id AS a FROM aws_resources WHERE organization_id = $1 AND resource_arn = 'arn:aws:s3:::shared' ORDER BY 1`, [org.single])).rows.map((r) => r.a)).toEqual([A, C]);
      await as(org.single, A);
      expect(await outcome(insertInto, [org.single, C])).toBe('42501');
      expect(await outcome(insertInto, [org.single, null])).toBe('42501');
      await as(org.single);
      expect(await outcome(insert, [org.single, 'arn:aws:s3:::z'])).toBe('DC409');
      await asOwner();
    });

    it('reads: each account sees and counts only its own rows; no choice is an error, never both', async () => {
      const seen: Record<string, number> = {};
      for (const account of [A, C]) {
        await as(org.single, account);
        seen[account] = await count('aws_resources');
        expect((await q('SELECT DISTINCT aws_account_id AS a FROM aws_resources')).rows).toEqual([{ a: account }]);
        await asOwner();
      }
      expect(seen).toEqual({ [A]: 2, [C]: 1 });
      await as(org.single);
      expect(await outcome('SELECT count(*) FROM aws_resources')).toBe('DC409');
      await asOwner();
    });

    it('unattributed rows are hidden once there is a second connection', async () => {
      await q(`UPDATE aws_resources SET aws_account_id = NULL WHERE organization_id = $1 AND resource_arn = 'arn:aws:s3:::single'`, [org.single]);
      await as(org.single, A);
      expect(await count('aws_resources')).toBe(1);
      await asOwner();
      await q(`UPDATE aws_resources SET aws_account_id = $2 WHERE organization_id = $1 AND resource_arn = 'arn:aws:s3:::single'`, [org.single, A]);
    });

    it('updates and deletes: a statement for the whole workspace touches one account; no row moves to another', async () => {
      await as(org.single, C);
      expect(await outcome(`UPDATE aws_resources SET status = 'terminated' WHERE organization_id = $1`, [org.single])).toBe('allowed 1');
      expect(await outcome(`DELETE FROM aws_resources WHERE organization_id = $1`, [org.single])).toBe('allowed 1');
      expect(await outcome(`UPDATE aws_resources SET aws_account_id = $2 WHERE organization_id = $1`, [org.single, A])).toBe('42501');
      await asOwner();
    });

    it.each(['enabled', 'forced'])('workspaces stay apart with row level security %s: another workspace\'s account shows and writes nothing', async (mode) => {
      if (mode === 'forced') for (const table of POLICED) await q(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      await as(org.other, A);
      expect(await count('aws_resources')).toBe(0);
      expect(await outcome(insert, [org.single, 'arn:aws:s3:::cross'])).toBe('42501');
      expect(await outcome(`UPDATE aws_resources SET status = 'terminated' WHERE organization_id = $1`, [org.single])).toBe('allowed 0');
      // The application's role cannot take the rule off.
      expect(await outcome('DROP POLICY aws_resources_aws_account_scope ON aws_resources')).toBe('42501');
      await as(org.other);
      expect(await count('aws_resources')).toBe(1);
      await asOwner();
      if (mode === 'forced') for (const table of POLICED) await q(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    });

    it('the rollback refuses while a workspace has two active connections', async () => {
      await q('SAVEPOINT refused');
      await expect(q(ROLLBACK_SQL)).rejects.toThrow(/more than one active AWS connection/);
      await q('ROLLBACK TO SAVEPOINT refused');
    });
  });

  it('rollback: every row and the whole catalog are as before; the filled job accounts stay; the migration applies again', async () => {
    // Back to one connection and today's keys.
    await q('ROLLBACK');
    await q('BEGIN');
    await q('DELETE FROM aws_accounts');
    await q('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO devcontrol');
    const ids = Object.keys(org);
    await q(ROLLBACK_SQL);
    for (const name of ids) {
      org[name] = (await q(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id`, [`v1a2-${name}-${process.pid}-${Date.now()}`])).rows[0].id;
      await seed(org[name], name);
    }
    await connection(org.single, A);
    await q(`INSERT INTO resource_discovery_jobs (organization_id, status) VALUES ($1, 'completed')`, [org.single]);
    const rows = Object.fromEntries(await Promise.all(SEEDED.map(async (t) => [t, await rowsOf(t)])));
    expect(await catalog()).toBe(catalogBefore);

    await q(MIGRATION_SQL);
    await q(ROLLBACK_SQL);
    expect(await catalog()).toBe(catalogBefore);
    for (const table of SEEDED) expect(await rowsOf(table)).toEqual(rows[table]);
    expect(await accountsOf('resource_discovery_jobs', org.single)).toEqual([A]);
    expect((await q('SELECT 1 FROM schema_migrations WHERE migration_name = $1', [`${NAME}.sql`])).rowCount).toBe(0);
    await expect(q(MIGRATION_SQL)).resolves.toBeDefined();
  });

  it('refuses a connection whose role is of another account', async () => {
    await q('SAVEPOINT mismatch');
    await q(`UPDATE aws_accounts SET role_arn = $1`, [role(B)]);
    await expect(q(MIGRATION_SQL)).rejects.toThrow(/role ARN of another account/);
    await q('ROLLBACK TO SAVEPOINT mismatch');
  });
});
