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
 *     stubbed) returns its series, and the listener does nothing;
 *   - the daily job's run, as started by server.ts, does nothing;
 *   - none of it names a cost_anomaly_* table, and nothing failed.
 * Statically: only the repository names the tables, and only the flag-gated
 * entry points reach it.
 */
import { Client, Pool } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import http from 'http';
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
  await adminTx(ROLLBACK_SQL);
});

afterAll(async () => {
  await admin.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [orgIds]).catch(() => undefined);
  await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]).catch(() => undefined);
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]).catch(() => undefined);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [userIds]).catch(() => undefined);
  // Put the schema back exactly as the bootstrap left it.
  await adminTx(MIGRATION_SQL);
  if (hadLedgerRow) {
    await admin.query(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'restored-by-cost-anomalies-flag-off-test') ON CONFLICT (migration_name) DO NOTHING`, [MIGRATION_FILE]);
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

  it('the real app, a real 90-day trend fetch and the daily job run, and no statement names a cost_anomaly_* table', async () => {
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

      // A real 90-day trend fetch: the listener server.ts registered runs and does nothing.
      await ensureSharedFixtureTable(admin, 'aws_accounts');
      await admin.query(
        `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status) VALUES ($1, 'arn:aws:iam::123456789012:role/DevControlRole', $2, 'placeholder-external-id', 'us-east-1', 'active')`,
        [pro.id, `ca-off-${suffix}`.slice(0, 32)]);
      const series = trendPoints('2026-11-27', { S: steady() });
      const create = jest.spyOn(awsCost.AWSCostService, 'createForOrg').mockResolvedValue({ queryCostTrend: async () => series } as never);
      const fetched = await awsCost.default.fetchCostTrend(pro.id, '90d');
      expect(create).toHaveBeenCalledTimes(1);
      expect(fetched).toBe(series);
      await new Promise((r) => setTimeout(r, 200)); // any background work would have started by now

      // The daily job, as server.ts starts it, and one run.
      const job = new CostAnomalyDailyJob();
      job.start();
      job.stop();
      expect(await runCostAnomalyDaily()).toEqual({ ran: false, reason: 'feature_off' });

      expect(statements.length).toBeGreaterThan(5);
      expect(statements.filter((s) => TABLE.test(s))).toEqual([]);
    } finally {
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

  it('the repository is imported only by the detector, the daily job and the router; the detector only by the piggyback and the job', () => {
    const importers = (module: RegExp) => files(SRC).filter((f) => module.test(code(f))).map(rel).sort();
    expect(importers(/from '[./]+(repositories\/)?cost-anomalies\.repository'/)).toEqual([
      'jobs/cost-anomaly-daily.job.ts', 'routes/cost-anomalies.routes.ts', 'services/cost-anomalies/detector.ts',
    ]);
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
  });
});
