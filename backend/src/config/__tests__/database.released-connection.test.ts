/**
 * A released database connection cannot be used again (leaseHandle in
 * config/database.ts, H1d). pg-pool hands every borrower the same client object,
 * so code that kept its connection after release() could read, write and re-tag
 * the next workspace's connection, or release it from under that workspace.
 *
 * Workspace A releases and then uses its connection again; workspace B is next.
 * Every connection is a real PostgreSQL one running as the application's own
 * non-superuser role against cost_analysis_runs, whose row security is forced.
 * Pools have max: 1, so B's connection is A's (same pg_backend_pid()) unless that
 * one was destroyed. "Nothing was sent" is checked on the socket.
 */
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { Client, Pool, PoolClient, Query } from 'pg';
import ts from 'typescript';
import { ConnectionReleasedError, installTenantTagReset, requestContext, pool as appPool } from '../database';
import { WeeklySummaryRepository } from '../../repositories/weekly-summary.repository';
import { withOrgTransaction, withUntaggedClient } from '../../services/github-app/db';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';
import { rawClients, type Wire } from './helpers/raw-client';

jest.setTimeout(15_000);

const DB = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
};
const ROLE = 'devcontrol';
const admin = new Pool({ ...DB, max: 2 });
const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

const SET_TAG = "SELECT set_config('app.current_organization_id', $1, false)";
const INSERT_RUN = "INSERT INTO cost_analysis_runs (organization_id, status, error_message) VALUES ($1, 'running', $2)";
const REFUSED = { name: 'ConnectionReleasedError', code: 'CONNECTION_RELEASED', message: 'Database connection used after it was released; nothing was sent' };
const REFUSAL_LINE = /^\[ErrorReference\] reference=DC-[A-Z]{12} surface=database\.released_connection code=internal time=\S+ route=none org=withheld detail=ConnectionReleasedError \(code=CONNECTION_RELEASED\) at /;

let orgA: string;
let orgB: string;
let pool: Pool;
const pools: Pool[] = [];
/** pg's own client of every connection opened for the current test. */
let opened: PoolClient[] = [];
/** Everything written to any connection of `pool`, in order. */
let sent: string[];
let raw: (handle: PoolClient) => ReturnType<ReturnType<typeof rawClients>>;
let errorLog: jest.SpyInstance;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

function newPool({ max = 1, releasedQueriesTimeoutMs }: { max?: number; releasedQueriesTimeoutMs?: number } = {}): Pool {
  const target = new Pool({ ...DB, max, options: `-c role=${ROLE}` });
  target.on('connect', (client) => {
    opened.push(client);
    const { stream } = (client as unknown as Wire).connection;
    const write = stream.write;
    stream.write = function (...args: unknown[]) {
      sent.push(String(args[0]));
      return write.apply(this, args);
    };
  });
  raw = rawClients(target);
  pools.push(target);
  return installTenantTagReset(target, releasedQueriesTimeoutMs);
}

async function stateOf(client: Pick<PoolClient, 'query'>): Promise<{ pid: number; tag: string }> {
  return (await client.query("SELECT pg_backend_pid() AS pid, COALESCE(current_setting('app.current_organization_id', true), '') AS tag")).rows[0];
}

/** The organizations whose rows `client` can read, with no filter in the query. */
async function visibleOrgs(client: Pick<PoolClient, 'query'>): Promise<string[]> {
  return (await client.query('SELECT DISTINCT organization_id AS id FROM cost_analysis_runs')).rows.map((row) => row.id);
}

async function committed(marker: string): Promise<string[]> {
  return (await admin.query('SELECT organization_id AS id FROM cost_analysis_runs WHERE error_message = $1', [marker])).rows.map((row) => row.id);
}

/** Checks out for `org` and tags the connection. */
async function checkout(org: string, target: Pool = pool): Promise<{ client: PoolClient; pid: number }> {
  const client = await target.connect();
  await client.query(SET_TAG, [org]);
  return { client, pid: (await stateOf(client)).pid };
}

/** `late` is refused, and the socket carries nothing more for it. */
async function expectRefused(late: () => unknown): Promise<void> {
  const before = sent.length;
  await expect(Promise.resolve().then(late)).rejects.toMatchObject(REFUSED);
  expect(sent.slice(before)).toEqual([]);
}

/** `late` (a release or a destroy) does nothing: no throw, nothing sent, the pool as it was. */
function expectIgnored(late: () => unknown): void {
  const state = () => [sent.length, pool.totalCount, pool.idleCount, pool.waitingCount];
  const before = state();
  expect(late()).toBeUndefined();
  expect(state()).toEqual(before);
}

/** B holds a connection: its own tag, its own rows, no way to A's, and what it writes is saved. */
async function expectIsolatedAndWriting(client: PoolClient, pid: number): Promise<void> {
  expect(await stateOf(client)).toEqual({ pid, tag: orgB });
  expect(await visibleOrgs(client)).toEqual([orgB]);
  await expect(client.query(INSERT_RUN, [orgA, 'B wrote A'])).rejects.toMatchObject({ code: '42501' });
  const own = `B own ${randomUUID()}`;
  await client.query(INSERT_RUN, [orgB, own]);
  expect(await committed(own)).toEqual([orgB]);
}

beforeAll(async () => {
  await ensureSharedFixtureTable(admin, 'aws_accounts'); // the weekly email reads which account it is about (M8 V1-B)
  await admin.query(`GRANT SELECT ON aws_accounts TO ${ROLE}`); // as in production; the fixture table is made without it
  // Row security must bind here, or nothing below means anything.
  const { rows: [role] } = await admin.query('SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = $1', [ROLE]);
  expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  const { rows: [table] } = await admin.query("SELECT relforcerowsecurity AS forced FROM pg_class WHERE oid = 'cost_analysis_runs'::regclass");
  expect(table.forced).toBe(true);
  [orgA, orgB] = await Promise.all(['a', 'b'].map(async (label) => {
    const { rows } = await admin.query(
      `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
       VALUES ($1, $1, $1, 'free', 'free') RETURNING id`, [`released-${label}-${suffix}`]);
    await admin.query(INSERT_RUN, [rows[0].id, 'seed']);
    return rows[0].id as string;
  }));
});

afterAll(async () => {
  await admin.query('DELETE FROM organizations WHERE id = ANY($1)', [[orgA, orgB]]);
  await admin.end();
  await appPool.end();
});

beforeEach(() => {
  sent = [];
  pool = newPool();
  errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  process.removeListener('unhandledRejection', onUnhandled);
  jest.restoreAllMocks();
  // A failed test may still hold connections, which end() would wait for: cut those off,
  // or their open transactions would hold up every later test and the exit.
  const ended = Promise.all(pools.splice(0).map((p) => p.end()));
  const timer = setTimeout(() => opened.forEach((client) => {
    client.on('error', () => {});
    (client as unknown as Wire).connection.stream.destroy();
  }), 500);
  await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 1_000).unref())]);
  clearTimeout(timer);
  opened = [];
  expect(unhandled).toEqual([]);
});

/** Every way to add a listener. */
const ADDING = ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener'] as const;
const addBy = (client: PoolClient, method: typeof ADDING[number], listener: (notice: unknown) => void): unknown =>
  (client as unknown as Record<string, (event: string, listener: (notice: unknown) => void) => unknown>)[method]('notice', listener);

/** Every public method pg's client has, by its own prototype chain, and the ones only its types name. */
const PG_METHODS = (() => {
  const names = new Set(['release', 'copyFrom', 'copyTo', 'pauseDrain', 'resumeDrain']);
  // Up to, and without, Object.prototype (jest's own differs from the one Node's EventEmitter has).
  for (let at = Client.prototype as object; Object.getPrototypeOf(at) !== null; at = Object.getPrototypeOf(at)) {
    for (const name of Object.getOwnPropertyNames(at)) {
      if (name !== 'constructor' && !name.startsWith('_') && typeof (at as Record<string, unknown>)[name] === 'function') names.add(name);
    }
  }
  return [...names].sort();
})();

/** What the late code runs. The first four are the plan's reproductions. */
const LATE_QUERIES: Array<[string, () => [string, unknown[]?]]> = [
  ['reads with no filter', () => ['SELECT organization_id FROM cost_analysis_runs']],
  ['changes rows with no filter', () => ["UPDATE cost_analysis_runs SET error_message = 'changed by A'"]],
  ['sets its own tag', () => [SET_TAG, [orgA]]],
  ['rolls back', () => ['ROLLBACK']],
  ['begins a transaction', () => ['BEGIN']],
];

describe('(a) used again while the tag reset is still running', () => {
  it.each(LATE_QUERIES)('A %s: refused, and B gets the connection cleared', async (_name, late) => {
    const { client, pid } = await checkout(orgA);
    client.release();
    expect(pool.idleCount).toBe(0); // the reset is running
    await expectRefused(() => client.query(...late()));

    const b = await pool.connect();
    expect(await stateOf(b)).toEqual({ pid, tag: '' });
    expect(await visibleOrgs(b)).toEqual([]);
    await b.query(SET_TAG, [orgB]);
    await expectIsolatedAndWriting(b, pid);
    b.release();
  });
});

describe('(b) used again after the connection was lent to workspace B', () => {
  it.each(LATE_QUERIES)('A %s: refused, and B is untouched', async (_name, late) => {
    const { client, pid } = await checkout(orgA);
    client.release();
    const b = (await checkout(orgB)).client;
    const marker = `B in a transaction ${randomUUID()}`;
    await b.query('BEGIN');
    await b.query(INSERT_RUN, [orgB, marker]);
    await expectRefused(() => client.query(...late()));
    await b.query('COMMIT');
    expect(await committed(marker)).toEqual([orgB]);
    await expectIsolatedAndWriting(b, pid);
    b.release();
    expect(await committed('changed by A')).toEqual([]);
  });

  it.each([['release()', undefined], ['release(error)', new Error('late')], ['release(true)', true]] as const)(
    'A calls %s a second time: nothing happens; B keeps its connection, and a third user has to wait', async (_name, argument) => {
      const { client, pid } = await checkout(orgA);
      client.release();
      const b = (await checkout(orgB)).client;
      expectIgnored(() => client.release(argument as Error));
      let third: PoolClient | undefined;
      const waiting = pool.connect().then((lent) => { third = lent; });
      await expectIsolatedAndWriting(b, pid);
      expect(third).toBeUndefined();
      expect([pool.totalCount, pool.idleCount, pool.waitingCount]).toEqual([1, 0, 1]);
      b.release(); // B's own release is still its first
      await waiting;
      expect(await stateOf(third!)).toEqual({ pid, tag: '' });
      third!.release();
    });

  it('A destroys the socket: nothing happens; B keeps its connection', async () => {
    const { client, pid } = await checkout(orgA);
    client.release();
    const b = (await checkout(orgB)).client;
    expectIgnored(() => (client as unknown as Wire).connection.stream.destroy());
    await expectIsolatedAndWriting(b, pid);
    b.release();
  });

  it('a listener A left on hears nothing of B\'s session, and adding one does nothing', async () => {
    const { client } = await checkout(orgA);
    const heard: unknown[] = [];
    const listener = (notice: unknown) => heard.push(notice);
    expect(client.on('notice', listener)).toBe(client);
    expect(client.once('notice', listener)).toBe(client);
    await client.query("DO $$ BEGIN RAISE NOTICE 'one'; END $$");
    expect(heard).toHaveLength(2); // both were on
    client.on('notice', listener);
    client.release();
    const b = (await checkout(orgB)).client;
    expect(raw(b).listenerCount('notice')).toBe(0);
    for (const method of ADDING) {
      const before = sent.length;
      expect(addBy(client, method, listener)).toBe(client); // chains, as EventEmitter's does
      expect(sent.slice(before)).toEqual([]);
    }
    expect(raw(b).listenerCount('notice')).toBe(0);
    expect(errorLog.mock.calls).toEqual([[expect.stringMatching(REFUSAL_LINE)]]);
    await b.query("DO $$ BEGIN RAISE NOTICE 'two'; END $$");
    expect(heard).toHaveLength(2);
    b.release();
  });

  it('A cannot take off a listener of B\'s', async () => {
    const { client } = await checkout(orgA);
    client.release();
    const b = (await checkout(orgB)).client;
    const listener = () => {};
    b.on('notice', listener);
    client.removeListener('notice', listener);
    client.off('notice', listener);
    expect(b.listenerCount('notice')).toBe(1);
    b.release();
  });
});

describe('a listener written with `function` (review M1)', () => {
  /** What `method` gives such a listener on A's checkout: its `this` and its arguments, for an event that carries pg's own client. */
  async function given(client: PoolClient, method: typeof ADDING[number]): Promise<{ self: PoolClient; args: unknown[] }> {
    let got: { self: PoolClient; args: unknown[] } | undefined;
    addBy(client, method, function (this: PoolClient, ...args: unknown[]) { got ??= { self: this, args }; });
    const own = raw(client);
    (own as unknown as { emit(event: string, ...args: unknown[]): boolean }).emit('notice', own, 'text');
    return got!;
  }

  it.each(ADDING)('%s: gets the handle as `this` and in place of pg\'s client; both are useless after the release', async (method) => {
    const { client, pid } = await checkout(orgA);
    const { self, args } = await given(client, method);
    // toBe on a mismatch would print the client, its password included.
    expect([self === client, args[0] === client, args[1]]).toEqual([true, true, 'text']);
    client.release();
    const b = (await checkout(orgB)).client;
    for (const kept of [self, args[0] as PoolClient]) {
      for (const [, late] of LATE_QUERIES) await expectRefused(() => kept.query(...late()));
      expectIgnored(() => kept.release());
      expectIgnored(() => kept.release(new Error('late')));
      await expectIsolatedAndWriting(b, pid);
    }
    b.release();
  });

  it.each(ADDING)('%s: a real notice, and a saved `this` used while the tag reset is still running', async (method) => {
    const { client, pid } = await checkout(orgA);
    const saved: PoolClient[] = [];
    addBy(client, method, function (this: PoolClient) { saved.push(this); });
    await client.query("DO $$ BEGIN RAISE NOTICE 'one'; END $$");
    client.release();
    expect(pool.idleCount).toBe(0); // the reset is running
    await expectRefused(() => saved[0].query(SET_TAG, [orgA]));
    const b = await pool.connect();
    expect(await stateOf(b)).toEqual({ pid, tag: '' });
    expect(await visibleOrgs(b)).toEqual([]);
    await b.query(SET_TAG, [orgB]);
    await expectIsolatedAndWriting(b, pid);
    b.release();
  });

  it.each(ADDING)('%s: is taken off by the function it was added with', async (method) => {
    const { client } = await checkout(orgA);
    const listener = jest.fn();
    for (const off of ['off', 'removeListener'] as const) {
      addBy(client, method, listener);
      expect(client.listenerCount('notice')).toBe(1);
      client[off]('notice', listener);
      expect(client.listenerCount('notice')).toBe(0);
    }
    await client.query("DO $$ BEGIN RAISE NOTICE 'one'; END $$");
    expect(listener).not.toHaveBeenCalled();
    client.release();
  });

  it('order, listening once and removal are as on pg\'s own client', async () => {
    const { client } = await checkout(orgA);
    const emitter = new EventEmitter();
    const run = (target: EventEmitter, emit: () => void): string[] => {
      const calls: string[] = [];
      const [a, b, c] = ['a', 'b', 'c'].map((name) => () => { calls.push(name); });
      const nested = () => { calls.push('nested'); emit(); };
      target.on('notice', a).once('notice', b).prependListener('notice', b).prependOnceListener('notice', c).once('notice', nested).on('notice', c);
      emit();
      calls.push('|');
      emit();
      target.on('notice', b).removeListener('notice', b);
      calls.push('|');
      emit();
      target.removeListener('notice', b).removeListener('notice', b).removeListener('notice', a);
      calls.push('|');
      emit();
      return calls;
    };
    const own = raw(client) as unknown as EventEmitter;
    expect(run(client as unknown as EventEmitter, () => own.emit('notice'))).toEqual(run(emitter, () => emitter.emit('notice')));
    expect(() => client.on('notice', undefined as never)).toThrow(TypeError);
    client.release();
  });
});

describe('queries issued before the release', () => {
  it('finish and are saved, and B gets the connection only then', async () => {
    const { client, pid } = await checkout(orgA);
    const markers = [1, 2, 3].map((n) => `before ${n} ${randomUUID()}`);
    const slow = client.query('SELECT pg_sleep(0.2)');
    const writes = markers.map((marker) => client.query(INSERT_RUN, [orgA, marker]));
    client.release();
    await expectRefused(() => client.query(SET_TAG, [orgA]));
    const b = (await checkout(orgB)).client;
    for (const marker of markers) expect(await committed(marker)).toEqual([orgA]);
    await slow;
    expect((await Promise.all(writes)).map((result) => result.rowCount)).toEqual([1, 1, 1]);
    await expectIsolatedAndWriting(b, pid);
    b.release();
  });

  it('a step that continues after its query, once released, is refused', async () => {
    const { client } = await checkout(orgA);
    const work = client.query('SELECT pg_sleep(0.05)').then(() => client.query(SET_TAG, [orgA]));
    const outcome = work.then(() => 'ran', (error: unknown) => error);
    client.release();
    const b = (await checkout(orgB)).client;
    expect(await outcome).toMatchObject(REFUSED);
    expect((await stateOf(b)).tag).toBe(orgB);
    b.release();
  });
});

describe('switched off on every release path', () => {
  /** After a release that destroys: A is refused with our error (not pg's), and B is on a new connection. */
  async function expectOffAndReplaced(client: PoolClient, pid: number): Promise<void> {
    await expectRefused(() => client.query('SELECT 1'));
    expectIgnored(() => client.release());
    const b = await checkout(orgB);
    expect(b.pid).not.toBe(pid);
    await expectRefused(() => client.query(SET_TAG, [orgA]));
    expectIgnored(() => client.release(true));
    await expectIsolatedAndWriting(b.client, b.pid);
    b.client.release();
  }

  it.each([['an error', new Error('caller failed')], ['true', true]] as const)('release(%s)', async (_name, argument) => {
    const { client, pid } = await checkout(orgA);
    client.release(argument as Error);
    await expectOffAndReplaced(client, pid);
  });

  it('released inside a transaction (H1c)', async () => {
    const { client, pid } = await checkout(orgA);
    await client.query('BEGIN');
    client.release();
    await expectOffAndReplaced(client, pid);
  });

  it('the tag reset fails', async () => {
    const { client, pid } = await checkout(orgA);
    const { connection } = raw(client);
    const send = connection.query;
    connection.query = function (text) {
      send.call(this, text.startsWith("SELECT set_config('app.current_organization_id', ''") ? 'SELECT 1/0' : text);
    };
    client.release();
    await expectOffAndReplaced(client, pid);
  });

  it('the tag reset passes its 2 s limit (H1b)', async () => {
    const { client, pid } = await checkout(orgA);
    const { connection } = raw(client);
    const send = connection.query;
    connection.query = function (text) {
      send.call(this, text.startsWith("SELECT set_config('app.current_organization_id', ''") ? 'SELECT pg_sleep(4)' : text);
    };
    client.release();
    await expectOffAndReplaced(client, pid);
  });

  it('a query left running passes the released-query limit (H1b)', async () => {
    pool = newPool({ releasedQueriesTimeoutMs: 200 });
    const { client, pid } = await checkout(orgA);
    const stuck = client.query('SELECT pg_sleep(1)').then(() => 'completed', () => 'ended');
    client.release();
    await expectOffAndReplaced(client, pid);
    expect(await stuck).toBe('ended');
  });

  it('the raw release itself throws', async () => {
    const target = new Pool({ ...DB, max: 1 });
    target.on('connect', (client) => opened.push(client));
    pools.push(target);
    const connect = target.connect.bind(target) as () => Promise<PoolClient>;
    target.connect = (async () => {
      const client = await connect();
      const release = client.release;
      client.release = () => { release(true); throw new Error('pool failed'); };
      return client;
    }) as Pool['connect'];
    const client = await installTenantTagReset(target).connect();
    expect(() => client.release(true)).toThrow('pool failed');
    await expect(client.query('SELECT 1')).rejects.toMatchObject(REFUSED);
  });
});

describe('every way to a connection', () => {
  it('connect(callback): the client and its done() are one checkout, switched off together', async () => {
    const lent = await new Promise<{ client: PoolClient; done: (release?: any) => void }>((resolve, reject) => {
      pool.connect((error, client, done) => (error || !client ? reject(error) : resolve({ client, done })));
    });
    const { pid } = await stateOf(lent.client);
    lent.done();
    const b = (await checkout(orgB)).client;
    await expectRefused(() => lent.client.query(SET_TAG, [orgA]));
    expectIgnored(() => lent.done());
    expectIgnored(() => lent.client.release());
    await expectIsolatedAndWriting(b, pid);
    b.release();
  });

  it('pool.query(), promise and callback form, works and releases as before', async () => {
    expect((await pool.query('SELECT $1::int AS n', [1])).rows).toEqual([{ n: 1 }]);
    const n = await new Promise((resolve, reject) => {
      pool.query('SELECT $1::int AS n', [2], (error, result) => (error ? reject(error) : resolve(result.rows[0].n)));
    });
    expect(n).toBe(2);
    await expect(pool.query('SELECT 1/0')).rejects.toMatchObject({ code: '22012' });
    expect((await pool.query('SELECT 3 AS n')).rows).toEqual([{ n: 3 }]);
  });

  it('the ambient connection of a scan: a pool.query() left behind is refused', async () => {
    const { client, pid } = await checkout(orgA);
    let late: () => Promise<unknown> = () => Promise.resolve();
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => { open = resolve; });
    await requestContext.run(client, async () => {
      expect((await appPool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid).toBe(pid);
      const detached = gate.then(() => appPool.query(SET_TAG, [orgA]));
      detached.catch(() => undefined);
      late = () => detached;
    });
    client.release();
    const b = (await checkout(orgB)).client;
    await expectRefused(() => { open(); return late(); });
    await expectIsolatedAndWriting(b, pid);
    b.release();
  });

  const helpers: Array<[string, (work: (client: PoolClient) => Promise<unknown>) => Promise<unknown>]> = [
    ['withOrgTransaction', (work) => withOrgTransaction(pool, orgA, work)],
    ['withUntaggedClient', (work) => withUntaggedClient(pool, work)],
    ['WeeklySummaryRepository.withOrganizationClient', (work) => new WeeklySummaryRepository(pool).withOrganizationClient(orgA, work)],
  ];
  it.each(helpers)('%s: work its callback left behind is refused, whether the callback finished or failed', async (_name, run) => {
    for (const fails of [false, true]) {
      let kept: PoolClient | undefined;
      await run(async (client) => {
        kept = client;
        if (fails) throw new Error('caller failed');
      }).catch(() => undefined);
      const { client: b, pid } = await checkout(orgB);
      await expectRefused(() => kept!.query(SET_TAG, [orgA]));
      await expectIsolatedAndWriting(b, pid);
      b.release();
    }
  });

  it('an object built on the client (scan-lease.ts withClientTimeout) goes through the handle', async () => {
    const { client, pid } = await checkout(orgA);
    const guarded = Object.create(client) as PoolClient;
    guarded.query = ((...args: Parameters<PoolClient['query']>) => client.query(...args)) as unknown as PoolClient['query'];
    expect((await stateOf(guarded)).pid).toBe(pid);
    guarded.release();
    const b = (await checkout(orgB)).client;
    await expectRefused(() => guarded.query(SET_TAG, [orgA]));
    expectIgnored(() => guarded.release());
    await expectIsolatedAndWriting(b, pid);
    b.release();
  });
});

describe('the handle', () => {
  it('leads to pg\'s client, connection or pool by no property, prototype or return value', async () => {
    const { client } = await checkout(orgA);
    const secret = raw(client);
    const forbidden = new Set<unknown>([secret, secret.connection, secret.connection.stream, secret.query, pool]);
    const seen = new Set<unknown>();
    const walk = (value: unknown, at: string) => {
      if (value === null || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) return;
      if (forbidden.has(value)) throw new Error(`the handle leads to pg's own objects at ${at}`);
      if (value === Object.prototype || value === Function.prototype) return;
      seen.add(value);
      for (const key of Reflect.ownKeys(value)) {
        if (typeof value === 'function' && (key === 'caller' || key === 'arguments')) continue;
        walk((value as Record<PropertyKey, unknown>)[key], `${at}.${String(key)}`);
      }
      walk(Object.getPrototypeOf(value), `${at}.__proto__`);
    };
    walk(client, 'client');
    expect(seen.size).toBeGreaterThan(8); // it did look
    const listener = () => {};
    for (const returned of [client.on('notice', listener), client.once('notice', listener), client.off('notice', listener), client.removeListener('notice', listener)]) {
      expect(returned).toBe(client);
    }
    client.release();
  });

  it('takes no query object that keeps the connection, and sends nothing for one', async () => {
    const { client, pid } = await checkout(orgA);
    const before = sent.length;
    expect(() => client.query(new Query('SELECT 1') as never)).toThrow(TypeError);
    expect(sent.slice(before)).toEqual([]);
    expect((await stateOf(client)).pid).toBe(pid);
    client.release();
  });

  it('callback forms get the refusal in the callback, not at once', async () => {
    const { client } = await checkout(orgA);
    client.release();
    const before = sent.length;
    for (const start of [
      (cb: (error: Error) => void) => client.query('SELECT 1', cb),
      (cb: (error: Error) => void) => client.query(SET_TAG, [orgA], cb),
      (cb: (error: Error) => void) => (client.query as (config: unknown) => void)({ text: 'SELECT 1', callback: cb }),
    ]) {
      let calledYet = false;
      const error = await new Promise<Error>((resolve) => {
        start((failure) => { expect(calledYet).toBe(true); resolve(failure); });
        calledYet = true;
      });
      expect(error).toMatchObject(REFUSED);
    }
    (await pool.connect()).release();
    expect(sent.slice(before).filter((text) => text.includes('SELECT 1') || text.includes(orgA))).toEqual([]);
  });

  it('the log gets one line per checkout, with a reference and the place of the late call, and no workspace, SQL or host', async () => {
    const { client } = await checkout(orgA);
    client.release();
    async function theLateCaller() {
      await client.query(SET_TAG, [orgA]);
    }
    const errors = await Promise.all([1, 2, 3].map(() => theLateCaller().catch((error: unknown) => error)));
    expect(errors[0]).toBeInstanceOf(ConnectionReleasedError);
    expect(errorLog.mock.calls).toEqual([[expect.stringMatching(REFUSAL_LINE)]]);
    const [[line]] = errorLog.mock.calls;
    expect(line).toContain('theLateCaller');
    for (const secret of [orgA, orgB, 'set_config', 'SELECT', DB.host, DB.database]) expect(line).not.toContain(secret);
  });
});

it('late releases and destroys of one checkout are logged once between them, with a reference and no workspace', async () => {
  const { client } = await checkout(orgA);
  client.release();
  const { stream } = (client as unknown as Wire).connection;
  for (const late of [() => client.release(), () => client.release(new Error(orgA)), () => stream.destroy(), () => client.release(true)]) expectIgnored(late);
  expect(errorLog.mock.calls).toEqual([[expect.stringMatching(REFUSAL_LINE)]]);
  for (const secret of [orgA, orgB, 'nothing was sent', DB.host]) expect(errorLog.mock.calls[0][0]).not.toContain(secret);
});

describe('every public method of pg\'s client, on a released handle', () => {
  it('the list is pg\'s own', () => {
    expect(PG_METHODS).toEqual(expect.arrayContaining([...ADDING, 'query', 'release', 'end', 'connect', 'escapeLiteral', 'removeAllListeners']));
  });

  it.each(PG_METHODS.filter((method) => method !== 'query'))('%s(): no throw, nothing sent, the pool and B as they were', async (method) => {
    const { client, pid } = await checkout(orgA);
    client.release();
    const b = (await checkout(orgB)).client;
    const listeners = () => raw(b).eventNames().map((event) => [event, raw(b).listenerCount(event)]);
    const state = () => [sent.length, pool.totalCount, pool.idleCount, pool.waitingCount, listeners()];
    const before = state();
    const call = (client as unknown as Record<string, (...args: unknown[]) => unknown>)[method];
    for (const args of [[], ['notice', () => {}]]) await call.apply(client, args);
    expect(state()).toEqual(before);
    // Taking listeners off or counting them after a release is ordinary clean-up.
    const lines = ['off', 'removeListener', 'listenerCount'].includes(method) ? [] : [[expect.stringMatching(REFUSAL_LINE)]];
    expect(errorLog.mock.calls).toEqual(lines);
    await expectIsolatedAndWriting(b, pid);
    b.release();
  });

  it('until the release, each way to add a listener works, and the ones a handle lacks say so', async () => {
    const { client } = await checkout(orgA);
    let heard = 0;
    for (const method of ADDING) addBy(client, method, () => { heard += 1; });
    await client.query("DO $$ BEGIN RAISE NOTICE 'one'; END $$");
    expect(heard).toBe(ADDING.length);
    await client.query("DO $$ BEGIN RAISE NOTICE 'two'; END $$");
    expect(heard).toBe(ADDING.length + 3); // two of them listen once
    expect(() => (client as unknown as Client).end()).toThrow('end() is not available on a pooled connection');
    client.release();
    const b = (await checkout(orgB)).client;
    expect(raw(b).listenerCount('notice')).toBe(0);
    b.release();
  });
});

describe.each(['listeners', 'rawListeners'] as const)('%s() on a handle gives nothing of what is on pg\'s client (re-check L2)', (method) => {
  /** The events pg's client has, and an emitter's own two. */
  const EVENTS = ['notice', 'notification', 'drain', 'error', 'end', 'connect', 'newListener', 'removeListener'];
  const ask = (client: PoolClient, event: string): unknown => (client as unknown as Record<string, (event: string) => unknown>)[method](event);
  const own = (client: PoolClient) => raw(client) as unknown as EventEmitter;

  /** A checkout with, for every event, a listener directly on pg's client and one added through the handle. */
  async function listenedTo(): Promise<PoolClient> {
    const { client } = await checkout(orgA);
    for (const event of EVENTS) {
      own(client).on(event, () => {});
      client.on(event as 'end', () => {});
      expect(own(client)[method](event).length).toBeGreaterThanOrEqual(2); // there is something to give away
    }
    return client;
  }

  it('before the release it throws, for every event', async () => {
    const client = await listenedTo();
    for (const event of EVENTS) expect(() => ask(client, event)).toThrow(`${method}() is not available on a pooled connection`);
    client.release();
  });

  it('after the release it is empty, for every event: during the reset, while B holds the connection, and once it is idle', async () => {
    const client = await listenedTo();
    const expectEmpty = () => {
      for (const event of EVENTS) {
        expect(own(client)[method](event).length).toBeGreaterThanOrEqual(1);
        expect(ask(client, event)).toEqual([]);
      }
    };
    client.release();
    expect(pool.idleCount).toBe(0); // the reset is running
    expectEmpty();
    const { client: b } = await checkout(orgB);
    for (const event of EVENTS) b.on(event as 'end', () => {});
    expectEmpty();
    const idle = new Promise((resolve) => pool.once('release', resolve));
    b.release();
    await idle;
    expect(pool.idleCount).toBe(1); // pg-pool's own error listener is on it now
    expectEmpty();
  });
});

describe('static: no code outside config/database.ts can hold pg\'s own client', () => {
  const SRC = path.join(__dirname, '..', '..');

  /**
   * Reported, as "line: rule". What it catches: a pool event listener (its argument is
   * pg's client), whatever the pool is called there, or an event name the scan cannot
   * read on something it knows to be a pool; the same two through `once` and `on` of
   * Node's events module, under any name this file gives them; a cursor, stream or COPY library, a Query object, and work started
   * side by side directly inside a function that was handed a client. What it cannot
   * see: a client passed on through a variable or another function, or a promise
   * nobody awaits. Those are refused at run time.
   *
   * Known limits: pool listeners it does not see, and nothing at run time stops, since
   * they get pg's own client (H1d re-check, L1). Do not write these:
   *   - a computed method: pool['on'](...), source['on'](...)
   *   - `on` taken off the pool or called through something else: pool.on.call / .apply /
   *     .bind, const { on } = pool, const add = pool.on, EventEmitter.prototype.on.call(pool,
   *     ...), Reflect.apply; and the same around events.once and events.on
   *   - on something not recognised as a pool, an event name that is not a plain literal: a
   *     variable, 'acq' + 'uire', <any>'acquire', 'acquire' satisfies string, ...args
   *   - all arguments spread into a helper, once(...args), even with a pool in them
   *   - a helper under another name that comes from another module (a re-export, p-event,
   *     node:stream, a class that extends EventEmitter), or by a way other than an import,
   *     a require, a plain variable or an assignment: an object or class property, a default
   *     parameter, a nested destructuring, a conditional, import x = events.once,
   *     import('events').then(...), process.getBuiltinModule, a computed module or method name
   *   - pool.emit replaced, or pool.options.verify set
   *   - pool.on('error', (error, client) => ...): allowed; pg-pool has already removed
   *     that client
   *   - .js files, tests, and config/database.ts itself: not scanned
   */
  function violations(source: string): string[] {
    const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const report = (node: ts.Node, rule: string) =>
      found.push(`${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${rule}`);
    /** Without parentheses, casts and `!`. */
    const bare = (node: ts.Expression): ts.Expression =>
      ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ? bare(node.expression) : node;
    /** Names in this file that hold a pool: typed as one, or set from one (added below until nothing changes). */
    const poolNames = new Set<string>();
    const isPool = (value: ts.Expression): boolean => {
      const node = bare(value);
      if (ts.isNewExpression(node)) return /^(pg\.)?Pool$/.test(node.expression.getText(file));
      const name = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isIdentifier(node) ? node.text : '';
      return /pool$/i.test(name) || poolNames.has(name);
    };
    const findPools = (node: ts.Node): void => {
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node))
        && ((node.type && /\bPool\b/.test(node.type.getText(file))) || (!ts.isPropertySignature(node) && node.initializer && isPool(node.initializer)))) {
        poolNames.add(node.name.getText(file));
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isPool(node.right)) {
        const target = bare(node.left);
        poolNames.add(ts.isPropertyAccessExpression(target) ? target.name.text : target.getText(file));
      }
      ts.forEachChild(node, findPools);
    };
    for (let known = -1; known !== poolNames.size;) {
      known = poolNames.size;
      findPools(file);
    }
    /** Names in this file for Node's events module (or EventEmitter, which has the same helpers), and for its `once` and `on`. */
    const eventsNames = new Set<string>();
    const helperNames = new Set(['once', 'on']);
    const isEventsPath = (node?: ts.Node): boolean => !!node && ts.isStringLiteralLike(node) && /^(node:)?events$/.test(node.text);
    const isEvents = (value: ts.Expression): boolean => {
      const node = bare(value);
      if (ts.isAwaitExpression(node)) return isEvents(node.expression);
      if (ts.isCallExpression(node)) {
        return (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(file) === 'require') && isEventsPath(node.arguments[0]);
      }
      if (ts.isPropertyAccessExpression(node)) return /^(default|EventEmitter)$/.test(node.name.text) && isEvents(node.expression);
      return ts.isIdentifier(node) && eventsNames.has(node.text);
    };
    const isHelper = (value: ts.Expression): boolean => {
      const node = bare(value);
      if (ts.isPropertyAccessExpression(node)) return /^(once|on)$/.test(node.name.text) && isEvents(node.expression);
      if (ts.isElementAccessExpression(node)) {
        return ts.isStringLiteralLike(node.argumentExpression) && /^(once|on)$/.test(node.argumentExpression.text) && isEvents(node.expression);
      }
      return ts.isIdentifier(node) && helperNames.has(node.text);
    };
    /** `local` is what this file calls the events module's `exported`. */
    const nameExport = (exported: string, local: string): void => {
      if (/^(once|on)$/.test(exported)) helperNames.add(local);
      if (/^(default|EventEmitter)$/.test(exported)) eventsNames.add(local);
    };
    const nameValue = (local: string, value: ts.Expression): void => {
      if (isEvents(value)) eventsNames.add(local);
      if (isHelper(value)) helperNames.add(local);
    };
    const findHelpers = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && isEventsPath(node.moduleSpecifier)) {
        const { name, namedBindings } = node.importClause ?? {};
        if (name) eventsNames.add(name.text);
        if (namedBindings && ts.isNamespaceImport(namedBindings)) eventsNames.add(namedBindings.name.text);
        if (namedBindings && ts.isNamedImports(namedBindings)) {
          namedBindings.elements.forEach((element) => nameExport((element.propertyName ?? element.name).text, element.name.text));
        }
      }
      if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && isEventsPath(node.moduleReference.expression)) {
        eventsNames.add(node.name.text);
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        if (ts.isIdentifier(node.name)) nameValue(node.name.text, node.initializer);
        else if (ts.isObjectBindingPattern(node.name) && isEvents(node.initializer)) {
          node.name.elements.forEach((element) => nameExport((element.propertyName ?? element.name).getText(file), element.name.getText(file)));
        }
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) nameValue(node.left.text, node.right);
      ts.forEachChild(node, findHelpers);
    };
    for (let known = -1; known !== eventsNames.size + helperNames.size;) {
      known = eventsNames.size + helperNames.size;
      findHelpers(file);
    }
    /** A listener for `name` on `target`: any target if the name is one of a pool's events, a known pool if the name cannot be read. */
    const checkEvent = (node: ts.Node, target: ts.Expression, name: ts.Expression): void => {
      const event = bare(name);
      if (!ts.isStringLiteralLike(event)) {
        if (isPool(target)) report(node, 'pool event name not a literal');
      } else if (/^(connect|acquire|release|remove)$/.test(event.text)) report(node, 'pool event');
    };
    const visit = (node: ts.Node, holdsClient: boolean): void => {
      if (ts.isImportDeclaration(node) || (ts.isCallExpression(node) && node.expression.getText(file) === 'require')) {
        const from = ts.isImportDeclaration(node) ? node.moduleSpecifier : node.arguments[0];
        if (from && ts.isStringLiteralLike(from) && /^pg-(cursor|query-stream|copy-streams|pool)$/.test(from.text)) report(node, 'library that keeps the client');
      }
      if (ts.isNewExpression(node) && /^(pg\.)?Query$/.test(node.expression.getText(file))) report(node, 'Query object');
      if (ts.isCallExpression(node) && node.arguments[1] && isHelper(node.expression)) checkEvent(node, node.arguments[0], node.arguments[1]);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const { name, expression } = node.expression;
        if (/^(on|once|addListener|prependListener|prependOnceListener)$/.test(name.text) && node.arguments[0]) {
          checkEvent(node, expression, node.arguments[0]);
        }
        if (holdsClient && expression.getText(file) === 'Promise' && /^(all|allSettled|race|any)$/.test(name.text)) report(node, 'side by side on one client');
      }
      const takesClient = (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
        && node.parameters.some((parameter) => /^(client|db|conn|connection|tx)$/i.test(parameter.name.getText(file)));
      ts.forEachChild(node, (child) => visit(child, holdsClient || takesClient));
    };
    visit(file, false);
    return found;
  }

  it('the scan finds each of them, and nothing in ordinary use', () => {
    expect(violations([
      "pool.on('connect', (c) => keep(c));",
      "rawPool.once('acquire', keep);",
      "import Cursor from 'pg-cursor';",
      "const QueryStream = require('pg-query-stream');",
      "client.query(new Query('SELECT 1'));",
      'withOrg(id, (client) => Promise.all([a(client), b(client)]));',
      'withOrg(id, async function (db) { await Promise.allSettled([a(db)]); });',
    ].join('\n'))).toEqual([
      '1: pool event', '2: pool event', '3: library that keeps the client', '4: library that keeps the client',
      '5: Query object', '6: side by side on one client', '7: side by side on one client',
    ]);
    // Any receiver: an alias, a property, a parameter (review L1).
    expect(violations([
      "const source = pool; source.on('acquire', keep);",
      "this.deps.source.once('connect', keep);",
      "(anything as any).addListener('remove', keep);",
      "anything!.prependListener(('acquire' as any), keep);",
      "const EVENT = 'acquire'; pool.on(EVENT, keep);",
      'const again = source; again.once(`${x}`, keep);',
      'function watch(from: Pool) { from.addListener(EVENT, keep); }',
      'const mine = new Pool(config); mine.prependListener(EVENT, keep);',
      'let later; later = pool; later.on(EVENT, keep);',
    ].join('\n'))).toEqual([
      '1: pool event', '2: pool event', '3: pool event', '4: pool event', ...[5, 6, 7, 8, 9].map((line) => `${line}: pool event name not a literal`),
    ]);
    // Node's events helpers, however the file came by them (re-check L1).
    const helped: Array<[string, string?]> = [
      ["import { once } from 'events'; await once(pool, 'acquire');"],
      ["import { on } from 'node:events'; for await (const [c] of on(pool, 'connect')) keep(c);"],
      ["import { once as waitFor } from 'node:events'; await waitFor(pool, 'remove');"],
      ["import { on as each } from 'events'; each(pool, 'acquire');"],
      ["import events from 'events'; events.once(pool, 'acquire');"],
      ["import * as events from 'node:events'; events.on(pool, 'connect');"],
      ["import nodeEvents = require('events'); nodeEvents.once(pool, 'acquire');"],
      ["import { EventEmitter as Emitter } from 'events'; Emitter.once(pool, 'acquire');"],
      ["require('events').once(pool, 'acquire');"],
      ["(await import('node:events')).once(pool, 'acquire');"],
      ["const { once: first } = require('node:events'); first(pool, 'acquire');"],
      ["const first = require('events').once; const again = first; again(pool, 'acquire');"],
      ["let late; late = require('events'); late['once'](pool, 'acquire');"],
      ["await once(pool, 'acquire');"], // wherever `once` is from
      ["import { once as w } from 'events'; const source = pool; w(source, 'acquire');"],
      ["import { once as w } from 'events'; w(this.deps.source, 'acquire');"],
      ["import { once as w } from 'events'; w(getPool(), ('acquire' as any), { signal });"],
      ["import { once as w } from 'events'; const source = pool; w(source, EVENT);", 'pool event name not a literal'],
      ["import { once as w } from 'events'; w(pool, ...rest);", 'pool event name not a literal'],
    ];
    expect(helped.map(([source]) => [source, violations(source)])).toEqual(helped.map(([source, rule = 'pool event']) => [source, [`1: ${rule}`]]));
    expect(violations([
      "import events, { once as w } from 'events';",
      "await w(server, 'listening'); await w(server, EVENT);",
      "await events.once(child, 'exit'); await once(pool, 'error');",
      "waitFor(pool, 'acquire'); lodash.once(connect);",
    ].join('\n'))).toEqual([]);
    expect(violations([
      "socket.on('disconnect', () => leave());",
      'socket.on(EVENT, () => leave());',
      "pool.on('error', log);",
      "import { Pool } from 'pg';",
      'await Promise.all([a(), b()]);',
      'withOrg(id, async (client) => { await a(client); await b(client); });',
    ].join('\n'))).toEqual([]);
  });

  it('backend/src has none, but the places listed here', () => {
    const files = (fs.readdirSync(SRC, { recursive: true }) as string[])
      .filter((file) => /\.ts$/.test(file) && !/(^|\/)(__tests__|test-utils)\//.test(file) && file !== path.join('config', 'database.ts'));
    expect(files).toEqual(expect.arrayContaining(['server.ts', path.join('services', 'scan-lease.ts')]));
    const found = files.flatMap((file) => violations(fs.readFileSync(path.join(SRC, file), 'utf8'))
      .map((hit) => `${file}: ${hit.replace(/^\d+: /, '')}`));
    // Reviewed for H1d: in both, no member can fail while another still has a query to
    // send (each catches its own errors), so nothing is left running at release.
    expect(found).toEqual([
      `${path.join('jobs', 'weekly-ai-summary.job.ts')}: side by side on one client`,
      `${path.join('services', 'activity-feed.service.ts')}: side by side on one client`,
    ]);
  });

  /** pg's type parsers are shared: changed through one result or client, they change how every workspace's rows are read (review L3). */
  function typeParserUses(source: string): string[] {
    const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && /^(_types|setTypeParser)$/.test(node.text)) {
        found.push(`${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
  }

  it('no file in backend/src, tests included, uses `_types` or `setTypeParser`, but config/database.ts', () => {
    expect(typeParserUses([
      'result._types.getTypeParser(25);', "result['_types'];", 'const { _types } = result;', "types.setTypeParser(25, 'text', parse);",
      'job.resource_types; // _types, setTypeParser',
    ].join('\n'))).toEqual(['1: _types', '2: _types', '3: _types', '4: setTypeParser']);
    const files = (fs.readdirSync(SRC, { recursive: true }) as string[])
      .filter((file) => /\.[jt]s$/.test(file) && file !== path.join('config', 'database.ts'));
    expect(files).toEqual(expect.arrayContaining(['server.ts', path.join('config', '__tests__', path.basename(__filename))]));
    expect(files.flatMap((file) => {
      const source = fs.readFileSync(path.join(SRC, file), 'utf8');
      // Parsing every file takes seconds; one without the text has no use of it.
      return /_types|setTypeParser/.test(source) ? typeParserUses(source).map((hit) => `${file}:${hit}`) : [];
    })).toEqual([]);
  });

  it('both forms of connect() hand out the handle, on the one pool', () => {
    const code = fs.readFileSync(path.join(SRC, 'config', 'database.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code.match(/\bleaseHandle\(client\)/g)).toHaveLength(2);
    expect(code).toMatch(/^installTenantTagReset\(rawPool\);$/m);
    expect(code).not.toMatch(/export\s+(const|function)\s+leaseHandle\b/);
  });
});
