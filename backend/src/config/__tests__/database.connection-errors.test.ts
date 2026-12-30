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
import dns from 'dns';
import fs from 'fs';
import path from 'path';
import { inspect } from 'util';
import { DatabaseError, Pool, PoolClient } from 'pg';
import ts from 'typescript';
import { describeConnectionError, pool } from '../database';
import { rawClients } from './helpers/raw-client';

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

/** Whether two checkouts, or a checkout and the pool's own client, are one connection: its backend PID, as each checkout has its own handle. */
const sameConnection = (a: PoolClient, b: PoolClient) =>
  (a as unknown as { processID: number }).processID === (b as unknown as { processID: number }).processID;

/** Resolves when the pool has removed `client` (pg-pool emits 'remove' once the client is closed). */
function removed(client: PoolClient): Promise<void> {
  return new Promise((resolve) => {
    const onRemove = (c: PoolClient) => {
      if (!sameConnection(c, client)) return;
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
      expect(sameConnection(again, first)).toBe(true);
      // ... behind a handle of its own.
      expect(again).not.toBe(first);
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

  it('nothing gets around the release rule: it is installed on the one pool, which is not exported, and no code reaches into pg-pool or opens a transaction on a connection it does not hold', () => {
    const srcRoot = path.join(__dirname, '..', '..');
    const withoutComments = (file: string) => fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
    const database = withoutComments(path.join(__dirname, '..', 'database.ts'));
    expect(database).toMatch(/^installTenantTagReset\(rawPool\);$/m);
    expect(database).not.toMatch(/export\s*\{[^}]*\brawPool\b|export\s+(const|default)\s+rawPool\b/);

    const bypass = /\._(idle|clients|release|releaseOnce|acquireClient|remove)\b|\b(pool|handle)\s*\.\s*query\s*(<[^(]*>)?\(\s*['"`]\s*(BEGIN|START\s+TRANSACTION)\b/i;
    // The patterns still find what they are for.
    for (const bad of ['pool._idle', "pool.query('BEGIN')", 'handle.query<Row>(`start transaction`)']) expect(bad).toMatch(bypass);
    const offenders = (fs.readdirSync(srcRoot, { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts') && !/(^|\/)(__tests__|test-utils)\//.test(file))
      .filter((file) => bypass.test(withoutComments(path.join(srcRoot, file))));
    expect(offenders).toEqual([]);
  });
});

/**
 * A fresh copy of config/database.ts with its own application pool, built by
 * production's code from `env` (DB_* variables). The caller ends the pool.
 */
function isolatedDatabase(env: Record<string, string> = {}): typeof import('../database') {
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  let loaded: typeof import('../database') | undefined;
  try {
    Object.assign(process.env, env);
    jest.isolateModules(() => {
      loaded = jest.requireActual<typeof import('../database')>('../database');
    });
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  return loaded as typeof import('../database');
}

describe('T7: the database host, user and password themselves are never logged (pg-pool-review-a L-1)', () => {
  // T6 looks for labels ("host:", "user:"); "user@host" has none. These values appear nowhere but in the connection's own parameters.
  const suffix = `${process.pid}_${Date.now()}`;
  const HOST = `pgpool-hygiene-host-${suffix.replace('_', '-')}.invalid`;
  const USER = `pgpool_hygiene_user_${suffix}`;
  const PASSWORD = `pgpool-hygiene-password-${suffix}`;

  beforeAll(async () => {
    // A cluster role (no table lock): LOGIN only, no privileges of its own, dropped below.
    await admin.query(`CREATE ROLE ${USER} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${PASSWORD}'`);
  });
  afterAll(() => admin.query(`DROP ROLE IF EXISTS ${USER}`));

  it('an application pool with distinctive values: no log line of any connection end carries one of them', async () => {
    // HOST resolves to the test database's host; every other name resolves as usual.
    const realLookup = dns.lookup as unknown as (hostname: string, ...rest: unknown[]) => unknown;
    const lookupSpy = jest.spyOn(dns, 'lookup').mockImplementation(((hostname: string, ...rest: unknown[]) =>
      realLookup(hostname === HOST ? DB.host : hostname, ...rest)) as never);
    const logged: string[] = [];
    // As Node's console would print it: an object is expanded, so an error or client dumped whole shows its fields.
    const record = (...args: unknown[]) => {
      logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: Infinity, showHidden: true }))).join(' '));
    };
    errorSpy.mockImplementation(record);
    const otherSpies = (['log', 'info', 'warn', 'debug'] as const).map((method) => jest.spyOn(console, method).mockImplementation(record));

    const { pool: subject } = isolatedDatabase({ DB_HOST: HOST, DB_USER: USER, DB_PASSWORD: PASSWORD });
    const rawOf = rawClients(subject);
    const subjectRemoved = (client: PoolClient) => new Promise<void>((resolve) => {
      const onRemove = (c: PoolClient) => {
        if (!sameConnection(c, client)) return;
        subject.removeListener('remove', onRemove);
        resolve();
      };
      subject.on('remove', onRemove);
    });
    try {
      // Idle: the connection's own listener and the pool's.
      const idle = await subject.connect();
      const peer = rawOf(idle) as unknown as { host: string; user: string; password: string };
      // Guard: the ended connection really carries the values (pg-pool attaches it to the error it passes on).
      expect([peer.host, peer.user, peer.password]).toEqual([HOST, USER, PASSWORD]);
      const idlePid = await pidOf(idle);
      idle.release();
      const idleGone = subjectRemoved(idle);
      await terminate(idlePid);
      await within(idleGone, 10_000, 'the pool never removed the ended idle connection');

      // Checked out and tenant-tagged, no query running; then a plain release, whose tag reset fails and is logged.
      const tagged = await subject.connect();
      await tagged.query("SELECT set_config('app.current_organization_id', $1, false)", ['a0000000-0000-4000-8000-00000000000a']);
      const taggedPid = await pidOf(tagged);
      const taggedEnd = ended(tagged);
      await terminate(taggedPid);
      await within(taggedEnd, 10_000, 'the checked-out connection never ended');
      const taggedGone = subjectRemoved(tagged);
      tagged.release();
      await within(taggedGone, 10_000, 'the ended tagged connection was never removed');

      // Checked out with a query running.
      const busy = await subject.connect();
      const busyPid = await pidOf(busy);
      const busyEnd = ended(busy);
      const running = busy.query('SELECT pg_sleep(30)').then(() => null, (error: unknown) => error);
      await waitUntilRunning(busyPid, 'SELECT pg_sleep');
      await terminate(busyPid);
      const failure = await within(running, 10_000, 'the running query never settled');
      await within(busyEnd, 10_000, 'the busy connection never ended');
      busy.release(failure as Error);

      // Ended by the server's own idle-in-transaction timeout.
      const fenced = await subject.connect();
      const fencedEnd = ended(fenced);
      await fenced.query('BEGIN');
      await fenced.query('SET LOCAL idle_in_transaction_session_timeout = 200');
      await within(fencedEnd, 10_000, 'the server never ended the idle transaction');
      fenced.release(true);
    } finally {
      otherSpies.forEach((spy) => spy.mockRestore());
      await subject.end();
      lookupSpy.mockRestore();
    }

    // Guard: every connection end above was logged, as code and message, on the lines checked below.
    for (const line of [
      '[DB] pooled connection error: code=57P01 message="terminating connection due to administrator command"',
      '[DB] idle pooled connection removed: code=57P01 message="terminating connection due to administrator command"',
      '[DB] Failed to clear tenant tag on release; destroying connection: Client has encountered a connection error and is not queryable',
      '[DB] pooled connection error: code=- message="Connection terminated unexpectedly"',
      '[DB] pooled connection error: code=25P03 message="terminating connection due to idle-in-transaction timeout"',
    ]) {
      expect(logged).toContain(line);
    }
    for (const value of [HOST, USER, PASSWORD]) {
      expect(logged.filter((line) => line.includes(value))).toEqual([]);
    }
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('T8: no process-wide uncaught exception handler (founder decision 8; pg-pool-review-a L-3)', () => {
  /**
   * The process events (and the setter) that keep a process up after an error
   * nothing handled. Only these names: the per-connection and pool 'error'
   * listeners, and SIGTERM/SIGINT, are not process-wide error handlers.
   */
  const PROCESS_WIDE = new Set(['uncaughtException', 'unhandledRejection', 'setUncaughtExceptionCaptureCallback']);

  /**
   * Every place the code (not a comment) names one of them, as "line: name":
   * a string, a template without substitutions, or an identifier. By name
   * rather than by call shape, so process.on / once / addListener /
   * prependListener, an aliased process, and an event name held in a
   * constant are all found.
   */
  function processWideHandlers(source: string): string[] {
    const file = ts.createSourceFile('scan.ts', source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const visit = (node: ts.Node): void => {
      if ((ts.isStringLiteralLike(node) || ts.isIdentifier(node)) && PROCESS_WIDE.has(node.text)) {
        found.push(`${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}: ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
  }

  it('the scan finds every way of adding one, and not a per-connection or pool listener, a signal handler or a comment', () => {
    expect(processWideHandlers([
      "process.on('uncaughtException', (e) => console.error(e));",
      'process.once("unhandledRejection", () => undefined);',
      'process.addListener(`uncaughtException`, handler);',
      "const p = process; p.prependListener('uncaughtException', handler);",
      "const EVENT = 'uncaughtException' as const; process.on(EVENT, handler);",
      "(process as NodeJS.EventEmitter)['on']('unhandledRejection', handler);",
      'process.setUncaughtExceptionCaptureCallback(handler);',
      'for (const [e, h] of Object.entries({ uncaughtException: handler })) process.on(e, h);',
    ].join('\n'))).toEqual([
      '1: uncaughtException', '2: unhandledRejection', '3: uncaughtException', '4: uncaughtException',
      '5: uncaughtException', '6: unhandledRejection', '7: setUncaughtExceptionCaptureCallback', '8: uncaughtException',
    ]);
    expect(processWideHandlers([
      "target.on('connect', (client) => { client.on('error', (error) => { console.error(error); }); });",
      "target.on('error', (error) => { console.error(error); });",
      "process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);",
      "// process.on('uncaughtException', handler) is ruled out",
      "/** no process.on('unhandledRejection') either */",
    ].join('\n'))).toEqual([]);
  });

  /**
   * The one exception (H1d, founder approval 2026-12-29): the guard that keeps the
   * process up after a late database query. It names the event to answer for that one
   * error, and adds no listener; late-query-guard.test.ts checks that any other
   * unhandled error still ends the process.
   */
  const LATE_QUERY_GUARD = path.join('services', 'late-query-guard.ts');

  it('no non-test file under backend/src names one, but the late-query guard, once', () => {
    const srcRoot = path.join(__dirname, '..', '..');
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__' && entry.name !== 'test-utils') walk(full);
        } else if (/\.[cm]?[jt]sx?$/.test(entry.name) && !/\.test\.[jt]sx?$/.test(entry.name)) {
          files.push(full);
        }
      }
    };
    walk(srcRoot);
    const relative = files.map((file) => path.relative(srcRoot, file));
    // Guard: the walk reached the process entry point and the pool.
    expect(relative).toEqual(expect.arrayContaining(['server.ts', path.join('config', 'database.ts')]));

    const offenders = files.flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      if (![...PROCESS_WIDE].some((name) => source.includes(name))) return [];
      return processWideHandlers(source).map((hit) => `${path.relative(srcRoot, file)}:${hit.replace(/^\d+: /, '')}`);
    });
    expect(offenders).toEqual([`${LATE_QUERY_GUARD}:unhandledRejection`]);
  });

  it('loading config/database.ts and connecting adds the connection and pool listeners, and no process-wide one', async () => {
    const counts = () => [process.listenerCount('uncaughtException'), process.listenerCount('unhandledRejection'),
      process.hasUncaughtExceptionCaptureCallback()];
    const before = counts();
    const { pool: subject } = isolatedDatabase();
    try {
      const client = await subject.connect();
      // The intended per-connection and pool listeners are there.
      expect(client.listenerCount('error')).toBe(1);
      expect(subject.listenerCount('error')).toBe(1);
      client.release();
    } finally {
      await subject.end();
    }
    expect(counts()).toEqual(before);
  });
});
