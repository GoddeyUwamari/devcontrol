/**
 * Admin migration 202612301200_remediation_execution (Auto-Remediation PR-2), in
 * ONE rolled-back transaction: the rollback restores 202612251200's schema, the
 * migration re-creates the end state, and each refusal is shown. What the guards
 * refuse is in remediation-execution.db.test.ts.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { dbConfig } from '../remediation-approvals/__tests__/fixtures';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const FILE = '202612301200_remediation_execution.sql';
const ROLLBACK_FILE = '202612301200_remediation_execution_rollback.sql';
const read = (file: string) => fs.readFileSync(path.join(ADMIN_DIR, file), 'utf8');
const [UP, DOWN, PR1] = [read(FILE), read(ROLLBACK_FILE), read('202612251200_create_remediation_approvals.sql')];
const statements = (sql: string) => sql.replace(/--[^\n]*/g, '');

it('both files set the 5 s lock and statement timeouts first, take every table lock once and in order, never cascade, and grant no DELETE and nothing to PUBLIC', () => {
  for (const sql of [UP, DOWN].map(statements)) {
    expect(sql.trim()).toMatch(/^SET LOCAL lock_timeout = '5s';\s+SET LOCAL statement_timeout = '5s';/);
    expect(sql.match(/_timeout\b/g)).toHaveLength(2);
    expect(sql.match(/\bLOCK TABLE [^;]*;/g)).toEqual(['LOCK TABLE public.remediation_executions, public.remediation_step_claims, public.remediation_verifications IN ACCESS EXCLUSIVE MODE;']);
    // Before the lock, only the checks, which read the catalog.
    expect(sql.slice(0, sql.indexOf('LOCK TABLE'))).not.toMatch(/\b(ALTER|CREATE|DROP|GRANT|REVOKE|UPDATE|DELETE)\b/);
    expect(sql).not.toMatch(/\bCASCADE\b|GRANT [^;]*(DELETE|TRUNCATE|ALL)[^;]*;|TO PUBLIC|CREATE TABLE/);
  }
  expect(statements(DOWN)).toMatch(/DELETE FROM schema_migrations\s+WHERE migration_name = '202612301200_remediation_execution\.sql';/);
});

it('is administrative, after 202612251200, and documented; its rollback is never selected', () => {
  const files: string[] = getMigrationFiles(ADMIN_DIR);
  expect(files.indexOf(FILE)).toBeGreaterThan(files.indexOf('202612251200_create_remediation_approvals.sql'));
  expect(files).not.toContain(ROLLBACK_FILE);
  expect(getMigrationFiles(path.join(ADMIN_DIR, '../migrations'))).not.toContain(FILE);
  expect(read('README.md')).toContain(`**\`${FILE}\`**`);
  expect(read('README.md')).toContain(`## Classification -- \`${FILE}\``);
  // What an operator sees when it is blocked: both timeouts are 5 s, and PostgreSQL then reports the statement's (review N-5).
  expect(read('README.md').split(`## Classification -- \`${FILE}\``)[1]).toContain('`canceling statement due to statement timeout`, not a lock timeout');
});

it("the rollback holds 202612251200's three guards word for word", () => {
  for (const name of ['remediation_execution_guard', 'remediation_step_claim_guard', 'remediation_verification_guard']) {
    const body = (sql: string) => new RegExp(`FUNCTION public\\.${name}\\(\\) RETURNS trigger\\n[\\s\\S]*?\\nEND \\$\\$;`).exec(sql)?.[0];
    expect(body(PR1)).toBeDefined();
    expect(body(DOWN)).toBe(body(PR1));
    expect(body(UP)).not.toBe(body(PR1));
  }
});

const SHAPE = `
  SELECT line FROM (
    SELECT format('column|%s|%s|%s|%s|%s|%s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid), a.attacl::text) AS line
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL SELECT format('constraint|%s|%s|%s', conrelid::regclass, conname, pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL SELECT 'index|' || indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL SELECT 'trigger|' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal
    UNION ALL SELECT format('function|%s|%s|%s|%s', oid::regprocedure, md5(prosrc), proacl::text, obj_description(oid, 'pg_proc')) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
  ) s ORDER BY line`;

it('applies, refuses, rolls back to what was there, and applies again to the same end state', async () => {
  const client = new Client(dbConfig());
  await client.connect();
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const shape = async () => (await q(SHAPE)).rows.map((r) => r.line as string);
  const refused = async (text: string): Promise<string> => {
    await q('SAVEPOINT s');
    try {
      await q(text);
      return 'allowed';
    } catch (error) {
      return (error as Error).message;
    } finally {
      await q('ROLLBACK TO SAVEPOINT s');
    }
  };
  try {
    await q('BEGIN');
    const applied = await shape();
    expect(await refused(UP)).toMatch(/already exists -- this migration creates it/);
    await q(DOWN);
    const before = await shape();
    expect(before.filter((l) => /remediation_executions.*(lease_|next_run_at)|remediation_due_runs/.test(l))).toEqual([]);
    expect(await refused(DOWN)).toMatch(/missing or was not created by the paired migration/);
    await q('SAVEPOINT unmarked');
    await q(`COMMENT ON FUNCTION public.remediation_execution_guard() IS 'someone else''s'`);
    expect(await refused(UP)).toMatch(/was not created by 202612251200/);
    await q('ROLLBACK TO SAVEPOINT unmarked');
    await q('SET LOCAL ROLE devcontrol');
    expect(await refused(UP)).toMatch(/run as a superuser/);
    await q('RESET ROLE');
    await q(UP);
    expect(await shape()).toEqual(applied);
    const due = (await q(`SELECT prosecdef, proconfig::text AS config, has_function_privilege('devcontrol', oid, 'EXECUTE') AS app,
      EXISTS (SELECT 1 FROM aclexplode(proacl) a WHERE a.grantee = 0) AS public FROM pg_proc WHERE proname = 'remediation_due_runs'`)).rows[0];
    expect(due).toEqual({ prosecdef: true, config: expect.stringContaining('pg_catalog, pg_temp'), app: true, public: false });
    // A run is history: with one present, the rollback refuses.
    await q('SAVEPOINT run');
    await q('ALTER TABLE remediation_executions DISABLE TRIGGER USER');
    const org = (await q(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id`, [`rem-exec-mig-${Date.now()}`])).rows[0].id;
    await q('SET LOCAL session_replication_role = replica');
    await q(`INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, aws_connection_id) VALUES ($1, $2, $2, gen_random_uuid())`, [org, '00000000-0000-4000-8000-0000000000aa']);
    await q('SET LOCAL session_replication_role = origin');
    await q('ALTER TABLE remediation_executions ENABLE TRIGGER USER');
    expect(await refused(DOWN)).toMatch(/holds rows -- refusing to roll back/);
    await q('ROLLBACK TO SAVEPOINT run');
  } finally {
    await q('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}, 60_000);
