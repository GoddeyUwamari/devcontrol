/**
 * Anomalies PR-1 can ship before admin migration 202612011200 is applied:
 * while COST_ANOMALY_DETECTION_ENABLED is off (the default), no code path
 * reads or writes the cost_anomaly_* tables.
 *
 * Proven here WITH THE TABLES ABSENT: the paired rollback is committed first
 * (and the migration re-applied at the end; this file is serial, so no other
 * suite runs meanwhile). Then, with every SQL statement any pg client sends
 * recorded:
 *   - the real app (server.ts, which registers the trend-fetch listener)
 *     answers the legacy /api/anomalies routes as before, and
 *     /api/cost-anomalies with 402 below Pro and 503 for Pro;
 *   - a real 90-day trend fetch through AWSCostService (Cost Explorer itself
 *     stubbed), for a connection whose account id is a valid 12-digit
 *     (documented placeholder) id, so detection WOULD run: the listener
 *     server.ts registered is invoked, checks the flag, and does nothing;
 *   - the daily job's run, as started by server.ts, does nothing;
 *   - none of it names a cost_anomaly_* table, and nothing failed.
 * Positive control, same test: with the tables re-applied and the flag on,
 * the same fetch through the same registered listener DOES run detection and
 * write to the tables. So the "nothing" above is the flag's doing, not an
 * unusable account or a listener that was never registered.
 * Statically: only the repository names the tables, and only the flag-gated
 * entry points reach it.
 */
import { Client, Pool } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import http from 'http';
import ts from 'typescript';
import { withoutComments } from '../../__tests__/helpers/source-scan';

jest.mock('../../config/load-env', () => ({ loadEnv: jest.fn(), LOCAL_STACK_ENV_FILE: '/nonexistent' }));
jest.mock('../../config/validateEnv', () => ({ validateEnv: jest.fn() }));
jest.mock('../../services/ai-insights.service', () => ({ AIInsightsService: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../../services/nl-query-analytics.service', () => ({
  NLQueryAnalyticsService: jest.fn().mockImplementation(() => ({ initializeTable: jest.fn(async () => undefined) })),
}));

const ADMIN_DIR = path.join(__dirname, '../../../../database/migrations-admin');
const MIGRATION_FILE = '202612011200_create_cost_anomalies.sql';
const MIGRATION_SQL = fs.readFileSync(path.join(ADMIN_DIR, MIGRATION_FILE), 'utf8');
const ROLLBACK_SQL = fs.readFileSync(path.join(ADMIN_DIR, '202612011200_create_cost_anomalies_rollback.sql'), 'utf8');
/**
 * The tables back as the bootstrap left them: the AWS account rule of 202701031200 (M8 V1-A) went
 * with them, so it is applied again (it is idempotent), and 202701061300 after it. aws_accounts is out of its sight meanwhile:
 * its backfill is not for other suites' rows.
 */
const RESTORE_SQL = [
  MIGRATION_SQL,
  'ALTER TABLE IF EXISTS public.aws_accounts RENAME TO aws_accounts_out_of_sight;',
  fs.readFileSync(path.join(ADMIN_DIR, '202701031200_add_aws_account_scope.sql'), 'utf8'),
  'ALTER TABLE IF EXISTS public.aws_accounts_out_of_sight RENAME TO aws_accounts;',
  fs.readFileSync(path.join(ADMIN_DIR, '202701061300_refuse_foreign_aws_accounts.sql'), 'utf8'),
  fs.readFileSync(path.join(ADMIN_DIR, '202701071200_create_spend_alerts.sql'), 'utf8'),
].join('\n');
/** Spend alerts refer to the findings (Alerts PR 1): their tables go first and come back last. */
const ALERTS_FILE = '202701071200_create_spend_alerts.sql';
const ALERTS_ROLLBACK_SQL = `SET LOCAL spend_alerts.delete_recorded_alerts = 'yes';\n${fs.readFileSync(path.join(ADMIN_DIR, '202701071200_create_spend_alerts_rollback.sql'), 'utf8')}`;
const PLACEHOLDER_ACCOUNT = '123456789012'; // documented placeholder (aws-account-id-literals)
const TABLE = /cost_anomaly_(runs|days|status_history|credit_evidence)/;
const SRC = path.join(__dirname, '../..');

/**
 * The one place outside the repository allowed to name the tables in code:
 * the AI-evidence inventory, which must classify every table
 * (ai/evidence/__tests__/completeness.test.ts) and lists these four as NOT
 * evidence. Allowed: that file only, inside that object literal only, and
 * only as its `cost_anomaly_<table>: '<reason>',` keys. Any other mention,
 * in that file or anywhere else, still fails the guard.
 */
const ALLOWED_LISTING = { file: 'services/ai/evidence/data-sources.ts', list: 'EXCLUDED_TABLES' } as const;
const ALLOWED_KEY = /^[ \t]*cost_anomaly_(runs|days|status_history|credit_evidence): '[^'\n]*',[ \t]*$/gm;

/** The allowed object literal's text (from its declaration to its closing `};`), or null when absent. */
function allowedBlockBounds(code: string): { start: number; end: number } | null {
  const start = code.indexOf(`export const ${ALLOWED_LISTING.list}: Readonly<Record<string, string>> = {`);
  if (start < 0) return null;
  const end = code.indexOf('\n};', start);
  return end < 0 ? null : { start, end };
}
function allowedBlockOf(code: string): string | null {
  const b = allowedBlockBounds(code);
  return b ? code.slice(b.start, b.end) : null;
}

/** Whether `code` (comments already removed) names a table anywhere the allowance does not cover. */
function namesTablesOutsideAllowance(rel: string, code: string): boolean {
  if (rel !== ALLOWED_LISTING.file) return TABLE.test(code);
  const b = allowedBlockBounds(code);
  if (b === null) return TABLE.test(code);
  return TABLE.test(code.slice(0, b.start) + code.slice(b.start, b.end).replace(ALLOWED_KEY, '') + code.slice(b.end));
}

/** Whether `source` loads the findings repository when it runs: any import, export or require of it that is not of types only. */
function usesAtRuntime(source: string): boolean {
  const isIt = (node: ts.Node | undefined) => node !== undefined && ts.isStringLiteralLike(node) && /(^|\/)cost-anomalies\.repository(\.[jt]s)?$/.test(node.text);
  const typesOnly = (names: ts.Node | undefined) => names !== undefined && (ts.isNamedImports(names) || ts.isNamedExports(names)) && names.elements.length > 0 && names.elements.every((e) => e.isTypeOnly);
  const uses = (node: ts.Node): boolean => {
    if (ts.isImportDeclaration(node) && isIt(node.moduleSpecifier)) return !(node.importClause?.isTypeOnly || (node.importClause && !node.importClause.name && typesOnly(node.importClause.namedBindings)));
    if (ts.isExportDeclaration(node) && isIt(node.moduleSpecifier)) return !(node.isTypeOnly || typesOnly(node.exportClause));
    if (ts.isExternalModuleReference(node) && isIt(node.expression)) return true;
    if (ts.isCallExpression(node) && node.arguments.some(isIt)) return true; // require(), import()
    return ts.forEachChild(node, (child) => uses(child) || undefined) ?? false;
  };
  return uses(ts.createSourceFile('s.ts', source, ts.ScriptTarget.Latest, true));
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

const admin = new Pool({ ...dbConfig(), max: 2 });
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let hadLedgerRow = false;
const tablesPresent = async () =>
  (await admin.query(`SELECT count(*)::int AS n FROM pg_class WHERE relname ~ '^cost_anomaly_' AND relkind = 'r' AND relnamespace = 'public'::regnamespace`)).rows[0].n as number;

async function waitFor(what: string, done: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const orgIds: string[] = [];
const userIds: string[] = [];

async function adminTx(sql: string) {
  const c = await admin.connect();
  try {
    await c.query('BEGIN');
    await c.query(sql);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

beforeAll(async () => {
  delete process.env.COST_ANOMALY_DETECTION_ENABLED;
  hadLedgerRow = (await admin.query('SELECT 1 FROM schema_migrations WHERE migration_name = $1', [MIGRATION_FILE])).rowCount === 1;
  await adminTx(`${ALERTS_ROLLBACK_SQL}\n${ROLLBACK_SQL}`);
});

afterAll(async () => {
  delete process.env.COST_ANOMALY_DETECTION_ENABLED;
  await admin.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [orgIds]).catch(() => undefined);
  await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]).catch(() => undefined);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]).catch(() => undefined);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [userIds]).catch(() => undefined);
  // Put the schema back exactly as the bootstrap left it (the positive control may already have re-applied it).
  if ((await tablesPresent()) === 0) await adminTx(RESTORE_SQL);
  if (hadLedgerRow) {
    for (const file of [MIGRATION_FILE, ALERTS_FILE]) await admin.query(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'restored-by-cost-anomalies-flag-off-test') ON CONFLICT (migration_name) DO NOTHING`, [file]);
  }
  await admin.end();
});

describe('flag off, tables absent: nothing touches them', () => {
  it('the tables really are absent and the flag is off', async () => {
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM pg_class WHERE relname ~ '^cost_anomaly_' AND relnamespace = 'public'::regnamespace`);
    expect(rows[0].n).toBe(0);
    const { costAnomalyDetectionEnabled } = await import('../../config/cost-anomalies');
    expect(costAnomalyDetectionEnabled()).toBe(false);
    expect(costAnomalyDetectionEnabled({ COST_ANOMALY_DETECTION_ENABLED: '1' })).toBe(false);
    expect(costAnomalyDetectionEnabled({ COST_ANOMALY_DETECTION_ENABLED: 'TRUE' })).toBe(false);
    expect(costAnomalyDetectionEnabled({ COST_ANOMALY_DETECTION_ENABLED: 'true' })).toBe(true);
  });

  it('the real app, a real 90-day trend fetch and the daily job run, and no statement names a cost_anomaly_* table; with the flag on, the same fetch does', async () => {
    const statements: string[] = [];
    const original = Client.prototype.query as (...a: unknown[]) => unknown;
    const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (this: Client, ...args: any[]) {
      const text = typeof args[0] === 'string' ? args[0] : args[0]?.text;
      if (typeof text === 'string') statements.push(text);
      return original.apply(this, args) as never;
    } as never);
    const { default: app } = await import('../../server');
    const { authService } = await import('../auth.service');
    const { ensureSharedFixtureTable } = await import('../../routes/__tests__/shared-fixture-tables');
    const awsCost = await import('../aws-cost.service');
    const { runCostAnomalyDaily, CostAnomalyDailyJob } = await import('../../jobs/cost-anomaly-daily.job');
    const { trendPoints, steady } = await import('../cost-anomalies/__tests__/fixtures');
    const { pool: appPool } = await import('../../config/database');
    const flagConfig = await import('../../config/cost-anomalies');
    const flagChecks = jest.spyOn(flagConfig, 'costAnomalyDetectionEnabled');

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const org = async (tier: string) => {
        const id = (await admin.query(`INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, $2, 'active') RETURNING id::text AS id`, [`ca-off-${tier}-${suffix}`, tier])).rows[0].id;
        const u = (await admin.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'CA Off') RETURNING id::text AS id`, [`ca-off-${tier}-${suffix}@example.com`])).rows[0].id;
        await admin.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'owner', NOW(), true)`, [id, u]);
        orgIds.push(id);
        userIds.push(u);
        return { id, u };
      };
      const pro = await org('pro');
      const free = await org('free');
      const get = (who: { id: string; u: string }, p: string) => {
        jest.spyOn(authService, 'verifyToken').mockReturnValue({ userId: who.u, email: 'x@example.com', organizationId: who.id, role: 'owner', type: 'access' } as never);
        return fetch(`${base}${p}`, { headers: { Authorization: 'Bearer t' } });
      };

      // Legacy anomaly routes: unchanged.
      for (const p of ['/api/anomalies', '/api/anomalies?status=all', '/api/anomalies/stats']) {
        const res = await get(pro, p);
        expect({ p, status: res.status }).toEqual({ p, status: 200 });
      }
      // The new routes: the Pro gate, then 503.
      expect((await get(free, '/api/cost-anomalies')).status).toBe(402);
      const off = await get(pro, '/api/cost-anomalies');
      expect(off.status).toBe(503);
      expect((await off.json()).code).toBe('COST_ANOMALIES_NOT_ENABLED');
      expect((await get(pro, '/api/cost-anomalies/00000000-0000-4000-8000-000000000000')).status).toBe(503);

      // A real 90-day trend fetch for a usable account (the documented 12-digit placeholder,
      // so detection would run if the flag let it): the listener server.ts registered is
      // invoked, checks the flag, and does nothing.
      await ensureSharedFixtureTable(admin, 'aws_accounts');
      await admin.query('DELETE FROM aws_accounts WHERE account_id = $1', [PLACEHOLDER_ACCOUNT]);
      await admin.query(
        `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status) VALUES ($1, 'arn:aws:iam::123456789012:role/DevControlRole', $2, 'placeholder-external-id', 'us-east-1', 'active')`,
        [pro.id, PLACEHOLDER_ACCOUNT]);
      const series = trendPoints('2026-11-27', { S: steady() });
      const create = jest.spyOn(awsCost.AWSCostService, 'createForOrg').mockResolvedValue({ queryCostTrend: async () => series } as never);
      flagChecks.mockClear();
      const fetched = await awsCost.default.fetchCostTrend(pro.id, '90d');
      expect(create).toHaveBeenCalledTimes(1);
      expect(fetched).toBe(series);
      // The registered listener ran (synchronously, inside the fetch) and asked the flag.
      expect(flagChecks).toHaveBeenCalledTimes(1);
      expect(flagChecks.mock.results[0].value).toBe(false);
      await new Promise((r) => setTimeout(r, 200)); // any background work would have started by now

      // The daily job, as server.ts starts it, and one run.
      const job = new CostAnomalyDailyJob();
      job.start();
      job.stop();
      expect(await runCostAnomalyDaily()).toEqual({ ran: false, reason: 'feature_off' });

      expect(statements.length).toBeGreaterThan(5);
      expect(statements.filter((s) => TABLE.test(s))).toEqual([]);
      expect(await tablesPresent()).toBe(0);

      // Positive control: the tables back, the flag on, the same kind of fetch (a fresh
      // service instance, so its cache is empty and Cost Explorer is "called" again).
      // The same registered listener now runs detection and writes to the tables.
      await adminTx(RESTORE_SQL);
      statements.length = 0;
      process.env.COST_ANOMALY_DETECTION_ENABLED = 'true';
      flagChecks.mockClear();
      await new awsCost.AWSCostService().fetchCostTrend(pro.id, '90d');
      expect(create).toHaveBeenCalledTimes(2);
      expect(flagChecks).toHaveBeenCalledTimes(1);
      expect(flagChecks.mock.results[0].value).toBe(true);
      await waitFor('the detection run row', () => statements.some((s) => /INSERT INTO cost_anomaly_runs/.test(s)));
      delete process.env.COST_ANOMALY_DETECTION_ENABLED;
      expect(statements.filter((s) => TABLE.test(s)).length).toBeGreaterThan(1);
      await waitFor('the committed run', async () =>
        (await admin.query(`SELECT count(*)::int AS n FROM cost_anomaly_runs WHERE organization_id = $1`, [pro.id])).rows[0].n > 0);
      expect((await admin.query(`SELECT kind, run_trigger, outcome, aws_account_id FROM cost_anomaly_runs WHERE organization_id = $1`, [pro.id])).rows)
        .toEqual([{ kind: 'detection', run_trigger: 'piggyback', outcome: 'ok', aws_account_id: PLACEHOLDER_ACCOUNT }]);
    } finally {
      delete process.env.COST_ANOMALY_DETECTION_ENABLED;
      spy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await appPool.end();
    }
  }, 120_000); // imports the whole app inside the test: a cold compile takes longer than the 5 s default
});

describe('statically: only the repository names the tables, behind flag-gated callers', () => {
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : files(full);
    return e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [full] : [];
  });
  const rel = (f: string) => path.relative(SRC, f).split(path.sep).join('/');
  const code = (f: string) => withoutComments(fs.readFileSync(f, 'utf8'));

  it('no source file but the repository names a cost_anomaly_* table in code (the AI-evidence exclusion keys excepted)', () => {
    expect(files(SRC).filter((f) => namesTablesOutsideAllowance(rel(f), code(f))).map(rel)).toEqual(['repositories/cost-anomalies.repository.ts']);
  });

  it('the one allowance is exactly the four table keys of EXCLUDED_TABLES in services/ai/evidence/data-sources.ts', () => {
    const source = code(path.join(SRC, ALLOWED_LISTING.file));
    const block = allowedBlockOf(source);
    expect(block).not.toBeNull();
    expect([...(block as string).matchAll(ALLOWED_KEY)].map((m) => m[1]).sort()).toEqual(['credit_evidence', 'days', 'runs', 'status_history']);
    // Without the allowance the file would fail the guard: the allowance is what lets it pass.
    expect(TABLE.test(source)).toBe(true);
    expect(namesTablesOutsideAllowance(ALLOWED_LISTING.file, source)).toBe(false);
  });

  it('the guard still fails for anything else: a new unlisted file, a copy of the listing elsewhere, a statement in the allowed file', () => {
    const real = code(path.join(SRC, ALLOWED_LISTING.file));
    // A new, unlisted file that names a table, in SQL or in a plain string.
    expect(namesTablesOutsideAllowance('services/new-thing.ts', `export const q = 'SELECT count(*) FROM cost_anomaly_days';\n`)).toBe(true);
    expect(namesTablesOutsideAllowance('jobs/other.job.ts', 'const t = `cost_anomaly_status_history`;\n')).toBe(true);
    // The exact allowed listing, copied into any other file.
    expect(namesTablesOutsideAllowance('services/ai/evidence/data-sources-copy.ts', real)).toBe(true);
    expect(namesTablesOutsideAllowance('services/new-thing.ts', real)).toBe(true);
    // The allowed file, with a table named anywhere outside that list's keys.
    expect(namesTablesOutsideAllowance(ALLOWED_LISTING.file, `${real}\nexport const q = 'SELECT 1 FROM cost_anomaly_runs';\n`)).toBe(true);
    expect(namesTablesOutsideAllowance(ALLOWED_LISTING.file, real.replace('users: ', "users_note: 'cost_anomaly_days',\n  users: "))).toBe(true);
    // The allowed file with the list renamed: no allowance at all.
    expect(namesTablesOutsideAllowance(ALLOWED_LISTING.file, real.replace(`export const ${ALLOWED_LISTING.list}:`, 'export const OTHER_TABLES:'))).toBe(true);
  });

  it('the repository is imported only by the detector, the daily job, the router, the detection-state read and the spend-alert recorder; the detector only by the piggyback and the job', () => {
    const importers = (module: RegExp) => files(SRC).filter((f) => module.test(code(f))).map(rel).sort();
    // detection-state.ts (dashboard launch fixes item 1): System Intelligence's read of the connected
    // account's latest runs; flag-gated first, like the others (next test).
    const all = files(SRC).map((f) => [rel(f), code(f)] as const).filter(([, source]) => source.includes('cost-anomalies.repository'));
    const real = all.filter(([, source]) => usesAtRuntime(source)).map(([f]) => f).sort();
    expect(real).toEqual([
      'jobs/cost-anomaly-daily.job.ts', 'routes/cost-anomalies.routes.ts', 'services/cost-anomalies/detection-state.ts', 'services/cost-anomalies/detector.ts',
      'services/spend-alerts/recorder.ts', // Alerts PR 1: behind its own switch, checked first (spend-alerts.static.test.ts)
    ].sort());
    // These two take only types from it, so nothing of it runs there; a real import in either fails the line above.
    const typesOnly = all.filter(([f]) => !real.includes(f));
    expect(typesOnly.map(([f]) => f).sort()).toEqual(['repositories/spend-alerts.repository.ts', 'services/spend-alerts/rules.ts']);
    for (const [f, source] of typesOnly) {
      const from = f.startsWith('repositories/') ? './cost-anomalies.repository' : '../../repositories/cost-anomalies.repository';
      for (const added of [`import { lockAccount } from '${from}';`, `import * as all from '${from}';`, `import '${from}';`, `import { type Queryable, lockAccount } from '${from}';`, `export { lockAccount } from '${from}';`,
        `const all = require('${from}');`, `const all = import('${from}');`]) expect([f, added, usesAtRuntime(`${source}\n${added}\n`)]).toEqual([f, added, true]);
      expect(usesAtRuntime(`${source}\nimport { type Queryable } from '${from}';\n`)).toBe(false);
    }
    expect(importers(/from '[./]+(services\/cost-anomalies\/)?detector'/)).toEqual(['jobs/cost-anomaly-daily.job.ts', 'services/cost-anomalies/piggyback.ts']);
  });

  it('each entry point checks the flag before anything else', () => {
    const job = code(path.join(SRC, 'jobs/cost-anomaly-daily.job.ts'));
    expect(job).toMatch(/runCostAnomalyDaily\([^)]*\)[^{]*\{\s*const deps = [^;]+;\s*if \(!deps\.enabled\(\)\)/);
    const piggyback = code(path.join(SRC, 'services/cost-anomalies/piggyback.ts'));
    expect(piggyback).toMatch(/return \(fetched\) => \{\s*if \(!deps\.enabled\(\)\) return;/);
    const routes = code(path.join(SRC, 'routes/cost-anomalies.routes.ts'));
    const order = ['router.use(authenticateToken)', "router.use(requireTier('pro'))", 'if (!deps.enabled())', "router.get('/'"].map((s) => routes.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // detection-state.ts: like the router, the plan first (organizations only), then the flag, before any run read.
    const state = code(path.join(SRC, 'services/cost-anomalies/detection-state.ts'));
    const body = state.slice(state.indexOf('export async function anomalyDetectionState('));
    const steps = ['deps.entitled(organizationId)', "if (!deps.enabled()) return 'off';", 'findEligibleAwsAccount(', 'latestRuns('].map((s) => body.indexOf(s));
    expect(steps.every((i) => i >= 0)).toBe(true);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
    expect(body.slice(0, steps[1])).not.toMatch(/cost_anomaly|latestRuns|withOrgClient/);
  });
});
