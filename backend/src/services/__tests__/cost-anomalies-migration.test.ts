/**
 * Admin migration 202612011200_create_cost_anomalies (Anomalies PR-1): four
 * tenant tables, postgres-owned, row level security enabled and forced, one
 * tenant policy each, exact privileges for devcontrol (never DELETE), the
 * demo-workspace refusal trigger, markers, and a paired rollback.
 *
 * Static: the shape of both files. Dynamic, in ONE rolled-back transaction:
 * the rollback removes the bootstrapped tables, the migration re-creates
 * them, the end state is read from the catalog, the demo organization is
 * refused, a re-run is refused, the rollback removes exactly its marked
 * tables and its ledger row, and refuses an unmarked table or a partial
 * state. Isolation as devcontrol is in cost-anomalies.db.test.ts; the
 * production-shaped rehearsal on PostgreSQL 16 is in the build report.
 */
import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getMigrationFiles } = require('../../../../database/migrate.js');

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const MIGRATION_FILE = '202612011200_create_cost_anomalies.sql';
const ROLLBACK_FILE = '202612011200_create_cost_anomalies_rollback.sql';
const MIGRATION_SQL = fs.readFileSync(path.join(ADMIN_DIR, MIGRATION_FILE), 'utf8');
const ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, ROLLBACK_FILE), 'utf8');
/** Spend alerts refer to the findings (Alerts PR 1), so they are rolled back first, as in production. */
const ALERTS_ROLLBACK_SQL = `SET LOCAL spend_alerts.delete_recorded_alerts = 'yes';\n${fs.readFileSync(path.join(ADMIN_DIR, '202701071200_create_spend_alerts_rollback.sql'), 'utf8')}`;
const MARKER = '[202612011200_create_cost_anomalies]';
const TABLES = ['cost_anomaly_runs', 'cost_anomaly_days', 'cost_anomaly_status_history', 'cost_anomaly_credit_evidence'];
const PRIVILEGES: Record<string, string[]> = {
  cost_anomaly_runs: ['INSERT', 'SELECT'],
  cost_anomaly_days: ['INSERT', 'SELECT', 'UPDATE'],
  cost_anomaly_status_history: ['INSERT', 'SELECT'],
  cost_anomaly_credit_evidence: ['INSERT', 'SELECT', 'UPDATE'],
};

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

describe('202612011200_create_cost_anomalies: static shape', () => {
  const sql = statements(MIGRATION_SQL);
  const rollback = statements(ROLLBACK_SQL);

  it('starts with the 3 s lock timeout', () => {
    expect(sql.trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
    expect(rollback.trim().startsWith("SET LOCAL lock_timeout = '3s';")).toBe(true);
  });

  it('creates exactly the four tables; alters, updates, deletes or drops nothing that exists', () => {
    expect([...sql.matchAll(/\bCREATE TABLE\s+([\w.]+)/gi)].map((m) => m[1])).toEqual(TABLES.map((t) => `public.${t}`));
    expect(sql).not.toMatch(/^\s*(ALTER TABLE public\.(?!cost_anomaly_)|UPDATE\s|DELETE\s+FROM|DROP\s|TRUNCATE\s)/im);
    for (const t of ['organizations', 'users']) expect(sql).not.toMatch(new RegExp(`ALTER TABLE public\\.${t}\\b`));
  });

  it.each(TABLES)('%s: row level security enabled and forced, one tenant policy keyed on organization_id', (t) => {
    expect(sql).toContain(`ALTER TABLE public.${t} ENABLE ROW LEVEL SECURITY;`);
    expect(sql).toContain(`ALTER TABLE public.${t} FORCE ROW LEVEL SECURITY;`);
    const policies = [...sql.matchAll(new RegExp(`CREATE POLICY (\\w+) ON public\\.${t} FOR ALL\\s+USING \\(([^;]+)\\)\\s+WITH CHECK \\(([^;]+)\\);`, 'g'))];
    expect(policies.map((p) => p[1])).toEqual([`${t}_tenant`]);
    for (const expr of [policies[0][2], policies[0][3]]) {
      expect(expr).toBe("organization_id = NULLIF(current_setting('app.current_organization_id', true), '')::uuid");
    }
  });

  it('revokes everything, then grants devcontrol exactly what the application uses: never DELETE', () => {
    for (const t of TABLES) expect(sql).toContain(`REVOKE ALL ON TABLE public.${t} FROM PUBLIC, devcontrol;`);
    expect([...sql.matchAll(/GRANT ([A-Z, ]+) ON TABLE ([\w.]+) TO (\w+);/g)].map((m) => [m[2], m[1], m[3]])).toEqual([
      ['public.cost_anomaly_runs', 'SELECT, INSERT', 'devcontrol'],
      ['public.cost_anomaly_days', 'SELECT, INSERT, UPDATE', 'devcontrol'],
      ['public.cost_anomaly_status_history', 'SELECT, INSERT', 'devcontrol'],
      ['public.cost_anomaly_credit_evidence', 'SELECT, INSERT, UPDATE', 'devcontrol'],
    ]);
    expect(sql).not.toMatch(/GRANT[^;]*DELETE/);
  });

  it('one record per (organization, AWS account, service, day); history and evidence can only name their own organization\'s rows', () => {
    expect(sql).toMatch(/CONSTRAINT cost_anomaly_days_identity_key UNIQUE \(organization_id, aws_account_id, service, usage_day\)/);
    expect(sql).toMatch(/FOREIGN KEY \(anomaly_day_id, organization_id\)\s+REFERENCES public\.cost_anomaly_days \(id, organization_id\)/);
    expect(sql).toMatch(/FOREIGN KEY \(read_run_id, organization_id\)\s+REFERENCES public\.cost_anomaly_runs \(id, organization_id\)/);
    expect(sql).toMatch(/status\s+VARCHAR\(16\) NOT NULL DEFAULT 'open'\s+CHECK \(status IN \('open', 'acknowledged', 'resolved', 'not_anomaly', 'withdrawn'\)\)/);
  });

  it('stores no credential, ARN, AWS message or e-mail column', () => {
    const columns = [...sql.matchAll(/^\s{2}(\w+)\s+(UUID|TIMESTAMPTZ|VARCHAR|INTEGER|JSONB|DATE|NUMERIC|BOOLEAN)/gm)].map((m) => m[1]);
    expect(columns).toContain('aws_account_id');
    expect(columns.filter((c) => /arn|secret|credential|token|message|email|external/i.test(c))).toEqual([]);
  });

  it('a demo-workspace trigger on every table; markers; refuses to run twice or as a non-superuser; verifies itself', () => {
    for (const t of TABLES) {
      expect(sql).toMatch(new RegExp(`CREATE TRIGGER demo_workspace_refuse_row\\s+BEFORE INSERT OR UPDATE OF organization_id ON public\\.${t}\\s`));
      expect(MIGRATION_SQL).toContain(`COMMENT ON TABLE public.${t} IS\n  '${MARKER}`);
    }
    expect(MIGRATION_SQL).toMatch(/% already exists -- this migration creates it and refuses to proceed/);
    expect(MIGRATION_SQL).toMatch(/current_setting\('is_superuser'\) <> 'on'/);
    expect(MIGRATION_SQL).toMatch(/row level security is not enabled and forced on % -- refusing to commit/);
  });

  it('the rollback drops only the four marked tables, children first, never with CASCADE, and deletes its ledger row', () => {
    expect(rollback).not.toMatch(/\bCASCADE\b/);
    expect(rollback).toContain(`marker CONSTANT TEXT := '${MARKER}'`);
    expect([...rollback.matchAll(/\bDROP (TABLE|INDEX|FUNCTION|POLICY|TRIGGER) ([\w.]+);/g)].map((m) => `${m[1]} ${m[2]}`)).toEqual([
      'TABLE public.cost_anomaly_status_history', 'TABLE public.cost_anomaly_credit_evidence', 'TABLE public.cost_anomaly_days', 'TABLE public.cost_anomaly_runs',
    ]);
    expect(rollback).toMatch(/DELETE FROM schema_migrations\s+WHERE migration_name = '202612011200_create_cost_anomalies\.sql';/);
  });

  it('is administrative: invisible to the ordinary path, after the GitHub App migrations, listed in the README, rollback never selected', () => {
    expect(getMigrationFiles(path.join(__dirname, '../../../../database/migrations'))).not.toContain(MIGRATION_FILE);
    const adminFiles: string[] = getMigrationFiles(ADMIN_DIR);
    expect(adminFiles).toContain(MIGRATION_FILE);
    expect(adminFiles).not.toContain(ROLLBACK_FILE);
    expect(adminFiles.indexOf(MIGRATION_FILE)).toBeGreaterThan(adminFiles.indexOf('202611301200_github_held_delivery_retention.sql'));
    expect(adminFiles.indexOf(MIGRATION_FILE)).toBeGreaterThan(adminFiles.indexOf('202611141200_demo_workspace_foundation.sql'));
    const readme = fs.readFileSync(path.join(ADMIN_DIR, 'README.md'), 'utf8');
    expect(readme).toContain(`**\`${MIGRATION_FILE}\`**`);
    expect(readme).toContain(`## Classification -- \`${MIGRATION_FILE}\``);
  });
});

describe('202612011200_create_cost_anomalies: applied, re-run, rolled back', () => {
  it('end state, demo refusal, re-run guard, rollback and its refusals', async () => {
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
    try {
      await q('BEGIN');
      await q(ALERTS_ROLLBACK_SQL);
      await q("SET LOCAL lock_timeout = '10s'");
      await q(ROLLBACK_SQL);
      expect((await q(`SELECT ${TABLES.map((t) => `to_regclass('public.${t}') AS ${t}`).join(', ')}`)).rows[0])
        .toEqual(Object.fromEntries(TABLES.map((t) => [t, null])));

      await q(MIGRATION_SQL);
      for (const t of TABLES) {
        const state = (await q(`
          SELECT pg_get_userbyid(c.relowner) = current_user AS owned_by_runner, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
                 (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
                 ARRAY(SELECT x FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) x
                        WHERE has_table_privilege('devcontrol', c.oid, x) ORDER BY x) AS devcontrol,
                 (SELECT count(*)::int FROM aclexplode(c.relacl) a WHERE a.grantee = 0) AS public_grants,
                 starts_with(obj_description(c.oid, 'pg_class'), $1) AS marked,
                 EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid = c.oid AND g.tgname = 'demo_workspace_refuse_row') AS demo_trigger
            FROM pg_class c WHERE c.oid = ('public.' || $2)::regclass`, [MARKER, t])).rows[0];
        expect({ t, ...state }).toEqual({ t, owned_by_runner: true, rls: true, force: true, policies: 1, devcontrol: PRIVILEGES[t], public_grants: 0, marked: true, demo_trigger: true });
      }

      // The demo organization can hold no row.
      const demo = (await q(`INSERT INTO organizations (name, slug, display_name, is_demo) VALUES ($1, $1, $1, true) RETURNING id::text AS id`, [`ca-mig-demo-${Date.now()}`])).rows[0].id;
      const demoRun = await failure(
        `INSERT INTO cost_anomaly_runs (organization_id, aws_account_id, kind, run_trigger, utc_day, started_at, finished_at, outcome, rule_version)
         VALUES ($1, '123456789012', 'detection', 'daily', '2026-12-01', now(), now(), 'ok', 'v')`, [demo]);
      expect(demoRun).not.toBe('allowed');

      // CHECKs: an identity day count other than 14, a withdrawn row without its fields, a status outside the enum.
      const org = (await q(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id::text AS id`, [`ca-mig-${Date.now()}`])).rows[0].id;
      const insertDay = (extra: string, values: string) => failure(
        `INSERT INTO cost_anomaly_days (organization_id, aws_account_id, service, usage_day, severity, spend, baseline_median, above_amount, baseline_dates, rule_version, thresholds, checks, evidence${extra})
         VALUES ($1, '123456789012', 'S', '2026-11-27', 'low', 1, 1, 1, ARRAY(SELECT generate_series('2026-11-13'::date, $2::date, '1 day')::date), 'v', '{}', '{}', '{}'${values})`,
        [org, '2026-11-26']);
      expect(await insertDay('', '')).toBe('allowed');
      expect(await failure(`UPDATE cost_anomaly_days SET status = 'withdrawn' WHERE organization_id = $1`, [org])).toBe('23514');
      expect(await failure(`UPDATE cost_anomaly_days SET status = 'deleted' WHERE organization_id = $1`, [org])).toBe('23514');
      expect(await failure(`UPDATE cost_anomaly_days SET aws_account_id = '12345' WHERE organization_id = $1`, [org])).toBe('23514');
      expect(await failure(`UPDATE cost_anomaly_days SET baseline_dates = baseline_dates[1:13] WHERE organization_id = $1`, [org])).toBe('23514');

      await q('SAVEPOINT rerun');
      await expect(q(MIGRATION_SQL)).rejects.toThrow(/cost_anomaly_runs already exists/);
      await q('ROLLBACK TO SAVEPOINT rerun');

      await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'test') ON CONFLICT (migration_name) DO NOTHING`, [MIGRATION_FILE]);
      await q(ROLLBACK_SQL);
      expect((await q(`SELECT ${TABLES.map((t) => `to_regclass('public.${t}') AS ${t}`).join(', ')},
                         (SELECT count(*)::int FROM schema_migrations WHERE migration_name = $1) AS ledger`, [MIGRATION_FILE])).rows[0])
        .toEqual({ ...Object.fromEntries(TABLES.map((t) => [t, null])), ledger: 0 });

      // Partial state or an unmarked table of one of these names: refused, nothing dropped.
      await q('SAVEPOINT partial');
      await expect(q(ROLLBACK_SQL)).rejects.toThrow(/cost_anomaly_runs does not exist/);
      await q('ROLLBACK TO SAVEPOINT partial');
      await q(MIGRATION_SQL);
      await q(`COMMENT ON TABLE public.cost_anomaly_days IS 'someone else''s table'`);
      await q('SAVEPOINT unmarked');
      await expect(q(ROLLBACK_SQL)).rejects.toThrow(/cost_anomaly_days was not created by the paired migration/);
      await q('ROLLBACK TO SAVEPOINT unmarked');
      expect((await q(`SELECT to_regclass('public.cost_anomaly_runs') IS NOT NULL AS still`)).rows[0].still).toBe(true);
    } finally {
      await q('ROLLBACK').catch(() => undefined);
      await client.end();
    }
  });
});
