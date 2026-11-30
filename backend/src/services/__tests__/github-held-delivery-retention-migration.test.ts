/**
 * Admin migration 202611301200_github_held_delivery_retention (R2).
 *
 * Static: the exact function bodies, grants and comments, and that nothing
 * else changes. Dynamic, in rolled-back transactions: rollback then re-apply;
 * the rollback restores the functions, grants and comments exactly (the
 * catalog before D8a's purge was replaced); every refusal of both files; the
 * order against the D8a rollback. The purge's behaviour is in
 * services/github-app/__tests__/github-held-purge.db.test.ts.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Client, QueryResult } from 'pg';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

// DDL and catalog reads on a shared machine: well inside this, but not always inside 5 s.
jest.setTimeout(30_000);

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const read = (file: string) => fs.readFileSync(path.join(ADMIN_DIR, file), 'utf8');
const MIGRATION_FILE = '202611301200_github_held_delivery_retention.sql';
const ROLLBACK_FILE = '202611301200_github_held_delivery_retention_rollback.sql';
// Other suites hold row locks briefly; the 3 s production timeout is asserted statically.
const relaxed = (sql: string) => sql.replace("SET LOCAL lock_timeout = '3s';", "SET LOCAL lock_timeout = '60s';");
const MIGRATION_SQL = read(MIGRATION_FILE);
const ROLLBACK_SQL = read(ROLLBACK_FILE);
const D8A_SQL = read('202611201200_create_github_app_ingestion.sql');
const D8A_ROLLBACK_SQL = read('202611201200_create_github_app_ingestion_rollback.sql');
const MARKER = '[202611301200_github_held_delivery_retention] ';
const OLD_FN = 'github_purge_held_deliveries()';
const PURGE_FN = 'github_purge_held_deliveries(timestamptz,integer)';
const COUNT_FN = 'github_count_purgeable_held_deliveries(timestamptz)';

const statements = (sql: string) => sql.replace(/--[^\n]*/g, '');
const squash = (sql: string) => statements(sql).replace(/\s+/g, ' ').trim();
/** The $$ body of `CREATE FUNCTION public.<name>(` in a file. */
function body(sql: string, name: string): string {
  const from = sql.indexOf('$$', sql.indexOf(`CREATE FUNCTION public.${name}(`)) + 2;
  return sql.slice(from, sql.indexOf('$$', from));
}

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

async function inTransaction(fn: (q: (text: string, values?: unknown[]) => Promise<QueryResult>) => Promise<void>): Promise<void> {
  const client = new Client(dbConfig());
  await client.connect();
  try {
    await client.query('BEGIN');
    await fn((text, values) => client.query(text, values));
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

const REFUSAL = "IF p_cutoff IS NULL OR NOT pg_catalog.isfinite(p_cutoff) OR p_cutoff > pg_catalog.now() - interval '168 hours' THEN "
  + "RAISE EXCEPTION 'held-delivery cutoff must be a time at least 168 hours ago' USING ERRCODE = 'invalid_parameter_value'; END IF;";
const ELIGIBLE = "WHERE received_at < p_cutoff AND NOT (event = 'installation' AND action = 'created')";

describe('202611301200_github_held_delivery_retention: static shape', () => {
  const sql = statements(MIGRATION_SQL);
  const rollback = statements(ROLLBACK_SQL);

  it('both files start with the 3 s lock timeout', () => {
    for (const s of [sql, rollback]) expect(s.trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
  });

  it('the purge: the exact body (refusals first, then one bounded delete by p_cutoff)', () => {
    expect(squash(body(MIGRATION_SQL, 'github_purge_held_deliveries'))).toBe(
      'DECLARE purged INTEGER; BEGIN '
      + REFUSAL
      + " IF p_limit IS NULL OR p_limit < 1 OR p_limit > 5000 THEN RAISE EXCEPTION 'held-delivery purge limit must be 1 to 5000' "
      + "USING ERRCODE = 'invalid_parameter_value'; END IF;"
      + ' DELETE FROM public.github_held_deliveries WHERE delivery_id = ANY (ARRAY( SELECT delivery_id FROM public.github_held_deliveries '
      + `${ELIGIBLE} ORDER BY received_at, delivery_id LIMIT p_limit FOR UPDATE SKIP LOCKED));`
      + ' GET DIAGNOSTICS purged = ROW_COUNT; RETURN purged; END');
    expect(squash(sql)).toContain('CREATE FUNCTION public.github_purge_held_deliveries(p_cutoff TIMESTAMPTZ, p_limit INTEGER) RETURNS INTEGER '
      + 'LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS');
  });

  it('the dry run: the exact body, STABLE, read only, the same refusal and the same eligibility', () => {
    expect(squash(body(MIGRATION_SQL, 'github_count_purgeable_held_deliveries'))).toBe(
      `BEGIN ${REFUSAL} SELECT count(*) INTO candidates FROM public.github_held_deliveries ${ELIGIBLE};`
      + ' SELECT count(*) INTO protected_installer FROM public.github_held_deliveries '
      + "WHERE received_at < p_cutoff AND event = 'installation' AND action = 'created'; END");
    expect(squash(sql)).toContain('CREATE FUNCTION public.github_count_purgeable_held_deliveries( p_cutoff TIMESTAMPTZ, OUT candidates BIGINT, '
      + 'OUT protected_installer BIGINT ) RETURNS RECORD LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET transaction_read_only = on AS');
  });

  it('now() appears once in each body, only in the refusal; no other clock and no day interval', () => {
    for (const name of ['github_purge_held_deliveries', 'github_count_purgeable_held_deliveries']) {
      const text = body(MIGRATION_SQL, name);
      expect(text.match(/\bnow\s*\(/gi)).toHaveLength(1);
      expect(text).not.toMatch(/clock_timestamp|statement_timestamp|transaction_timestamp|timeofday|current_timestamp|localtimestamp|current_date|days'/i);
      expect(text.match(/\binterval\b/gi)).toHaveLength(1);
    }
  });

  it('statements: one DROP FUNCTION, two CREATE FUNCTION, grants and comments; no table, policy, index, trigger or row change', () => {
    const topLevel = squash(sql.replace(/\$\$[\s\S]*?\$\$/g, '$$$$').replace(/'[^']*'/g, "''")).split(';').map((s) => s.trim()).filter(Boolean);
    expect(topLevel.map((s) => s.split(' ').slice(0, 3).join(' '))).toEqual([
      'SET LOCAL lock_timeout', 'DO $$', 'DROP FUNCTION public.github_purge_held_deliveries()',
      'CREATE FUNCTION public.github_purge_held_deliveries(p_cutoff', 'CREATE FUNCTION public.github_count_purgeable_held_deliveries(',
      'REVOKE ALL ON', 'REVOKE ALL ON', 'GRANT EXECUTE ON', 'GRANT EXECUTE ON',
      'COMMENT ON FUNCTION', 'COMMENT ON FUNCTION', 'COMMENT ON TABLE', 'COMMENT ON TABLE', 'DO $$']);
    expect(sql.match(/\bDELETE\s+FROM\b/gi)).toHaveLength(1);
    expect(sql).not.toMatch(/\bCASCADE\b|\bDEFAULT\b/i);
    expect(sql.match(/GRANT [^;]+;/g)).toEqual([
      'GRANT EXECUTE ON FUNCTION public.github_purge_held_deliveries(TIMESTAMPTZ, INTEGER) TO devcontrol;',
      'GRANT EXECUTE ON FUNCTION public.github_count_purgeable_held_deliveries(TIMESTAMPTZ) TO devcontrol;']);
  });

  it('the comments: 192 hours and the real event retention, the D8a marker still in front', () => {
    expect(sql).not.toMatch(/COMMENT ON[^;]*(180-day|7-day retention)/);
    expect(sql).toMatch(/COMMENT ON TABLE public\.github_held_deliveries IS\s+'\[202611201200_create_github_app_ingestion\] [^']*Retention 192 hours \(7-day hold \+ 24-hour grace\), except installation\.created/);
    expect(sql).toMatch(/COMMENT ON TABLE public\.pipeline_events IS\s+'\[202611201200_create_github_app_ingestion\] (?:[^']|'')*events 90 days; unfinished rows 180 days, or 90 days when the workspace''s own stored installation\.deleted event proves the uninstall; installation\.created always kept\. Rows are deleted only while GITHUB_APP_RETENTION_MODE=delete\.';/);
    expect(sql).not.toMatch(/repository removed/);
  });

  it('the rollback restores the D8a purge byte for byte, with the pinned body hash, and never cascades', () => {
    const d8a = body(D8A_SQL, 'github_purge_held_deliveries');
    expect(body(ROLLBACK_SQL, 'github_purge_held_deliveries')).toBe(d8a);
    const md5 = crypto.createHash('md5').update(d8a).digest('hex');
    for (const text of [MIGRATION_SQL, ROLLBACK_SQL]) expect(text).toContain(`'${md5}'`);
    expect(rollback).not.toMatch(/\bCASCADE\b/);
    expect(rollback).toContain(`marker CONSTANT TEXT := '${MARKER}'`);
    for (const table of ['pipeline_events', 'github_held_deliveries']) {
      const comment = (text: string) => squash(text.match(new RegExp(`COMMENT ON TABLE public\\.${table} IS[^;]*;`))![0]);
      expect(comment(ROLLBACK_SQL)).toBe(comment(D8A_SQL));
    }
    expect(rollback).toMatch(/DELETE FROM schema_migrations\s+WHERE migration_name = '202611301200_github_held_delivery_retention\.sql';/);
  });

  it('is administrative, after D8a, listed in the README; the rollback is never selected; the README says 192 hours', () => {
    expect(getMigrationFiles(path.join(__dirname, '../../../../database/migrations'))).not.toContain(MIGRATION_FILE);
    const files: string[] = getMigrationFiles(ADMIN_DIR);
    expect(files).not.toContain(ROLLBACK_FILE);
    expect(files.indexOf(MIGRATION_FILE)).toBeGreaterThan(files.indexOf('202611201200_create_github_app_ingestion.sql'));
    const readme = read('README.md');
    expect(readme).toContain(`**\`${MIGRATION_FILE}\`**`);
    expect(readme).toContain(`## Classification -- \`${MIGRATION_FILE}\``);
    expect(readme.replace(/\s+/g, ' ')).toContain('192 hours = 7-day hold + 24-hour grace');
    expect(readme).not.toMatch(/180-day/);
  });
});

/**
 * Everything the migration can change: the functions (body, owner, grants, flags, comment) and the five tables' shape.
 * Grants: the owner's, devcontrol's and PUBLIC's (other suites grant ALL TABLES to throwaway roles of their own).
 */
const CATALOG = `
  SELECT 'fn|' || p.oid::regprocedure || '|' || p.prosrc || '|' || pg_get_userbyid(p.proowner) || '|' || coalesce((SELECT string_agg(CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END || ':' || x.privilege_type || x.is_grantable, ',' ORDER BY x.grantee, x.privilege_type)
              FROM aclexplode(p.proacl) x WHERE x.grantee IN (0, p.proowner, 'devcontrol'::regrole)), '-') || '|' || p.prosecdef
         || '|' || p.provolatile::text || '|' || coalesce(p.proconfig::text, '-') || '|' || pg_get_function_result(p.oid) || '|' || coalesce(obj_description(p.oid, 'pg_proc'), '-') AS line
    FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ '^(github|pipeline)_'
  UNION ALL
  SELECT 'table|' || c.relname || '|' || pg_get_userbyid(c.relowner) || '|' || coalesce((SELECT string_agg(CASE x.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END || ':' || x.privilege_type || x.is_grantable, ',' ORDER BY x.grantee, x.privilege_type)
              FROM aclexplode(c.relacl) x WHERE x.grantee IN (0, c.relowner, 'devcontrol'::regrole)), '-') || '|' || c.relrowsecurity || c.relforcerowsecurity
         || '|' || coalesce(obj_description(c.oid, 'pg_class'), '-')
         || '|' || (SELECT string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || a.attnotnull, ',' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0)
         || '|' || coalesce((SELECT string_agg(pg_get_constraintdef(k.oid), ',' ORDER BY k.conname) FROM pg_constraint k WHERE k.conrelid = c.oid), '-')
         || '|' || coalesce((SELECT string_agg(polname, ',' ORDER BY polname) FROM pg_policy WHERE polrelid = c.oid), '-')
         || '|' || coalesce((SELECT string_agg(indexdef, ',' ORDER BY indexname) FROM pg_indexes WHERE schemaname = 'public' AND tablename = c.relname), '-')
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname ~ '^(github|pipeline)_'
  ORDER BY 1`;

describe('202611301200_github_held_delivery_retention: applied, rolled back, re-applied', () => {
  it('the rollback changes only the purge and two comments; re-applying gives exactly the applied state; a re-run is refused', async () => {
    await inTransaction(async (q) => {
      const catalog = async () => (await q(CATALOG)).rows.map((r) => r.line as string);
      const applied = await catalog();
      await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [MIGRATION_FILE]);
      await q(relaxed(ROLLBACK_SQL));
      const before = await catalog();
      expect((await q('SELECT count(*)::int AS n FROM schema_migrations WHERE migration_name = $1', [MIGRATION_FILE])).rows[0].n).toBe(0);
      const head = (line: string) => line.split('|').slice(0, 2).join('|');
      expect(applied.filter((l) => !before.includes(l)).map(head)).toEqual([
        'fn|github_count_purgeable_held_deliveries(timestamp with time zone)',
        'fn|github_purge_held_deliveries(timestamp with time zone,integer)',
        'table|github_held_deliveries', 'table|pipeline_events']);
      expect(before.filter((l) => !applied.includes(l)).map(head)).toEqual([
        'fn|github_purge_held_deliveries()', 'table|github_held_deliveries', 'table|pipeline_events']);
      const old = before.find((l) => l.startsWith('fn|github_purge_held_deliveries()'))!;
      expect(old).toContain(`|${body(D8A_SQL, 'github_purge_held_deliveries')}|`);
      expect(old).toContain('[202611201200_create_github_app_ingestion] 7-day retention');

      await q(relaxed(MIGRATION_SQL));
      expect(await catalog()).toEqual(applied);
      await q('SAVEPOINT rerun');
      await expect(q(relaxed(MIGRATION_SQL))).rejects.toThrow(/github_purge_held_deliveries\(\) does not exist -- refusing to proceed/);
      await q('ROLLBACK TO SAVEPOINT rerun');
      expect(await catalog()).toEqual(applied);
    });
  });

  it('end state: postgres-owned definers, EXECUTE for devcontrol only, the old signature gone, no access to the table', async () => {
    await inTransaction(async (q) => {
      const { rows } = await q(`
        SELECT p.oid::regprocedure::text AS f, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.provolatile::text AS v, p.proconfig, p.pronargdefaults AS d,
               ARRAY(SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type FROM aclexplode(p.proacl) a
                      WHERE a.grantee IN (0, 'devcontrol'::regrole)) AS grants
          FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname ~ 'held_deliveries$' AND p.proname ~ 'purge'
         ORDER BY 1`);
      const common = { owner: (await q('SELECT current_user AS u')).rows[0].u, prosecdef: true, d: 0, grants: ['devcontrol:EXECUTE'] };
      expect(rows).toEqual([
        { f: 'github_count_purgeable_held_deliveries(timestamp with time zone)', v: 's', proconfig: ['search_path=pg_catalog, pg_temp', 'transaction_read_only=on'], ...common },
        { f: 'github_purge_held_deliveries(timestamp with time zone,integer)', v: 'v', proconfig: ['search_path=pg_catalog, pg_temp'], ...common }]);
      await q('SET LOCAL ROLE devcontrol');
      for (const [text, code] of [['SELECT github_purge_held_deliveries()', '42883'], ['SELECT 1 FROM github_held_deliveries', '42501'], ['DELETE FROM github_held_deliveries', '42501']]) {
        await q('SAVEPOINT f');
        await expect(q(text)).rejects.toMatchObject({ code });
        await q('ROLLBACK TO SAVEPOINT f');
      }
    });
  });

  it('D8a cannot be rolled back over it: R2 first, then D8a; and both re-apply', async () => {
    await inTransaction(async (q) => {
      const applied = (await q(CATALOG)).rows;
      await q('SAVEPOINT s');
      await expect(q(relaxed(D8A_ROLLBACK_SQL))).rejects.toThrow(/github_purge_held_deliveries\(\) is missing or not created by the paired migration/);
      await q('ROLLBACK TO SAVEPOINT s');
      await q(relaxed(ROLLBACK_SQL));
      const rolledBack = (await q(CATALOG)).rows;
      await q(`UPDATE deployments SET aws_region = 'us-east-1' WHERE aws_region IS NULL`);
      await q(relaxed(D8A_ROLLBACK_SQL));
      expect((await q(CATALOG)).rows).toEqual([]);
      await q(relaxed(D8A_SQL));
      // The R2 rollback's end state is D8a's own, grants and comments included.
      expect((await q(CATALOG)).rows).toEqual(rolledBack);
      await q(relaxed(MIGRATION_SQL));
      expect((await q(CATALOG)).rows).toEqual(applied);
    });
  });

  // Each: undo the migration, change one thing, and the migration refuses.
  it.each<[string, string, RegExp]>([
    ['the old purge has another body', `CREATE OR REPLACE FUNCTION github_purge_held_deliveries() RETURNS INTEGER LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS 'BEGIN RETURN 0; END'`, /is not the reviewed D8a function/],
    ['the old purge has no marker', `COMMENT ON FUNCTION github_purge_held_deliveries() IS 'someone else'`, /is not the reviewed D8a function/],
    ['a new function exists already', `CREATE FUNCTION github_count_purgeable_held_deliveries(timestamptz) RETURNS bigint LANGUAGE sql AS 'SELECT 0::bigint'`, /a function this migration creates already exists/],
    ['a table comment was changed', `COMMENT ON TABLE pipeline_events IS '[202611201200_create_github_app_ingestion] changed'`, /the table comments are not the D8a ones/],
    ['the held table has a policy', `CREATE POLICY p ON github_held_deliveries FOR SELECT USING (true)`, /row level security forced and no policy/],
    ['row level security is not forced', `ALTER TABLE github_held_deliveries NO FORCE ROW LEVEL SECURITY`, /row level security forced and no policy/],
    ['a column has another size', `ALTER TABLE github_held_deliveries ALTER COLUMN action TYPE VARCHAR(31)`, /columns are not as expected/],
    ['devcontrol can read the held table', `GRANT SELECT ON github_held_deliveries TO devcontrol`, /no policy and no devcontrol privilege -- refusing to commit/],
  ])('refuses when %s', async (_label, change, message) => {
    await inTransaction(async (q) => {
      await q(relaxed(ROLLBACK_SQL));
      await q(change);
      await expect(q(relaxed(MIGRATION_SQL))).rejects.toThrow(message);
    });
  });

  it.each<[string, string, RegExp]>([
    ['a new function has no marker', `COMMENT ON FUNCTION ${PURGE_FN} IS 'someone else'`, /is missing or not created by the paired migration/],
    ['a new function is gone', `DROP FUNCTION ${COUNT_FN}`, /is missing or not created by the paired migration/],
    ['the old function is back', `CREATE FUNCTION ${OLD_FN} RETURNS INTEGER LANGUAGE sql AS 'SELECT 0'`, /already exists/],
    ['a table comment was changed', `COMMENT ON TABLE github_held_deliveries IS '[202611201200_create_github_app_ingestion] changed'`, /the table comments are not the paired migration's/],
  ])('the rollback refuses when %s', async (_label, change, message) => {
    await inTransaction(async (q) => {
      await q(change);
      await expect(q(relaxed(ROLLBACK_SQL))).rejects.toThrow(message);
    });
  });

  // The self-check, against a migration edited to be wrong.
  it.each<[string, (sql: string) => string, RegExp]>([
    ['EXECUTE left to PUBLIC', (s) => s.replace('REVOKE ALL ON FUNCTION public.github_purge_held_deliveries(TIMESTAMPTZ, INTEGER) FROM PUBLIC;', ''), /EXECUTE on .* is not exactly devcontrol/],
    ['another search_path', (s) => s.replace('VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp', 'VOLATILE SECURITY DEFINER SET search_path = public'), /is not the expected definer function/],
    ['the dry run VOLATILE', (s) => s.replace('plpgsql STABLE SECURITY', 'plpgsql VOLATILE SECURITY'), /is not the expected definer function/],
    ['the dry run not read only', (s) => s.replace(' SET transaction_read_only = on AS', ' AS'), /is not the expected definer function/],
    ['the dry run set read write', (s) => s.replace('SET transaction_read_only = on', 'SET transaction_read_only = off'), /is not the expected definer function/],
    ['the purge read only', (s) => s.replace('VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp', 'VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET transaction_read_only = on'), /is not the expected definer function/],
    ['a default limit', (s) => s.replace('p_limit INTEGER) RETURNS', 'p_limit INTEGER DEFAULT 5000) RETURNS'), /is not the expected definer function/],
    ['the old signature kept', (s) => s.replace('DROP FUNCTION public.github_purge_held_deliveries();', ''), /not exactly the two new ones/],
    ['installation.created not excluded in the purge', (s) => s.replace(`${ELIGIBLE}\n            ORDER BY`, 'WHERE received_at < p_cutoff\n            ORDER BY'), /does not choose rows by p_cutoff alone/],
    ['installation.created not excluded in the dry run', (s) => s.replace(`${ELIGIBLE};`, 'WHERE received_at < p_cutoff;'), /does not choose rows by p_cutoff alone/],
    ['now() instead of the cutoff in the purge', (s) => s.replace(`${ELIGIBLE}\n            ORDER BY`, ELIGIBLE.replace('p_cutoff', "pg_catalog.now() - interval '192 hours'") + '\n            ORDER BY'), /does not choose rows by p_cutoff alone/],
    ['the refusal after the delete', (s) => {
      const at = s.indexOf('  IF p_cutoff IS NULL', s.indexOf('CREATE FUNCTION public.github_purge_held_deliveries'));
      const end = s.indexOf('END IF;', at) + 'END IF;'.length;
      const block = s.slice(at, end);
      return (s.slice(0, at) + s.slice(end)).replace('  GET DIAGNOSTICS purged', `${block}\n  GET DIAGNOSTICS purged`);
    }, /does not choose rows by p_cutoff alone/],
  ])('refuses to commit with %s', async (_label, mutate, message) => {
    const mutated = mutate(relaxed(MIGRATION_SQL));
    expect(mutated).not.toBe(relaxed(MIGRATION_SQL));
    await inTransaction(async (q) => {
      await q(relaxed(ROLLBACK_SQL));
      await expect(q(mutated)).rejects.toThrow(message);
    });
  });
});

/**
 * L-1 (R2a review, founder ruling): the dry run's SET transaction_read_only =
 * on refuses a write made by a function it calls, which STABLE alone does
 * not. The shipped function calls nothing and is never edited or hooked for a
 * test: its settings are read from the catalog, and stand-ins carrying
 * exactly those settings are called, in a database of this test's own.
 */
describe('the dry run\'s settings refuse a nested write (a scratch database of its own)', () => {
  const SCRATCH = `r2a_ro_${process.pid}_${Date.now()}`;
  let shipped: { volatile: string; config: string[] };
  let client: Client;

  const admin = async <T>(fn: (c: Client) => Promise<T>): Promise<T> => {
    const c = new Client(dbConfig());
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  const codeOf = async (text: string): Promise<string> => client.query(text).then(() => 'allowed', (e: { code?: string }) => e.code ?? 'none');
  const rows = async () => (await client.query('SELECT a FROM public.planted ORDER BY a')).rows.map((r) => r.a);

  beforeAll(async () => {
    shipped = await admin(async (c) => {
      const r = (await c.query(`SELECT provolatile::text AS volatile, proconfig AS config FROM pg_proc WHERE oid = 'public.${COUNT_FN}'::regprocedure`)).rows[0];
      await c.query(`CREATE DATABASE ${SCRATCH} TEMPLATE template0`);
      return r;
    });
    client = new Client({ ...dbConfig(), database: SCRATCH });
    await client.connect();
    await client.query(`
      CREATE TABLE public.planted (a int);
      CREATE FUNCTION public.w_delete() RETURNS int LANGUAGE plpgsql VOLATILE AS 'BEGIN DELETE FROM public.planted; RETURN 1; END';
      CREATE FUNCTION public.w_insert() RETURNS int LANGUAGE plpgsql VOLATILE AS 'BEGIN INSERT INTO public.planted VALUES (9); RETURN 1; END';
      CREATE FUNCTION public.w_update() RETURNS int LANGUAGE plpgsql VOLATILE AS 'BEGIN UPDATE public.planted SET a = 9; RETURN 1; END';
      CREATE FUNCTION public.w_truncate() RETURNS int LANGUAGE plpgsql VOLATILE AS 'BEGIN TRUNCATE public.planted; RETURN 1; END';
      CREATE FUNCTION public.w_lock() RETURNS int LANGUAGE plpgsql VOLATILE AS 'BEGIN PERFORM 1 FROM public.planted FOR UPDATE; RETURN 1; END';
      CREATE FUNCTION public.w_definer() RETURNS int LANGUAGE plpgsql VOLATILE SECURITY DEFINER AS 'BEGIN DELETE FROM public.planted; RETURN 1; END';
      CREATE FUNCTION public.w_two_deep() RETURNS int LANGUAGE plpgsql VOLATILE AS 'BEGIN RETURN public.w_delete(); END';
      CREATE FUNCTION public.w_sets_it_off() RETURNS int LANGUAGE plpgsql VOLATILE SET transaction_read_only = off AS 'BEGIN DELETE FROM public.planted; RETURN 1; END';
      CREATE FUNCTION public.w_turns_it_off() RETURNS int LANGUAGE plpgsql VOLATILE AS 'BEGIN PERFORM pg_catalog.set_config(''transaction_read_only'', ''off'', true); DELETE FROM public.planted; RETURN 1; END'`);
    // A stand-in for the dry run: its volatility, definer and settings, with a body that calls a writer. "plain" leaves out the read-only setting.
    const standIn = (name: string, config: string[], writer: string) => client.query(
      `CREATE FUNCTION public.${name}() RETURNS int LANGUAGE plpgsql ${shipped.volatile === 's' ? 'STABLE' : 'VOLATILE'} SECURITY DEFINER `
      + config.map((c) => `SET ${c.split('=')[0]} = ${c.split('=')[1]}`).join(' ')
      + ` AS 'BEGIN RETURN public.${writer}(); END'`);
    for (const writer of WRITERS) {
      await standIn(`count_${writer}`, shipped.config, writer);
      await standIn(`plain_${writer}`, shipped.config.filter((c) => !c.startsWith('transaction_read_only=')), writer);
    }
  });
  afterAll(async () => {
    await client?.end();
    await admin((c) => c.query(`DROP DATABASE IF EXISTS ${SCRATCH}`));
  });
  beforeEach(async () => {
    await client.query('DELETE FROM public.planted');
    await client.query('INSERT INTO public.planted VALUES (1), (2)');
  });

  const WRITERS = ['w_delete', 'w_insert', 'w_update', 'w_truncate', 'w_lock', 'w_definer', 'w_two_deep', 'w_sets_it_off', 'w_turns_it_off'];

  it('the shipped dry run carries the setting', () => {
    expect(shipped).toEqual({ volatile: 's', config: ['search_path=pg_catalog, pg_temp', 'transaction_read_only=on'] });
  });

  // 25006: refused because the transaction is read only. 25001: so is turning read-only off.
  it.each(WRITERS)('a call to %s inside it is refused and changes nothing', async (writer) => {
    expect(await codeOf(`SELECT public.count_${writer}()`)).toBe(/off$/.test(writer) ? '25001' : '25006');
    expect(await rows()).toEqual([1, 2]);
  });

  it('the refusal names the read-only transaction', async () => {
    await expect(client.query('SELECT public.count_w_delete()')).rejects.toThrow('cannot execute DELETE in a read-only transaction');
  });

  it('not vacuous: the same STABLE definer without the setting lets the nested write through', async () => {
    expect(await codeOf('SELECT public.plain_w_delete()')).toBe('allowed');
    expect(await rows()).toEqual([]);
    for (const writer of WRITERS) expect(await codeOf(`SELECT public.plain_${writer}()`)).toBe('allowed');
  });

  it('it ends with the call: the same transaction writes before and after a refused one', async () => {
    await client.query('BEGIN');
    await client.query('INSERT INTO public.planted VALUES (3)');
    await client.query('SAVEPOINT s');
    expect(await codeOf('SELECT public.count_w_delete()')).toBe('25006');
    await client.query('ROLLBACK TO SAVEPOINT s');
    await client.query('INSERT INTO public.planted VALUES (4)');
    await client.query('COMMIT');
    expect(await rows()).toEqual([1, 2, 3, 4]);
  });
});
