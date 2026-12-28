/**
 * The time limit on the tenant tag reset a release runs (installTenantTagReset
 * in config/database.ts): a connection whose reset has not completed within
 * 2000 ms is destroyed, never returned to the pool.
 *
 * The reset is really slow here, not mocked: each test releases a tagged
 * connection with a pg_sleep still running on it, so the reset waits its turn
 * behind that. Pools have max: 1, so the next checkout can only be the same
 * physical connection (same pg_backend_pid()) or its replacement. The reset's
 * other outcomes are covered by database.tenant-tag-reset.test.ts.
 */
import { randomUUID } from 'crypto';
import { Pool, PoolClient } from 'pg';
import { installTenantTagReset } from '../database';

jest.setTimeout(30_000);

const LIMIT_MS = 2_000;
const TIMEOUT_LINE = '[DB] Tenant tag reset on release did not complete within 2000 ms; destroying connection';

let pool: Pool;
let errorLog: jest.SpyInstance;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

beforeEach(() => {
  pool = installTenantTagReset(new Pool({
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    max: 1,
  }));
  errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  process.removeListener('unhandledRejection', onUnhandled);
  errorLog.mockRestore();
  await pool.end();
});

async function stateOf(client: PoolClient): Promise<{ pid: number; tag: string | null }> {
  const { rows } = await client.query(
    "SELECT pg_backend_pid() AS pid, current_setting('app.current_organization_id', true) AS tag");
  return rows[0];
}

/** Checks out, tags, and releases with a statement of `sleepSeconds` still running ahead of the reset. */
async function releaseWithSlowReset(sleepSeconds: number) {
  const orgId = randomUUID();
  const client = await pool.connect();
  await client.query("SELECT set_config('app.current_organization_id', $1, false)", [orgId]);
  const { pid } = await stateOf(client);
  const running = client.query('SELECT pg_sleep($1)', [sleepSeconds]).then(() => 'completed', () => 'ended');
  client.release();
  return { orgId, pid, running, releasedAt: Date.now() };
}

it('a reset that completes within the limit returns the same connection, cleared', async () => {
  const { pid, running } = await releaseWithSlowReset(0.5);
  const next = await pool.connect();
  try {
    expect(await stateOf(next)).toEqual({ pid, tag: '' });
  } finally {
    next.release();
  }
  expect(await running).toBe('completed');
  // Past the limit, the connection is still pooled: the timer went with the reset.
  await new Promise((r) => setTimeout(r, LIMIT_MS + 200));
  expect(pool.totalCount).toBe(1);
  expect(pool.idleCount).toBe(1);
  expect(errorLog).not.toHaveBeenCalled();
});

it('a reset that exceeds the limit destroys the connection: never lent again, and the pool recovers its slot', async () => {
  const { orgId, pid, running, releasedAt } = await releaseWithSlowReset(5);
  // Still checked out while the reset is pending: a checkout has to wait.
  expect(pool.totalCount).toBe(1);
  expect(pool.idleCount).toBe(0);

  const next = await pool.connect();
  const waited = Date.now() - releasedAt;
  try {
    const state = await stateOf(next);
    expect(state.pid).not.toBe(pid);
    expect(state.tag).toBeNull();
  } finally {
    next.release();
  }
  expect(waited).toBeGreaterThanOrEqual(LIMIT_MS - 50);
  expect(waited).toBeLessThan(4_000);
  expect(await running).toBe('ended');

  // The pool is whole again: its one slot serves the replacement, which goes back idle.
  const again = await pool.connect();
  try {
    expect((await again.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).not.toBe(pid);
  } finally {
    again.release(); // no tag SQL since its last reset, so it is back at once
  }
  expect(pool.totalCount).toBe(1);
  expect(pool.idleCount).toBe(1);
  expect(pool.waitingCount).toBe(0);

  // One line, no tenant identifier; the abandoned reset's own rejection is neither logged nor unhandled.
  await new Promise((resolve) => setImmediate(resolve));
  expect(errorLog.mock.calls).toEqual([[TIMEOUT_LINE]]);
  expect(JSON.stringify(errorLog.mock.calls)).not.toContain(orgId);
  expect(unhandled).toEqual([]);
});

it('a blocked event loop is not a slow reset: a reply that already arrived keeps the connection', async () => {
  const client = await pool.connect();
  await client.query("SELECT set_config('app.current_organization_id', $1, false)", [randomUUID()]);
  const { pid } = await stateOf(client);
  client.release();
  // The database answers during this block, but nothing can read the answer until after the limit.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LIMIT_MS + 300);

  const next = await pool.connect();
  try {
    expect(await stateOf(next)).toEqual({ pid, tag: '' });
  } finally {
    next.release();
  }
  expect(errorLog).not.toHaveBeenCalled();
});
