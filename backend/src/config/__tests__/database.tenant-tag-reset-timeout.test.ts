/**
 * The two time limits on a release that has to clear the tenant tag
 * (installTenantTagReset in config/database.ts). Past either one the connection
 * is destroyed, never returned to the pool:
 *   - the reset itself, 2000 ms from when it begins;
 *   - the queries still on the connection ahead of it, a separate and much
 *     longer limit, so that a request's own late writes complete
 *     (middleware/__tests__/request-lifecycle-inflight-writes.test.ts).
 *
 * Nothing is mocked. The pool connects through a TCP proxy that can stop
 * delivering the database's answers, which makes the reset itself slow; a
 * pg_sleep left on the connection makes the queries ahead of it slow. Pools
 * have max: 1, so the next checkout can only be the same physical connection
 * (same pg_backend_pid()) or its replacement. The reset's other outcomes are
 * covered by database.tenant-tag-reset.test.ts.
 */
import { randomUUID } from 'crypto';
import net from 'net';
import { Pool, PoolClient } from 'pg';
import { installTenantTagReset, releasedQueriesTimeout } from '../database';

jest.setTimeout(30_000);

const LIMIT_MS = 2_000;
const TIMEOUT_LINE = '[DB] Tenant tag reset on release did not complete within 2000 ms; destroying connection';

let pool: Pool;
let errorLog: jest.SpyInstance;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

/** Both ends of each connection made through the proxy. */
const proxied: Array<{ client: net.Socket; database: net.Socket }> = [];
const proxy = net.createServer((client) => {
  const database = net.connect(parseInt(process.env.DB_PORT || '5432'), process.env.DB_HOST || 'localhost');
  proxied.push({ client, database });
  client.pipe(database).pipe(client);
  for (const [socket, other] of [[client, database], [database, client]]) {
    socket.on('error', () => other.destroy());
    socket.on('close', () => other.destroy());
  }
});
/** Holds back the database's answers for `ms`, on every connection open now; a later connection is not affected. */
function stallAnswers(ms: number): void {
  for (const { client, database } of proxied.splice(0)) {
    database.unpipe(client);
    setTimeout(() => { if (!client.destroyed) database.pipe(client); }, ms);
  }
}
/** How every answer ends: 'Z', a 4-byte length, then one byte of transaction status. */
const READY_FOR_QUERY = Buffer.from([0x5a, 0, 0, 0, 5]);
/**
 * Delivers the database's next answer without the ReadyForQuery message that
 * ends it, and that message `ms` later. Until then nothing passes the other way
 * either, so that pg closing its side does not end the connection first.
 */
function delayNextReadyForQuery(ms: number): void {
  for (const { client, database } of proxied.splice(0)) {
    database.unpipe(client);
    const forward = (data: Buffer) => {
      const ready = data.length - 6;
      if (ready < 0 || !data.subarray(ready, -1).equals(READY_FOR_QUERY)) {
        client.write(data);
        return;
      }
      database.off('data', forward);
      database.pause();
      client.unpipe(database);
      if (ready > 0) client.write(data.subarray(0, ready));
      setTimeout(() => {
        if (client.destroyed) return;
        client.write(data.subarray(ready));
        client.pipe(database).pipe(client);
      }, ms);
    };
    database.on('data', forward);
    database.resume();
  }
}

/** Records in `releases` every release or destroy that reaches pg-pool itself, below the tag reset. */
function recordReleases(target: Pool, releases: unknown[]): Pool {
  const connect = target.connect.bind(target) as () => Promise<PoolClient>;
  target.connect = (async () => {
    const client = await connect();
    const release = client.release;
    client.release = (err) => {
      releases.push(err);
      release(err);
    };
    return client;
  }) as Pool['connect'];
  return target;
}

function newPool({ direct = false, releasedQueriesTimeoutMs, releases = [] }: { direct?: boolean; releasedQueriesTimeoutMs?: number; releases?: unknown[] } = {}): Pool {
  return installTenantTagReset(recordReleases(new Pool({
    host: direct ? process.env.DB_HOST || 'localhost' : '127.0.0.1',
    port: direct ? parseInt(process.env.DB_PORT || '5432') : (proxy.address() as net.AddressInfo).port,
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    max: 1,
  }), releases), releasedQueriesTimeoutMs);
}

beforeAll(() => new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve)));
afterAll(() => new Promise<void>((resolve) => proxy.close(() => resolve())));

beforeEach(() => {
  pool = newPool();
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

/** Checks out and tags. */
async function taggedClient() {
  const orgId = randomUUID();
  const client = await pool.connect();
  await client.query("SELECT set_config('app.current_organization_id', $1, false)", [orgId]);
  const { pid } = await stateOf(client);
  return { client, orgId, pid };
}

/** Checks out, tags, and releases with a statement of `sleepSeconds` still running ahead of the reset. */
async function releaseWithQueryRunning(sleepSeconds: number) {
  const { client, orgId, pid } = await taggedClient();
  const running = client.query('SELECT pg_sleep($1)', [sleepSeconds]).then(() => 'completed', () => 'ended');
  client.release();
  return { orgId, pid, running, releasedAt: Date.now() };
}

/** The released connection is destroyed `limitMs` after its release, never lent again, and logged as `line`. */
async function expectDestroyed({ orgId, pid, releasedAt }: { orgId: string; pid: number; releasedAt: number }, limitMs: number, line: string) {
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
  expect(waited).toBeGreaterThanOrEqual(limitMs - 50);
  expect(waited).toBeLessThan(limitMs + 2_000);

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
  expect(errorLog.mock.calls).toEqual([[line]]);
  expect(JSON.stringify(errorLog.mock.calls)).not.toContain(orgId);
  expect(unhandled).toEqual([]);
}

it('a normal release leaves no timer running, neither the stuck-query limit\'s nor the reset\'s', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;
  const cycle = async () => {
    const { client } = await taggedClient();
    client.release();
    while (pool.idleCount === 0) await new Promise((resolve) => setImmediate(resolve));
  };
  await cycle();
  const before = timers(); // the pool's idle timeout and jest's own
  for (let i = 0; i < 20; i += 1) await cycle();
  expect(timers()).toBeLessThan(before + 10); // a leak adds 20; jest's progress timer comes and goes
  expect(errorLog).not.toHaveBeenCalled();
});

it('a reset that completes within the limit returns the same connection, cleared', async () => {
  const { pid, running } = await releaseWithQueryRunning(0.5);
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
  const { client, orgId, pid } = await taggedClient();
  stallAnswers(5_000);
  client.release();
  await expectDestroyed({ orgId, pid, releasedAt: Date.now() }, LIMIT_MS, TIMEOUT_LINE);
});

it('the reset has its full limit after a slow query ahead of it: 1.5 s of query and a 1 s stall destroy nothing', async () => {
  const { pid, running } = await releaseWithQueryRunning(1.5);
  expect(await running).toBe('completed');
  stallAnswers(1_000); // 2.5 s after the release, 1 s into the reset

  const next = await pool.connect();
  try {
    expect(await stateOf(next)).toEqual({ pid, tag: '' });
  } finally {
    next.release();
  }
  expect(errorLog).not.toHaveBeenCalled();
});

it('a query stuck on a released connection is cut off at its own limit, and the pool recovers its slot', async () => {
  await pool.end();
  pool = newPool({ releasedQueriesTimeoutMs: 3_000 });
  const released = await releaseWithQueryRunning(8);
  await expectDestroyed(released, 3_000, '[DB] Queries still on a released connection did not finish within 3000 ms; destroying connection');
  expect(await released.running).toBe('ended');
});

it('the stuck-query limit expiring between a query\'s error and its ReadyForQuery destroys the connection exactly once', async () => {
  await pool.end();
  const releases: unknown[] = [];
  pool = newPool({ releasedQueriesTimeoutMs: 500, releases });
  const { client, orgId, pid } = await taggedClient();
  delayNextReadyForQuery(1_000);
  const failing = client.query('SELECT 1/0').then(() => 'completed', (e: Error) => e.message);
  client.release();
  const releasedAt = Date.now();
  expect(await failing).toBe('division by zero');
  expect(Date.now() - releasedAt).toBeLessThan(500); // the error came before the limit, ReadyForQuery comes after it
  expect(releases).toEqual([]);

  const line = 'Queries still on a released connection did not finish within 500 ms';
  // The late ReadyForQuery makes pg submit the queued reset on the connection being closed.
  await expectDestroyed({ orgId, pid, releasedAt }, 500, `[DB] ${line}; destroying connection`);
  // One destroy for that connection, then the two plain releases of its replacement.
  expect(releases).toEqual([new Error(line), undefined, undefined]);
});

it('the stuck-query limit counts from the release: time spent checked out never cuts a connection off', async () => {
  await pool.end();
  const releases: unknown[] = [];
  pool = newPool({ releasedQueriesTimeoutMs: 600, releases });
  const { client, pid } = await taggedClient();
  // Held for longer than the limit, with a statement running throughout.
  await client.query('SELECT pg_sleep(0.9)');
  expect((await stateOf(client)).pid).toBe(pid);
  expect(releases).toEqual([]);
  // Still the whole limit for what is left on it at release.
  const running = client.query('SELECT pg_sleep(0.3)').then(() => 'completed', () => 'ended');
  client.release();
  expect(await running).toBe('completed');

  const next = await pool.connect();
  try {
    expect(await stateOf(next)).toEqual({ pid, tag: '' });
  } finally {
    next.release();
  }
  expect(errorLog).not.toHaveBeenCalled();
});

it('DB_RELEASED_QUERIES_TIMEOUT_MS sets the stuck-query limit; unset or unusable, it is 120 s', () => {
  expect(releasedQueriesTimeout('45000')).toBe(45_000);
  for (const unusable of [undefined, '', '0', '-5', '1.5', '30s', 'Infinity', '2147483648']) {
    expect(releasedQueriesTimeout(unusable)).toBe(120_000);
  }
});

it('a blocked event loop is not a slow reset: a reply that already arrived keeps the connection', async () => {
  await pool.end();
  pool = newPool({ direct: true }); // the proxy could not run during the block either
  const { client, pid } = await taggedClient();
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
