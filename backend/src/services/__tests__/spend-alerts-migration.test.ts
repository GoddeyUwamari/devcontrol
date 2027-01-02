/**
 * Admin migration 202701071200_create_spend_alerts (Alerts PR 1) and its rollback.
 * Its self-check compares owner, policies, privileges and keys with what it wrote;
 * here each of those is broken in turn to show that the check refuses. Everything is
 * in a transaction that is rolled back. Serial (jest.serial-files.js): it takes table locks.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const NAME = '202701071200_create_spend_alerts';
const read = (file: string) => fs.readFileSync(path.join(ADMIN_DIR, file), 'utf8');
const MIGRATION = read(`${NAME}.sql`);
const ROLLBACK = read(`${NAME}_rollback.sql`);
const CONFIRM = "SET LOCAL spend_alerts.delete_recorded_alerts = 'yes';";
const TABLES = ['spend_alert_recording', 'spend_alerts', 'spend_alert_days', 'spend_alert_events'];
const code = (sql: string) => sql.replace(/--[^\n]*/g, '');
const ACCOUNT = '111122223333';

const connect = async (): Promise<Client> => {
  const client = new Client({
    host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
  });
  await client.connect();
  return client;
};
let client: Client;
const q = (text: string, values?: unknown[]) => client.query(text, values);
const outcome = async (sql: string, values?: unknown[]): Promise<string> => {
  await q('SAVEPOINT s');
  const said = await q(sql, values).then(() => 'applied', (e) => e.message as string);
  await q('ROLLBACK TO SAVEPOINT s');
  return said;
};
const present = async () => (await q('SELECT count(*)::int AS n FROM unnest($1::text[]) t WHERE to_regclass($2 || t) IS NOT NULL', [TABLES, 'public.'])).rows[0].n;
/** Everything about the schema a person could notice, in one text. */
const catalog = async () => (await q(`SELECT string_agg(x, E'\\n' ORDER BY x) AS c FROM (
    SELECT 'table ' || c.oid::regclass || ' ' || c.relrowsecurity || c.relforcerowsecurity || coalesce(c.relacl::text, '') || coalesce(obj_description(c.oid, 'pg_class'), '') FROM pg_class c WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'S', 'i')
    UNION ALL SELECT 'column ' || a.attrelid::regclass || '.' || attname || ' ' || format_type(atttypid, atttypmod) || attnotnull || coalesce(attacl::text, '') FROM pg_attribute a JOIN pg_class c ON c.oid = attrelid WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND attnum > 0 AND NOT attisdropped
    UNION ALL SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace = 'public'::regnamespace
    UNION ALL SELECT 'policy ' || tablename || '.' || policyname || permissive || cmd || coalesce(qual, '') || coalesce(with_check, '') FROM pg_policies WHERE schemaname = 'public'
    UNION ALL SELECT 'trigger ' || tgrelid::regclass || '.' || tgname FROM pg_trigger WHERE NOT tgisinternal) s(x)`)).rows[0].c as string;

beforeEach(async () => { client = await connect(); await q('BEGIN'); });
afterEach(async () => { await q('ROLLBACK').catch(() => undefined); await client.end(); });

describe('the files', () => {
  it.each([['migration', MIGRATION], ['rollback', ROLLBACK]])('%s: both limits come first and are never lifted; never CASCADE on a drop', (_n, sql) => {
    expect(code(sql).trim()).toMatch(/^SET LOCAL lock_timeout = '3s';\s*SET LOCAL statement_timeout = '5s';\s*DO \$\$/);
    expect(code(sql).match(/_timeout/g)).toHaveLength(2);
    expect(code(sql)).not.toMatch(/DROP[^;]*CASCADE/);
  });

  it('the migration creates four tables, locks the three it refers to first, and changes nothing that exists', () => {
    const sql = code(MIGRATION);
    expect([...sql.matchAll(/\bCREATE TABLE public\.(\w+)/g)].map((m) => m[1])).toEqual(TABLES);
    expect(sql.match(/LOCK TABLE [^;]+;/g)).toEqual(['LOCK TABLE public.cost_anomaly_days, public.organizations, public.users IN SHARE ROW EXCLUSIVE MODE;']);
    expect(sql.indexOf('LOCK TABLE')).toBeLessThan(sql.indexOf('CREATE TABLE'));
    expect(sql).not.toMatch(/^\s*(ALTER TABLE|UPDATE|DELETE FROM|DROP|TRUNCATE|INSERT INTO)\s/im);
    const columns = [...sql.matchAll(/^\s{2}(\w+)\s+(?:UUID|TIMESTAMPTZ|VARCHAR|BIGINT|DATE|NUMERIC|TEXT|JSONB)/gm)].map((m) => m[1]);
    expect(columns).toContain('aws_account_id');
    expect(columns.filter((c) => /arn|secret|token|address|recipient|name|external/i.test(c))).toEqual([]);
  });

  it('administrative, the last one, listed in the README; its rollback is never selected', () => {
    const files: string[] = getMigrationFiles(ADMIN_DIR);
    expect(files.indexOf(`${NAME}.sql`)).toBeGreaterThan(files.indexOf('202701061300_refuse_foreign_aws_accounts.sql'));
    expect(files).not.toContain(`${NAME}_rollback.sql`);
    expect(read('README.md')).toContain(`**\`${NAME}.sql\`**`);
    expect(read('README.md')).toContain(`## Classification -- \`${NAME}.sql\``);
  });
});

describe('apply, refuse, roll back', () => {
  it('the rollback takes away exactly what the migration made, its ledger row included, and it applies again', async () => {
    await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [`${NAME}.sql`]);
    const applied = await catalog();
    await q(`${CONFIRM}${ROLLBACK}`);
    const without = await catalog();
    expect([await present(), without.includes('spend_alert')]).toEqual([0, false]);
    expect((await q('SELECT 1 FROM schema_migrations WHERE migration_name = $1', [`${NAME}.sql`])).rowCount).toBe(0);
    await q(MIGRATION);
    expect(await catalog()).toBe(applied);
    await q(`${CONFIRM}${ROLLBACK}`);
    expect(await catalog()).toBe(without);
  });

  it('refuses when run twice, or with something it needs missing or different', async () => {
    expect(await outcome(MIGRATION)).toMatch(/spend_alert_recording already exists/);
    await q(`${CONFIRM}${ROLLBACK}`);
    for (const [change, said] of [
      ['DROP TABLE cost_anomaly_days CASCADE', /cost_anomaly_days does not exist/],
      ['ALTER TABLE cost_anomaly_days DROP CONSTRAINT cost_anomaly_days_identity_key', /cost_anomaly_days_identity_key is not the key/],
      ['DROP FUNCTION aws_account_is_of_workspace(varchar) CASCADE', /aws_account_is_of_workspace\(\) does not exist/],
      ['DROP FUNCTION demo_workspace_refuse_row() CASCADE', /demo_workspace_refuse_row\(\) does not exist/],
      ['ALTER ROLE devcontrol BYPASSRLS', /bypasses row level security/],
      ['CREATE TABLE spend_alert_events (id int)', /spend_alert_events already exists/],
      ['SET LOCAL ROLE devcontrol', /run as a superuser/],
    ] as const) expect([change, await outcome(`${change};\n${MIGRATION}`)]).toEqual([change, expect.stringMatching(said)]);
    expect(await outcome(MIGRATION)).toBe('applied');
  });

  it('its self-check refuses a table that is not as written', async () => {
    await q(`${CONFIRM}${ROLLBACK}`);
    const at = MIGRATION.indexOf('-- Self-check before commit.');
    for (const [change, said] of [
      ['ALTER TABLE spend_alerts NO FORCE ROW LEVEL SECURITY', /not enabled and forced on spend_alerts/],
      ['DROP POLICY spend_alert_days_tenant ON spend_alert_days; CREATE POLICY spend_alert_days_tenant ON spend_alert_days USING (true)', /tenant policy on spend_alert_days/],
      ['DROP POLICY spend_alerts_aws_account_owned ON spend_alerts', /AWS account policy on spend_alerts/],
      ['DROP POLICY spend_alerts_aws_account_owned ON spend_alerts; CREATE POLICY spend_alerts_aws_account_owned ON spend_alerts AS RESTRICTIVE FOR ALL USING (true) WITH CHECK (aws_account_is_of_workspace(aws_account_id))', /AWS account policy on spend_alerts/],
      ['DROP POLICY spend_alert_days_aws_account_owned ON spend_alert_days; CREATE POLICY spend_alert_days_aws_account_owned ON spend_alert_days AS RESTRICTIVE FOR INSERT WITH CHECK (aws_account_is_of_workspace(aws_account_id) OR true)', /AWS account policy on spend_alert_days/],
      ['GRANT UPDATE (aws_account_id) ON spend_alerts TO devcontrol', /on columns of spend_alerts/],
      ['CREATE POLICY more ON spend_alert_events USING (true)', /unexpected number of policies/],
      ['GRANT DELETE ON spend_alerts TO devcontrol', /devcontrol has DELETE,SELECT on the whole of spend_alerts/],
      ['GRANT UPDATE (started_at) ON spend_alert_recording TO devcontrol', /on columns of spend_alert_recording/],
      ['GRANT INSERT (recorded_at) ON spend_alerts TO devcontrol', /on columns of spend_alerts/],
      ['GRANT SELECT ON spend_alert_days TO PUBLIC', /PUBLIC holds a privilege on spend_alert_days/],
      ['DROP TRIGGER demo_workspace_refuse_row ON spend_alerts', /trigger missing on spend_alerts/],
      ['ALTER TABLE spend_alert_days DROP CONSTRAINT spend_alert_days_identity_key', /keys between the alert tables/],
      ['ALTER TABLE spend_alert_days DROP CONSTRAINT spend_alert_days_alert_fk, ADD CONSTRAINT spend_alert_days_alert_fk FOREIGN KEY (alert_id, organization_id) REFERENCES spend_alerts (id, organization_id) ON DELETE CASCADE', /keys between the alert tables/],
      ['GRANT USAGE ON SEQUENCE spend_alert_events_seq_seq TO devcontrol', /event sequence/],
      ["COMMENT ON TABLE spend_alerts IS 'x'", /spend_alerts carries no marker/],
    ] as const) expect([change, await outcome(`${MIGRATION.slice(0, at)}\n${change};\n${MIGRATION.slice(at)}`)]).toEqual([change, expect.stringMatching(said)]);
  });

  it('the rollback refuses while a row exists, unless the loss is confirmed; and a missing or unmarked table', async () => {
    await q(`${CONFIRM}${ROLLBACK}`);
    await q(MIGRATION);
    await q("SET LOCAL spend_alerts.delete_recorded_alerts = ''");
    expect(await outcome(ROLLBACK)).toBe('applied');
    const org = (await q('INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id', [`sa-mig-${Date.now()}`])).rows[0].id;
    await q('INSERT INTO spend_alert_recording (organization_id, aws_account_id) VALUES ($1, $2)', [org, ACCOUNT]);
    expect(await outcome(ROLLBACK)).toMatch(/spend_alert_recording holds rows, and this rollback deletes them/);
    expect(await outcome(`SET LOCAL spend_alerts.delete_recorded_alerts = 'true';${ROLLBACK}`)).toMatch(/holds rows/);
    expect(await outcome(`${CONFIRM}${ROLLBACK}`)).toBe('applied');
    expect(await outcome(`COMMENT ON TABLE spend_alert_days IS 'mine';${CONFIRM}${ROLLBACK}`)).toMatch(/spend_alert_days was not created by the paired migration/);
    expect(await outcome(`DROP TABLE spend_alert_events;${CONFIRM}${ROLLBACK}`)).toMatch(/spend_alert_events does not exist/);
    // The demo workspace can hold none; a deleted workspace or person leaves no dangling row.
    const demo = (await q('INSERT INTO organizations (name, slug, display_name, is_demo) VALUES ($1, $1, $1, true) RETURNING id', [`sa-demo-${Date.now()}`])).rows[0].id;
    for (const t of TABLES.slice(0, 2)) expect(await outcome(`INSERT INTO ${t} (organization_id, aws_account_id${t === 'spend_alerts' ? ', service' : ''}) VALUES ($1, '${ACCOUNT}'${t === 'spend_alerts' ? `, 'S'` : ''})`, [demo])).not.toBe('applied');
    const alert = (await q(`INSERT INTO spend_alerts (organization_id, aws_account_id, service, status, resolved_at) VALUES ($1, $2, 'S', 'resolved', now()) RETURNING id`, [org, ACCOUNT])).rows[0].id;
    const person = (await q(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Pat Placeholder') RETURNING id`, [`sa-mig-${Date.now()}@example.com`])).rows[0].id;
    await q(`INSERT INTO spend_alert_events (organization_id, alert_id, event, actor_type, actor_user_id, from_status, to_status) VALUES ($1, $2, 'resolved', 'user', $3, 'active', 'resolved')`, [org, alert, person]);
    await q('DELETE FROM users WHERE id = $1', [person]);
    expect((await q('SELECT e.actor_type, e.actor_user_id, a.status FROM spend_alert_events e JOIN spend_alerts a ON a.id = e.alert_id WHERE a.id = $1', [alert])).rows).toEqual([{ actor_type: 'user', actor_user_id: null, status: 'resolved' }]);
    await q('DELETE FROM organizations WHERE id = $1', [org]);
    for (const t of TABLES) expect([t, (await q(`SELECT 1 FROM ${t} WHERE organization_id = $1`, [org])).rowCount]).toEqual([t, 0]);
  });
});
