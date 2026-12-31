import { Pool, PoolClient, Query } from 'pg';
import { AsyncLocalStorage } from 'async_hooks';
import { AWS_ACCOUNT_TAG_NAME, WORKSPACE_TAG_NAME, workspaceTagSql } from './aws-account-scope';
import { loadEnv } from './load-env';
import { reportError } from '../services/error-reference';
import { requestLogFields } from '../utils/request-log-context';

loadEnv();

/**
 * Clears app.current_organization_id, and with it app.current_aws_account_id
 * (config/aws-account-scope.ts), on a connection that actually carries a
 * non-empty value in either, and is a no-op otherwise. The WHERE guard matters: once a
 * session has ever set this placeholder GUC it can never read back as NULL
 * again (RESET/'' is the closest), and the onboarding_progress /
 * analytics_events policies cast it with ::uuid, which raises on ''. This
 * reset leaves never-tagged connections untouched, so it does not by itself
 * convert every pooled connection to ''.
 *
 * Workspace creation does, though (multi-region PR-2): AuthService.register
 * and OrganizationService.createOrganization call seedNewWorkspaceDefaults,
 * which sets the tag transaction-locally on the creation connection and puts
 * it back. A fresh (never-tagged) connection therefore leaves creation with
 * the tag '' instead of NULL, inside the transaction, after COMMIT and on its
 * next checkout. That fails closed: '' matches no workspace, and the two
 * legacy policies on onboarding_progress and analytics_events raise on ''
 * rather than widen a read. Adding NULLIF to those two policies, so that ''
 * reads as no tenant there too, is a future admin migration.
 */
const TENANT_TAG_RESET_SQL =
  `SELECT set_config('${WORKSPACE_TAG_NAME}', '', false), set_config('${AWS_ACCOUNT_TAG_NAME}', '', false) ` +
  `WHERE COALESCE(current_setting('${WORKSPACE_TAG_NAME}', true), '') <> '' ` +
  `OR COALESCE(current_setting('${AWS_ACCOUNT_TAG_NAME}', true), '') <> ''`;

/**
 * Longest the tenant tag reset itself may take, from when the database is sent
 * it. Normally one round trip of about a millisecond; without a limit, a
 * stalled database or network would keep the connection's pool slot until the
 * connection itself failed. Queries ahead of the reset do not count: they have
 * their own limit (releasedQueriesTimeout).
 */
const TENANT_TAG_RESET_TIMEOUT_MS = 2_000;

/**
 * Longest a released connection waits for the queries already on it, all
 * together, before it is destroyed. A client can disconnect while its request's
 * own writes are running or queued, and those must complete, so this only stops
 * a stuck query from holding a pool slot for good: no pool-wide
 * statement_timeout or query_timeout is set. 120 s is twice the longest
 * statement_timeout this codebase sets (60 s), so a statement with its own limit
 * reaches that first.
 */
const DEFAULT_RELEASED_QUERIES_TIMEOUT_MS = 120_000;
/** The longest delay setTimeout accepts; above it, a timer fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** The limit above in ms, from DB_RELEASED_QUERIES_TIMEOUT_MS; anything but a whole number of ms from 1 up gives the default. */
export function releasedQueriesTimeout(configured = process.env.DB_RELEASED_QUERIES_TIMEOUT_MS): number {
  const ms = /^\d+$/.test(configured ?? '') ? Number(configured) : 0;
  return ms >= 1 && ms <= MAX_TIMER_MS ? ms : DEFAULT_RELEASED_QUERIES_TIMEOUT_MS;
}

/**
 * Connections that may carry a tenant tag, keyed by the underlying pg Client
 * (pg-pool reuses the same object across checkouts). Every tag in this
 * codebase is set by client-issued SQL naming the GUC -- no database function
 * sets it server-side -- so watching query text is enough to know whether a
 * release needs the reset round trip. Untagged connections then go back to
 * the pool exactly as pg-pool alone would return them, with no added latency.
 */
type RawQuery = (...args: unknown[]) => unknown;
interface ConnectionState {
  tagged: boolean;
  query: RawQuery;
  /**
   * Transaction status in the last ReadyForQuery message PostgreSQL sent:
   * 'I' idle, 'T' in a transaction, 'E' in a failed one. Undefined until the
   * first message seen, and for good if the driver stops reporting it. Only
   * 'I' ever counts as idle.
   */
  transactionStatus: unknown;
}
const connectionStates = new WeakMap<PoolClient, ConnectionState>();

/** The parts of pg 8.16's Client read here that its types leave out. All optional: one that is missing never makes a connection look idle. */
interface ClientInternals {
  connection?: { prependListener?(event: 'readyForQuery', listener: (message?: { status?: unknown }) => void): unknown };
  readyForQuery?: boolean;
  queryQueue?: unknown[];
}

/** Nothing is running or queued on the connection, so its last reported transaction status is the current one. */
function isQuiet(client: PoolClient): boolean {
  const { readyForQuery, queryQueue } = client as unknown as ClientInternals;
  return readyForQuery === true && queryQueue?.length === 0;
}

function queryText(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  const text = (arg as { text?: unknown } | null)?.text;
  return typeof text === 'string' ? text : '';
}

function trackConnection(client: PoolClient): ConnectionState {
  let state = connectionStates.get(client);
  if (!state) {
    const query = client.query as unknown as RawQuery;
    const tracked: ConnectionState = { tagged: false, query, transactionStatus: undefined };
    // Prepended: pg's own listener completes the query and submits the next
    // one, and both must already see the new status.
    (client as unknown as ClientInternals).connection?.prependListener?.('readyForQuery', (message) => {
      tracked.transactionStatus = message?.status;
    });
    client.query = function (this: PoolClient, ...args: unknown[]) {
      // Conservative: any statement naming either GUC -- set_config, SET, even a
      // read -- marks the connection for reset; a needless reset is harmless.
      const text = queryText(args[0]);
      if (text.includes(WORKSPACE_TAG_NAME) || text.includes(AWS_ACCOUNT_TAG_NAME)) tracked.tagged = true;
      return query.apply(this, args);
    } as unknown as PoolClient['query'];
    connectionStates.set(client, tracked);
    state = tracked;
  }
  return state;
}

/**
 * Replaces a checked-out client's release() so the tenant tag is cleared
 * before the connection goes back to the pool: acquire -> (tag) -> use ->
 * reset -> release. release(err) keeps pg-pool's meaning (destroy, no
 * reset), and a connection that never saw tag SQL is released untouched. If
 * the reset itself fails -- e.g. the connection is broken -- the connection is
 * destroyed via release(err) rather than returned still carrying another org's
 * tag. So is
 * one whose reset, once begun, has not completed within
 * TENANT_TAG_RESET_TIMEOUT_MS: its tag is unknown, and whatever the reset does
 * later is ignored. Queries the caller left running or queued finish first, and
 * are cut off only after `releasedQueriesTimeoutMs`. The
 * actual return to the pool happens once the reset completes, so no other
 * checkout can receive the connection in between.
 *
 * A connection released inside a transaction, open or failed, is destroyed as
 * well. Reset there, its tag would come back with the next user's ROLLBACK, and
 * that user's writes would belong to the abandoned transaction. No ROLLBACK is
 * sent: closing the session ends the transaction and frees its locks. The status
 * is PostgreSQL's own, and is current only once nothing is left running, so a
 * connection still busy at release is checked when the reset's turn comes. The
 * same goes for a status not reported yet (a new connection nobody queried): the
 * reset's own answer must report it. A connection goes back to the pool only
 * with status 'I'.
 */
function resetTenantTagOnRelease(client: PoolClient, releasedQueriesTimeoutMs: number): void {
  const state = trackConnection(client);
  const releaseToPool = client.release;
  let released = false;
  client.release = ((err?: Error | boolean) => {
    if (released) {
      // Same error pg-pool's own _releaseOnce throws.
      throw new Error('Release called on client which has already been released to the pool.');
    }
    released = true;
    if (err) {
      releaseToPool(err);
      return;
    }
    const notIdle = () => state.transactionStatus !== undefined && state.transactionStatus !== 'I';
    const destroyNotIdle = () => {
      const status = state.transactionStatus;
      const message = status === 'T' || status === 'E'
        ? `Connection released inside a transaction (status ${status})`
        : 'Connection released with an unknown transaction status';
      console.error(`[DB] ${message}; destroying connection`);
      releaseToPool(new Error(message));
    };
    if (isQuiet(client)) {
      if (notIdle()) {
        destroyNotIdle();
        return;
      }
      if (!state.tagged && state.transactionStatus === 'I') {
        releaseToPool();
        return;
      }
    }
    // Two limits, one at a time: `waiting` for the connection's own earlier
    // queries, then `resetting`. pg submits a query only when every earlier one
    // on the connection has finished, so submit() is where the reset begins.
    let phase: 'waiting' | 'resetting' | 'settled' = 'waiting';
    let timer: NodeJS.Timeout | undefined;
    const destroyAfter = (ms: number, during: 'waiting' | 'resetting', message: string) => {
      clearTimeout(timer);
      // setImmediate: after a blocked event loop, expired timers run before the
      // sockets are read. Read them once first, so that a reply already here
      // counts and its connection is kept.
      timer = setTimeout(() => setImmediate(() => {
        if (phase !== during) return;
        phase = 'settled';
        console.error(`[DB] ${message}; destroying connection`);
        releaseToPool(new Error(message));
      }), ms);
    };
    const reset = new Query(TENANT_TAG_RESET_SQL);
    const submit = reset.submit;
    reset.submit = (connection) => {
      // The wait's limit can expire between a query's error and the database's
      // ready message, on which pg still submits the reset. The connection is
      // being destroyed: send nothing, and leave `phase` settled, or the reset's
      // failure would release the connection a second time.
      if (phase === 'settled') return null;
      // The earlier queries are done, so the status is current. Send nothing on
      // a connection they left inside a transaction.
      if (notIdle()) {
        phase = 'settled';
        clearTimeout(timer);
        destroyNotIdle();
        return null;
      }
      phase = 'resetting';
      destroyAfter(TENANT_TAG_RESET_TIMEOUT_MS, 'resetting',
        `Tenant tag reset on release did not complete within ${TENANT_TAG_RESET_TIMEOUT_MS} ms`);
      return submit.call(reset, connection);
    };
    destroyAfter(releasedQueriesTimeoutMs, 'waiting',
      `Queries still on a released connection did not finish within ${releasedQueriesTimeoutMs} ms`);
    new Promise<void>((resolve, reject) => {
      reset.on('end', () => resolve());
      reset.on('error', reject);
      state.query.call(client, reset);
    }).then(
      () => {
        if (phase === 'settled') return;
        phase = 'settled';
        clearTimeout(timer);
        if (state.transactionStatus !== 'I') {
          destroyNotIdle();
          return;
        }
        state.tagged = false;
        releaseToPool();
      },
      (resetError: Error) => {
        // Destroying the connection rejects the reset still on it.
        if (phase === 'settled') return;
        phase = 'settled';
        clearTimeout(timer);
        console.error('[DB] Failed to clear tenant tag on release; destroying connection:', resetError.message);
        releaseToPool(resetError);
      }
    );
  }) as PoolClient['release'];
}

/**
 * A connection used after it was released: by then it may be serving another
 * workspace, so nothing was sent. The text is fixed; it names no workspace, SQL
 * or host. Unhandled, it does not end the process (services/late-query-guard.ts).
 */
export class ConnectionReleasedError extends Error {
  readonly code = 'CONNECTION_RELEASED';

  constructor() {
    super('Database connection used after it was released; nothing was sent');
    this.name = 'ConnectionReleasedError';
  }
}

/** A refusal, reported once in the server log: its reference and the place of the late call (`below` is left out of its stack), no workspace. */
function refusal(below: (...args: never[]) => unknown): ConnectionReleasedError {
  const error = new ConnectionReleasedError();
  Error.captureStackTrace(error, below);
  reportError('database.released_connection', error, { code: 'internal', context: { route: requestLogFields().route, org: 'withheld' } });
  return error;
}

/** The parts of pg's Client, besides its public API, that code holding a connection reads. */
interface HeldInternals {
  _ended?: boolean;
  processID?: number | null;
  connection?: { stream?: { destroy(): void } };
}

/**
 * The rest of pg's public client methods, which code holding a pooled connection has
 * no use for, with what each returns once the connection is released: something its
 * caller can go on with. Until then they throw, as a method that is not there does.
 */
const NOT_ON_A_HANDLE: Record<string, () => unknown> = {
  connect: () => Promise.resolve(),
  end: () => Promise.resolve(),
  emit: () => false,
  listeners: () => [],
  rawListeners: () => [],
  eventNames: () => [],
  getMaxListeners: () => 0,
  ...Object.fromEntries(['removeAllListeners', 'setMaxListeners', 'cancel', 'copyFrom', 'copyTo', 'pauseDrain', 'resumeDrain', 'escapeIdentifier',
    'escapeLiteral', 'setTypeParser', 'getTypeParser', 'getStartupConf', 'ref', 'unref'].map((method) => [method, () => undefined])),
};

/**
 * What a checkout gets in place of pg's client, which pg-pool hands to every
 * later checkout too. One handle per checkout, switched off for good by its own
 * release(): the code that held it cannot reach the connection again, whichever
 * workspace has it next.
 *
 * Until release() it works as the client does. release() switches it off before
 * anything else, on every path (returned, destroyed, reset failed or timed out).
 * Queries already sent or queued still finish, and the connection is not lent
 * until they have (resetTenantTagOnRelease). After it:
 *   query      rejects (or calls back) with ConnectionReleasedError; nothing is sent.
 *   release    does nothing; `releaseLease` is this checkout's own, called once, so it
 *              can never return or destroy the connection under a later one.
 *   destroy    does nothing; the socket is not touched.
 *   listeners  added through the handle are gone; adding one does nothing.
 *   the rest   of pg's public methods (NOT_ON_A_HANDLE) do nothing.
 * Only query reports an error, to its caller. Nothing throws: in a timer or an event
 * callback that would end the process, and there is nothing left to protect. The
 * first call that did nothing is logged, once per checkout (founder rulings
 * 2026-12-30). Taking a listener off, or counting them, is not logged.
 *
 * pg's client is held in this closure only, and nothing here returns it: `on`
 * returns the handle, `connection` can destroy the socket, not send on it, and a
 * listener is called with the handle, not pg's client, as `this` and as argument.
 * Query objects that drive the connection themselves (cursors, streams) are
 * refused, because they would keep it. A plain object, not a proxy: callers
 * build on it (scan-lease.ts withClientTimeout) or replace its methods.
 */
function leaseHandle(client: PoolClient): PoolClient {
  type Listener = (...args: any[]) => void;
  const internals = client as unknown as HeldInternals;
  const releaseLease = client.release;
  /** What was added through this handle, in the order pg's client has it: `call` is what is on the client. */
  const listeners: Array<{ event: string; listener: Listener; call: Listener }> = [];
  let released = false;
  let refused: ConnectionReleasedError | undefined;
  let ignored: ConnectionReleasedError | undefined;

  const query = (...args: unknown[]): unknown => {
    if (released) {
      // One error, so one log line, however many late queries this checkout sends.
      refused ??= refusal(query);
      const configured = (args[0] as { callback?: unknown } | null | undefined)?.callback;
      const callback = [...args, configured].find((arg) => typeof arg === 'function');
      if (callback) {
        process.nextTick(callback as (error: Error) => void, refused);
        return undefined;
      }
      return Promise.reject(refused);
    }
    if (typeof (args[0] as { submit?: unknown } | null | undefined)?.submit === 'function') {
      throw new TypeError('Query objects that hold the connection (cursors, streams) are not supported on a pooled connection');
    }
    return (client.query as unknown as RawQuery)(...args);
  };
  /** A call other than query after release: logged if it is this checkout's first. */
  const ignore = (call: (...args: never[]) => unknown): void => {
    ignored ??= refusal(call);
  };
  const release = (err?: Error | boolean): void => {
    if (released) {
      ignore(release);
      return;
    }
    released = true;
    for (const { event, call } of listeners) client.removeListener(event, call);
    releaseLease(err);
  };
  const adding = (method: 'on' | 'once' | 'addListener' | 'prependListener' | 'prependOnceListener') => {
    const add = (event: string, listener: Listener): unknown => {
      if (released) {
        ignore(add);
        return handle;
      }
      if (typeof listener !== 'function') throw new TypeError('The listener must be a function');
      // An emitter calls its listeners with itself as `this`: pg's client, which
      // the next workspace gets too. They get the handle in its place.
      const once = method === 'once' || method === 'prependOnceListener';
      let fired = false;
      const added = {
        event,
        listener,
        call: (...args: unknown[]): void => {
          if (once) {
            if (fired) return;
            fired = true;
            remove(added);
          }
          listener.apply(handle, args.map((arg) => (arg === client ? handle : arg)));
        },
      };
      if (method === 'prependListener' || method === 'prependOnceListener') {
        listeners.unshift(added);
        client.prependListener(event as 'end', added.call);
      } else {
        listeners.push(added);
        client.on(event as 'end', added.call);
      }
      return handle;
    };
    return add;
  };
  const remove = (added: typeof listeners[number]): void => {
    const at = listeners.indexOf(added);
    if (at !== -1) listeners.splice(at, 1);
    client.removeListener(added.event, added.call);
  };
  /** As an emitter does: takes off one, the last in order. */
  const removeListener = (event: string, listener: Listener): unknown => {
    const added = listeners.filter((one) => one.event === event && one.listener === listener).pop();
    if (!released && added) remove(added);
    return handle;
  };
  const unavailable = Object.fromEntries(Object.entries(NOT_ON_A_HANDLE).map(([method, whenReleased]) => {
    const call = (): unknown => {
      if (!released) throw new TypeError(`${method}() is not available on a pooled connection`);
      ignore(call);
      return whenReleased();
    };
    return [method, call];
  }));
  const handle = {
    ...unavailable,
    query,
    release,
    on: adding('on'),
    once: adding('once'),
    addListener: adding('addListener'),
    prependListener: adding('prependListener'),
    prependOnceListener: adding('prependOnceListener'),
    off: removeListener,
    removeListener,
    listenerCount: (event: string) => (released ? 0 : client.listenerCount(event)),
    processID: internals.processID,
    get _ended() {
      return released || internals._ended === true;
    },
    connection: {
      stream: {
        destroy: () => {
          if (released) {
            ignore(handle.connection.stream.destroy);
            return;
          }
          internals.connection?.stream?.destroy();
        },
      },
    },
  };
  return handle as unknown as PoolClient;
}

/**
 * Installs resetTenantTagOnRelease on every checkout from `target`, and gives the
 * caller a handle of its own instead of pg's client (leaseHandle), for both
 * connect() forms: the promise form used by application code and the
 * callback form pg-pool's own Pool.query() uses internally (it calls
 * this.connect(cb) and then client.release(err)). Exported so tests can
 * apply the same lifecycle to a pool connecting as a non-superuser role.
 */
export function installTenantTagReset(target: Pool, releasedQueriesTimeoutMs = releasedQueriesTimeout()): Pool {
  const connectWithoutReset = target.connect.bind(target) as (
    cb?: (err: Error | undefined, client: PoolClient | undefined, done: (release?: Error | boolean) => void) => void
  ) => Promise<PoolClient> | void;

  target.connect = ((callback?: (err: Error | undefined, client: PoolClient | undefined, done: (release?: Error | boolean) => void) => void) => {
    if (callback) {
      return connectWithoutReset((err, client, done) => {
        if (err || !client) {
          callback(err, client, done);
          return;
        }
        resetTenantTagOnRelease(client, releasedQueriesTimeoutMs);
        const handle = leaseHandle(client);
        callback(undefined, handle, handle.release);
      });
    }
    return (connectWithoutReset() as Promise<PoolClient>).then((client) => {
      resetTenantTagOnRelease(client, releasedQueriesTimeoutMs);
      return leaseHandle(client);
    });
  }) as Pool['connect'];

  return target;
}

/**
 * The loggable part of a pooled connection's error: its code (a SQLSTATE
 * such as 57P01 or 25P03, a Node code such as ECONNRESET, or "-") and its
 * message, nothing else. Never the error object: pg-pool attaches the
 * client to it (err.client), and printing that puts the database host, user
 * and name in the log. A Node socket error's message can name the peer
 * ("connect ECONNREFUSED 10.0.0.5:5432"), so the error's own address and
 * port are masked in it. The message is JSON-quoted: one line, always.
 */
export function describeConnectionError(error: unknown): string {
  const fields = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    message?: unknown;
    address?: unknown;
    port?: unknown;
  };
  const code = typeof fields.code === 'string' && fields.code !== '' ? fields.code : '-';
  let message = typeof fields.message === 'string' ? fields.message : '';
  for (const key of ['address', 'port'] as const) {
    const value = fields[key];
    if ((typeof value === 'string' && value !== '') || typeof value === 'number') {
      message = message.split(String(value)).join(`<${key}>`);
    }
  }
  return `code=${code} message=${JSON.stringify(message)}`;
}

/**
 * Keeps one ended connection from taking the process down.
 *
 * pg-pool listens for 'error' only while a client is idle: it removes its
 * listener at checkout and adds it back at release. node-pg emits 'error'
 * when the server or the network ends a connection -- even after it has
 * rejected the query that was running on it -- so an error on a checked-out
 * client had no listener and became an uncaught exception. That covered a
 * request awaiting an external call, a job holding a lock connection, and a
 * transaction our own SET LOCAL idle_in_transaction_session_timeout ended
 * (25P03).
 *
 * So every physical connection gets one permanent listener when the pool
 * opens it ('connect' fires once per connection, before its first
 * checkout). It only logs: it never releases, retries or reconnects, and
 * hides nothing from the code using the connection. That code's running
 * query still rejects with the server's error, and every later query on the
 * connection rejects (the client is no longer queryable). pg-pool destroys
 * a non-queryable client at release -- with or without an error -- and
 * drops an idle one itself; then the pool's own 'error' event fires, logged
 * here too (no process.exit: a restart does not bring a database back).
 *
 * This is no process-wide handler: an error anywhere else still crashes as
 * it did. Exported so tests can apply it to pools they build themselves.
 */
export function installConnectionErrorHandling(target: Pool): Pool {
  target.on('connect', (client) => {
    client.on('error', (error) => {
      console.error(`[DB] pooled connection error: ${describeConnectionError(error)}`);
    });
  });
  target.on('error', (error) => {
    console.error(`[DB] idle pooled connection removed: ${describeConnectionError(error)}`);
  });
  return target;
}

/**
 * Throws unless `executor`'s connection is tagged for exactly
 * `organizationId`. For background work on RLS-protected tables, where an
 * untagged or differently-tagged connection doesn't error -- it silently
 * returns zero rows. The message deliberately never echoes the tag actually
 * found, which could be another tenant's id.
 */
export async function assertTenantContext(
  executor: Pool | PoolClient,
  organizationId: string
): Promise<void> {
  const { rows } = await executor.query(
    "SELECT current_setting('app.current_organization_id', true) AS organization_id"
  );
  if (rows[0]?.organization_id !== organizationId) {
    throw new Error(`TENANT_CONTEXT_MISSING: database connection is not tagged for organization ${organizationId}`);
  }
}

/**
 * Raised by a request client handle for any use other than `query`, and,
 * after the request's connection has been released, for a statement that is
 * not permitted on a fresh connection (see permittedAfterRelease). The
 * message names no organization and no connection detail; error-handler maps
 * it to a generic 500 like any other unexpected error.
 */
export class RequestContextReleasedError extends Error {
  readonly code = 'REQUEST_CONTEXT_RELEASED';

  constructor() {
    super('Request database context has already been released');
    this.name = 'RequestContextReleasedError';
  }
}


/**
 * After release, the only statements allowed through a request handle are
 * single SELECT / INSERT / UPDATE / DELETE / WITH / VALUES statements that do
 * not touch session state. Everything else -- transaction control, SET,
 * cursors, LISTEN, locks, CALL, DO, temp tables, any unfamiliar statement --
 * is rejected before a connection is checked out. This is a fail-closed
 * filter, not a parser: unusual but harmless SQL may be rejected; session
 * state must never be allowed.
 */
const PERMITTED_AFTER_RELEASE = /^(SELECT|INSERT|UPDATE|DELETE|WITH|VALUES)\b/i;
/** A further statement after a `;` (anything but trailing whitespace). */
const ANOTHER_STATEMENT = /;\s*\S/;
/**
 * Session-scoped functions (also quoted or schema-qualified), SELECT ... INTO
 * TEMP, the pg_settings view (writing it is a session-level SET) and the
 * session's temporary schema (pg_temp, pg_temp_N).
 */
const SESSION_STATE =
  /\b(set_config|pg_advisory_\w+|pg_try_advisory_\w+)"?\s*\(|\bINTO\s+(TEMP|TEMPORARY)\b|\bpg_settings\b|\bpg_temp(_\d+)?\b/i;
const COMMENTS = /--[^\n]*|\/\*[\s\S]*?\*\//g;

/**
 * Text after any leading whitespace and comments, honouring nested block
 * comments as PostgreSQL does. Null for an unterminated block comment.
 */
function afterLeadingComments(text: string): string | null {
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text.startsWith('--', i)) {
      const lineEnd = text.indexOf('\n', i);
      if (lineEnd === -1) return '';
      i = lineEnd + 1;
    } else if (text.startsWith('/*', i)) {
      let depth = 0;
      do {
        if (text.startsWith('/*', i)) {
          depth += 1;
          i += 2;
        } else if (text.startsWith('*/', i)) {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      } while (depth > 0 && i < text.length);
      if (depth > 0) return null;
    } else {
      return text.slice(i);
    }
  }
}

function permittedAfterRelease(args: unknown[]): boolean {
  const first = args[0] as { submit?: unknown; callback?: unknown } | null;
  // Submittables (cursors, streams) and config-object callbacks hold or
  // address the connection beyond one round trip.
  if (first && typeof first === 'object' && (typeof first.submit === 'function' || typeof first.callback === 'function')) {
    return false;
  }
  const text = queryText(first);
  const statement = afterLeadingComments(text);
  if (!statement || !PERMITTED_AFTER_RELEASE.test(statement) || ANOTHER_STATEMENT.test(statement)) {
    return false;
  }
  // Checked with and without comments, so neither a comment inside the call
  // nor comment-like text inside a string literal hides it.
  return !SESSION_STATE.test(text) && !SESSION_STATE.test(text.replace(COMMENTS, ' '));
}

/**
 * One query, after release, on its own fresh connection: checkout -> tag
 * with the request's verified organization -> query -> release. Fails closed
 * at every step: a checkout or tag failure rejects and nothing runs; a
 * failed tag destroys the connection (release(err)) rather than return one
 * with an uncertain tag; a failed query still releases normally, which
 * clears the tag (installTenantTagReset) before the connection is reused.
 */
async function queryOnFreshConnection(
  source: Pick<Pool, 'connect'>,
  organizationId: string,
  args: unknown[]
): Promise<unknown> {
  if (!permittedAfterRelease(args)) throw new RequestContextReleasedError();
  const client = await source.connect();
  try {
    await client.query(workspaceTagSql(), [organizationId]);
  } catch (tagError) {
    client.release(tagError instanceof Error ? tagError : new Error(String(tagError)));
    throw tagError;
  }
  try {
    return await (client.query as unknown as RawQuery).apply(client, args);
  } finally {
    client.release();
  }
}

/**
 * The requestContext store for a request: a per-checkout handle in front of
 * the request's client, bound to the organization verified for the request.
 * pg-pool hands the same client object to later checkouts, so "released" is
 * recorded on the handle, never on the client.
 *
 * The handle exposes `query` and nothing else: any other client property
 * access, and any assignment, throws (implicit `then` / `toJSON` / symbol
 * lookups read as absent). The client is held only in the closure of that one
 * `query` function, which checks the revoked state on every call -- so even a
 * reference to `handle.query` taken before release follows the rules below.
 *
 * Before `revoke()`: every query runs on the request's own client, exactly as
 * before.
 *
 * After `revoke()` (the request's connection is being released): the
 * released client is never reached again. Each query instead runs on a fresh
 * connection tagged with `organizationId` (queryOnFreshConnection), so late
 * work on behalf of the request -- e.g. recording an external action after
 * the caller disconnected -- still completes under its own organization.
 * Work that needs one session across statements must check out and hold its
 * own client; through the handle it is rejected with
 * RequestContextReleasedError rather than silently split across connections.
 *
 * `organizationId` must be the organization authorized for this request
 * (authenticate's membership-checked claim, or runWithOrgClient's
 * caller-authorized argument) -- never request input, never a default.
 */
export function createRequestClientHandle(
  client: PoolClient,
  organizationId: string,
  source: Pick<Pool, 'connect'> = rawPool
): { handle: PoolClient; revoke: () => void } {
  if (typeof organizationId !== 'string' || organizationId === '') {
    throw new Error('A request client handle requires the verified organization');
  }
  let revoked = false;
  const lateQuery = (...args: unknown[]) => {
    const callback = args[args.length - 1];
    if (typeof callback !== 'function') return queryOnFreshConnection(source, organizationId, args);
    // Callback form: same contract as pg's client.query(text, [values], cb).
    queryOnFreshConnection(source, organizationId, args.slice(0, -1)).then(
      (result) => process.nextTick(callback as (err: Error | null, result?: unknown) => void, null, result),
      (error: Error) => process.nextTick(callback as (err: Error) => void, error)
    );
    return undefined;
  };
  const query = (...args: unknown[]) =>
    revoked ? lateQuery(...args) : (client.query as unknown as RawQuery).apply(client, args);
  const refuse = (): never => {
    throw new RequestContextReleasedError();
  };
  // An empty target: nothing about `client` is reachable through the handle.
  // Lookups the runtime makes implicitly -- `then` (await / Promise.resolve),
  // `toJSON`, symbol keys (inspection, coercion) -- read as absent instead of
  // throwing; every other property throws.
  const handle = new Proxy(Object.create(null) as PoolClient, {
    get: (_target, prop) => {
      if (prop === 'query') return query;
      if (prop === 'then' || prop === 'toJSON' || typeof prop === 'symbol') return undefined;
      return refuse();
    },
    set: refuse,
    defineProperty: refuse,
    deleteProperty: refuse,
  });
  return {
    handle,
    revoke: () => {
      revoked = true;
    },
  };
}

const rawPool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  // Every authenticated request now holds one connection for its full duration
  // (see requestContext below) instead of borrowing one per query, so max needs
  // headroom for concurrent in-flight requests, not just concurrent queries.
  max: 50,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

// Covers runWithOrgClient and every helper that tags a dedicated client with
// set_config(..., false) -- no per-helper cleanup needed.
installTenantTagReset(rawPool);

// A connection the server or the network ends is logged and discarded; the
// process keeps serving (replaces the old process.exit(-1) pool listener).
installConnectionErrorHandling(rawPool);

/**
 * Holds the per-request, RLS-context-tagged client set by auth.middleware.ts.
 * See the `pool` Proxy below — it's what makes plain `pool.query(...)` calls
 * throughout the codebase automatically use that connection instead of a
 * fresh/unset one from the pool. Request middleware binds a
 * createRequestClientHandle() handle here, so a query issued after the
 * request's connection is released never reaches that connection.
 */
export const requestContext = new AsyncLocalStorage<import('pg').PoolClient>();

/**
 * Same object as rawPool for everything except `.query()`: when called inside
 * requestContext.run(client, ...) (i.e. during an authenticated request), it
 * delegates to that request's RLS-tagged client instead of transparently
 * borrowing/releasing an arbitrary — and possibly differently-tagged, or
 * untagged — connection from the pool. `pool.connect()` is untouched, so
 * code that checks out and threads its own dedicated client (computeSecurityScore,
 * GitHub App jobs, etc.) is unaffected.
 */
export const pool: Pool = new Proxy(rawPool, {
  get(target, prop, receiver) {
    if (prop === 'query') {
      return (...args: unknown[]) => {
        const client = requestContext.getStore();
        const queryTarget = client ?? target;
        return (queryTarget.query as (...a: unknown[]) => unknown)(...args);
      };
    }
    return Reflect.get(target, prop, receiver);
  },
});

// Test the connection on startup
export const testConnection = async (): Promise<void> => {
  try {
    const client = await pool.connect();
    console.log('✅ Database connected successfully');
    client.release();
  } catch (error) {
    console.error('❌ Database connection failed:', error);
    throw error;
  }
};
