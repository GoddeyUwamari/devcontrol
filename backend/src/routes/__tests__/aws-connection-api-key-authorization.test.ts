/**
 * Authorization for the organization's AWS-account binding and its API keys.
 *
 * Policy under test:
 *   - GET /api/aws/accounts/connect-init and POST /api/aws/accounts are
 *     owner-only. POST /api/aws/accounts is the only path that binds an AWS
 *     account (a second POST is the 409 already-connected branch; there is no
 *     separate replace or disconnect route).
 *   - POST /api/keys and DELETE /api/keys/:id are owner/admin only.
 *   - Both are checked against the caller's CURRENT membership via
 *     requireCurrentRole (organization-authorization.ts): an active, accepted
 *     membership, an active non-deleted user, and an active non-deleted
 *     organization -- never the role claim in the JWT.
 *
 * Real routes over an in-process HTTP server against live Postgres. Only
 * authService.verifyToken (to choose the caller and JWT claims), STS, and the
 * background discovery kickoff are stubbed.
 */
import express from 'express';
import http from 'http';
import { Pool } from 'pg';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import awsRoutes, { connectTestHooks, resetConnectTestHooks, ROLE_CHECK_RESPONSES } from '../aws.routes';
import apiKeysRoutes from '../api-keys.routes';
import { authService } from '../../services/auth.service';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import { auditEvents, createAuditEventWriter } from '../../services/auditEvents.service';
import { requestContext } from '../../config/database';
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { PLATFORM_AWS_UNAVAILABLE_MESSAGE } from '../../services/platform-sts';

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

function uniqueAccountId(): string {
  return String(100000000000 + Math.floor(Math.random() * 899999999999));
}

async function insertOrg(): Promise<string> {
  const suffix = uniqueSuffix();
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'free', 'free') RETURNING id`,
    [`A3 Authz ${suffix}`, `a3-authz-${suffix}`, `A3 Authz ${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  return rows[0].id as string;
}

async function insertUser(label: string): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'A3 Authz User') RETURNING id`,
    [`a3-authz-${label}-${uniqueSuffix()}@example.com`]
  );
  createdUserIds.push(rows[0].id);
  return rows[0].id as string;
}

async function addMembership(orgId: string, userId: string, role: string): Promise<void> {
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active)
     VALUES ($1, $2, $3, NOW(), true)`,
    [orgId, userId, role]
  );
}

async function member(orgId: string, role: string): Promise<string> {
  const userId = await insertUser(role);
  await addMembership(orgId, userId, role);
  return userId;
}

async function buildOrg() {
  const orgId = await insertOrg();
  return {
    orgId,
    owner: await member(orgId, 'owner'),
    admin: await member(orgId, 'admin'),
    member: await member(orgId, 'member'),
    viewer: await member(orgId, 'viewer'),
  };
}

let server: http.Server;
let baseUrl: string;
// The platform account configured for this suite (connect-init has no default).
const PLATFORM_ACCOUNT_ID = '123456789012';
const savedPlatformAccountId = process.env.AWS_ACCOUNT_ID;

beforeAll(async () => {
  process.env.AWS_ACCOUNT_ID = PLATFORM_ACCOUNT_ID;
  // aws_accounts, aws_connect_sessions, and api_keys are not created by the
  // canonical migrations CI bootstraps. Shared with other suites: ensured
  // here, never dropped (shared-fixture-tables.ts).
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  await ensureSharedFixtureTable(pool, 'aws_connect_sessions');
  await ensureSharedFixtureTable(pool, 'api_keys');
  const app = express();
  // Same as server.ts, so req.ip is the client address behind the proxy.
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/aws', awsRoutes);
  app.use('/api/keys', apiKeysRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}/api`;
});

beforeEach(() => {
  jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({
    job_id: 'stub-job',
    resources_discovered: 0,
    resources_updated: 0,
    resources_deleted: 0,
    errors: [],
  } as unknown as Awaited<ReturnType<AWSResourceDiscoveryService['discoverAllResources']>>);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  if (savedPlatformAccountId === undefined) delete process.env.AWS_ACCOUNT_ID;
  else process.env.AWS_ACCOUNT_ID = savedPlatformAccountId;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const table of ['aws_accounts', 'aws_connect_sessions']) {
    await pool.query(`DELETE FROM ${table} WHERE org_id = ANY($1)`, [createdOrgIds]);
  }
  await pool.query('DELETE FROM api_keys WHERE organization_id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM audit_logs WHERE organization_id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM analytics_events WHERE organization_id = ANY($1)', [createdOrgIds]);
  await pool.query(
    'DELETE FROM organization_memberships WHERE organization_id = ANY($1) OR user_id = ANY($2)',
    [createdOrgIds, createdUserIds]
  );
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds]);
  await pool.end();
});

/**
 * Requests authenticated as `userId` in `orgId`. `jwtRole` is only the role
 * CLAIM in the token -- it defaults to 'owner' so every test proves the
 * decision comes from the caller's current membership, not the claim.
 */
function as(userId: string, orgId: string | undefined, jwtRole = 'owner') {
  const send = (method: string, path: string, body?: unknown) => {
    jest.spyOn(authService, 'verifyToken').mockReturnValue({
      userId,
      email: 'a3-authz-caller@example.com',
      organizationId: orgId,
      role: jwtRole,
      type: 'access',
    } as unknown as ReturnType<typeof authService.verifyToken>);
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: 'Bearer test-token',
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.60',
        'User-Agent': 'A3AuditTest/1.0',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  };
  return {
    connectInit: () => send('GET', '/aws/accounts/connect-init'),
    connect: (extra: Record<string, unknown> = {}) =>
      send('POST', '/aws/accounts', {
        roleArn: `arn:aws:iam::${uniqueAccountId()}:role/DevControlRole-${uniqueSuffix()}`,
        ...extra,
      }),
    listKeys: () => send('GET', '/keys'),
    createKey: (extra: Record<string, unknown> = {}) => send('POST', '/keys', { name: 'ci', ...extra }),
    revokeKey: (id: string) => send('DELETE', `/keys/${id}`),
  };
}

/**
 * Refused by authenticate itself, before any route gate: the caller has no
 * active membership in the token's organization.
 */
async function expectMembershipRevoked(response: Promise<Response>): Promise<void> {
  const res = await response;
  expect(res.status).toBe(401);
  expect(((await res.json()) as { code?: string }).code).toBe('MEMBERSHIP_REVOKED');
}

function unauthenticated(method: string, path: string) {
  return fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json' } });
}

async function insertConnectSession(orgId: string): Promise<string> {
  const externalId = `ext-${uniqueSuffix()}`;
  await pool.query(
    `INSERT INTO aws_connect_sessions (org_id, external_id, created_at, expires_at)
     VALUES ($1, $2, NOW(), NOW() + interval '1 hour')
     ON CONFLICT (org_id) DO UPDATE SET external_id = EXCLUDED.external_id, expires_at = EXCLUDED.expires_at`,
    [orgId, externalId]
  );
  return externalId;
}

const SESSION_DELETE = /^\s*DELETE FROM aws_connect_sessions\b/i;

/**
 * Holds the route's connect-session DELETE until released, so its timing
 * relative to the response and to other session writes is deterministic. The
 * exported `pool` is a Proxy whose query() runs on the request-scoped client
 * from requestContext, so the hold is applied to that client. `reached`
 * resolves when the DELETE is issued, `settled` once it has run (or failed).
 */
function holdSessionDelete(opts: { releaseAfterMs?: number; fail?: Error } = {}) {
  let markReached!: () => void;
  let release!: () => void;
  let markSettled!: () => void;
  const reached = new Promise<void>((resolve) => (markReached = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const settled = new Promise<void>((resolve) => (markSettled = resolve));
  const getStore = requestContext.getStore.bind(requestContext);
  jest.spyOn(requestContext, 'getStore').mockImplementation(() => {
    const client = getStore();
    if (!client) return client;
    return new Proxy(client, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== 'query') return typeof value === 'function' ? value.bind(target) : value;
        return (...args: unknown[]) => {
          if (typeof args[0] !== 'string' || !SESSION_DELETE.test(args[0])) return value.apply(target, args);
          markReached();
          if (opts.releaseAfterMs !== undefined) setTimeout(release, opts.releaseAfterMs);
          return released
            .then(() => (opts.fail ? Promise.reject(opts.fail) : value.apply(target, args)))
            .finally(markSettled);
        };
      },
    });
  });
  return { reached, settled, release };
}

async function connectSession(orgId: string) {
  const { rows } = await pool.query('SELECT external_id FROM aws_connect_sessions WHERE org_id = $1', [orgId]);
  return rows[0] ?? null;
}

async function awsAccountRow(orgId: string) {
  const { rows } = await pool.query('SELECT org_id, account_id FROM aws_accounts WHERE org_id = $1', [orgId]);
  return rows[0] ?? null;
}

async function auditRows(orgId: string) {
  const { rows } = await pool.query(
    `SELECT organization_id, user_id, action, resource_type, resource_id, ip_address, user_agent, metadata
       FROM audit_logs WHERE organization_id = $1 AND action = 'aws_account.connected'`,
    [orgId]
  );
  return rows;
}

async function insertKey(orgId: string): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO api_keys (name, key_hash, prefix, scopes, status, organization_id)
     VALUES ('fixture', $1, 'dc_live_fixt', ARRAY['read:metrics'], 'active', $2) RETURNING id`,
    [`hash-${uniqueSuffix()}`, orgId]
  );
  return rows[0].id as string;
}

async function keyStatus(id: string): Promise<string | null> {
  const { rows } = await pool.query('SELECT status FROM api_keys WHERE id = $1', [id]);
  return rows[0]?.status ?? null;
}

async function keyCount(orgId: string): Promise<number> {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM api_keys WHERE organization_id = $1', [orgId]);
  return rows[0].n;
}

/** Asserts a denied AWS-binding attempt changed nothing. */
async function expectNoBinding(orgId: string) {
  expect(await awsAccountRow(orgId)).toBeNull();
  expect(await auditRows(orgId)).toHaveLength(0);
}

describe('AWS account connection -- owner only, by current membership', () => {
  it('current owner: connect-init succeeds and POST binds the account', async () => {
    const org = await buildOrg();

    const init = await as(org.owner, org.orgId).connectInit();
    expect(init.status).toBe(200);

    const res = await as(org.owner, org.orgId).connect();
    expect(res.status).toBe(201);
    expect(await awsAccountRow(org.orgId)).not.toBeNull();
  });

  it.each(['admin', 'member', 'viewer'] as const)(
    'current %s is denied connect-init and POST, and nothing is written',
    async (role) => {
      const org = await buildOrg();
      await insertConnectSession(org.orgId);
      const before = await connectSession(org.orgId);

      const init = await as(org[role], org.orgId).connectInit();
      expect(init.status).toBe(403);
      // connect-init must not rotate or create the pending ExternalId.
      expect(await connectSession(org.orgId)).toEqual(before);

      const res = await as(org[role], org.orgId).connect();
      expect(res.status).toBe(403);
      // `message` is the key the connect page shows in its error toast.
      expect(((await res.json()) as { message?: string }).message).toBe(
        'Only an organization owner can connect an AWS account'
      );
      await expectNoBinding(org.orgId);
    }
  );

  it('unauthenticated connect-init and POST are rejected with 401', async () => {
    expect((await unauthenticated('GET', '/aws/accounts/connect-init')).status).toBe(401);
    expect((await unauthenticated('POST', '/aws/accounts')).status).toBe(401);
  });

  it('stale JWT: token says owner, current membership is member -- denied', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);

    expect((await as(org.member, org.orgId, 'owner').connectInit()).status).toBe(403);
    expect((await as(org.member, org.orgId, 'owner').connect()).status).toBe(403);
    await expectNoBinding(org.orgId);
  });

  it('stale JWT: owner downgraded to member after the token was issued -- denied', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    await pool.query(
      `UPDATE organization_memberships SET role = 'member' WHERE organization_id = $1 AND user_id = $2`,
      [org.orgId, org.owner]
    );

    expect((await as(org.owner, org.orgId, 'owner').connect()).status).toBe(403);
    await expectNoBinding(org.orgId);
  });

  it('stale JWT: token says admin, current membership is viewer -- denied', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);

    expect((await as(org.viewer, org.orgId, 'admin').connect()).status).toBe(403);
    await expectNoBinding(org.orgId);
  });

  it('owner whose membership is inactive is denied', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    await pool.query(
      'UPDATE organization_memberships SET is_active = false WHERE organization_id = $1 AND user_id = $2',
      [org.orgId, org.owner]
    );

    await expectMembershipRevoked(as(org.owner, org.orgId).connect());
    await expectNoBinding(org.orgId);
  });

  it('owner with a still-pending (unaccepted) invitation is denied', async () => {
    const org = await buildOrg();
    const invitee = await insertUser('pending-owner');
    await pool.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active, invitation_token)
       VALUES ($1, $2, 'owner', NOW(), true, $3)`,
      [org.orgId, invitee, `tok-${uniqueSuffix()}`]
    );
    await insertConnectSession(org.orgId);

    await expectMembershipRevoked(as(invitee, org.orgId).connect());
    await expectNoBinding(org.orgId);
  });

  it('owner whose user account is deactivated or soft-deleted is denied', async () => {
    const org = await buildOrg();
    const deleted = await member(org.orgId, 'owner');
    await insertConnectSession(org.orgId);
    await pool.query('UPDATE users SET is_active = false WHERE id = $1', [org.owner]);
    await pool.query('UPDATE users SET deleted_at = NOW() WHERE id = $1', [deleted]);

    await expectMembershipRevoked(as(org.owner, org.orgId).connect());
    await expectMembershipRevoked(as(deleted, org.orgId).connect());
    await expectNoBinding(org.orgId);
  });

  it('owner of an inactive or soft-deleted organization is denied', async () => {
    const inactive = await buildOrg();
    const deleted = await buildOrg();
    await insertConnectSession(inactive.orgId);
    await insertConnectSession(deleted.orgId);
    await pool.query('UPDATE organizations SET is_active = false WHERE id = $1', [inactive.orgId]);
    await pool.query('UPDATE organizations SET deleted_at = NOW() WHERE id = $1', [deleted.orgId]);

    await expectMembershipRevoked(as(inactive.owner, inactive.orgId).connectInit());
    await expectMembershipRevoked(as(inactive.owner, inactive.orgId).connect());
    await expectMembershipRevoked(as(deleted.owner, deleted.orgId).connect());
    await expectNoBinding(inactive.orgId);
    await expectNoBinding(deleted.orgId);
  });

  it('a stored role outside the known set is denied', async () => {
    const org = await buildOrg();
    const odd = await member(org.orgId, 'superowner');
    await insertConnectSession(org.orgId);

    await expectMembershipRevoked(as(odd, org.orgId, 'owner').connect());
    await expectNoBinding(org.orgId);
  });

  it('a user with no membership at all is denied', async () => {
    const org = await buildOrg();
    const outsider = await insertUser('outsider');
    await insertConnectSession(org.orgId);

    await expectMembershipRevoked(as(outsider, org.orgId).connect());
    await expectNoBinding(org.orgId);
  });

  it('missing organization context in the token is rejected and binds nothing', async () => {
    const org = await buildOrg();
    const res = await as(org.owner, undefined).connect();
    expect([401, 403]).toContain(res.status);
    await expectNoBinding(org.orgId);
  });

  it('cross-org: owner of org A with a token claiming org B is denied for org B', async () => {
    const a = await buildOrg();
    const b = await buildOrg();
    await insertConnectSession(b.orgId);

    await expectMembershipRevoked(as(a.owner, b.orgId).connectInit());
    await expectMembershipRevoked(as(a.owner, b.orgId).connect());
    await expectNoBinding(b.orgId);
  });

  it('cross-org: an organization id in the request body never selects the org that is bound', async () => {
    const a = await buildOrg();
    const b = await buildOrg();
    await insertConnectSession(a.orgId);
    await insertConnectSession(b.orgId);

    const res = await as(a.owner, a.orgId).connect({ organizationId: b.orgId, org_id: b.orgId, orgId: b.orgId });
    expect(res.status).toBe(201);
    expect(await awsAccountRow(a.orgId)).not.toBeNull();
    await expectNoBinding(b.orgId);
  });

  it('replacement: once connected, a non-owner is denied before the already-connected check', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    expect((await as(org.owner, org.orgId).connect()).status).toBe(201);

    await insertConnectSession(org.orgId);
    expect((await as(org.admin, org.orgId).connect()).status).toBe(403);
    // The owner still reaches the existing 409 already-connected branch.
    expect((await as(org.owner, org.orgId).connect()).status).toBe(409);
  });
});

describe('AWS account connection -- role name', () => {
  /** AssumeRole inputs naming this ARN (the stubbed command returns its input). */
  const assumeCallsFor = (roleArn: string) =>
    jest.mocked(AssumeRoleCommand).mock.calls.filter(([input]) => (input as { RoleArn?: string }).RoleArn === roleArn);

  it.each([
    ['DevControlRole', 'DevControlRole'],
    ['DevControlRole-Prod', 'DevControlRole-Prod'],
  ])('accepts a role named %s, assuming it on the default credential chain', async (_label, roleName) => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    const accountId = uniqueAccountId();
    const roleArn = `arn:aws:iam::${accountId}:role/${roleName}`;
    const stsBefore = jest.mocked(STSClient).mock.calls.length;

    const res = await as(org.owner, org.orgId).connect({ roleArn });

    expect(res.status).toBe(201);
    expect(await awsAccountRow(org.orgId)).toEqual({ org_id: org.orgId, account_id: accountId });
    expect(assumeCallsFor(roleArn)).toHaveLength(1);
    // The validation STS client carries a region and no credentials object.
    const stsConfigs = jest.mocked(STSClient).mock.calls.slice(stsBefore).map(([config]) => config);
    expect(stsConfigs).toHaveLength(1);
    expect(stsConfigs[0]).not.toHaveProperty('credentials');
  });

  it.each([
    ['another role name', 'role/devcontrol-readonly'],
    ['a lowercase prefix', 'role/devcontrolrole'],
    ['the prefix later in the name', 'role/MyDevControlRole'],
    ['an IAM path', 'role/service-roles/DevControlRole'],
    ['a character IAM role names cannot contain', 'role/DevControlRole*'],
  ])('refuses %s with 422, before any AssumeRole, binding nothing', async (_label, resource) => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    const roleArn = `arn:aws:iam::${uniqueAccountId()}:${resource}`;

    const res = await as(org.owner, org.orgId).connect({ roleArn });

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.message).toMatch(/must start with "DevControlRole"/);
    expect(body.message).toMatch(/IAM path/);
    expect(assumeCallsFor(roleArn)).toHaveLength(0);
    await expectNoBinding(org.orgId);
    // The connect session is left in place so the owner can retry with a valid role.
    expect(await connectSession(org.orgId)).not.toBeNull();
  });

  it.each([
    ['a short account ID', 'arn:aws:iam::12345:role/DevControlRole'],
    ['a user, not a role', 'arn:aws:iam::123456789012:user/DevControlRole'],
    ['another partition prefix', 'arn:aws-cn:iam::123456789012:role/DevControlRole'],
    ['leading text', 'x arn:aws:iam::123456789012:role/DevControlRole'],
    ['no role name', 'arn:aws:iam::123456789012:role/'],
  ])('refuses a malformed ARN (%s) with 400, binding nothing', async (_label, roleArn) => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);

    const res = await as(org.owner, org.orgId).connect({ roleArn });

    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/Invalid Role ARN format/);
    expect(assumeCallsFor(roleArn)).toHaveLength(0);
    await expectNoBinding(org.orgId);
  });
});

/** A role-check policy that never retries. */
const SINGLE_ATTEMPT = {
  maxElapsedMs: 0, attemptTimeoutMs: 5_000, baseDelayMs: 1_000, maxDelayMs: 8_000,
  random: () => 0.5, now: () => 0, sleep: async () => {},
};

// Placeholder principal: the platform's instance-role session as AWS names it.
const PLATFORM_CALLER = 'arn:aws:sts::111122223333:assumed-role/DevControlInstanceRole/i-0123456789abcdef0';

describe('AWS account connection -- the role refuses: 422 advice, never the raw AWS message', () => {
  it.each([
    ['the trust policy or ExternalId', ''],
    ['a resource control policy on the role account', ' with an explicit deny in a resource control policy'],
  ])('%s: the fixed trust-policy advice, with no ARN, account ID or AWS text in the body', async (_label, suffix) => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    const accountId = uniqueAccountId();
    const roleArn = `arn:aws:iam::${accountId}:role/DevControlRole`;
    const raw = `User: ${PLATFORM_CALLER} is not authorized to perform: sts:AssumeRole on resource: ${roleArn}${suffix}`;
    jest.mocked(STSClient).mockImplementationOnce(() => ({
      send: jest.fn().mockRejectedValue(Object.assign(new Error(raw), { name: 'AccessDenied' })),
    }) as unknown as STSClient);
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    // One attempt: this suite is about the message, not the retry window
    // (connect-role-check.test.ts and aws-connect-hardening.test.ts cover that).
    connectTestHooks.roleCheckPolicy = { ...SINGLE_ATTEMPT };

    let res: Response;
    try {
      res = await as(org.owner, org.orgId).connect({ roleArn });
    } finally {
      resetConnectTestHooks();
    }

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body).toEqual({
      success: false,
      code: 'ROLE_NOT_ASSUMABLE',
      message: ROLE_CHECK_RESPONSES.role_not_assumable.message,
    });
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/arn:aws:/);
    expect(text).not.toMatch(/\b\d{12}\b/);
    expect(text).not.toContain('is not authorized to perform');
    await expectNoBinding(org.orgId);
    // S-1: the server log names the error, never AWS's message, the role ARN or the account ID.
    expect(logged).toHaveBeenCalledWith('[Connect AWS] STS validation failed:', expect.objectContaining({ error: 'AccessDenied', kind: 'role_not_assumable' }));
    const logText = logged.mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')).join('\n');
    expect(logText).not.toContain('is not authorized to perform');
    expect(logText).not.toContain(roleArn);
    expect(logText).not.toContain(accountId);
  });
});

describe('AWS account connection -- connect-init trust policy names the configured platform account', () => {
  afterEach(() => {
    process.env.AWS_ACCOUNT_ID = PLATFORM_ACCOUNT_ID;
  });

  async function startedEvents(orgId: string): Promise<number> {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM analytics_events WHERE organization_id = $1 AND event_name = 'aws_connection_started'`,
      [orgId]
    );
    return rows[0].n;
  }

  it('uses AWS_ACCOUNT_ID for the trust-policy principal and the account shown', async () => {
    const org = await buildOrg();

    const res = await as(org.owner, org.orgId).connectInit();

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const { data } = (await res.json()) as {
      data: { platformAccountId: string; trustPolicy: { Statement: Array<{ Principal: { AWS: string } }> } };
    };
    expect(data.platformAccountId).toBe(PLATFORM_ACCOUNT_ID);
    expect(data.trustPolicy.Statement[0].Principal.AWS).toBe(`arn:aws:iam::${PLATFORM_ACCOUNT_ID}:root`);
  });

  it.each([
    ['unset', undefined],
    ['blank', '  '],
    ['not a 12-digit account ID', 'devcontrol-platform'],
  ])('AWS_ACCOUNT_ID %s: 500 with a generic message, logged server-side, nothing created', async (_label, value) => {
    if (value === undefined) delete process.env.AWS_ACCOUNT_ID;
    else process.env.AWS_ACCOUNT_ID = value;
    const org = await buildOrg();
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await as(org.owner, org.orgId).connectInit();

    expect(res.status).toBe(500);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toEqual({ success: false, message: 'Failed to initialise connect session.' });
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('AWS_ACCOUNT_ID'));
    expect(await connectSession(org.orgId)).toBeNull();
    expect(await startedEvents(org.orgId)).toBe(0);
  });
});

describe('AWS account connection -- the platform identity unavailable', () => {
  it.each([
    ['the default chain finds no credentials', 'CredentialsProviderError', 'Could not load credentials from any providers'],
    ['STS rejects the platform key', 'InvalidClientTokenId', 'The security token included in the request is invalid.'],
    [
      'the platform identity policy does not allow AssumeRole on the role',
      'AccessDenied',
      `User: ${PLATFORM_CALLER} is not authorized to perform: sts:AssumeRole on resource: arn:aws:iam::123456789012:role/DevControlRole because no identity-based policy allows the sts:AssumeRole action`,
    ],
  ])('%s: 503, not the trust-policy advice, binding nothing and keeping the connect session', async (_label, name, message) => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    const sessionBefore = await connectSession(org.orgId);
    jest.mocked(STSClient).mockImplementationOnce(() => ({
      send: jest.fn().mockRejectedValue(Object.assign(new Error(message), { name })),
    }) as unknown as STSClient);
    jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await as(org.owner, org.orgId).connect({ roleArn: `arn:aws:iam::${uniqueAccountId()}:role/DevControlRole` });

    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ success: false, code: 'PLATFORM_AWS_UNAVAILABLE', message: PLATFORM_AWS_UNAVAILABLE_MESSAGE });
    expect(body.message).not.toMatch(/trust policy|ExternalId|Role ARN/);
    await expectNoBinding(org.orgId);
    expect(await connectSession(org.orgId)).toEqual(sessionBefore);
  });
});

describe('AWS account connection -- audit event', () => {
  it('a successful connection records exactly one aws_account.connected event without secrets', async () => {
    const org = await buildOrg();
    const externalId = await insertConnectSession(org.orgId);
    const accountId = uniqueAccountId();
    const roleArn = `arn:aws:iam::${accountId}:role/DevControlRole-${uniqueSuffix()}`;

    const res = await as(org.owner, org.orgId).connect({ roleArn });
    expect(res.status).toBe(201);

    const rows = await auditRows(org.orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organization_id: org.orgId,
      user_id: org.owner,
      action: 'aws_account.connected',
      resource_type: 'aws_account',
      resource_id: null,
      ip_address: '203.0.113.60',
      user_agent: 'A3AuditTest/1.0',
    });
    expect(rows[0].metadata).toEqual({ awsAccountId: accountId });
    const serialized = JSON.stringify(rows[0]);
    expect(serialized).not.toContain(externalId);
    expect(serialized).not.toMatch(/secret|sessionToken|accessKey|externalId/i);
  });

  it('a denied or already-connected attempt records no event', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    expect((await as(org.admin, org.orgId).connect()).status).toBe(403);
    expect(await auditRows(org.orgId)).toHaveLength(0);

    expect((await as(org.owner, org.orgId).connect()).status).toBe(201);
    await insertConnectSession(org.orgId);
    expect((await as(org.owner, org.orgId).connect()).status).toBe(409);
    expect(await auditRows(org.orgId)).toHaveLength(1);
  });
});

describe('AWS account connection -- audit-write failure', () => {
  it('a failed audit write does not fail the connection', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    const failing = createAuditEventWriter({
      connect: () => Promise.reject(new Error('audit database unavailable')),
    } as unknown as Parameters<typeof createAuditEventWriter>[0]);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(auditEvents, 'record').mockImplementation(failing.record);

    expect((await as(org.owner, org.orgId).connect()).status).toBe(201);
    expect(await awsAccountRow(org.orgId)).not.toBeNull();
    expect(await auditRows(org.orgId)).toHaveLength(0);
  });
});

describe('AWS account connection -- connect-session cleanup', () => {
  it('a session created after a successful connect survives, and the next connect returns 409', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    const hold = holdSessionDelete({ releaseAfterMs: 200 });

    expect((await as(org.owner, org.orgId).connect()).status).toBe(201);
    const next = await insertConnectSession(org.orgId);
    await hold.settled;

    expect(await connectSession(org.orgId)).toEqual({ external_id: next });
    expect((await as(org.owner, org.orgId).connect()).status).toBe(409);
  });

  it('the consumed session is removed by the time connect responds', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    holdSessionDelete({ releaseAfterMs: 200 });

    expect((await as(org.owner, org.orgId).connect()).status).toBe(201);
    expect(await connectSession(org.orgId)).toBeNull();
  });

  it('only the consumed session is deleted: one rotated while connect is in flight survives', async () => {
    const org = await buildOrg();
    await insertConnectSession(org.orgId);
    const hold = holdSessionDelete();

    const response = as(org.owner, org.orgId).connect();
    await hold.reached;
    const rotated = await insertConnectSession(org.orgId);
    hold.release();
    expect((await response).status).toBe(201);
    await hold.settled;

    expect(await connectSession(org.orgId)).toEqual({ external_id: rotated });
  });

  it('a failed session delete still returns 201, binds the account, and logs no ExternalId', async () => {
    const org = await buildOrg();
    const externalId = await insertConnectSession(org.orgId);
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
    const hold = holdSessionDelete({ releaseAfterMs: 0, fail: new Error('session store unavailable') });

    expect((await as(org.owner, org.orgId).connect()).status).toBe(201);
    await hold.settled;
    expect(await awsAccountRow(org.orgId)).not.toBeNull();

    const logged = JSON.stringify(errorLog.mock.calls);
    expect(logged).toContain(org.orgId);
    expect(logged).toContain('session store unavailable');
    expect(logged).not.toContain(externalId);
  });
});

describe('API keys -- create/revoke limited to owner and admin, by current membership', () => {
  it.each(['owner', 'admin'] as const)('current %s can create and revoke a key', async (role) => {
    const org = await buildOrg();

    const created = await as(org[role], org.orgId).createKey();
    expect(created.status).toBe(201);
    const body = (await created.json()) as { data: { id: string } };
    expect(await keyStatus(body.data.id)).toBe('active');

    const revoked = await as(org[role], org.orgId).revokeKey(body.data.id);
    expect(revoked.status).toBe(200);
    expect(await keyStatus(body.data.id)).toBe('revoked');
  });

  it.each(['member', 'viewer'] as const)('current %s is denied create and revoke', async (role) => {
    const org = await buildOrg();
    const keyId = await insertKey(org.orgId);

    expect((await as(org[role], org.orgId).createKey()).status).toBe(403);
    expect(await keyCount(org.orgId)).toBe(1);

    expect((await as(org[role], org.orgId).revokeKey(keyId)).status).toBe(403);
    expect(await keyStatus(keyId)).toBe('active');
  });

  it('unauthenticated create and revoke are rejected with 401', async () => {
    expect((await unauthenticated('POST', '/keys')).status).toBe(401);
    expect((await unauthenticated('DELETE', '/keys/00000000-0000-0000-0000-000000000000')).status).toBe(401);
  });

  it('stale JWT: token says owner, current membership is member -- create and revoke denied', async () => {
    const org = await buildOrg();
    const keyId = await insertKey(org.orgId);

    expect((await as(org.member, org.orgId, 'owner').createKey()).status).toBe(403);
    expect((await as(org.member, org.orgId, 'owner').revokeKey(keyId)).status).toBe(403);
    expect(await keyStatus(keyId)).toBe('active');
    expect(await keyCount(org.orgId)).toBe(1);
  });

  it('stale JWT: token says admin, current membership is viewer -- denied', async () => {
    const org = await buildOrg();
    const keyId = await insertKey(org.orgId);

    expect((await as(org.viewer, org.orgId, 'admin').createKey()).status).toBe(403);
    expect((await as(org.viewer, org.orgId, 'admin').revokeKey(keyId)).status).toBe(403);
    expect(await keyStatus(keyId)).toBe('active');
  });

  it('inactive membership, deactivated user, and inactive or deleted organization are denied', async () => {
    const org = await buildOrg();
    const inactiveOrg = await buildOrg();
    const deletedOrg = await buildOrg();
    await pool.query(
      'UPDATE organization_memberships SET is_active = false WHERE organization_id = $1 AND user_id = $2',
      [org.orgId, org.admin]
    );
    await pool.query('UPDATE users SET is_active = false WHERE id = $1', [org.owner]);
    await pool.query('UPDATE organizations SET is_active = false WHERE id = $1', [inactiveOrg.orgId]);
    await pool.query('UPDATE organizations SET deleted_at = NOW() WHERE id = $1', [deletedOrg.orgId]);

    await expectMembershipRevoked(as(org.admin, org.orgId).createKey());
    await expectMembershipRevoked(as(org.owner, org.orgId).createKey());
    await expectMembershipRevoked(as(inactiveOrg.owner, inactiveOrg.orgId).createKey());
    await expectMembershipRevoked(as(deletedOrg.owner, deletedOrg.orgId).createKey());
    expect(await keyCount(org.orgId)).toBe(0);
    expect(await keyCount(inactiveOrg.orgId)).toBe(0);
    expect(await keyCount(deletedOrg.orgId)).toBe(0);
  });

  it("cross-org: an admin of org A cannot revoke org B's key, and learns nothing about it", async () => {
    const a = await buildOrg();
    const b = await buildOrg();
    const bKey = await insertKey(b.orgId);

    const res = await as(a.admin, a.orgId).revokeKey(bKey);
    expect(res.status).toBe(404);
    expect(await keyStatus(bKey)).toBe('active');
  });

  it("cross-org: a token claiming org B from org A's owner is denied", async () => {
    const a = await buildOrg();
    const b = await buildOrg();
    const bKey = await insertKey(b.orgId);

    await expectMembershipRevoked(as(a.owner, b.orgId).createKey());
    await expectMembershipRevoked(as(a.owner, b.orgId).revokeKey(bKey));
    expect(await keyStatus(bKey)).toBe('active');
    expect(await keyCount(b.orgId)).toBe(1);
  });

  it('cross-org: an organization id in the request body never selects the key owner', async () => {
    const a = await buildOrg();
    const b = await buildOrg();

    const res = await as(a.admin, a.orgId).createKey({ organization_id: b.orgId, organizationId: b.orgId });
    expect(res.status).toBe(201);
    expect(await keyCount(a.orgId)).toBe(1);
    expect(await keyCount(b.orgId)).toBe(0);
  });

  it('listing keys is unchanged: any current member may list, and no hash or raw key is returned', async () => {
    const org = await buildOrg();
    await insertKey(org.orgId);

    const res = await as(org.viewer, org.orgId, 'viewer').listKeys();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).not.toHaveProperty('key_hash');
    expect(body.data[0]).not.toHaveProperty('raw_key');
  });
});
