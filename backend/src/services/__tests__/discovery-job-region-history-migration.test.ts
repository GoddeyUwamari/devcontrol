/**
 * Admin migration 202612091400_add_discovery_job_region_history (multi-region PR-3):
 * two NULLable columns on resource_discovery_jobs (region_history JSONB, versioned;
 * aws_account_id VARCHAR(12)), two marked CHECK constraints, no backfill, no grant
 * change, and a paired rollback.
 *
 * Static: the shape of both files. Dynamic, in ONE rolled-back transaction: the
 * rollback removes the bootstrapped columns, the migration re-adds them, the end state
 * is read from the catalog, the CHECKs refuse what they must, a re-run is refused,
 * column-level grants that would leave devcontrol unable to write a new column are
 * refused, and the rollback removes exactly its columns, constraints and ledger row and
 * refuses an unmarked or partial state. The production-shaped rehearsal on PostgreSQL 16
 * is in the build report (pr3-observability-build.md).
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const MIGRATION_FILE = '202612091400_add_discovery_job_region_history.sql';
const ROLLBACK_FILE = '202612091400_add_discovery_job_region_history_rollback.sql';
const MIGRATION_SQL = fs.readFileSync(path.join(ADMIN_DIR, MIGRATION_FILE), 'utf8');
const ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, ROLLBACK_FILE), 'utf8');
const MARKER = '[202612091400_add_discovery_job_region_history]';
/** Later, and built on this migration's aws_account_id (its default and policies): they come off first (M8 V1-B, V1-A). */
const ALERTS_ROLLBACK_SQL = `SET LOCAL spend_alerts.delete_recorded_alerts = 'yes';\n${fs.readFileSync(path.join(ADMIN_DIR, '202701071200_create_spend_alerts_rollback.sql'), 'utf8')}`; // uses that function (Alerts PR 1), so it goes first
const ACCOUNT_OWNED_ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, '202701061300_refuse_foreign_aws_accounts_rollback.sql'), 'utf8');
const ACCOUNT_SCOPE = '202701031200_add_aws_account_scope';
const ACCOUNT_SCOPE_ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, `${ACCOUNT_SCOPE}_rollback.sql`), 'utf8');
const CONSTRAINTS = ['resource_discovery_jobs_aws_account_id_digits', 'resource_discovery_jobs_region_history_versioned'];

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const statements = (sql: string) => sql.replace(/--[^\n]*/g, '');

describe('202612091400_add_discovery_job_region_history: static shape', () => {
  const sql = statements(MIGRATION_SQL);
  const rollback = statements(ROLLBACK_SQL);

  it('starts with the 3 s lock timeout', () => {
    expect(sql.trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
    expect(rollback.trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
  });

  it('adds exactly two NULLable columns with no default; touches no other table; no UPDATE, DELETE, GRANT or REVOKE (no backfill, no grant change)', () => {
    expect([...sql.matchAll(/\bADD COLUMN\s+(\w+)\s+([\w()]+)/gi)].map((m) => `${m[1]} ${m[2]}`)).toEqual(['region_history JSONB', 'aws_account_id VARCHAR(12)']);
    for (const m of sql.matchAll(/\bADD COLUMN\s+\w+\s+[\w()]+([^,;]*)[,;]/gi)) expect(m[1]).not.toMatch(/\bDEFAULT\b|\bNOT NULL\b/i);
    expect([...sql.matchAll(/\bALTER TABLE\s+([\w.]+)/gi)].every((m) => m[1] === 'public.resource_discovery_jobs')).toBe(true);
    expect(sql).not.toMatch(/^\s*(UPDATE\s|DELETE\s+FROM|DROP\s|TRUNCATE\s|GRANT\s|REVOKE\s|CREATE\s+(TABLE|POLICY|INDEX))/im);
  });

  it('refuses to run twice or as a non-superuser; verifies itself before commit', () => {
    expect(sql).toMatch(/current_setting\('is_superuser'\) <> 'on'/);
    expect(MIGRATION_SQL).toMatch(/already exists -- refusing to proceed/);
    expect(sql).toMatch(/self-check: a row has a value in a new column \(no backfill is allowed\)/);
    expect(sql).toMatch(/has_column_privilege\('devcontrol', rel, 'aws_account_id', 'INSERT'\)/);
    expect(sql).toMatch(/has_column_privilege\('devcontrol', rel, 'region_history', 'UPDATE'\)/);
  });

  it('the rollback drops only the two marked columns and constraints, never with CASCADE, and deletes its ledger row', () => {
    expect(rollback).not.toMatch(/\bCASCADE\b/);
    expect(rollback).toContain(`marker CONSTANT TEXT := '${MARKER}'`);
    expect([...rollback.matchAll(/\bDROP (COLUMN|CONSTRAINT) (\w+)/g)].map((m) => `${m[1]} ${m[2]}`)).toEqual([
      'CONSTRAINT resource_discovery_jobs_region_history_versioned', 'CONSTRAINT resource_discovery_jobs_aws_account_id_digits',
      'COLUMN region_history', 'COLUMN aws_account_id',
    ]);
    expect(rollback).toMatch(/DELETE FROM schema_migrations\s+WHERE migration_name = '202612091400_add_discovery_job_region_history\.sql';/);
  });

  it('is administrative: invisible to the ordinary path, after the multi-region foundation, listed in the README, rollback never selected', () => {
    expect(getMigrationFiles(path.join(__dirname, '../../../../database/migrations'))).not.toContain(MIGRATION_FILE);
    const adminFiles: string[] = getMigrationFiles(ADMIN_DIR);
    expect(adminFiles).toContain(MIGRATION_FILE);
    expect(adminFiles).not.toContain(ROLLBACK_FILE);
    expect(adminFiles.indexOf(MIGRATION_FILE)).toBeGreaterThan(adminFiles.indexOf('202610191200_create_multi_region_scan_foundation.sql'));
    const readme = fs.readFileSync(path.join(ADMIN_DIR, 'README.md'), 'utf8');
    expect(readme).toContain(`**\`${MIGRATION_FILE}\`**`);
    expect(readme).toContain(`## Classification -- \`${MIGRATION_FILE}\``);
  });
});

describe('202612091400_add_discovery_job_region_history: applied, re-run, rolled back', () => {
  it('end state, CHECKs, no backfill, grant guard, re-run guard, rollback and its refusals', async () => {
    const client = new Client(dbConfig());
    await client.connect();
    const q = (text: string, values?: unknown[]) => client.query(text, values);
    const failure = async (text: string, values?: unknown[]) => {
      await q('SAVEPOINT f');
      try {
        await q(text, values);
        await q('RELEASE SAVEPOINT f');
        return 'allowed';
      } catch (error: any) {
        await q('ROLLBACK TO SAVEPOINT f');
        return String(error.code ?? error.message);
      }
    };
    const columns = async () =>
      (await q(`SELECT attname, format_type(atttypid, atttypmod) AS type, attnotnull, atthasdef, starts_with(coalesce(col_description(attrelid, attnum), ''), $1) AS marked
                  FROM pg_attribute WHERE attrelid = 'public.resource_discovery_jobs'::regclass AND attname IN ('region_history', 'aws_account_id') AND NOT attisdropped
                 ORDER BY attname`, [MARKER])).rows;
    try {
      await q('BEGIN');
      await q("SET LOCAL lock_timeout = '10s'");
      // The CI bootstrap applied it: take it off first, then apply it here.
      await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [MIGRATION_FILE]);
      await q(ALERTS_ROLLBACK_SQL);
      await q(ACCOUNT_OWNED_ROLLBACK_SQL);
      await q(ACCOUNT_SCOPE_ROLLBACK_SQL);
      await q("SET LOCAL lock_timeout = '10s'");
      await q(ROLLBACK_SQL);
      expect(await columns()).toEqual([]);

      const org = (await q(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id`, [`rh-mig-${Date.now()}`])).rows[0].id;
      // A job from before the migration: it must stay NULL (no backfill).
      const old = (await q(`INSERT INTO resource_discovery_jobs (organization_id, status) VALUES ($1, 'completed') RETURNING id::text AS id`, [org])).rows[0].id;
      const aclBefore = (await q(`SELECT coalesce(relacl::text, '-') AS acl, relrowsecurity, relforcerowsecurity, (SELECT count(*)::int FROM pg_policy WHERE polrelid = c.oid) AS policies
                                     FROM pg_class c WHERE c.oid = 'public.resource_discovery_jobs'::regclass`)).rows[0];

      await q(MIGRATION_SQL);
      expect(await columns()).toEqual([
        { attname: 'aws_account_id', type: 'character varying(12)', attnotnull: false, atthasdef: false, marked: true },
        { attname: 'region_history', type: 'jsonb', attnotnull: false, atthasdef: false, marked: true },
      ]);
      expect((await q(`SELECT conname, convalidated, starts_with(obj_description(oid, 'pg_constraint'), $1) AS marked FROM pg_constraint
                        WHERE conrelid = 'public.resource_discovery_jobs'::regclass AND conname = ANY($2) AND contype = 'c' ORDER BY conname`, [MARKER, CONSTRAINTS])).rows)
        .toEqual(CONSTRAINTS.map((conname) => ({ conname, convalidated: true, marked: true })));
      expect((await q(`SELECT region_history, aws_account_id FROM resource_discovery_jobs WHERE id = $1`, [old])).rows[0]).toEqual({ region_history: null, aws_account_id: null });
      // Grants, row level security and policies unchanged.
      expect((await q(`SELECT coalesce(relacl::text, '-') AS acl, relrowsecurity, relforcerowsecurity, (SELECT count(*)::int FROM pg_policy WHERE polrelid = c.oid) AS policies
                         FROM pg_class c WHERE c.oid = 'public.resource_discovery_jobs'::regclass`)).rows[0]).toEqual(aclBefore);

      const set = (column: string, value: string) => failure(`UPDATE resource_discovery_jobs SET ${column} = $2 WHERE id = $1`, [old, value]);
      expect(await set('region_history', '{"v":1,"regions":[]}')).toBe('allowed');
      for (const bad of ['{}', '{"v":null}', '{"v":0}', '{"v":"1"}', '{"v":1.5}', '[1]', '"v"']) expect([bad, await set('region_history', bad)]).toEqual([bad, '23514']);
      expect(await set('aws_account_id', '123456789012')).toBe('allowed');
      for (const bad of ['12345678901', '12345678901a', 'abcdefghijkl']) expect([bad, await set('aws_account_id', bad)]).toEqual([bad, '23514']);
      expect(await set('aws_account_id', '1234567890123')).toBe('22001');

      await q('SAVEPOINT rerun');
      await expect(q(MIGRATION_SQL)).rejects.toThrow(/resource_discovery_jobs\.region_history already exists/);
      await q('ROLLBACK TO SAVEPOINT rerun');

      // A backfilled value is refused by the self-check (simulated: a value present before the self-check runs).
      await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [MIGRATION_FILE]);
      await q(ROLLBACK_SQL);
      await q('SAVEPOINT backfill');
      const withBackfill = MIGRATION_SQL.replace('-- Self-check:', `UPDATE public.resource_discovery_jobs SET aws_account_id = '123456789012' WHERE id = '${old}';\n-- Self-check:`);
      await expect(q(withBackfill)).rejects.toThrow(/no backfill is allowed/);
      await q('ROLLBACK TO SAVEPOINT backfill');

      // Column-level grants that would leave devcontrol unable to write a new column: refused, nothing added.
      await q('SAVEPOINT grants');
      await q(`GRANT INSERT (organization_id, status) ON public.resource_discovery_jobs TO devcontrol`);
      await expect(q(MIGRATION_SQL)).rejects.toThrow(/devcontrol can INSERT into resource_discovery_jobs but not aws_account_id/);
      await q('ROLLBACK TO SAVEPOINT grants');
      await q('SAVEPOINT grants2');
      await q(`GRANT UPDATE (status) ON public.resource_discovery_jobs TO devcontrol`);
      await expect(q(MIGRATION_SQL)).rejects.toThrow(/devcontrol can UPDATE resource_discovery_jobs but not region_history/);
      await q('ROLLBACK TO SAVEPOINT grants2');
      // Table-level grants (production's shape): accepted.
      await q('SAVEPOINT grants3');
      await q(`GRANT SELECT, INSERT, UPDATE ON public.resource_discovery_jobs TO devcontrol`);
      await q(MIGRATION_SQL);
      expect((await q(`SELECT has_column_privilege('devcontrol', 'public.resource_discovery_jobs', 'aws_account_id', 'INSERT') AS i,
                              has_column_privilege('devcontrol', 'public.resource_discovery_jobs', 'region_history', 'UPDATE') AS u`)).rows[0]).toEqual({ i: true, u: true });
      await q('ROLLBACK TO SAVEPOINT grants3');

      // Rollback removes the two columns, the two constraints and the ledger row; nothing else.
      await q(MIGRATION_SQL);
      await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [MIGRATION_FILE]);
      await q(ROLLBACK_SQL);
      expect(await columns()).toEqual([]);
      expect((await q(`SELECT count(*)::int AS n FROM pg_constraint WHERE conname = ANY($1)`, [CONSTRAINTS])).rows[0].n).toBe(0);
      expect((await q(`SELECT count(*)::int AS n FROM schema_migrations WHERE migration_name = $1`, [MIGRATION_FILE])).rows[0].n).toBe(0);
      expect((await q(`SELECT status FROM resource_discovery_jobs WHERE id = $1`, [old])).rows[0].status).toBe('completed');

      // Partial state or an unmarked column of one of these names: refused, nothing dropped.
      await q('SAVEPOINT partial');
      await expect(q(ROLLBACK_SQL)).rejects.toThrow(/region_history is missing or was not added by the paired migration/);
      await q('ROLLBACK TO SAVEPOINT partial');
      await q(MIGRATION_SQL);
      await q(`COMMENT ON COLUMN public.resource_discovery_jobs.aws_account_id IS 'someone else''s column'`);
      await q('SAVEPOINT unmarked');
      await expect(q(ROLLBACK_SQL)).rejects.toThrow(/aws_account_id is missing or was not added by the paired migration/);
      await q('ROLLBACK TO SAVEPOINT unmarked');
      expect((await columns()).map((c: { attname: string }) => c.attname)).toEqual(['aws_account_id', 'region_history']);
    } finally {
      await q('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });
});
