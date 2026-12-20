/**
 * Focused coverage for the aws_connection_completed funnel event added to
 * POST /api/aws/accounts. Exercises the real route (real authenticate
 * middleware, real RLS-context wiring, real aws_accounts INSERT) over an
 * actual in-process HTTP server -- only the JWT verification boundary
 * (authService.verifyToken) and the AWS-external boundaries (STS, the
 * background resource-discovery kickoff) are stubbed.
 *
 * aws_accounts and aws_connect_sessions are both defined only in
 * backend/migrations/ (019/020), a directory this project's own forensic
 * audit (database/migrations/README.md) established as non-canonical --
 * .github/scripts/ci-bootstrap-schema.js deliberately sources only
 * database/migrations/ and database/migrations-admin/, and ci.yml
 * separately refuses any deploy artifact containing backend/migrations/ at
 * all. Local dev databases typically already have both tables (applied
 * out-of-band at some point, per that same README), but a from-scratch CI
 * database does not. Both come from shared-fixture-tables.ts, which creates
 * whichever is missing and never drops either, since other suites running
 * in parallel use them too; this suite deletes only its own rows.
 */
import express from 'express';
import http from 'http';
import { Pool } from 'pg';
import awsRoutes from '../aws.routes';
import { authService } from '../../services/auth.service';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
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
const createdOrgIds: string[] = [];
const createdUserIds: string[] = [];

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** aws_accounts.account_id has its own UNIQUE constraint -- every test/call needs a fresh one. */
function uniqueAccountId(): string {
  return String(100000000000 + Math.floor(Math.random() * 899999999999));
}

async function insertOrg(): Promise<string> {
  const suffix = uniqueSuffix();
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'free', 'free')
     RETURNING id`,
    [`AWS Funnel Org ${suffix}`, `aws-funnel-org-${suffix}`, `AWS Funnel Org ${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  return rows[0].id as string;
}

/** A user holding a current, active owner membership in `orgId` -- connecting AWS is owner-only. */
async function insertUser(orgId: string): Promise<string> {
  const suffix = uniqueSuffix();
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'AWS Funnel User') RETURNING id`,
    [`aws-funnel-${suffix}@example.com`]
  );
  createdUserIds.push(rows[0].id);
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active)
     VALUES ($1, $2, 'owner', NOW(), true)`,
    [orgId, rows[0].id]
  );
  return rows[0].id as string;
}

async function insertConnectSession(orgId: string): Promise<void> {
  await pool.query(
    `INSERT INTO aws_connect_sessions (org_id, external_id, created_at, expires_at)
     VALUES ($1, $2, NOW(), NOW() + interval '1 hour')
     ON CONFLICT (org_id) DO UPDATE SET external_id = EXCLUDED.external_id, expires_at = EXCLUDED.expires_at`,
    [orgId, `ext-${uniqueSuffix()}`]
  );
}

async function fetchConnectedEvents(orgId: string) {
  const { rows } = await pool.query(
    `SELECT * FROM analytics_events WHERE organization_id = $1 AND event_name = 'aws_connection_completed'`,
    [orgId]
  );
  return rows;
}

async function fetchStartedEvents(orgId: string) {
  const { rows } = await pool.query(
    `SELECT * FROM analytics_events WHERE organization_id = $1 AND event_name = 'aws_connection_started'`,
    [orgId]
  );
  return rows;
}

async function fetchSessionRow(orgId: string) {
  const { rows } = await pool.query(
    `SELECT org_id, external_id, created_at, expires_at FROM aws_connect_sessions WHERE org_id = $1`,
    [orgId]
  );
  return rows[0] as { org_id: string; external_id: string; created_at: Date; expires_at: Date } | undefined;
}

let server: http.Server;
let baseUrl: string;
// connect-init has no default platform account; configure one for this suite.
const savedPlatformAccountId = process.env.AWS_ACCOUNT_ID;

beforeAll(async () => {
  process.env.AWS_ACCOUNT_ID = '123456789012';
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await ensureSharedFixtureTable(pool, 'aws_connect_sessions');

  const app = express();
  app.use(express.json());
  app.use('/api/aws', awsRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}/api/aws`;
});

afterAll(async () => {
  if (savedPlatformAccountId === undefined) delete process.env.AWS_ACCOUNT_ID;
  else process.env.AWS_ACCOUNT_ID = savedPlatformAccountId;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const table of ['aws_accounts', 'aws_connect_sessions']) {
    await pool.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [createdOrgIds]);
  }
  await pool.query(
    'DELETE FROM organization_memberships WHERE organization_id = ANY($1) OR user_id = ANY($2)',
    [createdOrgIds, createdUserIds]
  );
  if (createdOrgIds.length > 0) {
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  }
  if (createdUserIds.length > 0) {
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds]);
  }
  await pool.end();
});

afterEach(() => {
  jest.restoreAllMocks();
});

function stubAuth(userId: string, orgId: string) {
  jest.spyOn(authService, 'verifyToken').mockReturnValue({
    userId,
    email: 'aws-funnel@example.com',
    organizationId: orgId,
    role: 'owner',
    type: 'access',
  } as any);
}

describe('POST /api/aws/accounts -- aws_connection_completed funnel event', () => {
  it('emits aws_connection_completed exactly once on the real STS-verified connect flow', async () => {
    const orgId = await insertOrg();
    const userId = await insertUser(orgId);
    stubAuth(userId, orgId);
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({
      job_id: 'stub-job',
      resources_discovered: 0,
      resources_updated: 0,
      resources_deleted: 0,
      errors: [],
    } as any);
    await insertConnectSession(orgId);

    const response = await fetch(`${baseUrl}/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ roleArn: `arn:aws:iam::${uniqueAccountId()}:role/DevControlRole-${uniqueSuffix()}` }),
    });

    expect(response.status).toBe(201);
    const rows = await fetchConnectedEvents(orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(userId);
    expect(rows[0].event_category).toBe('funnel');
  });

  it('MA-D13: the funnel event stores only the last four digits; the audit row and the connection keep the full account ID', async () => {
    const orgId = await insertOrg();
    const userId = await insertUser(orgId);
    stubAuth(userId, orgId);
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({
      job_id: 'stub-job', resources_discovered: 0, resources_updated: 0, resources_deleted: 0, errors: [],
    } as any);
    const accountId = uniqueAccountId();

    const response = await fetch(`${baseUrl}/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ roleArn: `arn:aws:iam::${accountId}:role/DevControlRole-${uniqueSuffix()}` }),
    });
    expect(response.status).toBe(201);

    const events = (await pool.query('SELECT event_name, properties FROM analytics_events WHERE organization_id = $1', [orgId])).rows;
    expect(events.find((e) => e.event_name === 'aws_connection_completed').properties).toEqual({ accountLast4: accountId.slice(-4) });
    expect(JSON.stringify(events)).not.toContain(accountId);

    const audit = await pool.query(`SELECT metadata FROM audit_logs WHERE organization_id = $1 AND action = 'aws_account.connected'`, [orgId]);
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows[0].metadata)).toContain(accountId);

    // Matching and the stored relation still use the full ID.
    const connection = await pool.query('SELECT account_id FROM aws_accounts WHERE org_id = $1', [orgId]);
    expect(connection.rows).toEqual([{ account_id: accountId }]);
  });

  it('a second connect attempt for an already-connected org gets 409 and does NOT emit a second event', async () => {
    const orgId = await insertOrg();
    const userId = await insertUser(orgId);
    stubAuth(userId, orgId);
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({
      job_id: 'stub-job',
      resources_discovered: 0,
      resources_updated: 0,
      resources_deleted: 0,
      errors: [],
    } as any);

    await insertConnectSession(orgId);
    const first = await fetch(`${baseUrl}/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ roleArn: `arn:aws:iam::${uniqueAccountId()}:role/DevControlRole-${uniqueSuffix()}` }),
    });
    expect(first.status).toBe(201);

    // A fresh connect session for the same org -- the account is already
    // connected (org_id is UNIQUE on aws_accounts), so this must be
    // rejected by the ON CONFLICT DO NOTHING branch, not the missing-session
    // check, to actually exercise the dedup path under test.
    await insertConnectSession(orgId);
    const second = await fetch(`${baseUrl}/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
      body: JSON.stringify({ roleArn: `arn:aws:iam::${uniqueAccountId()}:role/DevControlRole-${uniqueSuffix()}` }),
    });
    expect(second.status).toBe(409);

    const rows = await fetchConnectedEvents(orgId);
    expect(rows).toHaveLength(1);
  });
});

describe('GET /api/aws/accounts/connect-init -- aws_connection_started funnel event', () => {
  it('emits aws_connection_started exactly once, associated with the authenticated org', async () => {
    const orgId = await insertOrg();
    const userId = await insertUser(orgId);
    stubAuth(userId, orgId);

    const response = await fetch(`${baseUrl}/accounts/connect-init`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(response.status).toBe(200);

    const rows = await fetchStartedEvents(orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0].organization_id).toBe(orgId);
    expect(rows[0].user_id).toBe(userId);
    expect(rows[0].event_category).toBe('funnel');
  });

  it('a second connect-init call for the same org does NOT emit a second aws_connection_started event', async () => {
    const orgId = await insertOrg();
    const userId = await insertUser(orgId);
    stubAuth(userId, orgId);

    const first = await fetch(`${baseUrl}/accounts/connect-init`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(first.status).toBe(200);

    const second = await fetch(`${baseUrl}/accounts/connect-init`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(second.status).toBe(200);

    const rows = await fetchStartedEvents(orgId);
    expect(rows).toHaveLength(1);
  });

  it('a retry after a legacy session has expired keeps the same External ID and still does not emit a second event', async () => {
    const orgId = await insertOrg();
    const userId = await insertUser(orgId);
    stubAuth(userId, orgId);
    // A session written by the release before the stable External ID, long expired.
    await insertConnectSession(orgId);
    await pool.query(
      `UPDATE aws_connect_sessions SET expires_at = NOW() - INTERVAL '3 days' WHERE org_id = $1`,
      [orgId]
    );
    const legacy = await fetchSessionRow(orgId);

    const first = await fetch(`${baseUrl}/accounts/connect-init`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as any;
    // The legacy value is adopted, not replaced: a role built with it keeps matching.
    expect(firstBody.data.externalId).toBe(legacy!.external_id);

    const second = await fetch(`${baseUrl}/accounts/connect-init`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(second.status).toBe(200);
    const secondBody = await second.json() as any;
    expect(secondBody.data.externalId).toBe(firstBody.data.externalId);
    // connect-init no longer writes connect sessions: the legacy row is untouched.
    const after = await fetchSessionRow(orgId);
    expect(after!.external_id).toBe(legacy!.external_id);
    expect(new Date(after!.expires_at).getTime()).toBe(new Date(legacy!.expires_at).getTime());

    const rows = await fetchStartedEvents(orgId);
    expect(rows).toHaveLength(1);
  });

  it('a second visit returns the same External ID and still only ever has one aws_connection_started event', async () => {
    const orgId = await insertOrg();
    const userId = await insertUser(orgId);
    stubAuth(userId, orgId);

    const first = await fetch(`${baseUrl}/accounts/connect-init`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as any;

    // Called again: the organization's External ID is recorded once and
    // returned unchanged on every visit.
    const second = await fetch(`${baseUrl}/accounts/connect-init`, {
      headers: { Authorization: 'Bearer test-token' },
    });
    expect(second.status).toBe(200);
    const secondBody = await second.json() as any;
    expect(secondBody.data.externalId).toBe(firstBody.data.externalId);

    const rows = await fetchStartedEvents(orgId);
    expect(rows).toHaveLength(1);
  });
});
