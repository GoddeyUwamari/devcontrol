/**
 * The "AWS connected" founder alert at its call site: POST /api/aws/accounts
 * over an in-process HTTP server with the real route, real aws_accounts INSERT
 * and real funnel rows. Stubbed, as in aws-connection-funnel-event.test.ts:
 * JWT verification, STS and the background discovery kickoff; plus, here, the
 * founder-alert function (to make it throw, reject or hang) or the Resend
 * client inside the shared EmailService (so no email can be sent and every
 * delivery is recorded).
 */
import express from 'express';
import http from 'http';
import { Pool } from 'pg';
import awsRoutes from '../aws.routes';
import { authService } from '../../services/auth.service';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import { emailService } from '../../services/email.service';
import * as founderAlerts from '../../services/founder-alerts.service';
import { ensureSharedFixtureTable } from './shared-fixture-tables';

jest.mock('@aws-sdk/client-sts', () => ({
  STSClient: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({}),
  })),
  AssumeRoleCommand: jest.fn().mockImplementation((input: unknown) => input),
}));

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const pool = new Pool(dbConfig());
const FOUNDER = 'founder@example.com';
const savedRecipient = process.env.SIGNUP_ALERT_EMAIL_TO;
const savedPlatformAccountId = process.env.AWS_ACCOUNT_ID;
const createdOrgIds: string[] = [];
const createdUserIds: string[] = [];

let server: http.Server;
let baseUrl: string;
let lines: string[];

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** aws_accounts.account_id is UNIQUE: a fresh one per connect. */
function uniqueAccountId(): string {
  return String(100000000000 + Math.floor(Math.random() * 899999999999));
}

async function insertOrg(minutesAgo = 0): Promise<string> {
  const suffix = uniqueSuffix();
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status, created_at)
     VALUES ($1, $2, $1, 'free', 'free', NOW() - make_interval(mins => $3))
     RETURNING id`,
    [`Alert Org ${suffix}`, `alert-org-${suffix}`, minutesAgo]
  );
  createdOrgIds.push(rows[0].id);
  return rows[0].id as string;
}

async function insertOwner(orgId: string): Promise<{ userId: string; email: string }> {
  const email = `alert-owner-${uniqueSuffix()}@example.com`;
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, full_name, is_email_verified) VALUES ($1, 'x', 'Alert Owner', true) RETURNING id`,
    [email]
  );
  createdUserIds.push(rows[0].id);
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active)
     VALUES ($1, $2, 'owner', NOW(), true)`,
    [orgId, rows[0].id]
  );
  return { userId: rows[0].id as string, email };
}

async function insertPriorConnection(orgId: string, userId: string) {
  await pool.query(
    `INSERT INTO analytics_events (user_id, organization_id, event_name, event_category, properties, created_at)
     VALUES ($1, $2, 'aws_connection_completed', 'funnel', '{}'::jsonb, NOW() - interval '1 day')`,
    [userId, orgId]
  );
}

async function workspaceName(orgId: string): Promise<string> {
  const { rows } = await pool.query('SELECT name FROM organizations WHERE id = $1', [orgId]);
  return rows[0].name;
}

function stubAuth(userId: string, orgId: string) {
  jest.spyOn(authService, 'verifyToken').mockReturnValue({
    userId,
    email: 'not-used@example.com',
    organizationId: orgId,
    role: 'owner',
    type: 'access',
  } as any);
}

async function connect(accountId = uniqueAccountId()) {
  const roleArn = `arn:aws:iam::${accountId}:role/DevControlRole-${uniqueSuffix()}`;
  const response = await fetch(`${baseUrl}/accounts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
    body: JSON.stringify({ roleArn }),
  });
  return { status: response.status, body: (await response.json()) as any, accountId, roleArn };
}

/** A fake Resend client on the shared EmailService singleton: records every delivery, sends nothing. */
function fakeResend(reply: () => Promise<unknown> = async () => ({ data: { id: 'fake-id' }, error: null })) {
  // Called as send(payload, { signal }).
  const send = jest.fn<Promise<unknown>, [unknown, unknown?]>(() => reply());
  const previous = (emailService as any).resend;
  (emailService as any).resend = { emails: { send } };
  return { send, restore: () => ((emailService as any).resend = previous) };
}

const alertLines = () => lines.filter((line) => line.startsWith('[FounderAlert]'));

async function waitFor(condition: () => boolean, ms = 3000) {
  const until = Date.now() + ms;
  while (!condition() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 10));
}

/** The response's shape (every key, recursively), without per-connection values. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shape((value as any)[key])]));
  }
  return typeof value;
}

beforeAll(async () => {
  process.env.AWS_ACCOUNT_ID = '123456789012';
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await ensureSharedFixtureTable(pool, 'aws_connect_sessions');
  const app = express();
  app.use(express.json());
  app.use('/api/aws', awsRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}/api/aws`;
});

beforeEach(() => {
  process.env.SIGNUP_ALERT_EMAIL_TO = FOUNDER;
  lines = [];
  for (const level of ['log', 'error', 'warn', 'debug', 'info'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  }
  jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({
    job_id: 'stub-job',
    resources_discovered: 0,
    resources_updated: 0,
    resources_deleted: 0,
    errors: [],
  } as any);
});

afterEach(() => {
  jest.restoreAllMocks();
  if (savedRecipient === undefined) delete process.env.SIGNUP_ALERT_EMAIL_TO;
  else process.env.SIGNUP_ALERT_EMAIL_TO = savedRecipient;
});

afterAll(async () => {
  if (savedPlatformAccountId === undefined) delete process.env.AWS_ACCOUNT_ID;
  else process.env.AWS_ACCOUNT_ID = savedPlatformAccountId;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const table of ['aws_accounts', 'aws_connect_sessions']) {
    await pool.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [createdOrgIds]);
  }
  await pool.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1) OR user_id = ANY($2)', [
    createdOrgIds,
    createdUserIds,
  ]);
  await pool.query('DELETE FROM analytics_events WHERE organization_id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds]);
  await pool.end();
});

describe('POST /api/aws/accounts -> founder alert', () => {
  it('a successful connect starts exactly one alert, with the inserted row\'s connected_at and no AWS identifier', async () => {
    const orgId = await insertOrg();
    const { userId } = await insertOwner(orgId);
    stubAuth(userId, orgId);
    const notify = jest.spyOn(founderAlerts, 'notifyAwsConnectedAlert').mockResolvedValue('sent');

    const response = await connect();

    expect(response.status).toBe(201);
    await waitFor(() => notify.mock.calls.length > 0);
    expect(notify).toHaveBeenCalledTimes(1);
    const input = notify.mock.calls[0][0];
    expect(input).toEqual({ organizationId: orgId, userId, connectedAt: expect.any(Date) });
    const { rows } = await pool.query('SELECT connected_at FROM aws_accounts WHERE org_id = $1', [orgId]);
    expect(input.connectedAt.getTime()).toBe(new Date(rows[0].connected_at).getTime());
  });

  it('the 409 path (already connected) starts no alert', async () => {
    const orgId = await insertOrg();
    const { userId } = await insertOwner(orgId);
    stubAuth(userId, orgId);
    const first = await connect();
    expect(first.status).toBe(201);
    const notify = jest.spyOn(founderAlerts, 'notifyAwsConnectedAlert').mockResolvedValue('sent');

    const second = await connect();

    expect(second.status).toBe(409);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notify).not.toHaveBeenCalled();
  });

  it('a refused request (malformed role ARN) starts no alert', async () => {
    const orgId = await insertOrg();
    const { userId } = await insertOwner(orgId);
    stubAuth(userId, orgId);
    const notify = jest.spyOn(founderAlerts, 'notifyAwsConnectedAlert').mockResolvedValue('sent');

    const response = await fetch(`${baseUrl}/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ roleArn: 'not-an-arn' }),
    });

    expect(response.status).toBe(400);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(notify).not.toHaveBeenCalled();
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
  ])('the alert %s: still 201 with the same body shape', async (_label, behaviour) => {
    // Baseline with the alert off.
    const baseOrg = await insertOrg();
    const baseOwner = await insertOwner(baseOrg);
    stubAuth(baseOwner.userId, baseOrg);
    delete process.env.SIGNUP_ALERT_EMAIL_TO;
    const baseline = await connect();
    expect(baseline.status).toBe(201);
    process.env.SIGNUP_ALERT_EMAIL_TO = FOUNDER;

    const orgId = await insertOrg();
    const { userId } = await insertOwner(orgId);
    stubAuth(userId, orgId);
    const notify = jest.spyOn(founderAlerts, 'notifyAwsConnectedAlert').mockImplementation(behaviour as any);

    const response = await connect();

    expect(response.status).toBe(201);
    expect(shape(response.body)).toEqual(shape(baseline.body));
    await waitFor(() => notify.mock.calls.length > 0);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('the real alert with a Resend request that never settles: the 201 arrives first, then one timeout line', async () => {
    const orgId = await insertOrg();
    const { userId } = await insertOwner(orgId);
    stubAuth(userId, orgId);
    const resend = fakeResend(() => new Promise<never>(() => {}));
    founderAlerts.founderAlertTestHooks.timeoutMs = 1500;
    try {
      const response = await connect();

      expect(response.status).toBe(201);
      expect(alertLines()).toEqual([]);
      await waitFor(() => alertLines().length > 0, 4000);
      expect(alertLines()).toEqual([`[FounderAlert] timeout kind=connect org=${orgId}`]);
      expect(resend.send).toHaveBeenCalledTimes(1);
      expect((resend.send.mock.calls[0][1] as any).signal.aborted).toBe(true);
    } finally {
      delete founderAlerts.founderAlertTestHooks.timeoutMs;
      resend.restore();
    }
  });

  describe('first vs reconnect (real alert, real funnel rows)', () => {
    async function connectAndCaptureAlert() {
      const resend = fakeResend();
      try {
        const result = await connect();
        expect(result.status).toBe(201);
        await waitFor(() => alertLines().length > 0);
        return { result, deliveries: resend.send.mock.calls.map(([payload]: any) => payload) };
      } finally {
        resend.restore();
      }
    }

    it('no earlier connection: "first" (this connection\'s own funnel row is not counted)', async () => {
      const orgId = await insertOrg(90);
      const { userId, email } = await insertOwner(orgId);
      stubAuth(userId, orgId);

      const { result, deliveries } = await connectAndCaptureAlert();

      // This connection's own funnel row exists when the alert reads.
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM analytics_events WHERE organization_id = $1 AND event_name = 'aws_connection_completed'`,
        [orgId]
      );
      expect(rows[0].n).toBe(1);

      expect(alertLines()).toEqual([`[FounderAlert] sent kind=connect org=${orgId}`]);
      expect(deliveries).toHaveLength(1);
      const [alert] = deliveries;
      expect(alert.to).toBe(FOUNDER);
      expect(alert.subject).toBe('DevControl: AWS connected');
      expect(alert.html).toMatch(/<th>Connection<\/th><td>first<\/td>/);
      expect(alert.html).toMatch(/<th>Minutes since signup<\/th><td>(89|90|91)<\/td>/);
      expect(alert.html).toContain(email);
      expect(alert.html).toContain(await workspaceName(orgId));
      expect(alert.html).toMatch(/<th>Email verified<\/th><td>yes<\/td>/);
      expect(alert.html).toContain(orgId);

      // No AWS identifier anywhere in what was sent.
      const sent = JSON.stringify(alert);
      expect(sent).not.toContain(result.accountId);
      expect(sent).not.toContain(result.roleArn);
      expect(sent).not.toMatch(/arn:aws/i);
      // (Fixture names carry Date.now() digits, so the check is on the real account ID above.)
      const { rows: ext } = await pool.query('SELECT external_id FROM aws_accounts WHERE org_id = $1', [orgId]);
      expect(sent).not.toContain(ext[0].external_id);

      // And no full address in any log line.
      expect(lines.join('\n')).not.toContain(email);
      expect(lines.join('\n')).not.toContain(FOUNDER);
    });

    it('an earlier aws_connection_completed row: "reconnect" in the subject and body', async () => {
      const orgId = await insertOrg();
      const { userId } = await insertOwner(orgId);
      await insertPriorConnection(orgId, userId);
      stubAuth(userId, orgId);

      const { deliveries } = await connectAndCaptureAlert();

      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].subject).toBe('DevControl: AWS connected · reconnect');
      expect(deliveries[0].html).toMatch(/<th>Connection<\/th><td>reconnect<\/td>/);
    });

    it('a real disconnect and reconnect: the first connect says "first", the second "reconnect"', async () => {
      const orgId = await insertOrg();
      const { userId } = await insertOwner(orgId);
      stubAuth(userId, orgId);

      const first = await connectAndCaptureAlert();
      expect(first.deliveries[0].subject).toBe('DevControl: AWS connected');

      await pool.query('DELETE FROM aws_accounts WHERE org_id = $1', [orgId]);
      lines.length = 0;
      const second = await connectAndCaptureAlert();

      expect(second.deliveries).toHaveLength(1);
      expect(second.deliveries[0].subject).toBe('DevControl: AWS connected · reconnect');
      expect(alertLines()).toEqual([`[FounderAlert] sent kind=connect org=${orgId}`]);
    });
  });
});
