/**
 * Campaign attribution through a signup: POST /api/auth/register over an
 * in-process server with the real auth routes, the real global sanitizer (it
 * rewrites every "/" in the body, so a test without it would miss a landing
 * path being lost) and real Postgres. The Resend client is faked, so no email
 * can be sent and every delivery is recorded.
 *
 * The isolation tests run the event write and the connect alert's lookup as a
 * throwaway NOSUPERUSER NOBYPASSRLS role, as production does, through a pool
 * swapped in behind config/database (the technique of
 * config/__tests__/database.tenant-tag-reset.test.ts).
 */
import express from 'express';
import http from 'http';
import { Pool } from 'pg';

const mockPools: { current?: Pool } = {};
jest.mock('../../config/database', () => {
  const actual = jest.requireActual('../../config/database');
  return {
    ...actual,
    get pool() {
      return mockPools.current ?? actual.pool;
    },
  };
});

// More signups than the limiter allows one address; it has its own suite
// (middleware/__tests__/rate-limiter-contract.test.ts).
jest.mock('../../middleware/rateLimiter', () => ({
  ...jest.requireActual('../../middleware/rateLimiter'),
  authRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { applyBodyParsing, applyInputSanitizer } from '../../middleware/body-parsing';
import authRoutes from '../../routes/auth.routes';
import { trackFunnelEventOnce } from '../analyticsEvents';
import { emailService } from '../email.service';
import { notifyAwsConnectedAlert } from '../founder-alerts.service';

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
const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const TOUCH = {
  source: 'example-news',
  medium: 'email',
  campaign: 'launch-week',
  referrerHost: 'news.example.com',
  landingPath: '/docs/getting-started',
};
const STORED = {
  utm_source: 'example-news',
  utm_medium: 'email',
  utm_campaign: 'launch-week',
  referrer_host: 'news.example.com',
  landing_path: '/docs/getting-started',
};

let server: http.Server;
let url: string;
let lines: string[];
let deliveries: Array<{ to: string; subject: string; html: string }>;
let previousResend: unknown;

function signupBody(extra: Record<string, unknown> = {}) {
  const id = unique();
  const email = `attribution-${id}@example.com`;
  createdEmails.push(email);
  return { email, password: 'Sup3rSecret!1', fullName: `Attribution User ${id}`, ...extra };
}

async function register(body: Record<string, unknown> | string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as any };
}

async function signupEvents(organizationId: string) {
  const { rows } = await db.query(
    `SELECT * FROM analytics_events WHERE organization_id = $1 AND event_name = 'signup_completed'`,
    [organizationId]
  );
  return rows;
}

async function founderAlert() {
  const until = Date.now() + 3000;
  while (!lines.some((line) => line.startsWith('[FounderAlert]')) && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const alerts = deliveries.filter((delivery) => delivery.to === FOUNDER);
  expect(alerts).toHaveLength(1);
  return alerts[0];
}

const rowsOf = (html: string) =>
  Object.fromEntries([...html.matchAll(/<tr><th>(.*?)<\/th><td>(.*?)<\/td><\/tr>/g)].map(([, label, value]) => [label, value]));

/** The response's shape (every key, recursively), without the per-signup values. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shape((value as any)[key])]));
  }
  return typeof value;
}

beforeAll(async () => {
  const app = express();
  // server.ts's body parsers and input sanitizer, through the same functions, before the routes.
  applyBodyParsing(app);
  applyInputSanitizer(app);
  app.use('/api/auth', authRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as any).port}/api/auth/register`;
});

beforeEach(() => {
  process.env.SIGNUP_ALERT_EMAIL_TO = FOUNDER;
  lines = [];
  for (const level of ['log', 'error', 'warn', 'debug', 'info'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      // An object argument is expanded the way the console would: a logged error must not hide its fields.
      lines.push(args.map((arg) => (typeof arg === 'string' ? arg : jest.requireActual('util').inspect(arg, { depth: 6 }))).join(' '));
    });
  }
  deliveries = [];
  previousResend = (emailService as any).resend;
  (emailService as any).resend = {
    emails: {
      send: jest.fn(async (payload: any) => {
        deliveries.push(payload);
        return { data: { id: 'fake-id' }, error: null };
      }),
    },
  };
});

afterEach(() => {
  jest.restoreAllMocks();
  mockPools.current = undefined;
  (emailService as any).resend = previousResend;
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

describe('what a signup stores', () => {
  it('the five fields next to the tier, slashes intact, on the one signup_completed row', async () => {
    const response = await register(signupBody({ attribution: TOUCH }));

    expect(response.status).toBe(201);
    const events = await signupEvents(response.body.data.organization.id);
    expect(events).toHaveLength(1);
    expect(events[0].properties).toEqual({ tier: 'free', ...STORED });
    expect(events[0].user_id).toBe(response.body.data.user.id);
    expect(events[0]).toMatchObject({ url: null, referrer: null, ip_address: null, user_agent: null, session_id: null });
  });

  it('a signup without attribution stores exactly what it always has', async () => {
    const response = await register(signupBody());
    const [event] = await signupEvents(response.body.data.organization.id);
    expect(event.properties).toEqual({ tier: 'free' });
  });

  it('an attribution cannot overwrite the tier or add a key', async () => {
    const response = await register(signupBody({ attribution: { ...TOUCH, tier: 'enterprise', utm_content: 'lead-1', email: 'x' } }));
    const [event] = await signupEvents(response.body.data.organization.id);
    expect(event.properties).toEqual({ tier: 'free', ...STORED });
  });

  it('a "__proto__" key supplies nothing', async () => {
    const body = JSON.stringify(signupBody({ attribution: {} })).replace('"attribution":{}', '"attribution":{"__proto__":{"source":"example-news"}}');
    expect(body).toContain('__proto__');
    const response = await register(body);
    expect(response.status).toBe(201);
    const [event] = await signupEvents(response.body.data.organization.id);
    expect(event.properties).toEqual({ tier: 'free' });
  });
});

describe('attribution never affects the signup', () => {
  let baseline: unknown;

  it('201 with the same body shape, with and without it, and it is never echoed', async () => {
    baseline = shape((await register(signupBody())).body);
    const response = await register(signupBody({ attribution: TOUCH }));
    expect(response.status).toBe(201);
    expect(shape(response.body)).toEqual(baseline);
    expect(JSON.stringify(response.body)).not.toContain('launch-week');
  });

  it.each([
    ['null', null],
    ['a string', 'example-news'],
    ['a number', 42],
    ['an array', [TOUCH]],
    ['nested objects', { source: { $ne: null }, campaign: [['x']] }],
    ['markup', { source: '<script>alert(1)</script>', campaign: '"><img src=x>' }],
    ['oversized values', { source: 'a'.repeat(50_000), campaign: 'b'.repeat(101) }],
  ])('%s: 201, the same shape, nothing stored', async (_label, attribution) => {
    const response = await register(signupBody({ attribution }));
    expect(response.status).toBe(201);
    expect(shape(response.body)).toEqual(baseline);
    const [event] = await signupEvents(response.body.data.organization.id);
    expect(event.properties).toEqual({ tier: 'free' });
  });

  it('a duplicate email is still the same 400, with no second event', async () => {
    const body = signupBody({ attribution: TOUCH });
    const first = await register(body);
    const second = await register({ ...body, fullName: `Duplicate ${unique()}` });
    expect(second).toEqual({ status: 400, body: { success: false, error: 'Email already registered' } });
    expect(await signupEvents(first.body.data.organization.id)).toHaveLength(1);
  });

  it('the event insert failing: 201, the workspace exists, and the log line has the error name and code only', async () => {
    const failing = poolWithFailingEventInsert();
    mockPools.current = failing;
    let response: Awaited<ReturnType<typeof register>>;
    try {
      response = await register(signupBody({ attribution: TOUCH }));
    } finally {
      mockPools.current = undefined;
      await failing.end();
    }

    expect(response.status).toBe(201);
    const orgId = response.body.data.organization.id;
    expect((await db.query('SELECT count(*)::int AS n FROM organizations WHERE id = $1', [orgId])).rows[0].n).toBe(1);
    expect(await signupEvents(orgId)).toHaveLength(0);
    expect(lines).toContain(`[FunnelEvent] Failed to record signup_completed (once) for org ${orgId}: name=error code=23514`);
    expectNoAttributionLogged();
  });
});

/**
 * A pool on which the analytics_events INSERT is refused the way PostgreSQL
 * refuses a row: the error quotes the whole row in its message and `detail`.
 * Every other statement runs.
 */
function poolWithFailingEventInsert(): Pool {
  const failing = new Pool(dbConfig());
  failing.on('connect', (client) => {
    const realQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as { query: unknown }).query = (...args: unknown[]) => {
      const [text, values] = args;
      if (typeof text !== 'string' || !text.includes('INSERT INTO analytics_events')) return realQuery(...args);
      const row = `Failing row contains (${JSON.stringify(values)})`;
      return Promise.reject(Object.assign(new Error(row), { name: 'error', code: '23514', detail: row }));
    };
  });
  return failing;
}

function expectNoAttributionLogged() {
  const everything = lines.join('\n');
  for (const value of ['example-news', 'launch-week', 'news.example.com', 'getting-started']) {
    expect(everything).not.toContain(value);
  }
}

describe('logs and the founder alert', () => {
  it('a successful signup logs no attribution value; the alert shows all five in its body and none in its subject', async () => {
    const response = await register(signupBody({ attribution: TOUCH }));
    expect(response.status).toBe(201);

    const alert = await founderAlert();
    expect(alert.subject).toBe('New DevControl signup');
    expect(rowsOf(alert.html)).toMatchObject({
      'Campaign source': 'example-news',
      'Campaign medium': 'email',
      'Campaign name': 'launch-week',
      'Referring site': 'news.example.com',
      'Landing page': '/docs/getting-started',
    });
    expect(rowsOf(alert.html)).not.toHaveProperty('Campaign');
    expect(lines.join('\n')).toContain('[FounderAlert] sent kind=signup');
    expectNoAttributionLogged();
  });

  it('without a campaign the alert says "none recorded", never "direct"', async () => {
    await register(signupBody());
    const alert = await founderAlert();
    expect(rowsOf(alert.html)).toMatchObject({ Campaign: 'none recorded' });
    expect(alert.html).not.toMatch(/direct/i);
  });
});

describe('one workspace never sees another\'s campaign', () => {
  const ROLE = `attribution_rls_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let rolePool: Pool;

  beforeAll(async () => {
    await db.query(`CREATE ROLE ${ROLE} NOSUPERUSER NOBYPASSRLS`);
    await db.query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
    await db.query(`GRANT SELECT ON organizations, users TO ${ROLE}`);
    await db.query(`GRANT SELECT, INSERT ON analytics_events TO ${ROLE}`);
    rolePool = new Pool({ ...dbConfig(), max: 2, options: `-c role=${ROLE}` });
  });

  afterAll(async () => {
    await rolePool.end();
    await db.query(`DROP OWNED BY ${ROLE}`);
    await db.query(`DROP ROLE ${ROLE}`);
  });

  async function twoSignups() {
    const a = await register(signupBody({ attribution: { source: 'source-a', campaign: 'campaign-a' } }));
    const b = await register(signupBody({ attribution: { source: 'source-b', campaign: 'campaign-b' } }));
    const ids = (r: typeof a) => ({ organizationId: r.body.data.organization.id as string, userId: r.body.data.user.id as string });
    return { a: ids(a), b: ids(b) };
  }

  it('under row-level security each workspace reads only its own event', async () => {
    const { a, b } = await twoSignups();
    const campaignsSeenBy = async (organizationId: string) => {
      const client = await rolePool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.current_organization_id', $1, true)", [organizationId]);
        const { rows } = await client.query(
          `SELECT properties->>'utm_campaign' AS campaign FROM analytics_events
            WHERE event_name = 'signup_completed' AND organization_id = ANY($1)`,
          [[a.organizationId, b.organizationId]]
        );
        await client.query('ROLLBACK');
        return rows.map((row) => row.campaign);
      } finally {
        client.release();
      }
    };
    expect(await campaignsSeenBy(a.organizationId)).toEqual(['campaign-a']);
    expect(await campaignsSeenBy(b.organizationId)).toEqual(['campaign-b']);
  });

  it.each([
    ['as the connecting superuser, where only the query itself isolates', false],
    ['as a role that row-level security applies to', true],
  ])('the AWS-connected alert shows its own workspace\'s campaign, %s', async (_label, asRole) => {
    const { b } = await twoSignups(); // b is the later signup: an unfiltered lookup would find an earlier one
    deliveries.length = 0;
    lines.length = 0;
    if (asRole) mockPools.current = rolePool;

    await expect(notifyAwsConnectedAlert({ ...b, connectedAt: new Date() })).resolves.toBe('sent');

    expect(deliveries).toHaveLength(1);
    expect(rowsOf(deliveries[0].html)).toMatchObject({ 'Campaign source': 'source-b', 'Campaign name': 'campaign-b' });
    expect(deliveries[0].html).not.toContain('campaign-a');
    expect(deliveries[0].subject).toBe('DevControl: AWS connected');
    expect(lines.join('\n')).not.toContain('campaign-b');
  });

  it('the event can be written as a role that row-level security applies to', async () => {
    const { a } = await twoSignups();
    await db.query('DELETE FROM analytics_events WHERE organization_id = $1', [a.organizationId]);
    mockPools.current = rolePool;
    await expect(
      trackFunnelEventOnce({ ...a, eventName: 'signup_completed', properties: { tier: 'free', ...STORED } })
    ).resolves.toBe(true);
    expect((await signupEvents(a.organizationId))[0].properties).toEqual({ tier: 'free', ...STORED });
  });
});
