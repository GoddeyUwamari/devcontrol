/**
 * Admin migration 202701061300_refuse_foreign_aws_accounts (M8 V1-B, V1B-1): the six tables that
 * hold an AWS account ID refuse, at database level, an account the row's workspace has no
 * connection to.
 *
 * Every statement about rows runs as devcontrol, with row level security enabled. Everything is in
 * a transaction that is rolled back; the lock cap uses other connections holding the tables, and
 * changes nothing. Serial (jest.serial-files.js): it takes ACCESS EXCLUSIVE locks.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { pool } from '../../config/database';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const NAME = '202701061300_refuse_foreign_aws_accounts';
const read = (file: string) => fs.readFileSync(path.join(ADMIN_DIR, file), 'utf8');
const MIGRATION_SQL = read(`${NAME}.sql`);
const ROLLBACK_SQL = read(`${NAME}_rollback.sql`);
const V1A_SQL = read('202701031200_add_aws_account_scope.sql');
/** Spend alerts use the function this rollback drops (Alerts PR 1), so they are rolled back first, as in production. */
const ALERTS_ROLLBACK_SQL = `SET LOCAL spend_alerts.delete_recorded_alerts = 'yes';\n${read('202701071200_create_spend_alerts_rollback.sql')}`;
const code = (sql: string) => sql.replace(/--[^\n]*/g, '');
const SIX = ['cost_anomaly_credit_evidence', 'cost_anomaly_days', 'cost_anomaly_runs', 'observability_collection_scopes', 'resource_discovery_jobs', 'resource_telemetry_observations'];
/** Placeholders. MINE is connected to the workspace `mine`, OTHERS to `other`, ENDED was `ended`'s. */
const [MINE, OTHERS, ENDED, NOBODYS] = ['111122223333', '123456789012', '444455556666', '000000000000'];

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
  it.each([['migration', MIGRATION_SQL], ['rollback', ROLLBACK_SQL]])('%s: both 5 s limits first and never lifted, one ordered LOCK of the six before any change, never CASCADE', (_n, sql) => {
    const text = code(sql).trim();
    expect(text).toMatch(/^SET LOCAL lock_timeout = '5s';\s*SET LOCAL statement_timeout = '5s';\s*DO \$(rollback)?\$/);
    expect(text.match(/_timeout/g)).toHaveLength(2);
    expect(text.match(/LOCK TABLE/g)).toHaveLength(1);
    const lock = text.slice(text.indexOf('LOCK TABLE'), text.indexOf('IN ACCESS EXCLUSIVE MODE'));
    expect([...lock.matchAll(/public\.(\w+)/g)].map((m) => m[1])).toEqual(SIX);
    expect(text.slice(0, text.indexOf('LOCK TABLE'))).not.toMatch(/ALTER TABLE|CREATE |DROP |UPDATE |DELETE /);
    expect(text).not.toMatch(/\bCASCADE\b/);
  });

  it('administrative; listed in the README; the rollback is never selected', () => {
    const files: string[] = getMigrationFiles(ADMIN_DIR);
    expect(files).toContain(`${NAME}.sql`);
    expect(files).not.toContain(`${NAME}_rollback.sql`);
    expect(read('README.md')).toContain(`## Classification -- \`${NAME}.sql\``);
  });

  it("the rollback puts back V1-A's function to the letter; the migration changes only the chosen branch", () => {
    const scope = (sql: string) => /CREATE OR REPLACE FUNCTION public\.current_aws_account_scope\(\)[\s\S]*?\nEND \$\$;/.exec(sql)![0];
    expect(scope(ROLLBACK_SQL)).toBe(scope(V1A_SQL));
    const added = /    -- V1B-1:[\s\S]*?    END IF;\n(?=    RETURN chosen;)/;
    expect(scope(MIGRATION_SQL)).toMatch(added);
    expect(scope(MIGRATION_SQL).replace(added, '')).toBe(scope(V1A_SQL));
  });
});

it.each([['migration', MIGRATION_SQL], ['rollback', ROLLBACK_SQL]])('%s: gives up within 5 s in total when two tables are blocked in turn', async (_n, sql) => {
  const blockers = await Promise.all([connect(), connect()]);
  const runner = await connect();
  const timers: NodeJS.Timeout[] = [];
  try {
    for (const [i, table] of [SIX[0], SIX[4]].entries()) await blockers[i].query(`BEGIN; LOCK TABLE ${table} IN ACCESS SHARE MODE`);
    // Neither wait reaches 5 s on its own, so lock_timeout alone would never fire.
    blockers.forEach((blocker, i) => timers.push(setTimeout(() => { void blocker.query('ROLLBACK'); }, 3000 * (i + 1))));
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

describe('two workspaces, as devcontrol', () => {
  let client: Client;
  let n = 0;
  const org: Record<'mine' | 'other' | 'ended' | 'never', string> = { mine: '', other: '', ended: '', never: '' };
  const resource: Record<string, string> = {};
  const run: Record<string, string> = {};
  const q = (text: string, values?: unknown[]) => client.query(text, values);
  const outcome = async (text: string, values?: unknown[]): Promise<string> => {
    const name = `s${(n += 1)}`;
    await q(`SAVEPOINT ${name}`);
    const result = await q(text, values).then((r) => `allowed ${r.rowCount}`, (e) => String(e.code));
    await q(`ROLLBACK TO SAVEPOINT ${name}`);
    return result;
  };
  const refusal = async (sql: string): Promise<string> => {
    const name = `s${(n += 1)}`;
    await q(`SAVEPOINT ${name}`);
    const message = await q(sql).then(() => 'applied', (e) => e.message);
    await q(`ROLLBACK TO SAVEPOINT ${name}`);
    return message;
  };
  const as = async (workspace: string, chosen = ''): Promise<void> => {
    await q('SET LOCAL ROLE devcontrol');
    await q(`SELECT set_config('app.current_organization_id', $1, true), set_config('app.current_aws_account_id', $2, true)`, [workspace, chosen]);
  };
  const asOwner = async (): Promise<void> => {
    await q('RESET ROLE');
    await q(`SELECT set_config('app.current_organization_id', '', true), set_config('app.current_aws_account_id', '', true)`);
  };
  /** A valid row of `table` for the workspace, naming `account`. */
  const row = (table: string, workspace: string, account: string | null): [string, unknown[]] => {
    const evidence = `'v', '{}', '{}', '{}'`;
    const sql: Record<string, string> = {
      resource_discovery_jobs: `(organization_id, aws_account_id, status) VALUES ($1, $2, 'completed')`,
      cost_anomaly_runs: `(organization_id, aws_account_id, kind, run_trigger, utc_day, started_at, finished_at, outcome, rule_version) VALUES ($1, $2, 'detection', 'daily', '2026-12-01', now(), now(), 'ok', 'v')`,
      cost_anomaly_days: `(organization_id, aws_account_id, service, usage_day, severity, spend, baseline_median, above_amount, baseline_dates, rule_version, thresholds, checks, evidence)
        VALUES ($1, $2, 'S', '2026-11-27', 'low', 1, 1, 1, ARRAY(SELECT generate_series('2026-11-13'::date, '2026-11-26'::date, '1 day')::date), ${evidence})`,
      cost_anomaly_credit_evidence: `(organization_id, aws_account_id, service, credit_lines_recorded, months_from, months_to, read_run_id, checked_at) VALUES ($1, $2, 'S', false, '2026-01-01', '2026-02-01', '${run[workspace]}', now())`,
      observability_collection_scopes: `(organization_id, aws_account_id, region) VALUES ($1, $2, 'us-east-1')`,
      resource_telemetry_observations: `(organization_id, aws_account_id, region, resource_id, last_datapoint_at) VALUES ($1, $2, 'us-east-1', '${resource[workspace]}', now())`,
    };
    return [`INSERT INTO ${table} ${sql[table]}`, [workspace, account]];
  };
  /** Per table, what inserting a row of `workspace` naming `account` does while `chosen` is the session's account. */
  const inserts = async (workspace: string, account: string | null, chosen = ''): Promise<Record<string, string>> => {
    const result: Record<string, string> = {};
    await as(workspace, chosen);
    for (const table of SIX) result[table] = await outcome(...row(table, workspace, account));
    await asOwner();
    return result;
  };
  const all = (value: string) => Object.fromEntries(SIX.map((t) => [t, value]));
  const catalog = async () => (await q(`
    SELECT string_agg(x, E'\\n' ORDER BY x) AS c FROM (
      SELECT 'policy ' || tablename || '.' || policyname || ' ' || permissive || ' ' || cmd || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '') FROM pg_policies WHERE schemaname = 'public'
      UNION ALL SELECT 'function ' || oid::regprocedure || ' ' || pg_get_functiondef(oid) || coalesce(proacl::text, '') || coalesce(obj_description(oid, 'pg_proc'), '') FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f') s(x)`)).rows[0].c;

  beforeEach(async () => {
    client = await connect();
    await q('BEGIN');
    await q('DELETE FROM aws_accounts WHERE account_id = ANY($1)', [[MINE, OTHERS, ENDED, NOBODYS]]);
    await q('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO devcontrol');
    await q('REVOKE ALL ON aws_account_ref_key FROM devcontrol');
    for (const name of Object.keys(org) as (keyof typeof org)[]) {
      org[name] = (await q('INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id', [`v1b1-${name}-${process.pid}-${Date.now()}`])).rows[0].id;
      // What telemetry and credit evidence refer to. No account: only the six tables are at stake.
      resource[org[name]] = (await q(`INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_type, region) VALUES ($1, 'arn:aws:s3:::x', 'x', 's3', 'us-east-1') RETURNING id::text AS id`, [org[name]])).rows[0].id;
      run[org[name]] = (await q(...withId(row('cost_anomaly_runs', org[name], NOBODYS)))).rows[0].id;
    }
    for (const [workspace, account, status] of [[org.mine, MINE, 'active'], [org.other, OTHERS, 'active'], [org.ended, ENDED, 'disconnected']]) {
      await q(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, $2, $3, $4, '2026-01-01')`, [workspace, `arn:aws:iam::${account}:role/r`, account, status]);
    }
    await q(ALERTS_ROLLBACK_SQL);
    await q(ROLLBACK_SQL); // from the database as V1-A left it
  });
  afterEach(async () => {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  });
  const withId = ([sql, values]: [string, unknown[]]): [string, unknown[]] => [`${sql} RETURNING id::text AS id`, values];

  it("before it, another workspace's account was accepted on all six: when chosen, and with none chosen and no active connection", async () => {
    expect(await inserts(org.mine, OTHERS, OTHERS)).toEqual(all('allowed 1'));
    for (const workspace of [org.never, org.ended]) expect(await inserts(workspace, OTHERS)).toEqual(all('allowed 1'));
  });

  it.each<[string, keyof typeof org, string]>([
    ['that account chosen', 'mine', OTHERS],
    ['its own account chosen', 'mine', MINE],
    ['none chosen, one active connection', 'mine', ''],
    ['none chosen, its only connection ended', 'ended', ''],
    ['that account chosen, its only connection ended', 'ended', OTHERS],
    ['none chosen, never connected', 'never', ''],
    ['that account chosen, never connected', 'never', OTHERS],
  ])("insert of another workspace's account, %s: refused on each of the six", async (_n, workspace, chosen) => {
    await q(MIGRATION_SQL);
    expect(await inserts(org[workspace], OTHERS, chosen)).toEqual(all('42501'));
  });

  it("an account no workspace has is refused like another's, and no workspace tag writes nothing", async () => {
    await q(MIGRATION_SQL);
    expect(await inserts(org.mine, NOBODYS, NOBODYS)).toEqual(all('42501'));
    expect(await inserts(org.never, NOBODYS)).toEqual(all('42501'));
    await as('', MINE);
    for (const table of SIX) expect([table, await outcome(...row(table, org.mine, MINE))]).toEqual([table, '42501']);
  });

  it("the workspace's own account is accepted: chosen, or none chosen; also once its connection has ended", async () => {
    await q(MIGRATION_SQL);
    expect(await inserts(org.mine, MINE, MINE)).toEqual(all('allowed 1'));
    expect(await inserts(org.mine, MINE)).toEqual(all('allowed 1'));
    expect(await inserts(org.ended, ENDED, ENDED)).toEqual(all('allowed 1'));
    expect(await inserts(org.ended, ENDED)).toEqual(all('allowed 1'));
  });

  it('two accounts in one workspace: each is accepted when chosen, and only then', async () => {
    await q('ALTER TABLE aws_accounts DROP CONSTRAINT IF EXISTS aws_accounts_org_id_key');
    await q(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, connected_at) VALUES ($1, 'arn:aws:iam::${NOBODYS}:role/r', $2, 'active', '2026-01-02')`, [org.mine, NOBODYS]);
    await q(MIGRATION_SQL);
    for (const account of [MINE, NOBODYS]) expect(await inserts(org.mine, account, account)).toEqual(all('allowed 1'));
    expect(await inserts(org.mine, NOBODYS, MINE)).toEqual(all('42501'));
    expect(await inserts(org.mine, OTHERS, OTHERS)).toEqual(all('42501'));
    expect(await inserts(org.mine, MINE)).toEqual(all('DC409'));
    // One ends: work already started for it still records its account, and shows its rows.
    await q(`UPDATE aws_accounts SET status = 'disconnected' WHERE account_id = $1`, [NOBODYS]);
    expect(await inserts(org.mine, NOBODYS, NOBODYS)).toEqual(all('allowed 1'));
    expect(await inserts(org.mine, NOBODYS, MINE)).toEqual(all('42501'));
  });

  it("no update moves a row to another workspace's account; the workspace's own rows are still updated", async () => {
    for (const [workspace, account] of [[org.mine, MINE], [org.ended, ENDED]]) for (const table of SIX) await q(...row(table, workspace, account));
    await q(MIGRATION_SQL);
    for (const [workspace, account] of [[org.mine, MINE], [org.ended, ENDED]]) {
      await as(workspace);
      for (const table of SIX) {
        const to = (a: string) => outcome(`UPDATE ${table} SET aws_account_id = $2 WHERE organization_id = $1 AND aws_account_id = $3`, [workspace, a, account]);
        expect([table, await to(OTHERS), await to(account)]).toEqual([table, '42501', 'allowed 1']);
      }
      await asOwner();
    }
  });

  it('unattributed rows, with at most one connection: written, read and updated as before (only scan jobs can have no account)', async () => {
    await q(MIGRATION_SQL);
    const nullable = (await q(`SELECT table_name::text AS t FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'aws_account_id' AND is_nullable = 'YES' AND table_name = ANY($1)`, [SIX])).rows.map((r) => r.t);
    expect(nullable).toEqual(['resource_discovery_jobs']);
    const noAccount = `INSERT INTO resource_discovery_jobs (organization_id, status) VALUES ($1, 'running') RETURNING aws_account_id`;
    for (const workspace of [org.never, org.ended]) {
      await as(workspace);
      expect((await q(noAccount, [workspace])).rows).toEqual([{ aws_account_id: null }]);
      await asOwner();
    }
    await q(`INSERT INTO resource_discovery_jobs (organization_id, status, aws_account_id) VALUES ($1, 'running', NULL)`, [org.mine]);
    for (const workspace of [org.never, org.ended, org.mine]) {
      await as(workspace);
      expect((await q('SELECT count(*)::int AS n FROM resource_discovery_jobs WHERE aws_account_id IS NULL')).rows[0].n).toBe(1);
      expect(await outcome(`UPDATE resource_discovery_jobs SET status = 'completed' WHERE organization_id = $1`, [workspace])).toBe('allowed 1');
      await asOwner();
    }
    // And with one active connection the default still fills the account in.
    await as(org.mine);
    expect((await q(noAccount, [org.mine])).rows).toEqual([{ aws_account_id: MINE }]);
    await asOwner();
  });

  it("choosing another workspace's account shows no row; rows that already name one stay readable and deletable as before", async () => {
    for (const table of SIX) await q(...row(table, org.never, OTHERS));
    await q(MIGRATION_SQL);
    await as(org.never, OTHERS);
    for (const table of SIX) expect([table, (await q(`SELECT count(*)::int AS n FROM ${table} WHERE aws_account_id = $1`, [OTHERS])).rows[0].n]).toEqual([table, 0]);
    await as(org.never);
    for (const table of SIX) expect([table, await outcome(`DELETE FROM ${table} WHERE aws_account_id = $1`, [OTHERS])]).toEqual([table, 'allowed 1']);
  });

  it('a role that may not read aws_accounts gets the same answer', async () => {
    await q(MIGRATION_SQL);
    await q('REVOKE ALL ON aws_accounts FROM devcontrol');
    expect(await inserts(org.mine, MINE, MINE)).toEqual(all('allowed 1'));
    expect(await inserts(org.mine, OTHERS, OTHERS)).toEqual(all('42501'));
    expect(await inserts(org.never, OTHERS)).toEqual(all('42501'));
  });

  it('applies again unchanged; rolls back to exactly what V1-A left; applies after the rollback; no row changes', async () => {
    for (const table of SIX) await q(...row(table, org.mine, MINE));
    const rows = async () => Promise.all(SIX.map(async (t) => (await q(`SELECT to_jsonb(t)::text AS r FROM ${t} t WHERE organization_id = $1 ORDER BY 1`, [org.mine])).rows));
    const [before, stored] = [await catalog(), await rows()];
    await q(MIGRATION_SQL);
    const applied = await catalog();
    expect(applied).not.toBe(before);
    await q(MIGRATION_SQL);
    expect(await catalog()).toBe(applied);
    await q(ROLLBACK_SQL);
    expect(await catalog()).toBe(before);
    await q(ROLLBACK_SQL);
    expect(await catalog()).toBe(before);
    await q(MIGRATION_SQL);
    expect(await catalog()).toBe(applied);
    expect(await rows()).toEqual(stored);
  });

  it("V1-A's file run again after it: still refused on the six, and this file applies over it", async () => {
    await q(MIGRATION_SQL);
    const applied = await catalog();
    const scope = /CREATE OR REPLACE FUNCTION public\.current_aws_account_scope\(\)[\s\S]*?\nEND \$\$;/.exec(V1A_SQL)![0];
    await q(scope);
    for (const [workspace, chosen] of [[org.mine, OTHERS], [org.never, '']]) expect(await inserts(workspace, OTHERS, chosen)).toEqual(all('42501'));
    await q(MIGRATION_SQL);
    expect(await catalog()).toBe(applied);
  });

  it("neither file touches what it did not make: a changed scope function, or an unmarked policy or function of the same name", async () => {
    await q('SAVEPOINT clean');
    await q(`CREATE OR REPLACE FUNCTION public.current_aws_account_scope() RETURNS varchar LANGUAGE sql STABLE AS 'SELECT NULL::varchar'`);
    expect(await refusal(MIGRATION_SQL)).toMatch(/is not the one 202701031200 made/);
    expect(await refusal(ROLLBACK_SQL)).toMatch(/refusing to replace it/);
    await q('ROLLBACK TO SAVEPOINT clean');
    await q('CREATE POLICY cost_anomaly_days_aws_account_owned ON cost_anomaly_days USING (true)');
    expect(await refusal(MIGRATION_SQL)).toMatch(/cost_anomaly_days_aws_account_owned exists and was not added/);
    expect(await refusal(ROLLBACK_SQL)).toMatch(/no marker/);
    await q('ROLLBACK TO SAVEPOINT clean');
    await q(`CREATE FUNCTION public.aws_account_is_of_workspace(account varchar) RETURNS boolean LANGUAGE sql AS 'SELECT true'`);
    expect(await refusal(MIGRATION_SQL)).toMatch(/aws_account_is_of_workspace\(\) exists and was not added/);
    expect(await refusal(ROLLBACK_SQL)).toMatch(/no marker/);
  });
});
