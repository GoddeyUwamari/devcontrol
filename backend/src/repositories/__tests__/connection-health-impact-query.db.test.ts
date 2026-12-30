/**
 * PR-P2b M3: scripts/connection-health-impact.sql, the founder's read-only production query, against
 * the real schema. Rows are made in a transaction that is rolled back; every count is the difference
 * they make, so other suites' rows don't matter. Placeholders only.
 */
import fs from 'fs';
import path from 'path';
import { Pool, type PoolClient } from 'pg';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';

const SQL = fs.readFileSync(path.join(__dirname, '../../../scripts/connection-health-impact.sql'), 'utf8');
/** Result 1's statement alone, to run beside the rows it must count. */
const BY_STATUS = SQL.slice(SQL.indexOf('SELECT connection_status, health,'), SQL.indexOf(';', SQL.indexOf('SELECT connection_status, health,')));

const config = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
};
const pool = new Pool(config);
beforeAll(() => ensureSharedFixtureTable(pool, 'aws_accounts'));
afterAll(() => pool.end());

const COUNTS = ['connections', 'at_risk', 'at_risk_role_error', 'at_risk_cause_hidden', 'refused_earlier_causes_unknown', 'refused_once', 'classified_by_this_release'] as const;
type Counts = Partial<Record<(typeof COUNTS)[number], number>>;
async function counts(client: PoolClient, health: string): Promise<Record<string, number>> {
  const { rows } = await client.query(BY_STATUS);
  const row = rows.find((r) => r.connection_status === 'active' && r.health === health);
  return Object.fromEntries(COUNTS.map((name) => [name, Number(row?.[name] ?? 0)]));
}

interface Seed { health: 'ok' | 'failing' | 'lost'; last: string; failures: number; classified?: boolean }
/** What one more connection like `seed` adds to its line of the result; also the raw answer. */
async function added(seed: Seed): Promise<{ diff: Counts; answer: string }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    const before = await counts(client, seed.health);
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const org = (await client.query(`INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status) VALUES ($1, $1, $1, 'free', 'free') RETURNING id`, [`impact-secret-${suffix}`])).rows[0].id;
    const account = (await client.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status, connected_at) VALUES ($1, 'arn:aws:iam::123456789012:role/DevControlRole', $2, 'placeholder-external-id', 'us-east-1', 'active', now()) RETURNING id`,
      [org, `ph-${suffix}`.slice(0, 32)])).rows[0].id;
    await client.query(
      `INSERT INTO aws_connection_checks (aws_account_id, organization_id, last_attempt_at, last_attempt_result, last_conclusive_at, last_ok_at, health_state, failing_since, lost_at, consecutive_role_failures, scan_sources)
       VALUES ($1, $2, now(), $3, now() - INTERVAL '2 hours', now() - INTERVAL '60 hours', $4::text,
               CASE WHEN $4::text <> 'ok' THEN now() - INTERVAL '50 hours' END, CASE WHEN $4::text = 'lost' THEN now() - INTERVAL '2 hours' END, $5, $6)`,
      [account, org, seed.last, seed.health, seed.failures, seed.classified ? JSON.stringify({ classified_role_failures: [] }) : null]);
    const after = await counts(client, seed.health);
    const answer = JSON.stringify((await client.query(BY_STATUS)).rows);
    return { diff: Object.fromEntries(COUNTS.flatMap((name) => (after[name] !== before[name] ? [[name, after[name] - before[name]]] : []))), answer };
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

it.each<[string, Seed, Counts]>([
  ['failing, last attempt the mixed class', { health: 'failing', last: 'role_error', failures: 2 }, { at_risk: 1, at_risk_role_error: 1 }],
  ['failing, last attempt only throttled: what set the status is hidden', { health: 'failing', last: 'aws_unavailable', failures: 2 }, { at_risk: 1, at_risk_cause_hidden: 1 }],
  ['lost, last attempt only throttled', { health: 'lost', last: 'aws_unavailable', failures: 4 }, { at_risk: 1, at_risk_cause_hidden: 1 }],
  ['lost, last attempt a platform failure', { health: 'lost', last: 'platform_unavailable', failures: 4 }, { at_risk: 1, at_risk_cause_hidden: 1 }],
  ['failing, refused once', { health: 'failing', last: 'role_refused', failures: 1 }, { refused_once: 1 }],
  ['lost, refused after failures of unknown cause', { health: 'lost', last: 'role_not_found', failures: 4 }, { refused_earlier_causes_unknown: 1 }],
  ['failing, throttled last, with records of this release', { health: 'failing', last: 'aws_unavailable', failures: 2, classified: true }, { classified_by_this_release: 1 }],
  ['ok, last attempt throttled', { health: 'ok', last: 'aws_unavailable', failures: 0 }, {}],
])('%s', async (_label, seed, expected) => {
  const { diff, answer } = await added(seed);
  expect(diff).toEqual({ connections: 1, ...expected });
  expect(answer).not.toMatch(/impact-secret|arn:|\d{12}|[0-9a-f]{8}-[0-9a-f]{4}-/);
});

it('the whole file runs in a session that refuses writes, and prints counts and days only', async () => {
  const readOnly = new Pool({ ...config, options: '-c default_transaction_read_only=on' });
  try {
    await expect(readOnly.query("INSERT INTO organizations (name) VALUES ('x')")).rejects.toMatchObject({ code: '25006' });
    const results = (await readOnly.query(SQL)) as unknown as Array<{ command: string; fields?: Array<{ name: string }> }>;
    expect(results.map(({ command }) => command)).toEqual(['BEGIN', 'SET', 'SET', 'DO', 'SELECT', 'SELECT', 'ROLLBACK']);
    expect(results.filter(({ command }) => command === 'SELECT').map(({ fields }) => fields!.map(({ name }) => name))).toEqual([
      ['connection_status', 'health', 'connections', 'set_first_day', 'set_last_day', 'at_risk', 'at_risk_role_error', 'at_risk_cause_hidden', 'refused_earlier_causes_unknown', 'refused_once', 'classified_by_this_release', 'most_failures_in_a_row'],
      ['day', 'became_failing', 'became_lost'],
    ]);
  } finally {
    await readOnly.end();
  }
});

it('stops for a role that row security limits', async () => {
  const client = await pool.connect();
  try {
    await client.query('SET ROLE devcontrol');
    await expect(client.query(SQL)).rejects.toThrow('cannot see every row');
  } finally {
    await client.query('ROLLBACK');
    await client.query('RESET ROLE');
    client.release();
  }
});
