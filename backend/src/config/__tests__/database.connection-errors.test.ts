/**
 * A pooled connection the server or the network ends must not take the API
 * process down (installConnectionErrorHandling in config/database.ts;
 * review-logs/deployments/pg-pool-stage-a.md, option (a), tests T1-T6).
 *
 * Runs against the real application `pool` from config/database -- its
 * options, its tenant-tag release and its connection error handling are
 * production's -- with a separate admin pool that ends backends via
 * pg_terminate_backend, or the server ending one itself
 * (idle_in_transaction_session_timeout).
 *
 * process.exit is replaced by a recording no-op for every test, so a
 * regression (the old pool listener called process.exit(-1)) fails an
 * assertion instead of killing the jest worker. An 'error' event with no
 * listener is an uncaught exception, which fails the test it happens in.
 * Every wait is on an event ('end' on the client, 'remove' on the pool) or
 * on the server's own view (pg_stat_activity), each with a deadline.
 */
import fs from 'fs';
import path from 'path';
import { DatabaseError, Pool, PoolClient } from 'pg';
import { describeConnectionError, pool } from '../database';

jest.setTimeout(60_000);

const DB = {
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
};
const admin = new Pool({ ...DB, max: 2 });

let exitSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;
/** Every console.error call made during the current test, as its raw arguments. */
let errorCalls: unknown[][];
/** Every console.error call made in this file, for the log hygiene checks (T6). */
const allErrorCalls: unknown[][] = [];

beforeEach(() => {
  errorCalls = [];
  exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  errorSpy = jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errorCalls.push(args);
    allErrorCalls.push(args);
  });
});

afterEach(() => {
  exitSpy.mockRestore();
  errorSpy.mockRestore();
});

afterAll(async () => {
  await pool.end();
  await admin.end();
});

/** `promise`, or a rejection naming `what` once `ms` pass. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms: ${what}`)), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function pidOf(client: Pick<PoolClient, 'query'>): Promise<number> {
  return Number((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
}

async function terminate(pid: number): Promise<void> {
  const { rows } = await admin.query('SELECT pg_terminate_backend($1) AS ok', [pid]);
  expect(rows[0].ok).toBe(true);
}

/** Resolves when the client's connection has ended (node-pg's 'end' event). Subscribe before ending it. */
function ended(client: PoolClient): Promise<void> {
  return new Promise((resolve) => client.once('end', () => resolve()));
}

/** Resolves when the pool has removed `client` (pg-pool emits 'remove' once the client is closed). */
function removed(client: PoolClient): Promise<void> {
  return new Promise((resolve) => {
    const onRemove = (c: PoolClient) => {
      if (c !== client) return;
      pool.removeListener('remove', onRemove);
      resolve();
    };
    pool.on('remove', onRemove);
  });
}

/** Polls the server until `pid` is running a statement starting with `prefix`. */
async function waitUntilRunning(pid: number, prefix: string): Promise<void> {
  const until = Date.now() + 30_000;
  while (Date.now() < until) {
    const { rowCount } = await admin.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND state = 'active' AND starts_with(query, $2)", [pid, prefix]);
    if (rowCount === 1) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`pid ${pid} was never seen running ${prefix}`);
}

/** The [DB] connection lines logged in the current test. */
const dbLines = () => errorCalls.map((args) => args.map(String).join(' ')).filter((line) => line.startsWith('[DB] '));

/** The pool still serves, on a different connection than the one that ended. */
async function poolServesWithout(deadPid: number): Promise<void> {
  const { rows } = await pool.query('SELECT 1 AS one, pg_backend_pid() AS pid');
  expect(rows[0].one).toBe(1);
  expect(Number(rows[0].pid)).not.toBe(deadPid);
}

describe('T1: an idle pooled connection is ended by the server', () => {
  it('is logged (code and message), dropped by the pool, never exits; the pool keeps serving', async () => {
    const client = await pool.connect();
    const pid = await pidOf(client);
    client.release();
    expect(pool.idleCount).toBeGreaterThanOrEqual(1);

    const gone = removed(client);
    await terminate(pid);
    await within(gone, 10_000, 'the pool never removed the ended idle connection');

    expect(exitSpy).not.toHaveBeenCalled();
    const lines = dbLines();
    expect(lines).toContain('[DB] pooled connection error: code=57P01 message="terminating connection due to administrator command"');
    expect(lines).toContain('[DB] idle pooled connection removed: code=57P01 message="terminating connection due to administrator command"');
    await poolServesWithout(pid);
  });
});

describe('T2: a checked-out connection with no query running is ended', () => {
  it('has a listener the moment it is checked out; the error is logged; its next query rejects; release discards it', async () => {
    const client = await pool.connect();
    // pg-pool removes its own idle listener at checkout: what is left is ours.
    expect(client.listenerCount('error')).toBeGreaterThanOrEqual(1);
    const pid = await pidOf(client);

    const end = ended(client);
    await terminate(pid);
    await within(end, 10_000, 'the checked-out connection never ended');

    expect(exitSpy).not.toHaveBeenCalled();
    expect(dbLines()).toEqual(expect.arrayContaining([
      '[DB] pooled connection error: code=57P01 message="terminating connection due to administrator command"',
    ]));
    // The code using the connection still sees the failure.
    const next = await client.query('SELECT 1').then(() => null, (error: unknown) => error);
    expect(next).toBeInstanceOf(Error);
    expect((next as Error).message).toBe('Client has encountered a connection error and is not queryable');
    // The listener released nothing: the owner's release is the first and only one.
    const totalBefore = pool.totalCount;
    expect(() => client.release(next as Error)).not.toThrow();
    expect(pool.totalCount).toBe(totalBefore - 1);
    await poolServesWithout(pid);
  });
});

describe('T3: a checked-out connection is ended under a running query', () => {
  it('the query rejects with the server\'s 57P01, exactly as before; the later end is logged, not thrown', async () => {
    const client = await pool.connect();
    const pid = await pidOf(client);
    const end = ended(client);
    // Settled at once, so the rejection always has a handler.
    const running = client.query('SELECT pg_sleep(30)').then(() => null, (error: unknown) => error);
    await waitUntilRunning(pid, 'SELECT pg_sleep');
    await terminate(pid);

    const failure = await within(running, 10_000, 'the running query never settled');
    expect(failure).toBeInstanceOf(DatabaseError);
    expect((failure as DatabaseError).code).toBe('57P01');
    await within(end, 10_000, 'the connection never ended');

    expect(exitSpy).not.toHaveBeenCalled();
    // node-pg emits 'error' on the socket's end after it has rejected the query: the line that used to crash.
    expect(dbLines()).toContain('[DB] pooled connection error: code=- message="Connection terminated unexpectedly"');
    expect(() => client.release(failure as Error)).not.toThrow();
    await poolServesWithout(pid);
  });
});

describe('T4: the server ends a transaction left idle past our own idle_in_transaction_session_timeout', () => {
  it('the session ends (25P03), COMMIT rejects, the process stays up and the pool recovers', async () => {
    const client = await pool.connect();
    const pid = await pidOf(client);
    const end = ended(client);
    await client.query('BEGIN');
    // The same fence the connection fence and the scan lease set (SET LOCAL), shortened.
    await client.query('SET LOCAL idle_in_transaction_session_timeout = 200');
    await within(end, 10_000, 'the server never ended the idle transaction');

    expect(exitSpy).not.toHaveBeenCalled();
    expect(dbLines()).toEqual(expect.arrayContaining([
      '[DB] pooled connection error: code=25P03 message="terminating connection due to idle-in-transaction timeout"',
    ]));
    const commit = await client.query('COMMIT').then(() => null, (error: unknown) => error);
    expect(commit).toBeInstanceOf(Error);
    expect(() => client.release(commit as Error)).not.toThrow();
    await poolServesWithout(pid);
  });
});

describe('T5: the normal paths are unchanged', () => {
  it('pool.query and connect/release succeed; a reused connection keeps exactly one listener of ours (no build-up)', async () => {
    const { rows } = await pool.query('SELECT 41 + 1 AS answer');
    expect(rows[0].answer).toBe(42);

    const first = await pool.connect();
    const pid = await pidOf(first);
    const checkedOutListeners = first.listenerCount('error');
    first.release();
    for (let i = 0; i < 3; i += 1) {
      const again = await pool.connect();
      // The same physical connection (pg-pool hands out the most recently released idle one).
      expect(await pidOf(again)).toBe(pid);
      expect(again).toBe(first);
      expect(again.listenerCount('error')).toBe(checkedOutListeners);
      again.release();
    }
    expect(checkedOutListeners).toBe(1);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(dbLines()).toEqual([]);
  });

  it('pool.query outside a request, ended mid-query, still rejects with 57P01 (pg-pool\'s own path)', async () => {
    const marker = `pgpool_t5_${Date.now()}`;
    const running = pool.query(`SELECT pg_sleep(30), '${marker}'`).then(() => null, (error: unknown) => error);
    let pid: number | null = null;
    for (const until = Date.now() + 30_000; pid === null && Date.now() < until;) {
      const { rows } = await admin.query(
        "SELECT pid FROM pg_stat_activity WHERE state = 'active' AND query LIKE '%' || $1 || '%' AND pid <> pg_backend_pid()", [marker]);
      if (rows.length === 1) pid = Number(rows[0].pid);
      else await new Promise((r) => setTimeout(r, 25));
    }
    expect(pid).not.toBeNull();
    await terminate(pid as number);
    const failure = await within(running, 10_000, 'pool.query never settled');
    expect((failure as DatabaseError).code).toBe('57P01');
    expect(exitSpy).not.toHaveBeenCalled();
    await poolServesWithout(pid as number);
  });

  it('a tenant-tagged connection that is ended is destroyed at release, never handed out again', async () => {
    const client = await pool.connect();
    await client.query("SELECT set_config('app.current_organization_id', $1, false)", ['a0000000-0000-4000-8000-00000000000a']);
    const pid = await pidOf(client);
    const end = ended(client);
    await terminate(pid);
    await within(end, 10_000, 'the tagged connection never ended');
    const totalBefore = pool.totalCount;
    const gone = removed(client);
    // A plain release: the tag reset fails on the dead connection, which is then destroyed (release(err)).
    client.release();
    await within(gone, 10_000, 'the ended tagged connection was never removed');
    expect(pool.totalCount).toBe(totalBefore - 1);
    const next = await pool.connect();
    try {
      expect(await pidOf(next)).not.toBe(pid);
      expect((await next.query("SELECT COALESCE(current_setting('app.current_organization_id', true), '') AS tag")).rows[0].tag).toBe('');
    } finally {
      next.release();
    }
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('T6: what is logged, and that the pool is wired', () => {
  it('every console.error argument logged above is a string, with no connection metadata in it', () => {
    // Guards that the tests above logged something to check.
    expect(allErrorCalls.length).toBeGreaterThanOrEqual(4);
    for (const args of allErrorCalls) {
      for (const arg of args) expect(typeof arg).toBe('string');
    }
    const text = allErrorCalls.flat().join('\n');
    for (const leak of [DB.database, `port: ${DB.port}`, `:${DB.port}`, 'host:', 'user:', 'database:', 'password', 'connectionString']) {
      expect(text).not.toContain(leak);
    }
  });

  it('describeConnectionError: code and message only, peer address and port masked, one line', () => {
    // A server error as pg-pool passes it on: the client (with its connection parameters) is attached.
    const dbError = Object.assign(new DatabaseError('terminating connection due to administrator command', 0, 'error'), {
      code: '57P01', severity: 'FATAL', client: { connectionParameters: { ...DB } },
    });
    expect(describeConnectionError(dbError)).toBe('code=57P01 message="terminating connection due to administrator command"');

    const socketError = Object.assign(new Error('connect ECONNREFUSED 10.20.30.40:6543'), {
      code: 'ECONNREFUSED', address: '10.20.30.40', port: 6543, syscall: 'connect',
    });
    expect(describeConnectionError(socketError)).toBe('code=ECONNREFUSED message="connect ECONNREFUSED <address>:<port>"');

    expect(describeConnectionError(new Error('line one\nline two'))).toBe('code=- message="line one\\nline two"');
    expect(describeConnectionError('not an error')).toBe('code=- message=""');
    expect(describeConnectionError(null)).toBe('code=- message=""');
  });

  it('config/database.ts installs the handling on its one pool and has no process.exit; backend/src builds no other Pool or Client', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'database.ts'), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).toMatch(/^installConnectionErrorHandling\(rawPool\);$/m);
    expect(code).not.toMatch(/process\s*\.\s*exit/);
    expect(pool.listenerCount('error')).toBeGreaterThanOrEqual(1);
    expect(pool.listenerCount('connect')).toBeGreaterThanOrEqual(1);

    const srcRoot = path.join(__dirname, '..', '..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== 'test-utils') walk(full);
        } else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8');
          if (/new\s+(pg\.)?(Pool|Client)\s*\(/.test(text)) offenders.push(path.relative(srcRoot, full));
        }
      }
    };
    walk(srcRoot);
    expect(offenders).toEqual(['config/database.ts']);
  });
});
