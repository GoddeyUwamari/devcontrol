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
const POLICED = [...STAMPED, ...ALREADY_KEYED].sort();
/** No account of their own: a row is its resource's. */
const FOLLOWERS = ['compliance_check_evaluations', 'framework_evaluation_reconciliations'];
/** The column that says whose a row is. */
const accountColumn = (table: string) => (ADDED.includes(table) ? 'aws_account_ref' : 'aws_account_id');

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
  it('migration: both limits are 5 s from the first statement and never changed, so every statement is capped', () => {
    const text = code(MIGRATION_SQL).trim();
    expect(text).toMatch(/^SET LOCAL lock_timeout = '5s';\s*SET LOCAL statement_timeout = '5s';\s*DO \$\$/);
    expect(text.match(/lock_timeout|statement_timeout/g)).toHaveLength(2);
    expect(text).not.toMatch(/\bRESET\b|^\s*COMMIT\b/m);
  });

  it.each([['migration', MIGRATION_SQL], ['rollback', ROLLBACK_SQL]])('%s: both 5 s limits, then one LOCK TABLE, before any other change', (_n, sql) => {
    const text = code(sql).trim();
    expect(text).toMatch(/^SET LOCAL lock_timeout = '5s';\s*SET LOCAL statement_timeout = '5s';\s*DO \$\$/);
    expect(text.match(/LOCK TABLE/g)).toHaveLength(1);
    // Where the locking statement ends.
    const reset = text.indexOf('END $$;');
    expect(reset).toBeGreaterThan(text.indexOf('LOCK TABLE'));
    expect(text.slice(0, reset)).not.toMatch(/ALTER TABLE|CREATE |DROP |UPDATE |DELETE /);
  });

  it('rollback: locks aws_accounts, then every table it changes, by name', () => {
    const text = code(ROLLBACK_SQL);
    const locked = [...text.slice(text.indexOf('LOCK TABLE'), text.indexOf('END $$;')).matchAll(/public\.(\w+)(?=,|\s|\s*IN)/g)].map((m) => m[1]).filter((t) => t !== 'aws_accounts');
    expect([...new Set(locked)]).toEqual([...POLICED, ...FOLLOWERS].sort());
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
    // The outermost SELECT of each report is what is printed.
    const printed = [...sql.matchAll(/^SELECT ([\s\S]*?)\n  FROM |^SELECT (.*?) FROM /gm)].map((m) => m[1] ?? m[2]);
    expect(printed).toHaveLength(4);
    for (const columns of printed) {
      for (const column of columns.split(/,\s*(?![^()]*\))/)) expect(column).toMatch(/AS (\w+_disagree|active_without_12_digits|workspaces_with_2_connections|connections|active|trace_\w+|rows_\w+|backfill|table_read)$|^w\.workspace$/);
    }
  });

  it('the check and the migration look for an account in the same tables, with the same pattern', () => {
    const pattern = /'(arn:\[\^:[^\n]*?)'[;)]/g;
    const [inMigration] = [...code(MIGRATION_SQL).matchAll(pattern)].map((m) => m[1]);
    const inCheck = [...code(CHECK_SQL).matchAll(pattern)].map((m) => m[1]);
    expect(inMigration.length).toBeGreaterThan(100);
    expect(inCheck).toEqual([inMigration, inMigration]);
    const tables = (sql: string) => [...code(sql).matchAll(/SELECT c\.relname::text[\s\S]*?UNION ALL SELECT x\.r, x\.w FROM \([\s\S]*?x\(r, w\)/g)].map((m) => m[0].replace(/ AS (name|workspace)\b/g, '').replace(/\s+/g, ' '));
    expect(new Set([...tables(MIGRATION_SQL), ...tables(CHECK_SQL)]).size).toBe(1);
  });
});

describe(`${NAME}: the locks`, () => {
  it('the migration takes them in one order: aws_accounts, then every other table by name', async () => {
    const first = MIGRATION_SQL.slice(0, MIGRATION_SQL.indexOf('END $$;') + 'END $$;'.length);
    // In the file, so that no run can come out sorted by luck or by the database's own collation.
    expect(code(first)).toMatch(/\n\s*ORDER BY x\.name <> 'aws_accounts', x\.name COLLATE "C"\s+LOOP\s+EXECUTE format\('LOCK TABLE public\.%I IN %s MODE', t, mode\);\s+END LOOP;/);
    // And as it runs: the same loop, saying each table just before locking it.
    const telling = first.replace("EXECUTE format('LOCK TABLE", "RAISE NOTICE 'v1a-lock %', t; EXECUTE format('LOCK TABLE");
    expect(telling).not.toBe(first);
    const runner = await connect();
    const order: string[] = [];
    runner.on('notice', (n) => { if (n.message?.startsWith('v1a-lock ')) order.push(n.message.slice('v1a-lock '.length)); });
    try {
      await runner.query('BEGIN');
      await runner.query(telling);
    } finally {
      await runner.query('ROLLBACK').catch(() => undefined);
      await runner.end();
    }
    expect(order).toEqual(expect.arrayContaining(['aws_accounts', ...POLICED, ...FOLLOWERS]));
    // sort() compares by code unit, as COLLATE "C" does for these names.
    expect(order).toEqual(['aws_accounts', ...order.filter((t) => t !== 'aws_accounts').sort()]);
  }, 30_000);

  it('every table it reads or writes is locked by the first statement, those it only reads without stopping anyone; none later', async () => {
    const runner = await connect();
    /** Per table of the schema, the modes this transaction holds; ACCESS EXCLUSIVE covers any other. */
    const held = async (): Promise<Record<string, string>> => Object.fromEntries((await runner.query(`
      SELECT c.relname::text AS t, CASE WHEN bool_or(l.mode = 'AccessExclusiveLock') THEN 'AccessExclusiveLock' ELSE string_agg(l.mode, ',' ORDER BY l.mode) END AS mode
        FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
       WHERE l.pid = pg_backend_pid() AND l.granted AND c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') GROUP BY 1`)).rows.map((r) => [r.t, r.mode]));
    try {
      await runner.query('BEGIN');
      const end = MIGRATION_SQL.indexOf('END $$;') + 'END $$;'.length;
      await runner.query(MIGRATION_SQL.slice(0, end));
      const first = await held();
      const all = (await runner.query(`SELECT DISTINCT table_name::text AS t FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name)
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND (column_name IN ('organization_id', 'org_id') OR table_name IN ('organizations', 'remediation_audit_log', 'scheduled_report_executions'))`)).rows.map((r) => r.t);
      const changed = [...POLICED, ...FOLLOWERS, 'aws_accounts', 'aws_account_ref_key'];
      expect(first).toEqual({ ...Object.fromEntries(all.map((t) => [t, 'AccessShareLock'])), ...Object.fromEntries(changed.map((t) => [t, 'AccessExclusiveLock'])) });
      await runner.query(MIGRATION_SQL.slice(end));
      expect(await held()).toEqual(first);
    } finally {
      await runner.query('ROLLBACK').catch(() => undefined);
      await runner.end();
    }
  }, 30_000);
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
    (await q(`SELECT (to_jsonb(t) - 'aws_account_id' - 'aws_account_ref')::text AS r FROM ${table} t WHERE organization_id = ANY($1) ORDER BY 1`, [Object.values(org)])).rows.map((r) => r.r);
  const accountsOf = async (table: string, organization: string) =>
    (await q(`SELECT DISTINCT ${accountColumn(table)} AS a FROM ${table} WHERE organization_id = $1 ORDER BY 1`, [organization])).rows.map((r) => r.a);
  /** What the thirteen new columns hold for an account. */
  const ref = async (account: string): Promise<string> => (await q('SELECT aws_account_ref($1) AS r', [account])).rows[0].r;
  const catalog = async () => (await q(`
    SELECT string_agg(x, E'\\n' ORDER BY x) AS c FROM (
      SELECT 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '') AS x FROM information_schema.columns WHERE table_schema = 'public'
      UNION ALL SELECT 'policy ' || tablename || '.' || policyname || ' ' || permissive || ' ' || cmd || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '') FROM pg_policies WHERE schemaname = 'public'
      UNION ALL SELECT 'rls ' || relname || relrowsecurity || relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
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
    await q(`WITH f AS (INSERT INTO compliance_frameworks (organization_id, name, framework_type) VALUES ($1, 'v1a', 'custom') RETURNING id)
      INSERT INTO compliance_scans (organization_id, framework_id, scan_type, status) SELECT $1, id, 'manual', 'completed' FROM f`, [organization]);
    await q(`INSERT INTO cost_finding_detections (organization_id, resource_id, issue, outcome) VALUES ($1, $2, 'idle', 'unknown')`, [organization, n]);
    await q(`INSERT INTO framework_evaluation_runs (organization_id, framework, applicability, applicability_reason_code, evaluator_version, status) VALUES ($1, 'cis', 'enabled', 'x', '1', 'running')`, [organization]);
    await q(`INSERT INTO resource_health_evaluation_runs (organization_id, status, source, evaluator_version, evaluation_range) VALUES ($1, 'running', 'x', '1', '1h')`, [organization]);
    await hubFinding(organization, `hub-${n}`, null);
    await q(`INSERT INTO soc2_control_evaluations (organization_id, criterion_id, disposition_class, evidence_summary, computed_at) VALUES ($1, 'CC6.1', 'A_OBSERVABLE', '{}', now())`, [organization]);
    await q(`INSERT INTO soc2_evidence_observations (organization_id, criterion_id, resource_type, provenance, result, collected_at, source, explanation) VALUES ($1, 'CC6.1', 's3', 'OBSERVED', 'SUPPORTS', now(), '{}', 'e')`, [organization]);
  };
  /** A row in every one of the thirteen tables with the new column. */
  const SEEDED = ADDED;
  const connection = (organization: string, account: string, status = 'active') =>
    q(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, $2, $3, $4, '2026-01-01')`, [organization, role(account), account, status]);

  /** One workspace each, switched in the past; the earlier account is named in ONE row of ONE table. */
  const TRACES: Record<string, (o: string) => Promise<unknown>> = {
    'Security Hub, finding ARN': (o) => hubFinding(o, `arn:aws:securityhub:us-east-1:${C}:subscription/cis/v/1/finding/x`, null),
    'Security Hub, account as the resource': (o) => hubFinding(o, 'x', `AWS::::Account:${C}`),
    'account finding, the ID alone': (o) => q(`INSERT INTO account_security_findings (organization_id, finding_key, category, severity, title, recommendation, resource_identifier) VALUES ($1, 't', 'iam', 'high', 't', 'r', $2)`, [o, C]),
    'cost finding, metadata': (o) => q(`UPDATE cost_recommendations SET metadata = $2 WHERE organization_id = $1`, [o, JSON.stringify({ identity: { aws_account_id: C } })]),
    'resource, account in a bucket name': (o) => q(`UPDATE aws_resources SET resource_arn = $2 WHERE organization_id = $1`, [o, `arn:aws:s3:::logs-${C}-us-east-1`]),
    'risk score, a table not on any list': (o) => q(`UPDATE risk_score_history SET compliance_issues = $2 WHERE organization_id = $1`, [o, JSON.stringify({ note: `account ${C}` })]),
    'audit log': (o) => q(`INSERT INTO audit_logs (organization_id, action, resource_type, metadata) VALUES ($1, 'x', 'x', $2)`, [o, JSON.stringify({ awsAccountId: C })]),
    'the workspace itself': (o) => q(`UPDATE organizations SET settings = $2 WHERE id = $1`, [o, JSON.stringify({ role: role(C) })]),
  };
  const hubFinding = (o: string, id: string, resource: string | null) =>
    q(`INSERT INTO security_hub_findings (organization_id, finding_id, product_arn, title, severity, resource_id, security_hub_created_at, security_hub_updated_at) VALUES ($1, $2, 'arn:aws:securityhub:us-east-1::product/aws/securityhub', 't', 'high', $3, now(), now())`, [o, id, resource]);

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
    await connection(org.other, '222222222222');
    // Its own account, a masked ARN, a date and time and a UUID are no trace.
    await hubFinding(org.other, 'arn:aws:securityhub:us-east-1:222222222222:subscription/cis/v/1/finding/11111111-2222-4333-8444-555555555555', 'AWS::::Account:222222222222');
    await q(`UPDATE aws_resources SET resource_id = 'backup-20261230' || '1200', resource_arn = 'arn:aws:sqs:us-east-1:*:q', metadata = '{"size_bytes": 444455556666}' WHERE organization_id = $1`, [org.other]);
    for (const [i, [name, leave]] of Object.entries(TRACES).entries()) {
      org[name] = (await q(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id`, [`v1a-t${i}-${process.pid}-${Date.now()}`])).rows[0].id;
      await seed(org[name], `t${i}`);
      await connection(org[name], `000000000${100 + i}`);
      await leave(org[name]);
    }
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
    const report = CHECK_SQL.slice(CHECK_SQL.indexOf('\nWITH conn AS'), CHECK_SQL.indexOf("\\echo 'Report 3")).replace(/^SELECT w\.workspace,/m, 'SELECT w.org_id::text AS workspace,');
    const said = new Map((await q(report)).rows.map((r) => [r.workspace, r.backfill]));
    expect(Object.fromEntries(Object.entries(org).map(([n, id]) => [n, said.get(id)])))
      .toEqual({ single: 'assign', switched: 'leave unattributed', never: 'leave unattributed', other: 'assign', ...Object.fromEntries(Object.keys(TRACES).map((n) => [n, 'leave unattributed'])) });

    await q(MIGRATION_SQL);
    for (const table of SEEDED) {
      expect([table, await accountsOf(table, org.single)]).toEqual([table, [await ref(A)]]);
      expect([table, await accountsOf(table, org.other)]).toEqual([table, [await ref('222222222222')]]);
      for (const name of Object.keys(TRACES)) expect([name, table, await accountsOf(table, org[name])]).toEqual([name, table, [null]]);
      expect([table, await accountsOf(table, org.switched)]).toEqual([table, [null]]);
      expect([table, await accountsOf(table, org.never)]).toEqual([table, [null]]);
    }
    expect(await accountsOf('resource_discovery_jobs', org.single)).toEqual([A]);
    expect(await accountsOf('resource_discovery_jobs', org.switched)).toEqual([C]);
    // Nothing else in any row changed, updated_at included.
    for (const table of SEEDED) expect(await rowsOf(table)).toEqual(before[table]);
  });

  it('reads every table that belongs to a workspace, and says which', async () => {
    const read = (await q(CHECK_SQL.slice(CHECK_SQL.lastIndexOf('\nWITH checked AS')).replace(/ROLLBACK;\s*$/, ''))).rows.map((r) => r.table_read).sort();
    const all = (await q(`SELECT DISTINCT table_name::text AS t FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name)
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND column_name IN ('organization_id', 'org_id') AND table_name <> 'aws_accounts'`)).rows.map((r) => r.t);
    // The application creates remediation_audit_log at run time, so it may not be there.
    const audit = (await q(`SELECT to_regclass('public.remediation_audit_log') IS NOT NULL AS there`)).rows[0].there ? ['remediation_audit_log'] : [];
    expect(read).toEqual([...all, 'organizations', ...audit, 'scheduled_report_executions'].sort());
    expect(read).toEqual(expect.arrayContaining(['security_hub_findings', 'aws_connection_checks', 'compliance_scan_findings', 'audit_logs']));
  });

  it('puts the account ID in no row an earlier release can read whole: a reference, no digit in it', async () => {
    // What members get from a release that returns whole rows is what the row holds. Only the scan jobs
    // hold the ID (they did before, and are served field by field).
    const holding: string[] = [];
    for (const { t } of (await q(`SELECT DISTINCT table_name::text AS t FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name)
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND column_name = 'organization_id'`)).rows) {
      const { rows } = await q(`SELECT 1 FROM ${t} t WHERE organization_id = $1 AND to_jsonb(t)::text LIKE '%' || $2 || '%' LIMIT 1`, [org.single, A]);
      if (rows.length > 0) holding.push(t);
    }
    expect(holding).toEqual(['resource_discovery_jobs']);
    // Each of the thirteen new columns is filled here, and holds no twelve digits: anyone's, for any workspace.
    for (const table of ADDED) {
      const { rows } = await q(`SELECT count(*) FILTER (WHERE organization_id = $1 AND aws_account_ref IS NOT NULL)::int AS filled, count(*) FILTER (WHERE aws_account_ref ~ '[0-9]{12}')::int AS ids FROM ${table}`, [org.single]);
      expect([table, rows[0]]).toEqual([table, { filled: 1, ids: 0 }]);
    }
    expect(await ref(A)).toMatch(/^[a-p]{32}$/);
    expect(await ref(A)).not.toBe(await ref(C));
    for (const table of ADDED) expect([table, await outcome(`UPDATE ${table} SET aws_account_ref = $2 WHERE organization_id = $1`, [org.single, A])]).toEqual([table, '23514']);
    // The application's role can neither read the key nor try account IDs.
    await as(org.single);
    expect(await outcome('SELECT * FROM aws_account_ref_key')).toBe('42501');
    expect(await outcome('SELECT aws_account_ref($1)', [A])).toBe('42501');
    await asOwner();
  });

  it('the application\'s role gets a reference only for an account the workspace is connected to, not for any twelve digits', async () => {
    const current = async (organization: string, account: string): Promise<string | null> => {
      await as(organization, account);
      const { rows } = await q('SELECT current_aws_account_ref() AS r');
      await asOwner();
      return rows[0].r;
    };
    const refA = await ref(A);
    expect(await current(org.single, A)).toBe(refA);
    expect(await current(org.single, '')).toBe(refA);
    // Held by no workspace, by another workspace, or with no workspace: no reference.
    expect(await current(org.single, C)).toBeNull();
    expect(await current(org.other, A)).toBeNull();
    expect(await current(org.never, A)).toBeNull();
    expect(await current('', A)).toBeNull();
    // Nor through the column default: the row is refused.
    await as(org.single, C);
    expect(await outcome(`INSERT INTO cost_analysis_runs (organization_id, status, started_at, source) VALUES ($1, 'completed', now(), 'manual') RETURNING aws_account_ref`, [org.single])).toBe('42501');
    await asOwner();
    // Of the functions it may call, only that one can reach the key.
    const reaching = (await q(`SELECT proname::text AS f FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND has_function_privilege('devcontrol', oid, 'EXECUTE') AND prosrc ~ '\\maws_account_ref(_key)?\\M' ORDER BY 1`)).rows.map((r) => r.f);
    expect(reaching).toEqual(['current_aws_account_ref']);
  });

  it('the GitHub App tables are never touched: not by the migration, not if its backfill list named them, not by the rollback', async () => {
    const tables = ['github_installations', 'github_install_states', 'pipeline_repositories', 'pipeline_events', 'github_held_deliveries'];
    await q('SAVEPOINT github');
    const user = (await q(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'x') RETURNING id`, [`v1a-${process.pid}-${Date.now()}@example.com`])).rows[0].id;
    await q(`INSERT INTO github_installations (installation_id, organization_id, account_id, account_login, account_type, repository_selection, permissions_state, installer_github_user_id, claimed_by_github_user_id)
      VALUES (987001, $1, 1, 'x', 'User', 'all', 'expected', 1, 1)`, [org.single]);
    await q(`INSERT INTO github_install_states (state_hash, organization_id, user_id, expires_at) VALUES (decode(repeat('ab', 32), 'hex'), $1, $2, now() + interval '10 minutes')`, [org.single, user]);
    await q(`INSERT INTO pipeline_repositories (organization_id, github_repo_id, full_name) VALUES ($1, 987001, 'x/y')`, [org.single]);
    await q(`INSERT INTO pipeline_events (delivery_id, organization_id, installation_id, event, action, normalizer_version, facts) VALUES (gen_random_uuid(), $1, 987001, 'installation', 'created', 1, '{}')`, [org.single]);
    await q(`INSERT INTO github_held_deliveries (delivery_id, installation_id, event, action, normalizer_version, facts) VALUES (gen_random_uuid(), 987001, 'installation', 'created', 1, '{}')`);
    // Any write statement on them fails, even one that matches no row.
    await q(`CREATE FUNCTION pg_temp.v1a_refuse() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'touched %', TG_TABLE_NAME; END $f$`);
    for (const t of tables) await q(`CREATE TRIGGER v1a_refuse BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON ${t} FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.v1a_refuse()`);
    expect(await outcome('UPDATE pipeline_events SET processing_attempts = 1 WHERE false')).toBe('P0001');
    const state = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, {
      rows: (await q(`SELECT ctid::text AS at, to_jsonb(t)::text AS r FROM ${t} t ORDER BY 1`)).rows,
      columns: (await q(`SELECT column_name::text AS c, data_type::text AS d FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY 1`, [t])).rows,
      policies: (await q(`SELECT policyname::text AS p, qual, with_check FROM pg_policies WHERE tablename = $1 ORDER BY 1`, [t])).rows,
    }])));
    const untouched = await state();
    for (const t of tables) expect([t, untouched[t].rows.length > 0]).toEqual([t, true]);

    await q(MIGRATION_SQL);
    expect(await state()).toEqual(untouched);
    // The skip itself: the same file, with the five added to the list its UPDATE goes through.
    const from = MIGRATION_SQL.indexOf('DISABLE TRIGGER update_aws_resources_updated_at');
    const named = MIGRATION_SQL.slice(0, from) + MIGRATION_SQL.slice(from).replace('FOREACH t IN ARRAY ARRAY[', `FOREACH t IN ARRAY ARRAY[${tables.map((t) => `'${t}'`).join(', ')},`);
    expect(named).not.toBe(MIGRATION_SQL);
    await q(named);
    expect(await state()).toEqual(untouched);
    // Without the skip the UPDATE reaches them. It fails on the missing column (42703), before the refusing trigger,
    // which is proven on its own above (P0001).
    await q('SAVEPOINT no_skip');
    await expect(q(named.replace(/CONTINUE WHEN [^;]*;/, ''))).rejects.toMatchObject({ code: '42703', message: expect.stringContaining('aws_account_ref') });
    await q('ROLLBACK TO SAVEPOINT no_skip');
    // The rollback takes no table, column, row or policy of theirs.
    await q(ROLLBACK_SQL);
    expect(await state()).toEqual(untouched);
    await q('ROLLBACK TO SAVEPOINT github');
  });

  it('safe to run again', async () => {
    const once = await catalog();
    await q(MIGRATION_SQL);
    expect(await catalog()).toBe(once);
    for (const table of SEEDED) expect(await rowsOf(table)).toEqual(before[table]);
  });

  it('every listed table has the default, and two restrictive policies; results of a resource follow it', async () => {
    const defaults = (await q(`SELECT table_name::text AS t FROM information_schema.columns WHERE table_schema = 'public' AND (column_name, column_default) IN (('aws_account_ref', 'current_aws_account_ref()'), ('aws_account_id', 'current_aws_account_scope()')) ORDER BY 1`)).rows.map((r) => r.t);
    expect(defaults).toEqual(STAMPED);
    const policies = (await q(`SELECT tablename::text AS t, count(*)::int AS n FROM pg_policies WHERE permissive = 'RESTRICTIVE' AND policyname LIKE '%\\_aws\\_account\\_scope%' GROUP BY 1 ORDER BY 1`)).rows;
    expect(policies).toEqual([...POLICED, ...FOLLOWERS].sort().map((t) => ({ t, n: FOLLOWERS.includes(t) ? 1 : 2 })));
  });

  it('single-account workspaces, no account chosen: every row is read as before', async () => {
    for (const name of ['single', 'switched', 'never']) {
      await as(org[name]);
      for (const table of SEEDED) expect([name, table, await count(table)]).toEqual([name, table, 1]);
      await asOwner();
    }
  });

  describe('two accounts in one workspace', () => {
    const insert = `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region) VALUES ($1, $2, 'x', 's3', 'us-east-1')`;
    const insertInto = `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region, aws_account_ref) VALUES ($1, 'arn:aws:s3:::y', 'y', 's3', 'us-east-1', $2)`;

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
      expect((await q(`SELECT aws_account_ref AS a FROM aws_resources WHERE organization_id = $1 AND resource_arn = 'arn:aws:s3:::shared' ORDER BY 1`, [org.single])).rows.map((r) => r.a)).toEqual([await ref(A), await ref(C)].sort());
      const refC = await ref(C);
      await as(org.single, A);
      expect(await outcome(insertInto, [org.single, refC])).toBe('42501');
      expect(await outcome(insertInto, [org.single, null])).toBe('42501');
      await as(org.single);
      expect(await outcome(insert, [org.single, 'arn:aws:s3:::z'])).toBe('DC409');
      await asOwner();
    });

    it('reads: each account sees and counts only its own rows; no choice is an error, never both', async () => {
      const seen: Record<string, number> = {};
      for (const account of [A, C]) {
        const own = await ref(account);
        await as(org.single, account);
        seen[account] = await count('aws_resources');
        expect((await q('SELECT DISTINCT aws_account_ref AS a FROM aws_resources')).rows).toEqual([{ a: own }]);
        await asOwner();
      }
      expect(seen).toEqual({ [A]: 2, [C]: 1 });
      await as(org.single);
      expect(await outcome('SELECT count(*) FROM aws_resources')).toBe('DC409');
      await asOwner();
    });

    it('unattributed rows are hidden once there is a second connection', async () => {
      await q(`UPDATE aws_resources SET aws_account_ref = NULL WHERE organization_id = $1 AND resource_arn = 'arn:aws:s3:::single'`, [org.single]);
      await as(org.single, A);
      expect(await count('aws_resources')).toBe(1);
      await asOwner();
      await q(`UPDATE aws_resources SET aws_account_ref = $2 WHERE organization_id = $1 AND resource_arn = 'arn:aws:s3:::single'`, [org.single, await ref(A)]);
    });

    it('updates and deletes: a statement for the whole workspace touches one account; no row moves to another', async () => {
      const refA = await ref(A);
      await as(org.single, C);
      expect(await outcome(`UPDATE aws_resources SET status = 'terminated' WHERE organization_id = $1`, [org.single])).toBe('allowed 1');
      expect(await outcome(`DELETE FROM aws_resources WHERE organization_id = $1`, [org.single])).toBe('allowed 1');
      expect(await outcome(`UPDATE aws_resources SET aws_account_ref = $2 WHERE organization_id = $1`, [org.single, refA])).toBe('42501');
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
    const ids = ['single', 'switched', 'never', 'other'];
    for (const name of Object.keys(TRACES)) delete org[name];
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
