/**
 * A connection released inside a transaction is destroyed, never lent again
 * (installTenantTagReset in config/database.ts). Lent again, the next user's
 * ROLLBACK would bring back the previous workspace's tenant tag, and with it
 * that workspace's rows.
 *
 * Every connection here is a real PostgreSQL one, running as the application's
 * own non-superuser role against cost_analysis_runs, whose row security is
 * forced. (No throwaway role: its GRANTs would collide with those of suites
 * running at the same time.) Pools have max: 1, so the
 * next checkout is the same physical connection (same pg_backend_pid()) unless
 * that one was destroyed. R1 to R11 are the open-transaction paths reproduced
 * for the H1c plan: workspace A leaves its transaction open, workspace B is next.
 */
import { randomUUID } from 'crypto';
import { Client, Pool, PoolClient } from 'pg';

// Code under test that imports `pool` from config/database gets the
// role-scoped pool of the current test; everything else is the real module.
const mockPools: { app?: Pool } = {};
jest.mock('../database', () => {
  const actual = jest.requireActual('../database');
  return {
    ...actual,
    get pool() {
      return mockPools.app;
    },
  };
});

import { createRequestClientHandle, installTenantTagReset } from '../database';
import { CostRecommendationsRepository } from '../../repositories/cost-recommendations.repository';
import { withOrgTransaction } from '../../services/github-app/db';
import type { Wire } from './helpers/raw-client';

jest.setTimeout(15_000);

const DB = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
};
const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const ROLE = 'devcontrol';
const admin = new Pool({ ...DB, max: 2 });

const SET_TAG = "SELECT set_config('app.current_organization_id', $1, false)";
const SET_TAG_LOCAL = "SELECT set_config('app.current_organization_id', $1, true)";
const INSERT_RUN = "INSERT INTO cost_analysis_runs (organization_id, status, error_message) VALUES ($1, 'running', $2)";
const T_LINE = '[DB] Connection released inside a transaction (status T); destroying connection';
const E_LINE = '[DB] Connection released inside a transaction (status E); destroying connection';
const UNKNOWN_LINE = '[DB] Connection released with an unknown transaction status; destroying connection';

let orgA: string;
let orgB: string;
let pool: Pool;
const pools: Pool[] = [];
const opened: PoolClient[] = [];
let errorLog: jest.SpyInstance;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

/** pg's own client behind a checkout: the handle a checkout gets has no way to it. */
const rawOf = (handle: PoolClient) => {
  const pid = (client: PoolClient) => (client as unknown as { processID: number }).processID;
  return opened.find((client) => pid(client) === pid(handle)) as unknown as PoolClient & Wire;
};
interface PoolOptions {
  max?: number;
  /** Every release or destroy that reaches pg-pool itself, below the rule under test. */
  releases?: unknown[];
  /** Rewrites, or drops, each transaction status before anything in the process sees it. */
  tamper?: (message: { status?: unknown }) => 'drop' | void;
  releasedQueriesTimeoutMs?: number;
}

function newPool({ max = 1, releases = [], tamper, releasedQueriesTimeoutMs }: PoolOptions = {}): Pool {
  const target = new Pool({ ...DB, max, options: `-c role=${ROLE}` });
  target.on('connect', (client) => opened.push(client));
  if (tamper) {
    target.on('connect', (client) => {
      const { connection } = client as unknown as Wire;
      const emit = connection.emit;
      connection.emit = function (event, original) {
        if (event !== 'readyForQuery') return emit.call(this, event, original);
        const message: { status?: unknown } = { ...(original as object) };
        // 'drop': pg still learns that the connection is ready, without a message.
        return tamper(message) === 'drop' ? emit.call(this, event) : emit.call(this, event, message);
      };
    });
  }
  const connect = target.connect.bind(target) as (cb?: unknown) => Promise<PoolClient> | void;
  const record = (client: PoolClient) => {
    const release = client.release;
    client.release = (err) => {
      releases.push(err);
      release(err);
    };
    return client;
  };
  target.connect = ((cb?: (err: unknown, client?: PoolClient, done?: unknown) => void) =>
    cb
      ? connect((err: unknown, client: PoolClient, done: unknown) => (client ? cb(err, record(client), client.release) : cb(err, client, done)))
      : (connect() as Promise<PoolClient>).then(record)) as Pool['connect'];
  pools.push(target);
  return installTenantTagReset(target, releasedQueriesTimeoutMs);
}

/**
 * The backend and tag of a connection. Sent with pg's own query method: through
 * the pool's, a statement naming the tag would itself mark the connection as tagged.
 */
async function stateOf(client: PoolClient): Promise<{ pid: number; tag: string | null }> {
  const query = Client.prototype.query as (this: PoolClient, text: string) => Promise<{ rows: Array<{ pid: number; tag: string | null }> }>;
  const { rows } = await query.call(rawOf(client),
    "SELECT pg_backend_pid() AS pid, current_setting('app.current_organization_id', true) AS tag");
  return rows[0];
}

/** What PostgreSQL itself says the session is doing; undefined once it is gone. */
async function serverState(pid: number): Promise<string | undefined> {
  return (await admin.query('SELECT state FROM pg_stat_activity WHERE pid = $1', [pid])).rows[0]?.state;
}

async function committed(marker: string): Promise<number> {
  return (await admin.query('SELECT count(*)::int AS n FROM cost_analysis_runs WHERE error_message = $1', [marker])).rows[0].n;
}

/** The organizations whose rows `client` can read, with no filter in the query. */
async function visibleOrgs(client: Pick<PoolClient, 'query'>): Promise<string[]> {
  return (await client.query('SELECT DISTINCT organization_id AS id FROM cost_analysis_runs')).rows.map((r) => r.id);
}

async function fail(client: Pick<PoolClient, 'query'>): Promise<void> {
  await expect(client.query('SELECT 1/0')).rejects.toThrow(/division by zero/);
}

async function until(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Workspace B checks out after workspace A's release: a different backend, no
 * trace of A's tag, before and after B ends a transaction of its own; A's rows
 * can be neither read nor written; and what B writes is saved.
 */
async function expectNextWorkspaceIsolated(target: Pool, pidA: number): Promise<void> {
  const client = await target.connect();
  try {
    const first = await stateOf(client);
    expect(first.pid).not.toBe(pidA);
    expect(first.tag).toBeNull();
    expect(await serverState(first.pid)).toBe('idle');
    expect(await visibleOrgs(client)).toEqual([]);
    await expect(client.query(INSERT_RUN, [orgA, 'untagged'])).rejects.toMatchObject({ code: '42501' });

    await client.query(SET_TAG, [orgB]);
    for (const end of ['ROLLBACK', 'COMMIT']) {
      await client.query('BEGIN');
      await client.query(end);
      expect((await stateOf(client)).tag).toBe(orgB);
      expect(await visibleOrgs(client)).toEqual([orgB]);
      await expect(client.query(INSERT_RUN, [orgA, 'B wrote A'])).rejects.toMatchObject({ code: '42501' });
      expect((await client.query("UPDATE cost_analysis_runs SET error_message = 'B' WHERE organization_id = $1", [orgA])).rowCount).toBe(0);
    }
    const own = `B own ${randomUUID()}`;
    await client.query(INSERT_RUN, [orgB, own]);
    expect(await committed(own)).toBe(1);
  } finally {
    client.release();
  }
  expect(await serverState(pidA)).toBeUndefined();
  // The pool has its slot back, and lends B's connection cleared.
  const again = await target.connect();
  try {
    expect((await stateOf(again)).tag).toBe('');
    expect(await visibleOrgs(again)).toEqual([]);
  } finally {
    again.release();
  }
  expect(target.totalCount).toBe(1);
}

/** Exactly one line about the release, naming no workspace. */
function expectLogged(line: string): void {
  expect(errorLog.mock.calls).toEqual([[line]]);
}

beforeAll(async () => {
  // Row security must bind here, or nothing below means anything.
  const { rows: [role] } = await admin.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1', [ROLE]);
  expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  const { rows: [table] } = await admin.query("SELECT relforcerowsecurity AS forced FROM pg_class WHERE oid = 'cost_analysis_runs'::regclass");
  expect(table.forced).toBe(true);
  [orgA, orgB] = await Promise.all(['a', 'b'].map(async (label) => {
    const slug = `open-tx-${label}-${suffix}`;
    const { rows } = await admin.query(
      `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
       VALUES ($1, $1, $1, 'free', 'free') RETURNING id`, [slug]);
    await admin.query(INSERT_RUN, [rows[0].id, 'seed']);
    return rows[0].id as string;
  }));
});

afterAll(async () => {
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [[orgA, orgB]]);
  await admin.end();
});

let releases: unknown[];
beforeEach(() => {
  releases = [];
  pool = newPool({ releases });
  errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  process.removeListener('unhandledRejection', onUnhandled);
  errorLog.mockRestore();
  // A test that failed may still hold connections, which end() would wait for: cut those off.
  const ended = Promise.all(pools.splice(0).map((p) => p.end()));
  const timer = setTimeout(() => opened.forEach((client) => {
    client.on('error', () => {});
    (client as unknown as Wire).connection.stream.destroy();
  }), 1_000);
  await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 1_500).unref())]);
  clearTimeout(timer);
  opened.length = 0;
  expect(unhandled).toEqual([]);
});

/** Checks out for workspace A, session-tagged unless `tag` is false. */
async function checkoutA({ tag = true }: { tag?: boolean } = {}): Promise<{ client: PoolClient; pid: number }> {
  const client = await pool.connect();
  if (tag) await client.query(SET_TAG, [orgA]);
  return { client, pid: (await stateOf(client)).pid };
}

describe('the status PostgreSQL reports', () => {
  it('pg passes on I, T and E as the server sees them', async () => {
    const { client, pid } = await checkoutA({ tag: false });
    let status: string | undefined;
    rawOf(client).connection.on('readyForQuery', (message) => { status = message.status; });
    const expectStatus = async (letter: string, state: string) => {
      expect(status).toBe(letter);
      expect(await serverState(pid)).toBe(state);
    };
    await client.query('SELECT 1');
    await expectStatus('I', 'idle');
    await client.query('BEGIN');
    await expectStatus('T', 'idle in transaction');
    await fail(client);
    await until(() => status === 'E', 'E is reported');
    await expectStatus('E', 'idle in transaction (aborted)');
    await client.query('ROLLBACK');
    await expectStatus('I', 'idle');
    // What watching for BEGIN and COMMIT in the query text would get wrong.
    await client.query('SELECT 1; BEGIN');
    await expectStatus('T', 'idle in transaction');
    await client.query('COMMIT AND CHAIN');
    await expectStatus('T', 'idle in transaction');
    await client.query('COMMIT');
    await expectStatus('I', 'idle');
    client.release();
  });

  it('I: an ended transaction keeps the connection, with no query sent on an untagged release', async () => {
    const { client, pid } = await checkoutA({ tag: false });
    for (const end of ['COMMIT', 'ROLLBACK']) {
      await client.query('BEGIN');
      await client.query(end);
    }
    client.release();
    expect(pool.idleCount).toBe(1); // back at once
    const next = await pool.connect();
    expect((await stateOf(next)).pid).toBe(pid);
    await next.query(SET_TAG, [orgA]);
    await next.query('BEGIN');
    await fail(next);
    await next.query('ROLLBACK');
    next.release();
    const last = await pool.connect();
    expect(await stateOf(last)).toEqual({ pid, tag: '' });
    last.release();
    expect(releases).toEqual([undefined, undefined, undefined]);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('a new connection released before any query is asked for its status, then kept', async () => {
    const client = await pool.connect();
    client.release();
    expect(releases).toEqual([]);
    await until(() => releases.length === 1, 'the connection is released');
    expect(releases).toEqual([undefined]);
    expect(pool.idleCount).toBe(1);
    expect(errorLog).not.toHaveBeenCalled();
  });

  const breakages: Array<[string, PoolOptions['tamper']]> = [
    ['is never reported', () => 'drop'],
    ['is missing from the message', (message) => { delete message.status; }],
    ['is not one PostgreSQL has', (message) => { message.status = 'X'; }],
    ['is empty', (message) => { message.status = ''; }],
    ['is null', (message) => { message.status = null; }],
    ['is idle in the wrong case', (message) => { message.status = 'i'; }],
  ];
  it.each(breakages)('unknown: when the status %s, the connection is destroyed, tagged or not', async (_name, tamper) => {
    for (const tag of [false, true]) {
      const target = pool = newPool({ tamper, releases: (releases = []) });
      errorLog.mockClear();
      const { client, pid } = await checkoutA({ tag });
      client.release();
      await until(() => releases.length > 0, 'the connection is released');
      expect(releases).toEqual([expect.any(Error)]);
      expect(target.idleCount).toBe(0);
      expectLogged(UNKNOWN_LINE);
      const next = await target.connect();
      const state = await stateOf(next);
      expect(state.pid).not.toBe(pid);
      expect(state.tag).toBeNull();
      next.release();
      await until(() => releases.length === 2, 'the second connection is released');
    }
  });

  it('unknown: a driver without the event source at all never gets a connection back into the pool', async () => {
    pool.on('connect', (client) => {
      Object.defineProperty((client as unknown as Wire).connection, 'prependListener', { value: undefined });
    });
    const { client, pid } = await checkoutA({ tag: false });
    client.release();
    const next = await pool.connect();
    expect((await stateOf(next)).pid).not.toBe(pid);
    expect(releases).toEqual([expect.any(Error)]);
    expectLogged(UNKNOWN_LINE);
    next.release();
    await until(() => releases.length === 2, 'the second connection is released');
  });

  it.each([['T', T_LINE], [undefined, UNKNOWN_LINE]])('a reset that succeeds but ends with status %s destroys the connection', async (status, line) => {
    let resetting = false;
    pool = newPool({ releases, tamper: (message) => { if (resetting) message.status = status; } });
    const { client, pid } = await checkoutA();
    resetting = true;
    client.release();
    await until(() => releases.length > 0, 'the connection is released');
    resetting = false;
    expect(releases).toEqual([expect.any(Error)]);
    expectLogged(line as string);
    await expectNextWorkspaceIsolated(pool, pid);
  });
});

it('a reset the server refuses on an idle connection destroys it: the tag is still on it', async () => {
  const { client, pid } = await checkoutA();
  const { connection } = rawOf(client);
  const send = connection.query;
  // The server gets a statement that fails in place of the reset.
  connection.query = function (text) {
    send.call(this, text.startsWith("SELECT set_config('app.current_organization_id', ''") ? 'SELECT 1/0' : text);
  };
  client.release();
  await expectNextWorkspaceIsolated(pool, pid);
  expect(errorLog.mock.calls).toEqual([
    ['[DB] Failed to clear tenant tag on release; destroying connection:', 'division by zero'],
  ]);
  expect(releases).toEqual([expect.any(Error), undefined, undefined]);
});

describe('workspace A leaves a transaction open; workspace B is next', () => {
  it('R1: open, session tag', async () => {
    const { client, pid } = await checkoutA();
    const marker = `R1 ${suffix}`;
    await client.query('BEGIN');
    await client.query(INSERT_RUN, [orgA, marker]);
    expect(await serverState(pid)).toBe('idle in transaction');
    client.release();
    expect(releases).toEqual([expect.any(Error)]); // at once, nothing sent
    await expectNextWorkspaceIsolated(pool, pid);
    expect(await committed(marker)).toBe(0);
    expectLogged(T_LINE);
    expect(releases).toEqual([expect.any(Error), undefined, undefined]);
  });

  it('R2: open, session tag, then a user that sets no tag rolls back', async () => {
    const { client, pid } = await checkoutA();
    await client.query('BEGIN');
    client.release();
    const untagged = await pool.connect();
    await untagged.query('BEGIN');
    await untagged.query('ROLLBACK');
    expect(await stateOf(untagged)).toEqual({ pid: expect.any(Number), tag: null });
    untagged.release();
    // Same connection as the untagged user's, so only its tag and A's backend are at stake here.
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged(T_LINE);
  });

  it('R3: open, transaction-local tag: B\'s COMMIT does not commit A\'s abandoned row', async () => {
    const { client, pid } = await checkoutA({ tag: false });
    const marker = `R3 ${suffix}`;
    await client.query('BEGIN');
    await client.query(SET_TAG_LOCAL, [orgA]);
    await client.query(INSERT_RUN, [orgA, marker]);
    client.release();
    await expectNextWorkspaceIsolated(pool, pid);
    expect(await committed(marker)).toBe(0);
    expectLogged(T_LINE);
  });

  it('R4: failed, session tag', async () => {
    const { client, pid } = await checkoutA();
    await client.query('BEGIN');
    await fail(client);
    client.release();
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged(E_LINE);
  });

  it('R5: failed, never tagged', async () => {
    const { client, pid } = await checkoutA({ tag: false });
    await client.query('BEGIN');
    await fail(client);
    await until(async () => (await serverState(pid)) === 'idle in transaction (aborted)', 'the transaction has failed');
    client.release();
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged(E_LINE);
  });

  it('R6: open, then an error in B: neither B nor a third user gets A\'s connection', async () => {
    const { client, pid } = await checkoutA();
    await client.query('BEGIN');
    client.release();
    const b = await pool.connect();
    const bPid = (await stateOf(b)).pid;
    expect(bPid).not.toBe(pid);
    await fail(b);
    b.release();
    const third = await pool.connect();
    await third.query('ROLLBACK');
    expect(await stateOf(third)).toEqual({ pid: bPid, tag: null });
    third.release();
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged(T_LINE);
  });

  it('R7: open; B\'s write through the real request handle survives a later ROLLBACK', async () => {
    const { client, pid } = await checkoutA();
    await client.query('BEGIN');
    client.release();
    const b = await pool.connect();
    await b.query(SET_TAG, [orgB]);
    const { handle, revoke } = createRequestClientHandle(b, orgB, pool);
    const marker = `R7 ${suffix}`;
    expect((await handle.query(INSERT_RUN, [orgB, marker])).rowCount).toBe(1);
    revoke();
    b.release();
    const next = await pool.connect();
    await next.query('BEGIN');
    await next.query('ROLLBACK');
    expect((await stateOf(next)).pid).not.toBe(pid);
    next.release();
    expect(await committed(marker)).toBe(1);
    expectLogged(T_LINE);
  });

  it('R8: a request that disconnects between BEGIN and COMMIT', async () => {
    const { client, pid } = await checkoutA();
    const { handle, revoke } = createRequestClientHandle(client, orgA, pool);
    const marker = `R8 ${suffix}`;
    await handle.query('BEGIN');
    await handle.query(INSERT_RUN, [orgA, marker]);
    revoke();
    client.release();
    await expect(handle.query('COMMIT')).rejects.toMatchObject({ code: 'REQUEST_CONTEXT_RELEASED' });
    await expectNextWorkspaceIsolated(pool, pid);
    expect(await committed(marker)).toBe(0);
    expectLogged(T_LINE);
  });

  it('R9: ROLLBACK sent but not awaited: the connection is waited for and kept, cleared', async () => {
    const { client, pid } = await checkoutA();
    await client.query('BEGIN');
    const rollback = client.query('ROLLBACK');
    client.release();
    const next = await pool.connect();
    expect(await stateOf(next)).toEqual({ pid, tag: '' });
    expect(await visibleOrgs(next)).toEqual([]);
    next.release();
    await rollback;
    expect(errorLog).not.toHaveBeenCalled();
  });

  it.each([true, false])('R10: BEGIN still running at release (tagged: %s): the last reported status is out of date', async (tag) => {
    const { client, pid } = await checkoutA({ tag });
    const begin = client.query('BEGIN');
    client.release();
    expect(releases).toEqual([]); // not decided yet
    await begin;
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged(T_LINE);
    expect(releases).toEqual([expect.any(Error), undefined, undefined]);
  });

  it('R10b: released from a query callback with BEGIN queued behind it', async () => {
    const { client, pid } = await checkoutA({ tag: false });
    await new Promise<void>((resolve) => {
      client.query('SELECT 1', () => { client.release(); resolve(); });
      void client.query('BEGIN');
    });
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged(T_LINE);
  });

  it('R11: a read-only transaction left open', async () => {
    const { client, pid } = await checkoutA({ tag: false });
    await client.query('BEGIN READ ONLY');
    await client.query(SET_TAG_LOCAL, [orgA]);
    client.release();
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged(T_LINE);
  });

  it('a queued query that fails inside the transaction: destroyed with status E once it has', async () => {
    const { client, pid } = await checkoutA();
    await client.query('BEGIN');
    const failing = fail(client);
    client.release();
    await failing;
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged(E_LINE);
    expect(releases).toEqual([expect.any(Error), undefined, undefined]);
  });

  it.each([true, false])('a query stuck in the open transaction (tagged: %s): cut off at the released-query limit, destroyed once', async (tag) => {
    pool = newPool({ releases, releasedQueriesTimeoutMs: 400 });
    const { client, pid } = await checkoutA({ tag });
    await client.query('BEGIN');
    const stuck = client.query('SELECT pg_sleep(1.5)').then(() => 'completed', () => 'ended');
    client.release();
    const next = await pool.connect();
    expect((await stateOf(next)).pid).not.toBe(pid);
    next.release();
    expect(await stuck).toBe('ended');
    // Destroying does not stop the statement on the server; the session ends after it.
    await until(async () => (await serverState(pid)) === undefined, 'the session has ended');
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged('[DB] Queries still on a released connection did not finish within 400 ms; destroying connection');
    expect(releases).toEqual([expect.any(Error), undefined, undefined, undefined]);
  });

  it.each(['COMMIT AND CHAIN', 'COMMIT; BEGIN'])('%s leaves a new transaction open', async (sql) => {
    const { client, pid } = await checkoutA();
    await client.query('BEGIN');
    await client.query(sql);
    client.release();
    await expectNextWorkspaceIsolated(pool, pid);
    expectLogged(T_LINE);
  });

  it('pool.query(\'BEGIN\'): pg-pool\'s own checkout', async () => {
    const { rows } = await pool.query('SELECT pg_backend_pid() AS pid');
    await pool.query('BEGIN');
    await expectNextWorkspaceIsolated(pool, rows[0].pid);
    expectLogged(T_LINE);
  });
});

describe('the real transaction helpers, when their ROLLBACK never reaches the server', () => {
  /** The next connection's ROLLBACK fails on this side only: the transaction stays open. */
  function breakRollback(target: Pool): { pid?: number } {
    const seen: { pid?: number } = {};
    target.once('connect', (client) => {
      seen.pid = (client as unknown as { processID: number }).processID;
      const query = client.query as (...args: unknown[]) => unknown;
      client.query = function (this: PoolClient, ...args: unknown[]) {
        return args[0] === 'ROLLBACK' ? Promise.reject(new Error('rollback not sent')) : query.apply(this, args);
      } as unknown as PoolClient['query'];
    });
    return seen;
  }

  it('withOrgTransaction ignores the failure and releases: destroyed', async () => {
    const seen = breakRollback(pool);
    const marker = `helper S ${suffix}`;
    await expect(withOrgTransaction(pool, orgA, async (client) => {
      await client.query(INSERT_RUN, [orgA, marker]);
      throw new Error('caller failed');
    })).rejects.toThrow('caller failed');
    await expectNextWorkspaceIsolated(pool, seen.pid as number);
    expect(await committed(marker)).toBe(0);
    expectLogged(T_LINE);
  });

  it('createBulk rethrows the failure and releases: destroyed', async () => {
    mockPools.app = pool;
    const seen = breakRollback(pool);
    const invalid = {} as Parameters<CostRecommendationsRepository['createBulk']>[0][number];
    await expect(new CostRecommendationsRepository().createBulk([invalid], orgA)).rejects.toThrow('rollback not sent');
    await expectNextWorkspaceIsolated(pool, seen.pid as number);
    expect(errorLog.mock.calls).toEqual([[expect.stringMatching(/released inside a transaction \(status [TE]\)/)]]);
  });
});

describe('what destroying does', () => {
  it('frees a session advisory lock the open transaction\'s connection held (a ROLLBACK would not)', async () => {
    const { client, pid } = await checkoutA();
    const key = Math.floor(Math.random() * 2 ** 31);
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_lock($1)', [key]);
    client.release();
    await until(async () => (await serverState(pid)) === undefined, 'the session has ended');
    const { rows } = await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = $1", [key]);
    expect(rows[0].n).toBe(0);
  });

  it('a second release still throws, and destroys nothing twice', async () => {
    const { client } = await checkoutA();
    await client.query('BEGIN');
    client.release();
    expect(() => client.release()).toThrow('Release called on client which has already been released to the pool.');
    expect(releases).toHaveLength(1);
  });

  it('a whole pool released inside transactions at once recovers', async () => {
    const size = 10;
    pool = newPool({ max: size, releases });
    const clients = await Promise.all(Array.from({ length: size }, () => checkoutA()));
    await Promise.all(clients.map(({ client }) => client.query('BEGIN')));
    clients.forEach(({ client }) => client.release());
    const next = await Promise.all(Array.from({ length: size }, async () => {
      const client = await pool.connect();
      return { client, ...(await stateOf(client)) };
    }));
    expect(pool.totalCount).toBe(size);
    const old = new Set(clients.map(({ pid }) => pid));
    for (const { client, pid, tag } of next) {
      expect(old.has(pid)).toBe(false);
      expect(tag).toBeNull();
      client.release();
    }
    expect(pool.idleCount).toBe(size);
    expect(releases.filter(Boolean)).toHaveLength(size);
  });
});
