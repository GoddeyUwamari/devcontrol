/**
 * M8 V1-A rollout (review H1): at no point of it may a member or viewer get a full AWS account ID.
 *
 *   before  no migration, today's release           (the comparison)
 *   (a)     migration applied, today's release still running, its rows filled by the backfill,
 *           then written again by that release
 *   (b)     the new release on the migrated database
 *   (c)     the release rolled back, the migration still there, on rows the new release wrote
 *   (d)     the migration rolled back: today's release, and the new one, on the old schema
 *
 * Each step runs a real release in a child process (aws-account-rollout.probe.js): its writers, its
 * routes and its authentication. "Today's release" is the commit V1-A was built on, taken from git.
 * A clone without history (CI's test job) does not hold it: there the new release's steps still
 * run, and aws-account-scope-migration.test.ts proves the part that makes (a) and (c) safe for ANY
 * release: no row that could be returned whole holds the account ID.
 *
 * Serial (jest.serial-files.js): it applies and rolls back the migration, committed, and leaves it applied.
 */
import { execFile, execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { Client } from 'pg';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { pool } from '../../config/database';

const TODAY = 'cc728410f52aa465a681b98f29651bfc1ebdbec6';
const ROOT = path.join(__dirname, '../../../..');
const ADMIN_DIR = path.join(ROOT, 'database/migrations-admin');
const NAME = '202701031200_add_aws_account_scope';
const APPLY = fs.readFileSync(path.join(ADMIN_DIR, `${NAME}.sql`), 'utf8');
const ROLLBACK = fs.readFileSync(path.join(ADMIN_DIR, `${NAME}_rollback.sql`), 'utf8');
/** Replaces a function V1-A's file makes, so it is run again after it (V1B-1). Its policies and its own function outlive V1-A's rollback. */
const AFTER = fs.readFileSync(path.join(ADMIN_DIR, '202701061300_refuse_foreign_aws_accounts.sql'), 'utf8');
const PROBE = path.join(__dirname, 'aws-account-rollout.probe.js');
const NEW = path.join(ROOT, 'backend/src');
const A = '111122223333';
const ROLE = `v1a_rollout_${process.pid}`;

const db = {
  host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
};
const hasToday = (() => {
  try {
    execFileSync('git', ['cat-file', '-e', `${TODAY}^{commit}`], { cwd: ROOT, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const withToday = hasToday ? it : it.skip;

interface Seen { answered: number; accountId: string[]; reference: string[]; ok: Record<'member' | 'viewer', string[]> }

let admin: Client;
let work: string;
let today: string;
let org: string;
const users: Record<string, string> = {};
const q = (text: string, values?: unknown[]) => admin.query(text, values);

/** Applies or rolls back, committed, as an administrator would; then the grants production's role has. */
async function schema(sql: string): Promise<void> {
  await q('BEGIN');
  try {
    await q(sql);
    if (sql === APPLY) {
      await q(AFTER);
      await q(`GRANT EXECUTE ON FUNCTION current_aws_account_scope(), current_aws_account_ref(), aws_account_scope_is_sole() TO ${ROLE}`);
      await q(`INSERT INTO schema_migrations (migration_name, checksum) VALUES ($1, 'restored-by-aws-account-rollout-test') ON CONFLICT (migration_name) DO NOTHING`, [`${NAME}.sql`]);
    }
    await q('COMMIT');
  } catch (error) {
    await q('ROLLBACK');
    throw error;
  }
}

async function run(src: string, write: boolean): Promise<Seen> {
  const { stdout } = await promisify(execFile)(process.execPath, [PROBE], {
    cwd: work, maxBuffer: 1 << 24, timeout: 100_000,
    // A clean environment: placeholders only, nothing of the caller's.
    env: {
      PATH: process.env.PATH, HOME: work, NODE_ENV: 'test', NODE_PATH: path.join(ROOT, 'node_modules'), PGOPTIONS: `-c role=${ROLE}`,
      DB_HOST: db.host, DB_PORT: String(db.port), DB_NAME: db.database, DB_USER: db.user, DB_PASSWORD: db.password,
      JWT_SECRET: 'rollout-test-jwt-secret-not-a-real-secret', ENCRYPTION_KEY: 'rollout-test-encryption-32-chars',
      AWS_ACCESS_KEY_ID: 'AKIAJESTPLACEHOLDER', AWS_SECRET_ACCESS_KEY: 'jest-placeholder-not-a-credential', AWS_CONFIG_FILE: '/dev/null',
      AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_EC2_METADATA_DISABLED: 'true', AWS_ENDPOINT_URL: 'http://127.0.0.1:9', AWS_MAX_ATTEMPTS: '1',
      PROBE_SPEC: JSON.stringify({ src, cache: path.join(work, 'cache'), org, account: A, users, write }),
    } as NodeJS.ProcessEnv,
  });
  return JSON.parse(stdout.slice(stdout.lastIndexOf('PROBE ') + 6));
}

/** The pages whose rows are read whole: all must have answered, or "no ID" would prove nothing. */
const MUST_ANSWER = [
  'GET /api/aws-resources/', 'GET /api/aws-resources/:id', 'GET /api/aws-resources/discovery/jobs', 'GET /api/cost-recommendations/', 'GET /api/services/:id',
  'GET /api/security/account-findings/', 'GET /api/risk-score/trend', 'GET /api/compliance-frameworks/scans/list', 'GET /api/compliance-frameworks/scans/:scanId', 'GET /api/cost-recommendations/analysis-runs',
];

function expectNoAccount(seen: Seen): void {
  expect(seen.accountId).toEqual([]);
  expect(seen.answered).toBeGreaterThan(200);
  for (const role of ['member', 'viewer'] as const) expect([role, MUST_ANSWER.filter((r) => !seen.ok[role].includes(r))]).toEqual([role, []]);
}

const filled = async () =>
  (await q(`SELECT count(*)::int AS n FROM aws_resources WHERE organization_id = $1 AND aws_account_ref = aws_account_ref($2)`, [org, A])).rows[0].n;

beforeAll(async () => {
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await pool.end();
  admin = new Client(db);
  await admin.connect();
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'v1a-rollout-'));
  fs.mkdirSync(path.join(work, 'cache'));
  today = path.join(work, 'today/backend/src');
  if (hasToday) {
    fs.mkdirSync(path.join(work, 'today'));
    execFileSync('git', ['archive', '-o', path.join(work, 'today.tar'), TODAY, 'backend/src', 'backend/package.json'], { cwd: ROOT });
    execFileSync('tar', ['-xf', path.join(work, 'today.tar'), '-C', path.join(work, 'today')]);
  }
  // Other suites' leftover connections must not decide whether the migration applies.
  await q(`DELETE FROM aws_accounts WHERE account_id = $1 OR (status = 'active' AND COALESCE(substring(role_arn from '^arn:[^:]*:iam::([0-9]{12}):'), '') <> account_id)`, [A]);
  await q(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await q(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
  await q(`GRANT EXECUTE ON FUNCTION aws_account_is_of_workspace(varchar) TO ${ROLE}`);
  await schema(ROLLBACK);
  await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
  await q(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`);

  const name = `v1a-rollout-${process.pid}-${Date.now()}`;
  org = (await q(`INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, 'enterprise', 'active') RETURNING id::text AS id`, [name])).rows[0].id;
  await q(`INSERT INTO compliance_frameworks (organization_id, name, framework_type) VALUES ($1, 'rollout', 'custom')`, [org]);
  await q(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status, region, connected_at) VALUES ($1, $2, $3, 'active', 'us-east-1', NOW())`, [org, `arn:aws:iam::${A}:role/DevControlRole`, A]);
  for (const role of ['member', 'viewer']) {
    users[role] = (await q(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', $2) RETURNING id::text AS id`, [`${role}-${name}@example.com`, role])).rows[0].id;
    await q(`INSERT INTO organization_memberships (organization_id, user_id, role, is_active, joined_at) VALUES ($1, $2, $3, true, NOW())`, [org, users[role], role]);
  }
}, 60_000);

afterAll(async () => {
  try {
    await q('DELETE FROM aws_accounts WHERE org_id = $1', [org]);
    await q('DELETE FROM organizations WHERE id = $1', [org]);
    await q('DELETE FROM users WHERE id = ANY($1)', [Object.values(users)]);
    if ((await q(`SELECT to_regprocedure('public.current_aws_account_ref()') IS NULL AS gone`)).rows[0].gone) await schema(APPLY);
    await q(`DROP OWNED BY ${ROLE}`);
    await q(`DROP ROLE ${ROLE}`);
  } finally {
    await admin.end();
    fs.rmSync(work, { recursive: true, force: true });
  }
}, 60_000);

describe('members and viewers get no full AWS account ID', () => {
  withToday('before: today\'s release, no migration', async () => {
    expectNoAccount(await run(today, true));
  }, 110_000);

  it('deployed first: the new release without the migration writes and reads as today\'s', async () => {
    const seen = await run(NEW, true);
    expectNoAccount(seen);
    expect(seen.reference).toEqual([]);
  }, 110_000);

  withToday('(a) migration applied, today\'s release still running: on the rows it finds, then on its own', async () => {
    await schema(APPLY);
    expect(await filled()).toBe(1);
    const found = await run(today, false);
    expectNoAccount(found);
    // It does return the new column: what it holds is what keeps the ID in.
    expect(found.reference.length).toBeGreaterThan(0);
    await q(`DELETE FROM aws_resources WHERE organization_id = $1`, [org]);
    expectNoAccount(await run(today, true));
    expect(await filled()).toBe(1);
  }, 220_000);

  it('(b) the new release on the migrated database, whose answers hold no reference either', async () => {
    if (!hasToday) await schema(APPLY);
    const seen = await run(NEW, true);
    expectNoAccount(seen);
    expect(seen.reference).toEqual([]);
    expect(await filled()).toBe(1);
  }, 110_000);

  withToday('(c) the release rolled back, the migration still there', async () => {
    expectNoAccount(await run(today, true));
  }, 110_000);

  it('(d) the migration rolled back: the new release on the old schema', async () => {
    await schema(ROLLBACK);
    const seen = await run(NEW, true);
    expectNoAccount(seen);
    expect(seen.reference).toEqual([]);
  }, 110_000);

  withToday('(d) the migration rolled back: today\'s release on the old schema', async () => {
    expectNoAccount(await run(today, true));
  }, 110_000);
});
