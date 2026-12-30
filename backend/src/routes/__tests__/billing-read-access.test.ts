/**
 * Who may read invoices, payments and refunds (founder ruling PR-P3 D7):
 * workspace owners and admins only.
 *
 * Drives the real /api/stripe, /api/payments and /api/refunds routes over HTTP,
 * authenticate() included, against live Postgres. Only the token's verification
 * and the Stripe calls are stubbed: the role comes from the caller's current
 * membership, so the JWT role claim below is always 'owner' and must not count.
 */
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import { Connection, Pool } from 'pg';
import { authService } from '../../services/auth.service';
import { ERROR_REFERENCE_PATTERN } from '../../services/error-reference';
import stripeService from '../../services/stripe.service';
import * as subscriptionSnapshots from '../../services/subscription-snapshot.service';
import { requestLogContext } from '../../utils/request-log-context';
import paymentsRoutes from '../payments.routes';
import refundsRoutes from '../refunds.routes';
import stripeRoutes from '../stripe.routes';

const DENIED = 'Only workspace owners and admins can see invoices, payments and refunds. Ask a workspace owner or admin.';
const ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
type Role = (typeof ROLES)[number];

const db = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
});

interface Workspace {
  id: string;
  customerId: string;
  invoiceId: string;
  refundId: string;
  users: Record<Role, string>;
}

const orgIds: string[] = [];
const userIds: string[] = [];
const suffix = () => `${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
const CREATED = 1762000000;

async function addMember(orgId: string, userId: string, role: Role): Promise<void> {
  await db.query(
    'INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, $3, NOW(), true)',
    [orgId, userId, role]
  );
}

async function buildWorkspace(): Promise<Workspace> {
  const s = suffix();
  const customerId = `cus_test_${s}`;
  const { rows } = await db.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, stripe_customer_id)
     VALUES ($1, $2, $1, 'pro', $3) RETURNING id`,
    [`Billing Read ${s}`, `billing-read-${s}`, customerId]
  );
  const id = rows[0].id as string;
  orgIds.push(id);
  const users = {} as Record<Role, string>;
  for (const role of ROLES) {
    const user = await db.query("INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Billing Read User') RETURNING id", [
      `billing-read-${role}-${s}@example.com`,
    ]);
    users[role] = user.rows[0].id;
    userIds.push(users[role]);
    await addMember(id, users[role], role);
  }
  const invoiceId = `in_test_${s}`;
  const refundId = `re_test_${s}`;
  await db.query(
    `INSERT INTO refunds (organization_id, stripe_refund_id, stripe_payment_intent_id, stripe_invoice_id, amount, currency, status, created_at)
     VALUES ($1, $2, $3, $4, 1234, 'usd', 'succeeded', '2026-11-01T00:00:00Z')`,
    [id, refundId, `pi_test_${s}`, invoiceId]
  );
  return { id, customerId, invoiceId, refundId, users };
}

/** The invoice Stripe holds for one workspace's customer. */
const invoiceOf = (w: Workspace) => ({
  id: w.invoiceId, customer: w.customerId, customer_name: 'Acme', number: 'INV-1', status: 'paid', amount_paid: 4900, amount_due: 4900,
  currency: 'usd', created: CREATED, invoice_pdf: 'https://pdf.example', hosted_invoice_url: 'https://hosted.example', description: null,
});

let a: Workspace;
let b: Workspace;
let server: http.Server;
let base: string;
let stripeCalls: jest.SpyInstance[];
let logged: string[];

beforeAll(async () => {
  a = await buildWorkspace();
  b = await buildWorkspace();
  const app = express();
  app.use(requestLogContext);
  app.use(express.json());
  app.use('/api/stripe', stripeRoutes);
  app.use('/api/payments', paymentsRoutes);
  app.use('/api/refunds', refundsRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(() => {
  logged = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation((...args) => { logged.push(args.map(String).join(' ')); });
  }
  const byCustomer = (customerId: string) => [a, b].filter((w) => w.customerId === customerId).map(invoiceOf);
  stripeCalls = [
    jest.spyOn(stripeService, 'listInvoices').mockImplementation(async (customerId: string) => byCustomer(customerId) as any),
    jest.spyOn(stripeService, 'getInvoice').mockImplementation(async (id: string) => {
      const found = [a, b].find((w) => w.invoiceId === id);
      if (!found) throw new Error('No such invoice');
      return invoiceOf(found) as any;
    }),
    jest.spyOn(stripeService, 'listInvoicePayments').mockResolvedValue([] as any),
  ];
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.query('DELETE FROM refunds WHERE organization_id = ANY($1)', [orgIds]);
  await db.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [orgIds]);
  await db.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await db.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  await db.end();
});

async function get(path: string, caller: { userId: string; orgId: string } | null, headers: Record<string, string> = {}) {
  if (caller) {
    jest.spyOn(authService, 'verifyToken').mockReturnValue({
      userId: caller.userId, organizationId: caller.orgId, email: 'claim@example.com', role: 'owner', type: 'access',
    } as any);
  }
  const res = await fetch(`${base}${path}`, { headers: { ...(caller ? { Authorization: 'Bearer test-token' } : {}), ...headers } });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) };
}

const payment = (w: Workspace) => ({
  id: w.invoiceId, amount: 4900, currency: 'usd', status: 'succeeded', paymentMethod: 'card', paymentMethodType: 'card', invoiceId: w.invoiceId,
  customerId: w.customerId, customerName: 'Acme', transactionId: 'INV-1', createdAt: new Date(CREATED * 1000).toISOString(),
  updatedAt: new Date(CREATED * 1000).toISOString(), hostedUrl: 'https://hosted.example', pdfUrl: 'https://pdf.example',
});

/** Every read of invoices, payments and refunds, and what an owner or admin gets: the shape before this change. */
const READS: [string, (w: Workspace) => string, (w: Workspace) => unknown][] = [
  ['invoices', () => '/api/stripe/invoices', (w) => [{
    id: w.invoiceId, number: 'INV-1', status: 'paid', amount_paid: 4900, currency: 'usd', created: CREATED,
    pdfUrl: 'https://pdf.example', hostedUrl: 'https://hosted.example', amount_refunded: 1234, refund_status: 'partial',
  }]],
  ['payments', () => '/api/payments', (w) => [payment(w)]],
  ['payment stats', () => '/api/payments/stats', () => ({ totalAmount: 4900, totalCount: 1, successfulCount: 1, failedCount: 0, refundedAmount: 1234 })],
  ['one payment', (w) => `/api/payments/${w.invoiceId}`, payment],
  ['refunds', () => '/api/refunds', (w) => [{
    id: w.refundId, paymentId: w.invoiceId, amount: 1234, currency: 'usd', status: 'succeeded', createdAt: '2026-11-01T00:00:00.000Z',
  }]],
  ['refund stats', () => '/api/refunds/stats', () => ({ totalAmount: 1234, totalCount: 1 })],
];

/**
 * The text of every query sent to Postgres from now on, read where pg writes it
 * to the socket: the app pool wraps its clients' own `query`, so a spy there
 * misses the connections already open.
 */
function recordQueries(): string[] {
  const sent: string[] = [];
  const wire = Connection.prototype as unknown as Record<'query' | 'parse', (query: string | { text: string }, ...rest: unknown[]) => void>;
  for (const method of ['query', 'parse'] as const) {
    const send = wire[method];
    jest.spyOn(wire, method).mockImplementation(function (this: unknown, query, ...rest) {
      sent.push(typeof query === 'string' ? query : query.text);
      return send.call(this, query, ...rest);
    });
  }
  return sent;
}

/** A refused read: the approved text alone, a reference that is in the log, and nothing of the workspace's billing anywhere. */
function expectDenied(res: Awaited<ReturnType<typeof get>>, sent: string[]) {
  expect(res.status).toBe(403);
  expect(res.body).toEqual({
    success: false, error: DENIED, code: 'billing_access_denied', reference: expect.stringMatching(new RegExp(`^${ERROR_REFERENCE_PATTERN}$`)),
  });
  const lines = logged.filter((line) => line.includes(res.body.reference));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('surface=billing.read code=billing_access_denied');
  for (const text of [res.text, ...logged]) expect(text).not.toMatch(/cus_|in_test|re_test|pi_test|4900|1234/);
  // Nothing was read first: no Stripe call, and no query for the customer or the refunds.
  for (const call of stripeCalls) expect(call).not.toHaveBeenCalled();
  expect(sent.some((sql) => sql.includes('organization_memberships'))).toBe(true);
  expect(sent.filter((sql) => /stripe_|refunds/i.test(sql))).toEqual([]);
}

describe.each(READS)('%s', (_name, path, expected) => {
  it.each(['owner', 'admin'] as const)('%s: the same answer as before', async (role) => {
    const res = await get(path(a), { userId: a.users[role], orgId: a.id });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: expected(a) });
  });

  it.each(['member', 'viewer'] as const)('%s: refused before anything is read, whatever the token or the request claims', async (role) => {
    const sent = recordQueries();
    const res = await get(`${path(a)}?role=owner`, { userId: a.users[role], orgId: a.id }, { 'X-User-Role': 'owner', 'X-Tenant-ID': a.id });
    expectDenied(res, sent);
  });

  it('signed out: 401', async () => {
    const res = await get(path(a), null);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, error: 'No authentication token provided' });
    for (const call of stripeCalls) expect(call).not.toHaveBeenCalled();
  });

  it("workspace A's owner, only a member of B: refused in B", async () => {
    await addMember(b.id, a.users.owner, 'member');
    try {
      const sent = recordQueries();
      expectDenied(await get(path(b), { userId: a.users.owner, orgId: b.id }, { 'X-Tenant-ID': a.id }), sent);
    } finally {
      await db.query('DELETE FROM organization_memberships WHERE organization_id = $1 AND user_id = $2', [b.id, a.users.owner]);
    }
  });

  it("workspace A's owner, not in B: 401 in B, and nothing of B while in A", async () => {
    expect((await get(path(b), { userId: a.users.owner, orgId: b.id })).status).toBe(401);
    const res = await get(path(b), { userId: a.users.owner, orgId: a.id }, { 'X-Tenant-ID': b.id });
    for (const id of [b.id, b.customerId, b.refundId]) expect(res.text).not.toContain(id);
    expect(res.text).not.toContain(b.invoiceId);
  });
});

it("one payment: workspace A's owner asking for B's invoice gets 404", async () => {
  const res = await get(`/api/payments/${b.invoiceId}`, { userId: a.users.owner, orgId: a.id });
  expect(res.status).toBe(404);
  expect(res.body).toEqual({ success: false, error: 'Payment not found' });
});

describe('the plan (GET /api/stripe/subscription) while a payment has failed', () => {
  const FAILED = Date.UTC(2026, 11, 20) / 1000;
  const GRACE_ENDS = Date.UTC(2099, 0, 1) / 1000;
  const PERIOD_END = Date.UTC(2099, 1, 1) / 1000;
  const price = { amount: 4900, currency: 'usd', interval: 'month' };
  const plan = { storedTier: 'pro', effectiveTier: 'pro', entitlementHold: null, source: 'subscription', isTopPlan: false };
  const trial = { used: false, active: false, endsAt: null, eligible: false };
  const actions = { selfServe: 'change_plan', showUpgrade: true, manageSubscription: true };
  const dates = { currentPeriodEnd: PERIOD_END, cancelAtPeriodEnd: false, cancelAt: null };
  let usage: unknown;

  beforeAll(async () => {
    await db.query(
      `UPDATE organizations SET stripe_subscription_id = $2, subscription_status = 'past_due', billing_lifecycle_state = 'grace_period',
         payment_failed_at = to_timestamp($3), grace_period_ends_at = to_timestamp($4) WHERE id = $1`,
      [a.id, `sub_test_${a.id}`, FAILED, GRACE_ENDS]
    );
  });

  beforeEach(() => {
    jest.spyOn(subscriptionSnapshots, 'cachedSubscription').mockReturnValue({ ...dates, trialEnd: null, price } as any);
    usage = { awsResources: { used: 0, limit: expect.anything() }, services: { used: 0, limit: expect.anything() } };
  });

  const read = (role: Role) => get('/api/stripe/subscription', { userId: a.users[role], orgId: a.id }, { 'X-User-Role': 'owner' });

  it.each(['owner', 'admin'] as const)('%s: every field, in the order it was sent before', async (role) => {
    const res = await read(role);
    expect(res.status).toBe(200);
    const expected = {
      tier: 'pro', status: 'past_due', ...dates,
      billingLifecycleState: 'grace_period', paymentFailedAt: FAILED, graceEndsAt: GRACE_ENDS, isRestricted: false,
      plan, subscription: { status: 'past_due', ...dates, price }, trial, usage: res.body.data.usage, actions,
    };
    expect(res.body.data.usage).toEqual(usage);
    expect(res.text).toBe(JSON.stringify({ success: true, data: expected }));
  });

  it.each(['member', 'viewer'] as const)('%s: the plan, price and limits, and nothing about the payment', async (role) => {
    const res = await read(role);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { tier: 'pro', ...dates, plan, subscription: { ...dates, price }, trial, usage, actions } });
    expect(res.text).not.toMatch(new RegExp(`${FAILED}|${GRACE_ENDS}|past_due|grace|paymentFailed|"status"|isRestricted`));
  });
});
