/**
 * Admin migration 202612141200_add_aws_connection_checks_compute_optimizer_readiness
 * (Compute Optimizer PR-2, D4): one nullable JSONB column for post-connect
 * readiness (no default, no backfill) with a versioned-object CHECK, and the
 * policy_trigger CHECK widened by one value ('scan_rightsizing', the D3
 * re-compare). The paired rollback clears only the compares a scan saved,
 * restores the original CHECK by its original name and drops only the marked
 * objects and the ledger row.
 *
 * Static: the shape of both files, the admin classification and the CI schema
 * path. Dynamic, in ONE rolled-back transaction that takes the table's ACCESS
 * EXCLUSIVE lock first: rollback, refusals, re-apply, and the constraints as the
 * application role under row level security. NEVER applied anywhere but a
 * local/scratch database by this PR (D4).
 *
 * Synthetic rows only.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { storedReadiness } from '../compute-optimizer-readiness';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ROOT = path.join(__dirname, '../../../..');
const ADMIN_DIR = path.join(ROOT, 'database/migrations-admin');
const NAME = '202612141200_add_aws_connection_checks_compute_optimizer_readiness';
const MIGRATION_FILE = `${NAME}.sql`;
const ROLLBACK_FILE = `${NAME}_rollback.sql`;
const MIGRATION_SQL = fs.readFileSync(path.join(ADMIN_DIR, MIGRATION_FILE), 'utf8');
const ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, ROLLBACK_FILE), 'utf8');
const MARKER = `[${NAME}]`;
const NEW_CONSTRAINTS = ['aws_connection_checks_compute_optimizer_readiness_versioned', 'aws_connection_checks_policy_trigger_known'];
const ORIGINAL_TRIGGER_CHECK = 'aws_connection_checks_policy_trigger_check';
const relaxed = (sql: string) => sql.replace("SET LOCAL lock_timeout = '3s';", "SET LOCAL lock_timeout = '60s';");
const statements = (sql: string) => sql.replace(/--[^\n]*/g, '');

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

describe(`${NAME}: static shape`, () => {
  const sql = statements(MIGRATION_SQL);
  const rollback = statements(ROLLBACK_SQL);

  it('starts with the 3 s lock timeout', () => {
    expect(sql.trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
    expect(rollback.trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
  });

  it('one ALTER TABLE: one nullable JSONB column, its CHECK, and the policy_trigger CHECK replaced by one that only adds scan_rightsizing', () => {
    const alters = [...sql.matchAll(/^\s*ALTER TABLE ([\w.]+)\s*\n([\s\S]*?);\s*$/gim)];
    expect(alters.map((m) => m[1])).toEqual(['public.aws_connection_checks']);
    const body = alters[0][2];
    expect([...body.matchAll(/^\s*ADD COLUMN .*$/gm)].map((m) => m[0].trim())).toEqual(['ADD COLUMN compute_optimizer_readiness JSONB,']);
    expect([...body.matchAll(/ADD CONSTRAINT (\w+)\s+CHECK/g)].map((m) => m[1]).sort()).toEqual(NEW_CONSTRAINTS);
    expect([...body.matchAll(/DROP CONSTRAINT (\w+)/g)].map((m) => m[1])).toEqual([ORIGINAL_TRIGGER_CHECK]);
    expect(body).not.toMatch(/\bDEFAULT\b|DROP COLUMN|\bRENAME\b|\bTYPE\b|NOT NULL/i);
    expect(body).toContain("CHECK (policy_trigger IN ('connect', 'check_again', 'scan_access_denied', 'role_replaced', 'scan_rightsizing'))");
    // Statements only (a statement starts a line); the one DROP is the CONSTRAINT clause of the ALTER above.
    expect(sql).not.toMatch(/^\s*(UPDATE\s|DELETE\s+FROM|INSERT\s+INTO|DROP\s+(?!CONSTRAINT aws_connection_checks_policy_trigger_check,)|TRUNCATE\s|CREATE\s|GRANT\s|REVOKE\s)/im);
    // A version is required: an object without "v" must fail the CHECK (a NULL comparison would pass it).
    expect(body).toContain("COALESCE(compute_optimizer_readiness->>'v', '')");
    // N-2 (fix round): "v" must be a JSON number, not merely present ({"v":"1"} is a string).
    expect(body).toContain("AND COALESCE(jsonb_typeof(compute_optimizer_readiness->'v'), '') = 'number'");
  });

  it('marks every object, refuses as a non-superuser, on a missing or foreign-owned table, on a re-run or a changed CHECK, and verifies itself', () => {
    const raw = MIGRATION_SQL;
    expect(raw).toContain(`COMMENT ON COLUMN public.aws_connection_checks.compute_optimizer_readiness IS\n  '${MARKER} `);
    for (const constraint of NEW_CONSTRAINTS) expect(raw).toContain(`COMMENT ON CONSTRAINT ${constraint} ON public.aws_connection_checks IS\n  '${MARKER} `);
    expect(raw).toMatch(/current_setting\('is_superuser'\) <> 'on'/);
    expect(raw).toMatch(/aws_connection_checks is not owned by the role running this migration -- refusing to proceed/);
    expect(raw).toMatch(/aws_connection_checks_policy_trigger_check is not the CHECK 202611111200 created -- refusing to proceed/);
    expect(raw).toMatch(/compute_optimizer_readiness has a value in some row \(no backfill\) -- refusing to commit/);
    expect(raw).toMatch(/policy_trigger does not have exactly one CHECK \(the new one\) -- refusing to commit/);
    expect(raw).toMatch(/row level security is no longer enabled and forced on aws_connection_checks -- refusing to commit/);
    expect(raw).toMatch(/devcontrol cannot SELECT, INSERT and UPDATE compute_optimizer_readiness -- refusing to commit/);
  });

  it('the rollback checks every marker, clears only scan_rightsizing compares, restores the original CHECK, never uses CASCADE', () => {
    expect(rollback).not.toMatch(/\bCASCADE\b/i);
    // N-3 (fix round): the apply file's superuser and owner preflight, before anything else in the rollback
    // (raw text: statements() strips the "-- refusing" part of the messages).
    const raw = ROLLBACK_SQL;
    expect(raw).toMatch(/current_setting\('is_superuser'\) <> 'on' THEN\s+RAISE EXCEPTION 'run as a superuser \(postgres\) -- refusing to roll back\.'/);
    expect(raw).toMatch(/pg_get_userbyid\(\(SELECT relowner FROM pg_class WHERE oid = 'public\.aws_connection_checks'::regclass\)\) <> current_user THEN\s+RAISE EXCEPTION 'aws_connection_checks is not owned by the role running this rollback -- refusing to roll back\.'/);
    const firstPreflight = raw.indexOf("current_setting('is_superuser')");
    const lastPreflight = raw.indexOf('refusing to roll back. Investigate.');
    expect(firstPreflight).toBeGreaterThan(-1);
    expect(lastPreflight).toBeGreaterThan(firstPreflight);
    for (const statement of ['UPDATE public.aws_connection_checks', 'ALTER TABLE public.aws_connection_checks', 'DELETE FROM schema_migrations']) {
      expect(raw.indexOf(statement)).toBeGreaterThan(lastPreflight);
    }
    expect(rollback).toContain(`marker CONSTANT TEXT := '${MARKER}'`);
    const updates = [...rollback.matchAll(/^\s*UPDATE ([\w.]+)\s*\n([\s\S]*?);\s*$/gim)];
    expect(updates).toHaveLength(1);
    expect(updates[0][2]).toMatch(/WHERE policy_trigger = 'scan_rightsizing'$/);
    const alters = [...rollback.matchAll(/^\s*ALTER TABLE ([\w.]+)\s*\n([\s\S]*?);\s*$/gim)];
    expect(alters.map((m) => m[1])).toEqual(['public.aws_connection_checks']);
    expect([...alters[0][2].matchAll(/DROP CONSTRAINT (\w+)/g)].map((m) => m[1]).sort()).toEqual(NEW_CONSTRAINTS);
    expect([...alters[0][2].matchAll(/DROP COLUMN (\w+)/g)].map((m) => m[1])).toEqual(['compute_optimizer_readiness']);
    expect(alters[0][2]).toContain(`ADD CONSTRAINT ${ORIGINAL_TRIGGER_CHECK}\n    CHECK (policy_trigger IN ('connect', 'check_again', 'scan_access_denied', 'role_replaced'))`);
    expect(rollback).toMatch(new RegExp(`DELETE FROM schema_migrations\\s+WHERE migration_name = '${MIGRATION_FILE.replace('.', '\\.')}';`));
    expect(rollback).not.toMatch(/^\s*(INSERT\s+INTO|TRUNCATE\s|CREATE\s|GRANT\s|REVOKE\s|DROP\s+TABLE)/im);
  });

  it('is administrative: invisible to the ordinary path, after the table, listed in the README, its rollback never selected', () => {
    expect(getMigrationFiles(path.join(ROOT, 'database/migrations'))).not.toContain(MIGRATION_FILE);
    const adminFiles: string[] = getMigrationFiles(ADMIN_DIR);
    expect(adminFiles).toContain(MIGRATION_FILE);
    expect(adminFiles).not.toContain(ROLLBACK_FILE);
    expect(adminFiles.indexOf(MIGRATION_FILE)).toBeGreaterThan(adminFiles.indexOf('202611111200_create_aws_connection_checks.sql'));
    const readme = fs.readFileSync(path.join(ADMIN_DIR, 'README.md'), 'utf8');
    expect(readme).toContain(`**\`${MIGRATION_FILE}\`**`);
    expect(readme).toContain(`## Classification -- \`${MIGRATION_FILE}\``);
  });

  it('the CI schema bootstrap applies it (not excluded) and skips its rollback', () => {
    const bootstrap = fs.readFileSync(path.join(ROOT, '.github/scripts/ci-bootstrap-schema.js'), 'utf8');
    expect(bootstrap).toContain("path.join(__dirname, '..', '..', 'database', 'migrations-admin')");
    expect(bootstrap).toMatch(/file\.includes\('rollback'\)/);
    expect(bootstrap).not.toContain('202612141200');
  });
});

describe(`${NAME}: applied (CI schema), rolled back, re-applied, refused`, () => {
  it('the bootstrapped schema has the marked column and constraints, one policy_trigger CHECK and the ledger row', async () => {
    const client = new Client(dbConfig());
    await client.connect();
    try {
      const columns = (await client.query(
        `SELECT attname AS name, format_type(atttypid, atttypmod) AS type, attnotnull AS not_null, atthasdef AS has_default,
                starts_with(coalesce(col_description(attrelid, attnum), ''), $1) AS marked
           FROM pg_attribute WHERE attrelid = 'public.aws_connection_checks'::regclass AND attname = 'compute_optimizer_readiness' AND NOT attisdropped`,
        [MARKER])).rows;
      expect(columns).toEqual([{ name: 'compute_optimizer_readiness', type: 'jsonb', not_null: false, has_default: false, marked: true }]);
      const constraints = (await client.query(
        `SELECT conname AS name, convalidated AS valid, starts_with(coalesce(obj_description(oid, 'pg_constraint'), ''), $1) AS marked
           FROM pg_constraint WHERE conrelid = 'public.aws_connection_checks'::regclass AND conname = ANY($2) ORDER BY conname`,
        [MARKER, NEW_CONSTRAINTS])).rows;
      expect(constraints).toEqual(NEW_CONSTRAINTS.map((name) => ({ name, valid: true, marked: true })));
      expect((await client.query(
        `SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid = 'public.aws_connection_checks'::regclass AND conname = $1`, [ORIGINAL_TRIGGER_CHECK])).rows[0].n).toBe(0);
      expect((await client.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE migration_name = $1`, [MIGRATION_FILE])).rows[0].n).toBe(1);
    } finally {
      await client.end();
    }
  });

  it('rollback keeps every other column and row and the original CHECK; apply restores; the constraints hold for the application; refusals change nothing', async () => {
    const client = new Client(dbConfig());
    await client.connect();
    const q = (text: string, values?: unknown[]) => client.query(text, values);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const failure = async (text: string, values?: unknown[]) => {
      await q('SAVEPOINT f');
      try {
        await q(text, values);
        await q('RELEASE SAVEPOINT f');
        return 'allowed';
      } catch (error: any) {
        await q('ROLLBACK TO SAVEPOINT f');
        return `${error.code}: ${String(error.message)}`;
      }
    };
    const hasColumn = async () => (await q(
      `SELECT count(*)::int AS n FROM pg_attribute WHERE attrelid = 'public.aws_connection_checks'::regclass AND attname = 'compute_optimizer_readiness' AND NOT attisdropped`)).rows[0].n;
    const constraintNames = async () => (await q(
      `SELECT string_agg(conname, ',' ORDER BY conname) AS names FROM pg_constraint
        WHERE conrelid = 'public.aws_connection_checks'::regclass AND conname = ANY($1)`, [[...NEW_CONSTRAINTS, ORIGINAL_TRIGGER_CHECK]])).rows[0].names;
    /** Every column and constraint the migration does not own, plus RLS, owner and grants. */
    const otherShape = async () => (await q(
      `SELECT (SELECT string_agg(attname || ':' || format_type(atttypid, atttypmod) || ':' || attnotnull || ':' || atthasdef, ',' ORDER BY attname)
                 FROM pg_attribute WHERE attrelid = 'public.aws_connection_checks'::regclass AND attnum > 0 AND NOT attisdropped AND attname <> 'compute_optimizer_readiness')
           || '|' || (SELECT string_agg(conname || ':' || pg_get_constraintdef(oid), ',' ORDER BY conname)
                 FROM pg_constraint WHERE conrelid = 'public.aws_connection_checks'::regclass AND NOT (conname = ANY($1)))
           || '|' || (SELECT relrowsecurity::text || relforcerowsecurity::text || pg_get_userbyid(relowner) || coalesce(relacl::text, '')
                 FROM pg_class WHERE oid = 'public.aws_connection_checks'::regclass) AS shape`, [[...NEW_CONSTRAINTS, ORIGINAL_TRIGGER_CHECK]])).rows[0].shape;
    const triggerCheckDef = async () => (await q(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'public.aws_connection_checks'::regclass AND conname = $1`, [ORIGINAL_TRIGGER_CHECK])).rows[0]?.def;
    const ledger = async () => (await q(`SELECT count(*)::int AS n FROM schema_migrations WHERE migration_name = $1`, [MIGRATION_FILE])).rows[0].n;
    try {
      await q('BEGIN');
      await q("SET LOCAL lock_timeout = '60s'");
      await q('LOCK TABLE public.aws_connection_checks IN ACCESS EXCLUSIVE MODE');

      const { rows: [org] } = await q(
        `INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, 'CO PR-2 migration') RETURNING id`, [`co-pr2-mig-${suffix}`]);
      const policy = JSON.stringify({ unreadable: false });
      const insertRow = async (trigger: string) => (await q(
        `INSERT INTO aws_connection_checks (aws_account_id, organization_id, last_attempt_at, last_attempt_result, consecutive_role_failures,
                                            policy_result, policy_checked_at, policy_trigger, policy_contract_version)
         VALUES (gen_random_uuid(), $1, '2026-12-01T09:00:00Z', 'ok', 0, $2::jsonb, '2026-12-01T09:00:00Z', $3, 1) RETURNING aws_account_id`,
        [org.id, policy, trigger])).rows[0].aws_account_id;
      const connectRow = await insertRow('connect');
      const scanRow = await insertRow('scan_rightsizing');
      await q(`UPDATE aws_connection_checks SET compute_optimizer_readiness = '{"v":1}'::jsonb WHERE aws_account_id = $1`, [connectRow]);
      const rowsBefore = (await q('SELECT count(*)::int AS n FROM aws_connection_checks')).rows[0].n;
      const shapeBefore = await otherShape();
      expect(await ledger()).toBe(1);

      // The rollback, as the founder would run it.
      await q(relaxed(ROLLBACK_SQL));
      expect(await hasColumn()).toBe(0);
      expect(await constraintNames()).toBe(ORIGINAL_TRIGGER_CHECK);
      expect(await triggerCheckDef()).toBe(
        "CHECK (((policy_trigger)::text = ANY ((ARRAY['connect'::character varying, 'check_again'::character varying, 'scan_access_denied'::character varying, 'role_replaced'::character varying])::text[])))");
      expect(await ledger()).toBe(0);
      expect(await otherShape()).toBe(shapeBefore);
      expect((await q('SELECT count(*)::int AS n FROM aws_connection_checks')).rows[0].n).toBe(rowsBefore);
      // Only the compare a scan saved is cleared (the restored CHECK would refuse its trigger); the connect compare is kept.
      const policyOf = async (id: string) => (await q(
        `SELECT policy_result IS NOT NULL AS has_result, policy_trigger, policy_contract_version, last_attempt_result FROM aws_connection_checks WHERE aws_account_id = $1`, [id])).rows[0];
      expect(await policyOf(connectRow)).toEqual({ has_result: true, policy_trigger: 'connect', policy_contract_version: 1, last_attempt_result: 'ok' });
      expect(await policyOf(scanRow)).toEqual({ has_result: false, policy_trigger: null, policy_contract_version: null, last_attempt_result: 'ok' });

      // As the application role, on a foreign-owned table, or with a changed CHECK: refused, nothing applied.
      await q('SAVEPOINT asapp');
      await q('SET LOCAL ROLE devcontrol');
      expect(await failure(relaxed(MIGRATION_SQL))).toMatch(/run as a superuser \(postgres\)/);
      await q('ROLLBACK TO SAVEPOINT asapp');
      await q('SAVEPOINT shape');
      await q('ALTER TABLE public.aws_connection_checks OWNER TO devcontrol');
      expect(await failure(relaxed(MIGRATION_SQL))).toMatch(/aws_connection_checks is not owned by the role running this migration/);
      await q('ROLLBACK TO SAVEPOINT shape');
      await q('SAVEPOINT shape');
      await q(`ALTER TABLE public.aws_connection_checks DROP CONSTRAINT ${ORIGINAL_TRIGGER_CHECK},
                 ADD CONSTRAINT ${ORIGINAL_TRIGGER_CHECK} CHECK (policy_trigger IN ('connect', 'check_again'))`);
      expect(await failure(relaxed(MIGRATION_SQL))).toMatch(/aws_connection_checks_policy_trigger_check is not the CHECK 202611111200 created/);
      await q('ROLLBACK TO SAVEPOINT shape');
      expect(await hasColumn()).toBe(0);

      // Apply.
      await q(relaxed(MIGRATION_SQL));
      expect(await hasColumn()).toBe(1);
      expect(await constraintNames()).toBe(NEW_CONSTRAINTS.join(','));
      expect(await otherShape()).toBe(shapeBefore);
      expect((await q('SELECT count(*)::int AS n FROM aws_connection_checks')).rows[0].n).toBe(rowsBefore);
      expect((await q('SELECT count(*)::int AS n FROM aws_connection_checks WHERE compute_optimizer_readiness IS NOT NULL')).rows[0].n).toBe(0);

      // The constraints, as the application role under row level security.
      await q('SAVEPOINT app');
      await q('SET LOCAL ROLE devcontrol');
      await q(`SELECT set_config('app.current_organization_id', $1, true)`, [org.id]);
      const set = (assignments: string, values: unknown[] = []) =>
        failure(`UPDATE aws_connection_checks SET ${assignments} WHERE aws_account_id = $1`, [connectRow, ...values]);
      expect(await set(`compute_optimizer_readiness = '{"v":1,"readiness":"available"}'::jsonb`)).toBe('allowed');
      expect(await set(`compute_optimizer_readiness = NULL`)).toBe('allowed');
      expect(await set(`policy_trigger = 'scan_rightsizing'`)).toBe('allowed');
      for (const trigger of ['connect', 'check_again', 'scan_access_denied', 'role_replaced']) expect(await set(`policy_trigger = $2`, [trigger])).toBe('allowed');
      expect(await set(`policy_trigger = 'scan'`)).toMatch(/^23514: .*aws_connection_checks_policy_trigger_known/);
      expect(await set(`compute_optimizer_readiness = '[]'::jsonb`)).toMatch(/^23514: .*aws_connection_checks_compute_optimizer_readiness_versioned/);
      expect(await set(`compute_optimizer_readiness = '{"readiness":"available"}'::jsonb`)).toMatch(/^23514: .*_versioned/);
      expect(await set(`compute_optimizer_readiness = '{"v":0}'::jsonb`)).toMatch(/^23514: .*_versioned/);
      expect(await set(`compute_optimizer_readiness = '{"v":"1x"}'::jsonb`)).toMatch(/^23514: .*_versioned/);
      expect(await set(`compute_optimizer_readiness = '{"v":null}'::jsonb`)).toMatch(/^23514: .*_versioned/);
      expect(await set(`compute_optimizer_readiness = '"text"'::jsonb`)).toMatch(/^23514: .*_versioned/);
      // N-2 (fix round): "v" must be a JSON number. A string, even a valid-looking one, is refused.
      expect(await set(`compute_optimizer_readiness = '{"v":"1"}'::jsonb`)).toMatch(/^23514: .*_versioned/);
      expect(await set(`compute_optimizer_readiness = '{"v":"123"}'::jsonb`)).toMatch(/^23514: .*_versioned/);
      expect(await set(`compute_optimizer_readiness = '{"v":true}'::jsonb`)).toMatch(/^23514: .*_versioned/);
      expect(await set(`compute_optimizer_readiness = '{"v":1.0}'::jsonb`)).toMatch(/^23514: .*_versioned/);
      expect(await set(`compute_optimizer_readiness = '{"checked_at":"2026-12-14T12:00:00.000Z"}'::jsonb`)).toMatch(/^23514: .*_versioned/);
      expect(await set(`compute_optimizer_readiness = '{"v":1}'::jsonb`)).toBe('allowed');
      expect(await set(`compute_optimizer_readiness = '{"v":123456789}'::jsonb`)).toBe('allowed');
      // The application's own write shape is unchanged and accepted.
      const appShape = storedReadiness({
        outcome: { call: 'succeeded', enrollment: 'inactive', readiness: 'not_enrolled', failure: null },
        decision: 'call', roleKey: 'contract:2;sa:1;voa:1;roa:0', at: new Date('2026-12-14T12:00:00.000Z'), trigger: 'scan',
      });
      expect(typeof appShape.v).toBe('number');
      expect(await set(`compute_optimizer_readiness = $2::jsonb`, [JSON.stringify(appShape)])).toBe('allowed');
      await q('ROLLBACK TO SAVEPOINT app');

      // A re-run is refused.
      expect(await failure(relaxed(MIGRATION_SQL))).toMatch(/compute_optimizer_readiness already exists on aws_connection_checks/);

      // N-3 (fix round): the rollback refuses as a non-superuser, and as a superuser that does not own the table; nothing changes.
      const catalogNow = async () => `${await hasColumn()}|${await constraintNames()}|${await ledger()}|${await otherShape()}`;
      await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [MIGRATION_FILE]);
      const beforeRefusals = await catalogNow();
      await q('SAVEPOINT rbapp');
      await q('SET LOCAL ROLE devcontrol');
      expect(await failure(relaxed(ROLLBACK_SQL))).toMatch(/^P0001: run as a superuser \(postgres\) -- refusing to roll back\./);
      await q('ROLLBACK TO SAVEPOINT rbapp');
      await q('SAVEPOINT rbowner');
      await q('ALTER TABLE public.aws_connection_checks OWNER TO devcontrol');
      expect(await failure(relaxed(ROLLBACK_SQL))).toMatch(/^P0001: aws_connection_checks is not owned by the role running this rollback -- refusing to roll back\./);
      await q('ROLLBACK TO SAVEPOINT rbowner');
      expect(await catalogNow()).toBe(beforeRefusals);
      expect((await q('SELECT count(*)::int AS n FROM aws_connection_checks WHERE aws_account_id = $1 AND policy_trigger IS NOT NULL', [connectRow])).rows[0].n).toBe(1);

      // The rollback refuses unless every object carries the marker.
      await q('SAVEPOINT marks');
      await q(`COMMENT ON COLUMN public.aws_connection_checks.compute_optimizer_readiness IS 'something else'`);
      expect(await failure(relaxed(ROLLBACK_SQL))).toMatch(/compute_optimizer_readiness is absent or was not created by the paired migration/);
      await q('ROLLBACK TO SAVEPOINT marks');
      await q(`COMMENT ON CONSTRAINT aws_connection_checks_policy_trigger_known ON public.aws_connection_checks IS 'something else'`);
      expect(await failure(relaxed(ROLLBACK_SQL))).toMatch(/the paired migration's constraints are absent or not all marked/);
      expect(await hasColumn()).toBe(1);
      expect(await ledger()).toBe(1);
    } finally {
      await q('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });
});
