/**
 * The signup founder alert at its call site: POST /api/auth/register through
 * the real auth routes, real Postgres, real AuthService.register. Stubbed:
 * the founder-alert function (to make it throw, reject or hang) or, where the
 * real alert runs, the Resend client inside the shared EmailService (so no
 * email can be sent and every delivery is recorded). The rollback test also
 * wraps the pool client, to fail one statement inside the transaction.
 */
import express from 'express';
import http from 'http';
import { Pool, PoolClient, QueryResult } from 'pg';
import { pool } from '../../config/database';
import { REGISTER_GENERIC_ERROR } from '../../controllers/auth.controller';
import authRoutes from '../../routes/auth.routes';
import { emailService } from '../email.service';
import * as founderAlerts from '../founder-alerts.service';

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const db = new Pool(dbConfig());
const FOUNDER = 'founder@example.com';
const savedRecipient = process.env.SIGNUP_ALERT_EMAIL_TO;
const createdEmails: string[] = [];

let server: http.Server;
let baseUrl: string;

function uniqueEmail(label: string): string {
  const email = `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  createdEmails.push(email);
  return email;
}

async function register(body: Record<string, unknown>) {
  const response = await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

// organizations.name is UNIQUE and register() names the workspace "<full name>'s Workspace",
// so every signup here needs its own full name.
const uniqueName = (label: string) => `${label} ${Math.random().toString(36).slice(2, 10)}`;
const validSignup = (email: string, fullName = uniqueName('Alert Test User')) => ({ email, password: 'Sup3rSecret!1', fullName });

/** The response's shape (every key, recursively, and the fixed values), without the per-signup ids and tokens. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shape((value as any)[key])]));
  }
  return typeof value;
}

/** A fake Resend client on the shared EmailService singleton: records every delivery, sends nothing. */
function fakeResend(reply: (payload: any) => Promise<unknown> = async () => ({ data: { id: 'fake-id' }, error: null })) {
  const send = jest.fn((payload: any) => reply(payload));
  const previous = (emailService as any).resend;
  (emailService as any).resend = { emails: { send } };
  return { send, restore: () => ((emailService as any).resend = previous) };
}

/**
 * Makes register()'s owner-membership INSERT, the statement after the workspace
 * INSERT, fail with a real database error that aborts the transaction. Just
 * before that, `workspacesInTransaction` records how many workspaces named
 * `workspaceName` the transaction itself sees.
 */
function failMembershipInsert(workspaceName: string) {
  const workspacesInTransaction: number[] = [];
  const realConnect = pool.connect.bind(pool) as (callback?: unknown) => Promise<PoolClient>;
  const originals = new Map<PoolClient, PoolClient['query']>();
  const wrapClient = async () => {
    const client = await realConnect();
    if (!originals.has(client)) {
      originals.set(client, client.query);
      const realQuery = client.query.bind(client) as unknown as (text: unknown, values?: unknown[]) => Promise<QueryResult>;
      client.query = (async (text: unknown, values?: unknown[]) => {
        if (typeof text === 'string' && /^\s*INSERT INTO organization_memberships\b/.test(text)) {
          const { rows } = await realQuery('SELECT count(*)::int AS n FROM organizations WHERE name = $1', [workspaceName]);
          workspacesInTransaction.push(rows[0].n);
          return realQuery('SELECT 1/0');
        }
        return realQuery(text, values);
      }) as unknown as PoolClient['query'];
    }
    return client;
  };
  // pg-pool's own pool.query() uses the callback form: pass it through untouched.
  const spy = jest.spyOn(pool, 'connect').mockImplementation(((callback?: unknown) =>
    typeof callback === 'function' ? realConnect(callback) : wrapClient()) as never);
  return {
    workspacesInTransaction,
    restore: () => {
      spy.mockRestore();
      for (const [client, realQuery] of originals) client.query = realQuery;
    },
  };
}

async function waitFor(condition: () => boolean, ms = 3000) {
  const until = Date.now() + ms;
  while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
}

let lines: string[];

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}/api/auth`;
});

beforeEach(() => {
  process.env.SIGNUP_ALERT_EMAIL_TO = FOUNDER;
  lines = [];
  for (const level of ['log', 'error', 'warn', 'debug', 'info'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  }
});

afterEach(() => {
  jest.restoreAllMocks();
  if (savedRecipient === undefined) delete process.env.SIGNUP_ALERT_EMAIL_TO;
  else process.env.SIGNUP_ALERT_EMAIL_TO = savedRecipient;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const { rows } = await db.query('SELECT id FROM users WHERE email = ANY($1)', [createdEmails]);
  const userIds = rows.map((row) => row.id);
  const { rows: orgRows } = await db.query('SELECT organization_id FROM organization_memberships WHERE user_id = ANY($1)', [userIds]);
  const orgIds = orgRows.map((row) => row.organization_id);
  await db.query('DELETE FROM sessions WHERE user_id = ANY($1)', [userIds]);
  await db.query('DELETE FROM organization_memberships WHERE user_id = ANY($1)', [userIds]);
  await db.query('DELETE FROM analytics_events WHERE organization_id = ANY($1)', [orgIds]);
  await db.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await db.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  await db.end();
});

describe('POST /api/auth/register -> founder alert', () => {
  let baseline: { status: number; shape: unknown; message: string };

  beforeAll(async () => {
    // The response with the alert off, for comparison.
    const saved = process.env.SIGNUP_ALERT_EMAIL_TO;
    delete process.env.SIGNUP_ALERT_EMAIL_TO;
    const response = await register(validSignup(uniqueEmail('alert-baseline')));
    process.env.SIGNUP_ALERT_EMAIL_TO = saved;
    baseline = { status: response.status, shape: shape(response.body), message: response.body.data.message };
    expect(baseline.status).toBe(201);
  });

  it('one successful signup starts exactly one alert, with the committed registration', async () => {
    const notify = jest.spyOn(founderAlerts, 'notifySignupAlert').mockResolvedValue('sent');
    const email = uniqueEmail('alert-once');

    const fullName = uniqueName('Once User');
    const response = await register(validSignup(email, fullName));

    expect(response.status).toBe(201);
    await waitFor(() => notify.mock.calls.length > 0);
    expect(notify).toHaveBeenCalledTimes(1);
    const input = notify.mock.calls[0][0];
    expect(input).toEqual({
      organizationId: response.body.data.organization.id,
      workspaceName: `${fullName}'s Workspace`,
      email,
      plan: 'free',
      emailVerified: false,
      signedUpAt: expect.any(Date),
    });
    const { rows } = await db.query('SELECT created_at FROM organizations WHERE id = $1', [input.organizationId]);
    expect(input.signedUpAt.getTime()).toBe(new Date(rows[0].created_at).getTime());
  });

  it.each([
    [
      'throws synchronously',
      () => {
        throw new Error('alert exploded');
      },
    ],
    ['rejects', () => Promise.reject(new Error('alert rejected'))],
    ['never settles', () => new Promise<never>(() => {})],
  ])('the alert %s: 201 with the same body, without waiting on it', async (_label, behaviour) => {
    const notify = jest.spyOn(founderAlerts, 'notifySignupAlert').mockImplementation(behaviour as any);

    const response = await register(validSignup(uniqueEmail('alert-broken')));

    expect(response.status).toBe(201);
    expect(shape(response.body)).toEqual(baseline.shape);
    expect(response.body.data.message).toBe(baseline.message);
    expect(response.body.success).toBe(true);
    await waitFor(() => notify.mock.calls.length > 0);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('the real alert with a Resend request that never settles: the 201 arrives while the alert is still pending', async () => {
    // Only the founder alert hangs: register() awaits the customer's
    // verification email, which answers normally.
    const resend = fakeResend((payload) =>
      payload.to === FOUNDER ? new Promise<never>(() => {}) : Promise.resolve({ data: { id: 'verify-id' }, error: null })
    );
    // A shorter deadline than 5 s so the test can also see the alert end.
    founderAlerts.founderAlertTestHooks.timeoutMs = 1500;
    try {
      const email = uniqueEmail('alert-hang');

      const response = await register(validSignup(email));

      expect(response.status).toBe(201);
      expect(shape(response.body)).toEqual(baseline.shape);
      // The founder alert was handed to Resend (and is still waiting on it),
      // and no outcome has been logged: the response did not wait for it.
      await waitFor(() => resend.send.mock.calls.some(([payload]: any) => payload.to === FOUNDER));
      expect(resend.send.mock.calls.filter(([payload]: any) => payload.to === FOUNDER)).toHaveLength(1);
      expect(lines.filter((line) => line.startsWith('[FounderAlert]'))).toEqual([]);

      // Then the deadline ends it: one timeout line, nothing else.
      const orgId = response.body.data.organization.id;
      await waitFor(() => lines.some((line) => line.startsWith('[FounderAlert]')), 4000);
      expect(lines.filter((line) => line.startsWith('[FounderAlert]'))).toEqual([`[FounderAlert] timeout kind=signup org=${orgId}`]);
      expect((resend.send.mock.calls.find(([payload]: any) => payload.to === FOUNDER) as any)[1].signal.aborted).toBe(true);
    } finally {
      delete founderAlerts.founderAlertTestHooks.timeoutMs;
      resend.restore();
    }
  }, 15_000);

  it('a rejected duplicate email starts no alert', async () => {
    const email = uniqueEmail('alert-dup');
    const first = await register(validSignup(email));
    expect(first.status).toBe(201);
    const notify = jest.spyOn(founderAlerts, 'notifySignupAlert').mockResolvedValue('sent');

    const second = await register(validSignup(email, uniqueName('Duplicate')));

    expect(second.status).toBe(400);
    expect(second.body.error).toBe('Email already registered');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notify).not.toHaveBeenCalled();
  });

  it('a signup whose transaction rolls back starts no alert and leaves no workspace', async () => {
    const notify = jest.spyOn(founderAlerts, 'notifySignupAlert').mockResolvedValue('sent');
    const email = uniqueEmail('alert-rollback');
    const fullName = uniqueName('Rollback User');
    const membershipInsert = failMembershipInsert(`${fullName}'s Workspace`);

    let response: Awaited<ReturnType<typeof register>>;
    try {
      response = await register(validSignup(email, fullName));
    } finally {
      membershipInsert.restore();
    }

    // The workspace row existed inside the transaction when it failed, so its absence below is the rollback.
    expect(membershipInsert.workspacesInTransaction).toEqual([1]);
    // An unexpected database error is the generic 500 (#440).
    expect(response.status).toBe(500);
    expect(response.body).toEqual({ success: false, error: REGISTER_GENERIC_ERROR });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notify).not.toHaveBeenCalled();
    const { rows } = await db.query('SELECT count(*)::int AS n FROM users WHERE email = $1', [email]);
    expect(rows[0].n).toBe(0);
    const { rows: orgs } = await db.query('SELECT count(*)::int AS n FROM organizations WHERE name = $1', [`${fullName}'s Workspace`]);
    expect(orgs[0].n).toBe(0);
  });

  it('SIGNUP_ALERT_EMAIL_TO unset: the real alert sends nothing', async () => {
    delete process.env.SIGNUP_ALERT_EMAIL_TO;
    const resend = fakeResend();
    try {
      const response = await register(validSignup(uniqueEmail('alert-off')));
      expect(response.status).toBe(201);
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Only the customer's verification email went out.
      expect(resend.send).toHaveBeenCalledTimes(1);
      expect((resend.send.mock.calls[0][0] as any).subject).toBe('Verify your email address');
      expect(lines.filter((line) => line.startsWith('[FounderAlert]'))).toEqual([]);
    } finally {
      resend.restore();
    }
  });

  it('end to end: the founder gets one alert, the customer gets the verification email, and no log line carries a full address', async () => {
    const resend = fakeResend();
    try {
      const email = uniqueEmail('alert-e2e');
      const fullName = uniqueName('E2E User');

      const response = await register(validSignup(email, fullName));

      expect(response.status).toBe(201);
      await waitFor(() => lines.some((line) => line.startsWith('[FounderAlert]')));
      const deliveries = resend.send.mock.calls.map(([payload]: any) => payload);
      expect(deliveries.map((payload: any) => [payload.to, payload.subject])).toEqual(
        expect.arrayContaining([
          [email, 'Verify your email address'],
          [FOUNDER, 'New DevControl signup'],
        ])
      );
      expect(deliveries).toHaveLength(2);
      const alert = deliveries.find((payload: any) => payload.to === FOUNDER);
      expect(alert.html).toContain(email);
      expect(alert.subject).not.toContain(email);

      const orgId = response.body.data.organization.id;
      expect(lines.filter((line) => line.startsWith('[FounderAlert]'))).toEqual([`[FounderAlert] sent kind=signup org=${orgId}`]);
      const everything = lines.join('\n');
      expect(everything).not.toContain(email);
      expect(everything).not.toContain(FOUNDER);
      // The signup line names the workspace by id only; the email-service line shows the masked form.
      expect(everything).toContain(`✅ Created organization ${orgId}`);
      expect(everything).toContain('[Email Service] verification email sent to a***@example.com');
      // Nothing that identifies the customer: not the email's local part, the full name or the slug.
      const slug = response.body.data.organization.slug;
      expect(slug).toContain(email.split('@')[0]);
      for (const identifying of [email.split('@')[0], fullName, slug]) {
        expect(everything).not.toContain(identifying);
      }
    } finally {
      resend.restore();
    }
  });
});
