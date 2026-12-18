/**
 * POST /api/auth/register (AuthController.register) -- what the browser sees.
 *
 * The intentional messages (missing fields, invalid email, weak password, email
 * already registered) are returned exactly as before, with status 400; a unique
 * violation on users_email_key (a concurrent signup with the same email) is the
 * "email already registered" case too. Every other
 * failure -- a database error, a constraint name, an exhausted workspace retry --
 * returns REGISTER_GENERIC_ERROR with status 500; the server log gets the error's
 * name and code only. Real Postgres for the success and validation paths.
 */
import { PoolClient, QueryResult } from 'pg';
import { Request, Response } from 'express';
import { authController, REGISTER_GENERIC_ERROR } from '../auth.controller';
import {
  authService,
  ORGANIZATION_NAME_UNIQUE_CONSTRAINT,
  USERS_EMAIL_UNIQUE_CONSTRAINT,
  WorkspaceAllocationError,
} from '../../services/auth.service';
import { emailService } from '../../services/email.service';
import { pool } from '../../config/database';

const PASSWORD = 'a-very-strong-password-123';
const usedEmails = new Set<string>();

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function post(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  if (typeof body.email === 'string') usedEmails.add(body.email.toLowerCase());
  let status = 0;
  let sent: any;
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: unknown) {
      sent = payload;
      return this;
    },
  } as unknown as Response;
  await authController.register({ body } as Request, res);
  return { status, body: sent };
}

/** Strings that must never reach the browser. */
const INTERNAL_TEXT = [
  'duplicate key',
  'constraint',
  'organizations',
  'relation',
  'SQLSTATE',
  '23505',
  '42P01',
  'INSERT',
  'WorkspaceAllocationError',
  'Could not allocate',
];

function expectGenericBody(response: { status: number; body: any }) {
  expect(response.status).toBe(500);
  expect(response.body).toEqual({ success: false, error: REGISTER_GENERIC_ERROR });
  const serialized = JSON.stringify(response.body);
  for (const text of INTERNAL_TEXT) expect(serialized).not.toContain(text);
}

const EMAIL_TAKEN = { status: 400, body: { success: false, error: 'Email already registered' } };

function pgError(code: string, message: string, constraint?: string): Error {
  return Object.assign(new Error(message), { code, ...(constraint ? { constraint } : {}) });
}

/** Waits until some backend is blocked behind `holderPid`'s transaction. */
async function waitUntilBlockedBehind(holderPid: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
      [holderPid]
    );
    if (rows[0].n > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('register() never blocked behind the holder transaction');
}

/** Rows a signup left for `email`: users, owner memberships and their workspaces. */
async function signupRows(email: string) {
  const { rows } = await pool.query(
    `SELECT u.id AS user_id, m.organization_id, o.name, o.display_name
       FROM users u
       LEFT JOIN organization_memberships m ON m.user_id = u.id
       LEFT JOIN organizations o ON o.id = m.organization_id
      WHERE u.email = $1`,
    [email]
  );
  return rows;
}

/** Workspaces with this base name (or a suffixed one), member or not. */
async function workspacesNamed(baseName: string) {
  const { rows } = await pool.query(
    `SELECT o.id,
            EXISTS (SELECT 1 FROM organization_memberships m WHERE m.organization_id = o.id) AS has_member
       FROM organizations o
      WHERE o.name = $1 OR left(o.name, char_length($1) + 1) = $1 || ' '`,
    [baseName]
  );
  return rows;
}

/** Makes every "INSERT INTO organizations" on a pool client throw `error`. */
function failOrganizationInsert(error: Error) {
  return failInsert('organizations', error);
}

/** Makes every "INSERT INTO <table>" on a pool client throw `error`. */
function failInsert(table: 'organizations' | 'users', error: Error) {
  const pattern = new RegExp(`^\\s*INSERT INTO ${table}\\b`);
  const realConnect = pool.connect.bind(pool) as (callback?: unknown) => Promise<PoolClient>;
  const originals = new Map<PoolClient, PoolClient['query']>();
  // pg-pool's own pool.query() uses the callback form: pass it through untouched.
  const wrapClient = async () => {
    const client = await realConnect();
    if (!originals.has(client)) {
      originals.set(client, client.query);
      const realQuery = client.query.bind(client) as unknown as (text: unknown, values?: unknown[]) => Promise<QueryResult>;
      client.query = (async (text: unknown, values?: unknown[]) => {
        if (typeof text === 'string' && pattern.test(text)) {
          // Abort the real transaction first, as a real database error would, so the code
          // under test must ROLLBACK (TO SAVEPOINT) before its next statement can run.
          await realQuery('SELECT 1/0').catch(() => undefined);
          throw error;
        }
        return realQuery(text, values);
      }) as unknown as PoolClient['query'];
    }
    return client;
  };
  const spy = jest.spyOn(pool, 'connect').mockImplementation(((callback?: unknown) =>
    typeof callback === 'function' ? realConnect(callback) : wrapClient()) as never);
  return () => {
    spy.mockRestore();
    for (const [client, realQuery] of originals) client.query = realQuery;
  };
}

let consoleError: jest.SpyInstance;

beforeAll(() => {
  jest.spyOn(emailService, 'sendVerificationEmail').mockResolvedValue(true as never);
});

beforeEach(() => {
  consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  consoleError.mockRestore();
});

afterAll(async () => {
  const { rows } = await pool.query('SELECT id FROM users WHERE email = ANY($1)', [[...usedEmails]]);
  const userIds = rows.map((r) => r.id);
  const { rows: orgRows } = await pool.query(
    'SELECT organization_id FROM organization_memberships WHERE user_id = ANY($1)',
    [userIds]
  );
  const orgIds = orgRows.map((r) => r.organization_id);
  await pool.query('DELETE FROM sessions WHERE user_id = ANY($1)', [userIds]);
  await pool.query('DELETE FROM organization_memberships WHERE user_id = ANY($1)', [userIds]);
  await pool.query('DELETE FROM analytics_events WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  jest.restoreAllMocks();
});

describe('POST /api/auth/register -- same full name', () => {
  it('two signups with the same full name both return 201 with distinct workspace names', async () => {
    const suffix = uniqueSuffix();
    const fullName = `Http Collision ${suffix}`;

    const first = await post({ email: `http-first-${suffix}@example.com`, password: PASSWORD, fullName });
    const second = await post({ email: `http-second-${suffix}@example.com`, password: PASSWORD, fullName });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.success).toBe(true);
    expect(first.body.data.organization.name).toBe(`${fullName}'s Workspace`);
    expect(second.body.data.organization.name).toBe(`${fullName}'s Workspace 2`);
    // display_name is never suffixed.
    expect(first.body.data.organization.displayName).toBe(`${fullName}'s Workspace`);
    expect(second.body.data.organization.displayName).toBe(`${fullName}'s Workspace`);
    // Response shape is unchanged.
    expect(Object.keys(second.body.data).sort()).toEqual(['accessToken', 'message', 'organization', 'refreshToken', 'user']);
  });
});

describe('POST /api/auth/register -- intentional messages are unchanged', () => {
  it('missing fields', async () => {
    expect(await post({ email: 'x@example.com', password: PASSWORD })).toEqual({
      status: 400,
      body: { success: false, error: 'Email, password, and full name are required' },
    });
  });

  it('invalid email format', async () => {
    expect(await post({ email: 'not-an-email', password: PASSWORD, fullName: 'Bad Email' })).toEqual({
      status: 400,
      body: { success: false, error: 'Invalid email format' },
    });
  });

  it('weak password', async () => {
    const suffix = uniqueSuffix();
    expect(await post({ email: `weak-${suffix}@example.com`, password: 'short', fullName: 'Weak Password' })).toEqual({
      status: 400,
      body: { success: false, error: 'Password must be at least 8 characters long' },
    });
  });

  it('email already registered', async () => {
    const suffix = uniqueSuffix();
    const email = `taken-${suffix}@example.com`;
    expect((await post({ email, password: PASSWORD, fullName: `Taken ${suffix}` })).status).toBe(201);
    expect(await post({ email, password: PASSWORD, fullName: `Taken Again ${suffix}` })).toEqual({
      status: 400,
      body: { success: false, error: 'Email already registered' },
    });
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/register -- nothing internal reaches the browser', () => {
  it('an exhausted workspace retry returns the generic message and logs name only', async () => {
    const suffix = uniqueSuffix();
    const email = `exhausted-${suffix}@example.com`;
    const restore = failOrganizationInsert(
      Object.assign(new Error(`duplicate key value violates unique constraint "${ORGANIZATION_NAME_UNIQUE_CONSTRAINT}"`), {
        code: '23505',
        constraint: ORGANIZATION_NAME_UNIQUE_CONSTRAINT,
      })
    );
    let response;
    try {
      response = await post({ email, password: PASSWORD, fullName: `Exhausted ${suffix}` });
    } finally {
      restore();
    }
    expectGenericBody(response);
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith('[Auth] Registration failed:', {
      name: 'WorkspaceAllocationError',
      code: undefined,
    });
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(email);
  });

  it('an unexpected database error returns the generic message; the log has name and code only', async () => {
    const suffix = uniqueSuffix();
    const email = `db-error-${suffix}@example.com`;
    const restore = failOrganizationInsert(
      Object.assign(new Error('relation "organizations" does not exist'), { code: '42P01' })
    );
    let response;
    try {
      response = await post({ email, password: PASSWORD, fullName: `Db Error ${suffix}` });
    } finally {
      restore();
    }
    expectGenericBody(response);
    expect(consoleError).toHaveBeenCalledWith('[Auth] Registration failed:', { name: 'Error', code: '42P01' });
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).not.toContain(email);
    expect(logged).not.toContain('does not exist');

    // The transaction rolled back: no user row.
    const { rows } = await pool.query('SELECT 1 FROM users WHERE email = $1', [email]);
    expect(rows).toEqual([]);
  });

  // The controller never maps by constraint: a raw database error -- even one naming
  // users_email_key -- that did not go through register()'s own mapping stays generic.
  it('a raw unique-violation error reaching the controller is generic too', async () => {
    const register = jest.spyOn(authService, 'register').mockRejectedValueOnce(
      Object.assign(new Error('duplicate key value violates unique constraint "users_email_key"'), {
        code: '23505',
        constraint: 'users_email_key',
      })
    );
    try {
      expectGenericBody(await post({ email: 'race@example.com', password: PASSWORD, fullName: 'Race' }));
    } finally {
      register.mockRestore();
    }
    expect(consoleError).toHaveBeenCalledWith('[Auth] Registration failed:', { name: 'Error', code: '23505' });
  });

  it('a WorkspaceAllocationError thrown directly maps to the generic message', async () => {
    const register = jest.spyOn(authService, 'register').mockRejectedValueOnce(new WorkspaceAllocationError());
    try {
      expectGenericBody(await post({ email: 'alloc@example.com', password: PASSWORD, fullName: 'Alloc' }));
    } finally {
      register.mockRestore();
    }
  });
});

describe('POST /api/auth/register -- a concurrent signup with the same email', () => {
  it('two registrations with the same email at once (Promise.all): one 201, one 400, no orphan rows', async () => {
    const suffix = uniqueSuffix();
    const email = `dup-race-${suffix}@example.com`;
    const fullName = `Dup Race ${suffix}`;

    const responses = await Promise.all([
      post({ email, password: PASSWORD, fullName }),
      post({ email, password: PASSWORD, fullName }),
    ]);

    expect(responses.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(responses.find((r) => r.status === 400)).toEqual(EMAIL_TAKEN);
    expect(consoleError).not.toHaveBeenCalled();

    const winner = responses.find((r) => r.status === 201)!;
    expect(await signupRows(email)).toEqual([
      expect.objectContaining({ organization_id: winner.body.data.organization.id, display_name: `${fullName}'s Workspace` }),
    ]);
    // Exactly one workspace with that name, and it has its owner: the loser left nothing.
    expect(await workspacesNamed(`${fullName}'s Workspace`)).toEqual([
      { id: winner.body.data.organization.id, has_member: true },
    ]);
  });

  it('an email committed between the pre-check and the INSERT returns 400 "Email already registered"', async () => {
    const suffix = uniqueSuffix();
    const email = `dup-held-${suffix}@example.com`;
    const fullName = `Dup Held ${suffix}`;
    usedEmails.add(email);
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      const { rows: pidRows } = await holder.query('SELECT pg_backend_pid() AS pid');
      await holder.query(
        `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'not-a-real-hash', 'Holder')`,
        [email]
      );

      // The uncommitted row is invisible to register()'s pre-check, so its own INSERT
      // waits on the holder's unique-index entry and fails on users_email_key at COMMIT.
      const pending = post({ email, password: PASSWORD, fullName });
      await waitUntilBlockedBehind(pidRows[0].pid);
      await holder.query('COMMIT');

      expect(await pending).toEqual(EMAIL_TAKEN);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }
    expect(consoleError).not.toHaveBeenCalled();
    // Only the holder's user; register() rolled back and created no workspace.
    expect(await signupRows(email)).toEqual([expect.objectContaining({ organization_id: null })]);
    expect(await workspacesNamed(`${fullName}'s Workspace`)).toEqual([]);
  });
});

describe('POST /api/auth/register -- nothing else maps to "Email already registered"', () => {
  async function postWithForcedError(table: 'organizations' | 'users', error: Error) {
    const suffix = uniqueSuffix();
    const email = `forced-${table}-${suffix}@example.com`;
    const restore = failInsert(table, error);
    try {
      return { email, response: await post({ email, password: PASSWORD, fullName: `Forced ${suffix}` }) };
    } finally {
      restore();
    }
  }

  it('a 23505 on another users constraint (users_pkey) is the generic 500', async () => {
    const { email, response } = await postWithForcedError(
      'users',
      pgError('23505', 'duplicate key value violates unique constraint "users_pkey"', 'users_pkey')
    );
    expectGenericBody(response);
    expect(JSON.stringify(response.body)).not.toContain('Email already registered');
    expect(await signupRows(email)).toEqual([]);
  });

  it('a 23505 on organizations_pkey is the generic 500 (not retried, not the email message)', async () => {
    const { email, response } = await postWithForcedError(
      'organizations',
      pgError('23505', 'duplicate key value violates unique constraint "organizations_pkey"', 'organizations_pkey')
    );
    expectGenericBody(response);
    expect(await signupRows(email)).toEqual([]);
  });

  it('a non-23505 error naming users_email_key is the generic 500 (code and name must both match)', async () => {
    const { response } = await postWithForcedError(
      'users',
      pgError('23514', `new row violates check constraint "${USERS_EMAIL_UNIQUE_CONSTRAINT}"`, USERS_EMAIL_UNIQUE_CONSTRAINT)
    );
    expectGenericBody(response);
  });

  it('a 23505 whose message (not constraint) names users_email_key is the generic 500', async () => {
    const { response } = await postWithForcedError(
      'users',
      pgError('23505', `duplicate key value violates unique constraint "${USERS_EMAIL_UNIQUE_CONSTRAINT}"`)
    );
    expectGenericBody(response);
  });

  it('a non-23505 database error on the users INSERT is the generic 500 with nothing internal', async () => {
    const { email, response } = await postWithForcedError(
      'users',
      pgError('22001', 'value too long for type character varying(255)')
    );
    expectGenericBody(response);
    expect(JSON.stringify(response.body)).not.toContain('character varying');
    expect(consoleError).toHaveBeenCalledWith('[Auth] Registration failed:', { name: 'Error', code: '22001' });
    expect(await signupRows(email)).toEqual([]);
  });
});
