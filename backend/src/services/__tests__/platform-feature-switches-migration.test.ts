/**
 * Live-Postgres coverage for
 * database/migrations-admin/202612091200_create_platform_feature_switches.sql and its
 * paired rollback (multi-region default-on PR-1, founder ruling OD-1).
 *
 * The migration schema-qualifies every object (public.), so it cannot run in an isolated
 * schema: the CI bootstrap (.github/scripts/ci-bootstrap-schema.js) has already applied it,
 * and every test here runs inside ONE transaction that is always rolled back. A rollback,
 * re-run or switch change made here never outlives its test, and the global switch row is
 * never committed. Serial (jest.serial-files.js): DROP TABLE takes an ACCESS EXCLUSIVE lock
 * other files' reads of the switch would wait on.
 *
 * Covers: the bootstrapped shape (owner, grants, no RLS, seed row), the seed function's
 * security (SECURITY DEFINER, search_path pinned with pg_temp last, EXECUTE for devcontrol
 * only, the caller's own workspace only: founder FD-5), its truth table, idempotency (re-run
 * changes nothing, never overwrites a staff change), the refusal to adopt unmarked objects,
 * and the rollback (drops only its own objects, never a workspace's stored row).
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';

const MIGRATIONS = path.join(__dirname, '..', '..', '..', '..', 'database', 'migrations-admin');
const MIGRATION_SQL = fs.readFileSync(path.join(MIGRATIONS, '202612091200_create_platform_feature_switches.sql'), 'utf8');
const ROLLBACK_SQL = fs.readFileSync(path.join(MIGRATIONS, '202612091200_create_platform_feature_switches_rollback.sql'), 'utf8');

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'devcontrol_test',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || undefined,
  };
}

/** Runs `fn` in one transaction that is always rolled back. */
async function inRolledBack(fn: (client: Client) => Promise<void>): Promise<void> {
  const client = new Client(dbConfig());
  await client.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

async function failureOf(client: Client, sql: string, params: unknown[] = []): Promise<{ code?: string; message: string }> {
  await client.query('SAVEPOINT expected_failure');
  try {
    await client.query(sql, params);
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT expected_failure');
    return err as { code?: string; message: string };
  }
  await client.query('ROLLBACK TO SAVEPOINT expected_failure');
  throw new Error(`expected this statement to fail, and it succeeded: ${sql.slice(0, 80)}`);
}

/**
 * As inRolledBack, with the migration file re-applied first (idempotent; the transaction is rolled
 * back), so the seed function under test is the file's, not the one the CI bootstrap installed.
 */
async function withFileFunction(fn: (client: Client) => Promise<void>): Promise<void> {
  await inRolledBack(async (client) => {
    await client.query(MIGRATION_SQL);
    await fn(client);
  });
}

let orgCounter = 0;
async function newOrg(client: Client, ageMinutes = 0): Promise<string> {
  const n = `pr1-switch-${process.pid}-${Date.now()}-${orgCounter++}`;
  const { rows } = await client.query(
    `INSERT INTO organizations (name, slug, display_name, created_at)
     VALUES ($1, $1, $1, now() - make_interval(mins => $2)) RETURNING id`,
    [n, ageMinutes]
  );
  return rows[0].id;
}

async function setSwitch(client: Client, globalEnabled: boolean, newOrgDefault: boolean): Promise<void> {
  await client.query(
    `UPDATE platform_feature_switches SET global_enabled = $1, new_org_default = $2 WHERE flag = 'multi_region_discovery'`,
    [globalEnabled, newOrgDefault]
  );
}

/**
 * As the application role, tagged as `tenant` (app.current_organization_id, the tag every tenant
 * policy reads; by default the organization itself, as PR-2's signup sets it): the function runs
 * as its owner (SECURITY DEFINER). `tenant` null leaves the tag unset ('').
 */
async function seed(client: Client, org: string | null, tenant: string | null = org): Promise<boolean> {
  await client.query('SAVEPOINT as_app');
  await client.query(`SELECT set_config('app.current_organization_id', $1, true)`, [tenant ?? '']);
  await client.query('SET LOCAL ROLE devcontrol');
  const { rows } = await client.query('SELECT public.seed_new_org_feature_flags($1::uuid) AS seeded', [org]);
  await client.query('RESET ROLE');
  await client.query('RELEASE SAVEPOINT as_app');
  return rows[0].seeded;
}

async function flagRowCount(client: Client): Promise<number> {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM organization_feature_flags WHERE flag = 'multi_region_discovery'`);
  return rows[0].n;
}

async function flagRow(client: Client, org: string) {
  const { rows } = await client.query(
    `SELECT enabled, set_by, note FROM organization_feature_flags WHERE organization_id = $1 AND flag = 'multi_region_discovery'`,
    [org]
  );
  return rows[0] ?? null;
}

describe('202612091200_create_platform_feature_switches (live Postgres, rolled back)', () => {
  describe('as the CI bootstrap applied it', () => {
    it('seeds one switch row on, with no new-workspace default', async () => {
      await inRolledBack(async (client) => {
        const { rows } = await client.query(`SELECT flag, global_enabled, new_org_default FROM platform_feature_switches ORDER BY flag`);
        expect(rows).toEqual([{ flag: 'multi_region_discovery', global_enabled: true, new_org_default: false }]);
      });
    });

    it('gives devcontrol SELECT only, PUBLIC nothing, and has no row level security (global, not tenant data)', async () => {
      await inRolledBack(async (client) => {
        const { rows } = await client.query(
          `SELECT array_agg(p ORDER BY p) FILTER (WHERE has_table_privilege('devcontrol', 'public.platform_feature_switches', p)) AS app,
                  (SELECT relrowsecurity OR relforcerowsecurity FROM pg_class WHERE oid = 'public.platform_feature_switches'::regclass) AS rls,
                  EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = 'public.platform_feature_switches'::regclass AND a.grantee = 0) AS public_grant,
                  pg_get_userbyid((SELECT relowner FROM pg_class WHERE oid = 'public.platform_feature_switches'::regclass)) AS owner
             FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p`
        );
        expect(rows[0]).toEqual({ app: ['SELECT'], rls: false, public_grant: false, owner: 'postgres' });
      });
    });

    it('refuses every write by the application role', async () => {
      await inRolledBack(async (client) => {
        await client.query('SET LOCAL ROLE devcontrol');
        for (const sql of [
          `UPDATE platform_feature_switches SET global_enabled = false`,
          `INSERT INTO platform_feature_switches (flag) VALUES ('another_flag')`,
          `DELETE FROM platform_feature_switches`,
        ]) {
          expect((await failureOf(client, sql)).code).toBe('42501');
        }
      });
    });

    it('defines the seed function SECURITY DEFINER, owned by postgres, search_path pg_catalog first and pg_temp last, EXECUTE for devcontrol only', async () => {
      // The file's function (re-applied, rolled back), so a change to the file's SET is caught (review RV09).
      await withFileFunction(async (client) => {
        const { rows } = await client.query(
          `SELECT prosecdef, proconfig, pg_get_userbyid(proowner) AS owner, provolatile,
                  has_function_privilege('devcontrol', oid, 'EXECUTE') AS app_exec,
                  EXISTS (SELECT 1 FROM aclexplode(proacl) a WHERE a.grantee = 0) AS public_exec
             FROM pg_proc WHERE oid = 'public.seed_new_org_feature_flags(uuid)'::regprocedure`
        );
        expect(rows[0]).toEqual({
          prosecdef: true, proconfig: ['search_path=pg_catalog, public, pg_temp'], owner: 'postgres', provolatile: 'v',
          app_exec: true, public_exec: false,
        });
        // pg_temp is named explicitly, and last (founder OD-1): an omitted pg_temp is searched FIRST.
        const searchPath = (rows[0].proconfig[0] as string).replace(/^search_path=/, '').split(',').map((part) => part.trim());
        expect(searchPath).toEqual(['pg_catalog', 'public', 'pg_temp']);
        expect(searchPath[searchPath.length - 1]).toBe('pg_temp');
      });
    });

    it('carries the marker on the table and the function', async () => {
      await inRolledBack(async (client) => {
        const { rows } = await client.query(
          `SELECT obj_description('public.platform_feature_switches'::regclass, 'pg_class') AS t,
                  obj_description('public.seed_new_org_feature_flags(uuid)'::regprocedure, 'pg_proc') AS f`
        );
        expect(rows[0].t.startsWith('[202612091200_create_platform_feature_switches]')).toBe(true);
        expect(rows[0].f.startsWith('[202612091200_create_platform_feature_switches]')).toBe(true);
      });
    });
  });

  describe('seed_new_org_feature_flags truth table (no caller until PR-2)', () => {
    const cases: Array<{ global: boolean; def: boolean; age: number; seeded: boolean }> = [
      { global: true, def: true, age: 0, seeded: true },
      { global: true, def: true, age: 9, seeded: true },
      { global: true, def: true, age: 11, seeded: false },
      { global: true, def: false, age: 0, seeded: false },
      { global: false, def: true, age: 0, seeded: false },
      { global: false, def: false, age: 0, seeded: false },
    ];
    it.each(cases)('global_enabled=$global new_org_default=$def, workspace $age min old -> seeded $seeded', async ({ global, def, age, seeded }) => {
      await withFileFunction(async (client) => {
        await setSwitch(client, global, def);
        const org = await newOrg(client, age);
        expect(await seed(client, org)).toBe(seeded);
        expect(await flagRow(client, org)).toEqual(
          seeded ? { enabled: true, set_by: 'signup_default', note: 'Default for new workspaces' } : null
        );
      });
    });

    it('never changes an existing row (a workspace turned off stays off) and returns false', async () => {
      await withFileFunction(async (client) => {
        await setSwitch(client, true, true);
        const org = await newOrg(client);
        await client.query(
          `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by) VALUES ($1, 'multi_region_discovery', false, 'staff')`,
          [org]
        );
        expect(await seed(client, org)).toBe(false);
        expect(await flagRow(client, org)).toEqual({ enabled: false, set_by: 'staff', note: null });
      });
    });

    it('is false for a NULL or unknown organization, and with the switch row missing', async () => {
      await withFileFunction(async (client) => {
        await setSwitch(client, true, true);
        expect(await seed(client, null)).toBe(false);
        expect(await seed(client, '00000000-0000-4000-8000-000000000000')).toBe(false);
        const org = await newOrg(client);
        await client.query(`DELETE FROM platform_feature_switches WHERE flag = 'multi_region_discovery'`);
        expect(await seed(client, org)).toBe(false);
        expect(await flagRow(client, org)).toBeNull();
      });
    });

    it('resolves nothing through a temporary object the caller planted (pg_temp is searched last)', async () => {
      await withFileFunction(async (client) => {
        await setSwitch(client, true, true);
        const org = await newOrg(client);
        // As a superuser (devcontrol has no TEMPORARY): a pg_temp shadow of the switch table
        // saying "off" must not be read; the function reads public.platform_feature_switches.
        await client.query(`CREATE TEMP TABLE platform_feature_switches (flag text, global_enabled boolean, new_org_default boolean)`);
        await client.query(`INSERT INTO pg_temp.platform_feature_switches VALUES ('multi_region_discovery', false, false)`);
        await client.query(`SELECT set_config('app.current_organization_id', $1, true)`, [org]);
        const { rows } = await client.query('SELECT public.seed_new_org_feature_flags($1::uuid) AS seeded', [org]);
        expect(rows[0].seeded).toBe(true);
      });
    });
  });

  describe('seed_new_org_feature_flags: the caller\'s own workspace only (founder FD-5)', () => {
    it('seeds its own workspace (the tenant tag is that workspace)', async () => {
      await withFileFunction(async (client) => {
        await setSwitch(client, true, true);
        const own = await newOrg(client);
        expect(await seed(client, own, own)).toBe(true);
        expect(await flagRow(client, own)).toEqual({ enabled: true, set_by: 'signup_default', note: 'Default for new workspaces' });
      });
    });

    it("refuses another tenant's workspace, even one created in the last 10 minutes, and writes nothing", async () => {
      await withFileFunction(async (client) => {
        await setSwitch(client, true, true);
        const own = await newOrg(client);
        const other = await newOrg(client, 0);
        const otherOlder = await newOrg(client, 9);
        const before = await flagRowCount(client);
        expect(await seed(client, other, own)).toBe(false);
        expect(await seed(client, otherOlder, own)).toBe(false);
        expect(await flagRow(client, other)).toBeNull();
        expect(await flagRow(client, otherOlder)).toBeNull();
        expect(await flagRow(client, own)).toBeNull();
        expect(await flagRowCount(client)).toBe(before);
      });
    });

    it('refuses with no tenant tag, an empty one or one that is not a workspace id, and writes nothing', async () => {
      await withFileFunction(async (client) => {
        await setSwitch(client, true, true);
        const org = await newOrg(client);
        const before = await flagRowCount(client);
        expect(await seed(client, org, null)).toBe(false);
        expect(await seed(client, org, '')).toBe(false);
        expect(await seed(client, org, 'not-a-workspace-id')).toBe(false);
        expect(await seed(client, org, org.toUpperCase())).toBe(false);
        expect(await flagRow(client, org)).toBeNull();
        expect(await flagRowCount(client)).toBe(before);
      });
    });

    it('the self-check refuses to commit a function without the tenant check', async () => {
      await inRolledBack(async (client) => {
        const unbound = MIGRATION_SQL.replace(
          /  IF p_org::text IS DISTINCT FROM pg_catalog\.current_setting\('app\.current_organization_id', true\) THEN\n    RETURN false;\n  END IF;\n/,
          ''
        );
        expect(unbound).not.toBe(MIGRATION_SQL);
        expect((await failureOf(client, unbound)).message).toMatch(/must refuse any organization but the caller's own \(FD-5\)/);
      });
    });
  });

  describe('re-run, refusal and rollback', () => {
    it('re-runs over its own objects changing nothing, and never overwrites a staff change to the switch', async () => {
      await inRolledBack(async (client) => {
        await setSwitch(client, false, false);
        await client.query(`UPDATE platform_feature_switches SET set_by = 'staff:kill', note = 'killed' WHERE flag = 'multi_region_discovery'`);
        const before = await client.query(`SELECT * FROM platform_feature_switches`);
        await client.query(MIGRATION_SQL);
        await client.query(MIGRATION_SQL);
        const after = await client.query(`SELECT * FROM platform_feature_switches`);
        expect(after.rows).toEqual(before.rows);
        expect(after.rows[0]).toMatchObject({ global_enabled: false, set_by: 'staff:kill' });
      });
    });

    it('rolls back only its own objects, keeps every stored workspace row, and re-applies with the seed row', async () => {
      await inRolledBack(async (client) => {
        const org = await newOrg(client);
        await client.query(
          `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by) VALUES ($1, 'multi_region_discovery', true, 'staff')`,
          [org]
        );
        // The bootstrap's runner recorded it (with its checksum); the rollback removes that row.
        const recorded = await client.query(`SELECT count(*)::int AS n FROM schema_migrations WHERE migration_name = '202612091200_create_platform_feature_switches.sql'`);
        expect(recorded.rows[0].n).toBe(1);
        await client.query(ROLLBACK_SQL);
        const gone = await client.query(
          `SELECT to_regclass('public.platform_feature_switches') AS t, to_regprocedure('public.seed_new_org_feature_flags(uuid)') AS f,
                  (SELECT count(*)::int FROM schema_migrations WHERE migration_name = '202612091200_create_platform_feature_switches.sql') AS recorded`
        );
        expect(gone.rows[0]).toEqual({ t: null, f: null, recorded: 0 });
        expect(await flagRow(client, org)).toEqual({ enabled: true, set_by: 'staff', note: null });

        await client.query(MIGRATION_SQL);
        const { rows } = await client.query(`SELECT flag, global_enabled, new_org_default FROM platform_feature_switches`);
        expect(rows).toEqual([{ flag: 'multi_region_discovery', global_enabled: true, new_org_default: false }]);
      });
    });

    it('refuses to adopt an unmarked table or function of the same name, and the rollback refuses to drop one', async () => {
      await inRolledBack(async (client) => {
        await client.query(ROLLBACK_SQL);
        await client.query(`CREATE TABLE public.platform_feature_switches (flag text PRIMARY KEY)`);
        expect((await failureOf(client, MIGRATION_SQL)).message).toMatch(/platform_feature_switches exists without this migration's marker/);
        await client.query(`DROP TABLE public.platform_feature_switches`);
        await client.query(`CREATE FUNCTION public.seed_new_org_feature_flags(p uuid) RETURNS boolean LANGUAGE sql AS 'SELECT true'`);
        expect((await failureOf(client, MIGRATION_SQL)).message).toMatch(/seed_new_org_feature_flags\(uuid\) exists without this migration's marker/);
        await client.query(`CREATE TABLE public.platform_feature_switches (flag text PRIMARY KEY)`);
        expect((await failureOf(client, ROLLBACK_SQL)).message).toMatch(/not created by the paired migration/);
      });
    });

    it('refuses to run as a non-superuser', async () => {
      await inRolledBack(async (client) => {
        await client.query('SET LOCAL ROLE devcontrol');
        expect((await failureOf(client, MIGRATION_SQL)).message).toMatch(/run as a superuser/);
        expect((await failureOf(client, ROLLBACK_SQL)).message).toMatch(/run as a superuser/);
      });
    });
  });
});
