/**
 * Admin migration 202612251200_create_remediation_approvals (Auto-Remediation
 * PR-1). Static: the shape of both files. Dynamic, in ONE rolled-back
 * transaction: the rollback restores the schema before it, the migration
 * re-creates it, the end state and exact grants are read from the catalog, and
 * each refusal is shown. Behaviour is in remediation-approvals.db.test.ts and
 * remediation-purge.db.test.ts; the PostgreSQL 16 rehearsal is in the build report.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { dbConfig } from '../remediation-approvals/__tests__/fixtures';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const MIGRATION_FILE = '202612251200_create_remediation_approvals.sql';
const ROLLBACK_FILE = '202612251200_create_remediation_approvals_rollback.sql';
const MIGRATION_SQL = fs.readFileSync(path.join(ADMIN_DIR, MIGRATION_FILE), 'utf8');
const ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, ROLLBACK_FILE), 'utf8');
/** PR-2's migration extends these tables, so its rollback runs first here; its own test is remediation-execution-migration.test.ts. */
const EXECUTION_ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, '202612301200_remediation_execution_rollback.sql'), 'utf8');
const MARKER = '[202612251200_create_remediation_approvals]';
/** devcontrol's table privileges, and the only columns it may UPDATE where that is not the whole table. */
const TABLES: Record<string, { privileges: string[]; updatable?: string[] }> = {
  remediation_pause_states: { privileges: ['INSERT', 'SELECT', 'UPDATE'] },
  remediation_access_roles: { privileges: ['INSERT', 'SELECT'], updatable: ['last_checked_at', 'last_ready_at', 'removed_at', 'status', 'status_code'] },
  aws_org_remediation_external_ids: { privileges: ['INSERT', 'SELECT'], updatable: [] },
  remediation_approvals: { privileges: ['INSERT', 'SELECT'], updatable: ['closed_at', 'closed_reason', 'status'] },
  remediation_verifications: { privileges: ['INSERT', 'SELECT'], updatable: [] },
  remediation_snapshots: { privileges: ['INSERT', 'SELECT'], updatable: ['state', 'state_checked_at'] },
  remediation_events: { privileges: ['INSERT', 'SELECT'], updatable: [] },
};
const NEW_TABLES = Object.keys(TABLES);
/** The two tables of 202611051200 it extends: UPDATE on every column before, on these only after. */
const EXTENDED: Record<string, string[]> = {
  remediation_executions: ['finished_at', 'outcome_code', 'phase', 'state'],
  remediation_step_claims: ['marked_in_flight_at', 'outcome_at', 'outcome_code', 'state'],
};
const statements = (sql: string) => sql.replace(/--[^\n]*/g, '');

describe('202612251200_create_remediation_approvals: static shape', () => {
  const sql = statements(MIGRATION_SQL);
  const rollback = statements(ROLLBACK_SQL);

  it('both files start with the 3 s lock timeout; the rollback never cascades and deletes its ledger row', () => {
    for (const s of [sql, rollback]) expect(s.trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
    expect(rollback).not.toMatch(/\bCASCADE\b/);
    expect(rollback).toMatch(/DELETE FROM schema_migrations\s+WHERE migration_name = '202612251200_create_remediation_approvals\.sql';/);
    expect(rollback).not.toMatch(/DROP ROLE/);
  });

  it('creates the seven tables and changes no other table than the two it extends', () => {
    expect([...sql.matchAll(/\bCREATE TABLE\s+public\.(\w+)/g)].map((m) => m[1]).sort()).toEqual([...NEW_TABLES].sort());
    expect([...new Set([...sql.matchAll(/ALTER TABLE public\.(\w+)/g)].map((m) => m[1]))].sort())
      .toEqual([...NEW_TABLES, 'remediation_executions', 'remediation_step_claims'].sort());
  });

  it('grants DELETE to the purge role only, and never anything to PUBLIC', () => {
    const grants = [...sql.matchAll(/\bGRANT ([^;]+) TO (\w+);/g)];
    expect(grants.filter(([, what]) => /DELETE|TRUNCATE|ALL/.test(what)).map(([, , to]) => to)).toEqual(['devcontrol_remediation_purge']);
    expect(grants.map(([, , to]) => to)).not.toContain('PUBLIC');
    expect(sql).not.toMatch(/GRANT devcontrol_remediation_purge TO/);
  });

  it('is administrative, last, and listed in the README; its rollback is never selected', () => {
    expect(getMigrationFiles(path.join(__dirname, '../../../../database/migrations'))).not.toContain(MIGRATION_FILE);
    const files: string[] = getMigrationFiles(ADMIN_DIR);
    expect(files).toContain(MIGRATION_FILE);
    expect(files).not.toContain(ROLLBACK_FILE);
    for (const before of ['202611051200_aws_disconnect_expand.sql', '202611141200_demo_workspace_foundation.sql']) expect(files.indexOf(MIGRATION_FILE)).toBeGreaterThan(files.indexOf(before));
    const readme = fs.readFileSync(path.join(ADMIN_DIR, 'README.md'), 'utf8');
    expect(readme).toContain(`**\`${MIGRATION_FILE}\`**`);
    expect(readme).toContain(`## Classification -- \`${MIGRATION_FILE}\``);
  });
});

/** Every column, constraint, index, trigger, policy, function and grant in public, as sorted lines. */
const SHAPE = `
  SELECT line FROM (
    SELECT format('column|%s|%s|%s|%s|%s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid)) AS line
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL SELECT format('constraint|%s|%s|%s', conrelid::regclass, conname, pg_get_constraintdef(oid)) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL SELECT 'index|' || indexdef FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL SELECT 'trigger|' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal
    UNION ALL SELECT format('policy|%s|%s|%s|%s', polrelid::regclass, polname, pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)) FROM pg_policy
    UNION ALL SELECT format('function|%s|%s|%s', oid::regprocedure, md5(prosrc), proacl::text) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
    UNION ALL SELECT format('column grant|%s|%s|%s', a.attrelid::regclass, a.attname, a.attacl::text) FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT a.attisdropped AND a.attacl IS NOT NULL
    UNION ALL SELECT format('grant|%s|%s|%s', c.relname, a.grantee::regrole, a.privilege_type) FROM pg_class c, aclexplode(c.relacl) a WHERE c.relnamespace = 'public'::regnamespace AND a.grantee <> 0
  ) s ORDER BY line`;

describe('202612251200_create_remediation_approvals: applied, refused, rolled back', () => {
  it('end state, exact grants, refusals, and a rollback that restores what was there', async () => {
    const client = new Client(dbConfig());
    await client.connect();
    const q = (text: string, values?: unknown[]) => client.query(text, values);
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
    const updatable = async (t: string): Promise<{ table: boolean; columns: string[] }> => (await q(`
      SELECT has_table_privilege('devcontrol', $1::regclass, 'UPDATE') AS "table",
             ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
                    AND has_column_privilege('devcontrol', a.attrelid, a.attnum, 'UPDATE') ORDER BY 1) AS columns`, [`public.${t}`])).rows[0];
    const shape = async () => (await q(SHAPE)).rows.map((r) => r.line as string);
    try {
      await q('BEGIN');
      await q(EXECUTION_ROLLBACK_SQL);
      const applied = await shape();
      await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [MIGRATION_FILE]);
      await q(ROLLBACK_SQL);
      const before = await shape();
      expect(before.filter((l) => /remediation_(approval|pause|access|event|snapshot|verification|purge)|remediation_external/.test(l))).toEqual([]);
      expect((await q('SELECT count(*)::int AS n FROM schema_migrations WHERE migration_name = $1', [MIGRATION_FILE])).rows[0].n).toBe(0);
      expect(await refused(ROLLBACK_SQL)).toMatch(/remediation_events does not exist/);
      for (const t of Object.keys(EXTENDED)) expect({ t, table: (await updatable(t)).table }).toEqual({ t, table: true });

      // Refuses while either extended table holds a row.
      const org = (await q(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id`, [`rem-mig-${Date.now()}`])).rows[0].id;
      await q('SAVEPOINT filled');
      await q(`INSERT INTO remediation_executions (organization_id, workflow_id, aws_connection_id) VALUES ($1, gen_random_uuid(), gen_random_uuid())`, [org]);
      expect(await refused(MIGRATION_SQL)).toMatch(/holds rows -- refusing to proceed/);
      await q('ROLLBACK TO SAVEPOINT filled');
      await q('SAVEPOINT role');
      // Under a throwaway name: the real role is shared by every database on the server, and is never altered here.
      const otherRole = `rem_mig_role_${process.pid}_${Date.now()}`;
      await q(`CREATE ROLE ${otherRole} LOGIN`);
      expect(await refused(MIGRATION_SQL.split('devcontrol_remediation_purge').join(otherRole))).toMatch(/exists with other attributes -- refusing/);
      await q('ROLLBACK TO SAVEPOINT role');

      await q(MIGRATION_SQL);
      expect(await shape()).toEqual(applied);
      for (const [t, columns] of Object.entries(EXTENDED)) expect({ t, ...(await updatable(t)) }).toEqual({ t, table: false, columns });
      for (const [t, want] of Object.entries(TABLES)) {
        const state = (await q(`
          SELECT pg_get_userbyid(c.relowner) = current_user AS owned_by_runner, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
                 (SELECT array_agg(p.polname::text) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
                 ARRAY(SELECT x FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) x WHERE has_table_privilege('devcontrol', c.oid, x) ORDER BY x) AS privileges,
                 ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('devcontrol', c.oid, a.attnum, 'UPDATE') ORDER BY 1) AS updatable,
                 (SELECT count(*)::int FROM aclexplode(c.relacl) a WHERE a.grantee = 0) AS public_grants,
                 starts_with(obj_description(c.oid, 'pg_class'), $1) AS marked,
                 EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'demo_workspace_refuse_row') AS demo_trigger
            FROM pg_class c WHERE c.oid = ('public.' || $2)::regclass`, [MARKER, t])).rows[0];
        const { updatable, ...rest } = state;
        expect({ t, ...rest }).toEqual({ t, owned_by_runner: true, rls: true, force: true, policies: [`${t}_tenant`], privileges: want.privileges, public_grants: 0, marked: true, demo_trigger: true });
        if (want.updatable) expect({ t, updatable }).toEqual({ t, updatable: want.updatable });
      }

      // The demo organization can hold no row.
      const demo = (await q(`INSERT INTO organizations (name, slug, display_name, is_demo) VALUES ($1, $1, $1, true) RETURNING id::text AS id`, [`rem-mig-demo-${Date.now()}`])).rows[0].id;
      expect(await refused(`INSERT INTO remediation_pause_states (organization_id) VALUES ('${demo}')`)).toMatch(/demo/);

      expect(await refused(MIGRATION_SQL)).toMatch(/remediation_pause_states already exists/);
      await q('SAVEPOINT paused');
      await q('INSERT INTO remediation_pause_states (organization_id) VALUES ($1)', [org]);
      expect(await refused(ROLLBACK_SQL)).toMatch(/remediation_pause_states holds rows -- refusing to roll back/);
      await q('ROLLBACK TO SAVEPOINT paused');
      await q('SAVEPOINT unmarked');
      await q(`COMMENT ON TABLE public.remediation_events IS 'someone else''s table'`);
      expect(await refused(ROLLBACK_SQL)).toMatch(/remediation_events was not created by the paired migration/);
      await q('ROLLBACK TO SAVEPOINT unmarked');

      await q(ROLLBACK_SQL);
      expect(await shape()).toEqual(before);
    } finally {
      await q('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  }, 60_000);
});
