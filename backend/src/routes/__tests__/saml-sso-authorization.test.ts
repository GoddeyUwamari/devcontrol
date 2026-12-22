/**
 * SSO / SAML authorization hardening (PR #140).
 *
 * Drives the real /api/auth/saml routes over HTTP against live Postgres with
 * genuinely signed SAML Responses: a throwaway RSA key + self-signed cert is
 * generated per run (openssl), responses are built here and signed with
 * node-saml's own signing helper (assertion first, then the enveloping
 * Response), and node-saml validates them exactly as in production. Nothing
 * in the validation path is mocked; only authService.verifyToken is stubbed,
 * and only for the authenticated /config routes.
 *
 * sso_configurations lives in the non-canonical backend/migrations/012 and
 * is not part of the CI schema bootstrap, so it's created here (same DDL) if
 * absent and dropped afterwards. saml_request_ids comes from the canonical
 * database/migrations/202609281200_create_saml_request_ids.sql.
 */
import express from 'express';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import { signSamlPost } from '@node-saml/node-saml/lib/saml-post-signing';
import { createSAMLRoutes } from '../saml.routes';
import { applyBodyParsing, applyInputSanitizer } from '../../middleware/body-parsing';
import { errorHandler } from '../../middleware/error-handler';
import { samlService, samlCallbackUrl, SAML_CLOCK_SKEW_MS } from '../../services/saml.service';
import { authService } from '../../services/auth.service';
import { encryptionService } from '../../services/encryption.service';

// The production limiters (10 SSO initiations / 15 min / IP) would throttle
// this suite, which drives dozens of logins from 127.0.0.1. Rate limiting is
// not what's under test; every other middleware and the whole validation
// path run unmodified.
jest.mock('../../middleware/rateLimiter', () => {
  const actual = jest.requireActual('../../middleware/rateLimiter');
  const passThrough = (_req: unknown, _res: unknown, next: () => void) => next();
  return { ...actual, samlInitiateRateLimiter: passThrough, authRateLimiter: passThrough };
});

// Each test signs XML with RSA and makes several HTTP + Postgres round trips;
// under full-suite parallel load that can exceed Jest's 5 s default (seen:
// the replay test timed out while its assertions pass in ~0.4 s alone).
jest.setTimeout(30000);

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

const IDP_ENTITY_ID = 'https://idp.example.test/metadata';
const IDP_SSO_URL = 'https://idp.example.test/sso';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3010';

let idpKey: string;
let idpCert: string;
let rogueKey: string;
let tmpDir: string;

function makeKeyPair(dir: string, name: string): { key: string; cert: string } {
  const keyPath = path.join(dir, `${name}.key`);
  const certPath = path.join(dir, `${name}.crt`);
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-subj', `/CN=${name}.example.test`, '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore' });
  return { key: fs.readFileSync(keyPath, 'utf8'), cert: fs.readFileSync(certPath, 'utf8') };
}

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function insertOrg(tier = 'enterprise'): Promise<string> {
  const suffix = uniqueSuffix();
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, max_services, max_users)
     VALUES ($1, $2, $3, $4, 10, 50) RETURNING id`,
    [`SSO ${suffix}`, `sso-authz-${suffix}`, `SSO ${suffix}`, tier]
  );
  createdOrgIds.push(rows[0].id);
  return rows[0].id as string;
}

async function insertUser(label = 'user'): Promise<{ id: string; email: string }> {
  const email = `sso-authz-${label}-${uniqueSuffix()}@example.com`;
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'SSO Authz User') RETURNING id`,
    [email]
  );
  createdUserIds.push(rows[0].id);
  return { id: rows[0].id as string, email };
}

async function addMembership(
  orgId: string,
  userId: string,
  role: string,
  opts: { isActive?: boolean; invitationToken?: string | null } = {}
): Promise<void> {
  const pending = opts.invitationToken != null;
  await pool.query(
    `INSERT INTO organization_memberships
       (organization_id, user_id, role, joined_at, is_active, invitation_token, invitation_expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      orgId,
      userId,
      role,
      pending ? null : new Date(),
      opts.isActive ?? true,
      opts.invitationToken ?? null,
      pending ? new Date(Date.now() + 86400000) : null,
    ]
  );
}

async function memberOf(orgId: string, role: string) {
  const user = await insertUser(role);
  await addMembership(orgId, user.id, role);
  return user;
}

async function configureSso(orgId: string, cert = idpCert, isActive = true): Promise<void> {
  await samlService.saveConfig(orgId, {
    providerName: 'Test IdP',
    idpEntityId: IDP_ENTITY_ID,
    idpSsoUrl: IDP_SSO_URL,
    idpCertificate: cert,
    isActive,
  });
}

/** An Enterprise org with active SSO and an active member of every role. */
async function ssoOrg() {
  const orgId = await insertOrg('enterprise');
  await configureSso(orgId);
  return {
    orgId,
    owner: await memberOf(orgId, 'owner'),
    admin: await memberOf(orgId, 'admin'),
    member: await memberOf(orgId, 'member'),
    viewer: await memberOf(orgId, 'viewer'),
  };
}

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'saml-authz-'));
  ({ key: idpKey, cert: idpCert } = makeKeyPair(tmpDir, 'idp'));
  ({ key: rogueKey } = makeKeyPair(tmpDir, 'rogue'));

  // Shared with other suites: ensured here, never dropped (shared-fixture-tables.ts).
  await ensureSharedFixtureTable(pool, 'sso_configurations');

  // The production body parsers (express.urlencoded's 100 kB default cap),
  // input sanitizer and error handler (a rejected body becomes a fixed 4xx
  // JSON reply), as server.ts mounts them.
  const app = express();
  applyBodyParsing(app);
  applyInputSanitizer(app);
  app.use('/api/auth/saml', createSAMLRoutes());
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}/api/auth/saml`;
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.query('DELETE FROM sessions WHERE user_id = ANY($1) OR organization_id = ANY($2)', [
    createdUserIds,
    createdOrgIds,
  ]);
  await pool.query(
    'DELETE FROM organization_memberships WHERE organization_id = ANY($1) OR user_id = ANY($2)',
    [createdOrgIds, createdUserIds]
  );
  // saml_request_ids and sso_configurations cascade from organizations.
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds]);
  await pool.end();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── SAML protocol helpers ──────────────────────────────────────────────────

/** SP-initiated start: returns the AuthnRequest ID the service recorded. */
async function initiate(orgId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/initiate?orgId=${orgId}`, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  expect(location.origin + location.pathname).toBe(IDP_SSO_URL);
  const xml = zlib.inflateRawSync(Buffer.from(location.searchParams.get('SAMLRequest')!, 'base64')).toString('utf8');
  const id = /\sID="([^"]+)"/.exec(xml)?.[1];
  expect(id).toBeTruthy();
  return id!;
}

interface ResponseOptions {
  email: string;
  inResponseTo?: string | null;
  /** SubjectConfirmationData InResponseTo; defaults to the Response's. */
  subjectInResponseTo?: string | null;
  destination?: string | null;
  recipient?: string;
  audience?: string;
  notOnOrAfterMs?: number;
  /** Conditions NotBefore offset from now; defaults to -60 s. */
  notBeforeMs?: number;
  signingKey?: string | null;
  extraAttributes?: Record<string, string>;
}

function buildResponse(orgId: string, opts: ResponseOptions): string {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const acs = samlCallbackUrl(orgId);
  const destination = opts.destination === undefined ? acs : opts.destination;
  const recipient = opts.recipient ?? acs;
  const audience = opts.audience ?? `${process.env.BACKEND_URL || 'http://localhost:8080'}/saml/${orgId}`;
  const notOnOrAfter = iso(now + (opts.notOnOrAfterMs ?? 5 * 60 * 1000));
  const inResponseTo = opts.inResponseTo ?? null;
  const irt = inResponseTo ? ` InResponseTo="${inResponseTo}"` : '';
  const subjectIrtValue = opts.subjectInResponseTo === undefined ? inResponseTo : opts.subjectInResponseTo;
  const subjectIrt = subjectIrtValue ? ` InResponseTo="${subjectIrtValue}"` : '';
  const notBefore = iso(now + (opts.notBeforeMs ?? -60 * 1000));
  const dest = destination ? ` Destination="${destination}"` : '';
  const attrs = { email: opts.email, ...(opts.extraAttributes ?? {}) };
  const attributeXml = Object.entries(attrs)
    .map(([k, v]) => `<saml:Attribute Name="${k}"><saml:AttributeValue>${v}</saml:AttributeValue></saml:Attribute>`)
    .join('');

  let xml =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"` +
    ` ID="_r${crypto.randomUUID()}" Version="2.0" IssueInstant="${iso(now)}"${dest}${irt}>` +
    `<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    `<saml:Assertion ID="_a${crypto.randomUUID()}" Version="2.0" IssueInstant="${iso(now)}">` +
    `<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${opts.email}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData NotOnOrAfter="${notOnOrAfter}" Recipient="${recipient}"${subjectIrt}/>` +
    `</saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">` +
    `<saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${iso(now)}" SessionIndex="_s${crypto.randomUUID()}"><saml:AuthnContext>` +
    `<saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef>` +
    `</saml:AuthnContext></saml:AuthnStatement>` +
    `<saml:AttributeStatement>${attributeXml}</saml:AttributeStatement>` +
    `</saml:Assertion></samlp:Response>`;

  const key = opts.signingKey === undefined ? idpKey : opts.signingKey;
  if (key) xml = signAsIdp(xml, key);
  return Buffer.from(xml, 'utf8').toString('base64');
}

/** Sign the assertion, then the enveloping Response, as an IdP does. */
function signAsIdp(xml: string, key = idpKey): string {
  const signing = { privateKey: key, signatureAlgorithm: 'sha256' as const, digestAlgorithm: 'sha256' };
  const signed = signSamlPost(xml, '/*[local-name(.)="Response"]/*[local-name(.)="Assertion"]', signing);
  return signSamlPost(
    signed,
    '/*[local-name(.)="Response" and namespace-uri(.)="urn:oasis:names:tc:SAML:2.0:protocol"]',
    signing
  );
}

interface CallbackResult {
  status: number;
  succeeded: boolean;
  location: URL;
  token?: jwt.JwtPayload;
}

async function postCallback(orgId: string, samlResponse: string, relayState?: string): Promise<CallbackResult> {
  const body = new URLSearchParams({ SAMLResponse: samlResponse });
  if (relayState) body.set('RelayState', relayState);
  const res = await fetch(`${baseUrl}/callback?orgId=${orgId}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const location = new URL(res.headers.get('location')!);
  const succeeded = location.pathname === '/auth/sso/callback';
  // Tokens are handed over in the fragment, never the query string.
  const raw = new URLSearchParams(location.hash.slice(1)).get('token');
  return {
    status: res.status,
    succeeded,
    location,
    token: raw ? (jwt.decode(raw) as jwt.JwtPayload) : undefined,
  };
}

function expectRejected(result: CallbackResult): void {
  expect(result.status).toBe(302);
  expect(result.succeeded).toBe(false);
  expect(result.location.pathname).toBe('/login');
  expect(result.location.searchParams.get('error')).toBe('sso_failed');
  expect(result.location.searchParams.get('token')).toBeNull();
  expect(result.location.searchParams.get('refreshToken')).toBeNull();
  expect(result.location.hash).toBe('');
}

async function sessionCount(userId: string): Promise<number> {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = $1', [userId]);
  return rows[0].n;
}

/**
 * Whether an issued request ID is still redeemable. The callback consumes it
 * only after the response has passed every protocol check (signature,
 * audience, timestamps, Destination, Recipient, InResponseTo), so "consumed"
 * proves a rejection happened later, at membership resolution; "still
 * outstanding" proves it happened earlier (config/tier/protocol).
 */
async function requestIdOutstanding(requestId: string): Promise<boolean> {
  const { rows } = await pool.query('SELECT 1 FROM saml_request_ids WHERE request_id = $1', [requestId]);
  return rows.length === 1;
}

async function membershipRow(orgId: string, userId: string) {
  const { rows } = await pool.query(
    'SELECT role, is_active, invitation_token, joined_at FROM organization_memberships WHERE organization_id = $1 AND user_id = $2',
    [orgId, userId]
  );
  return rows[0] ?? null;
}

// ─── Successful path ────────────────────────────────────────────────────────

describe('SAML callback -- valid SSO + active membership', () => {
  it.each(['owner', 'admin', 'member', 'viewer'] as const)(
    'an active %s signs in; token user/org/role come from the membership row',
    async (role) => {
      const org = await ssoOrg();
      const user = org[role];
      const requestId = await initiate(org.orgId);
      const result = await postCallback(org.orgId, buildResponse(org.orgId, { email: user.email, inResponseTo: requestId }));

      expect(result.succeeded).toBe(true);
      expect(result.token).toMatchObject({ userId: user.id, organizationId: org.orgId, role, type: 'access' });
      expect(result.location.origin).toBe(new URL(FRONTEND_URL).origin);
    }
  );

  it('hands the tokens over in the URL fragment, never in the query string', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    const result = await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId }));

    expect(result.status).toBe(302);
    expect(result.succeeded).toBe(true);
    // Nothing credential-bearing in the part of the URL a browser sends to a server.
    expect(result.location.search).toBe('');
    expect(result.location.searchParams.get('token')).toBeNull();
    expect(result.location.searchParams.get('refreshToken')).toBeNull();

    const fragment = new URLSearchParams(result.location.hash.slice(1));
    const access = jwt.decode(fragment.get('token')!) as jwt.JwtPayload;
    const refresh = jwt.decode(fragment.get('refreshToken')!) as jwt.JwtPayload;
    expect(access).toMatchObject({ userId: org.member.id, organizationId: org.orgId, type: 'access' });
    expect(refresh).toMatchObject({ userId: org.member.id, organizationId: org.orgId, type: 'refresh' });
    expect(fragment.get('orgId')).toBe(org.orgId);
  });

  it('asserted role/org attributes and RelayState cannot change the token', async () => {
    const org = await ssoOrg();
    const other = await ssoOrg();
    const requestId = await initiate(org.orgId);
    const response = buildResponse(org.orgId, {
      email: org.viewer.email,
      inResponseTo: requestId,
      extraAttributes: { role: 'owner', organizationId: other.orgId, orgId: other.orgId },
    });
    const result = await postCallback(org.orgId, response, other.orgId);

    expect(result.succeeded).toBe(true);
    expect(result.token).toMatchObject({ userId: org.viewer.id, organizationId: org.orgId, role: 'viewer' });
  });

  it('asserted email is matched case-insensitively against the stored (lowercase) email', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    const result = await postCallback(
      org.orgId,
      buildResponse(org.orgId, { email: org.member.email.toUpperCase(), inResponseTo: requestId })
    );
    expect(result.succeeded).toBe(true);
    expect(result.token?.userId).toBe(org.member.id);
  });

  it('records the sign-in like password login: previous_login_at takes the old last_login_at (DB-D8)', async () => {
    const org = await ssoOrg();
    const signIn = async () => {
      const requestId = await initiate(org.orgId);
      const result = await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId }));
      expect(result.succeeded).toBe(true);
    };
    const logins = async () => (await pool.query(
      `SELECT last_login_at::text AS last, previous_login_at::text AS previous, last_login_at > previous_login_at AS ordered
         FROM users WHERE id = $1`,
      [org.member.id]
    )).rows[0];

    expect(await logins()).toEqual({ last: null, previous: null, ordered: null });
    await signIn(); // first-ever sign-in
    const first = await logins();
    expect(first.last).not.toBeNull();
    expect(first.previous).toBeNull();

    await signIn(); // second sign-in
    const second = await logins();
    expect(second.previous).toBe(first.last);
    expect(second.ordered).toBe(true);

    // A rejected callback (replayed response) changes neither column.
    const requestId = await initiate(org.orgId);
    const response = buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId });
    expect((await postCallback(org.orgId, response)).succeeded).toBe(true);
    const third = await logins();
    expectRejected(await postCallback(org.orgId, response));
    expect(await logins()).toEqual(third);
  });
});

// ─── Protocol: replay, InResponseTo, addressing, signature, audience, time ─

describe('SAML callback -- protocol validation', () => {
  it('a replayed response is rejected (request ID is single-use)', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    const response = buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId });

    expect((await postCallback(org.orgId, response)).succeeded).toBe(true);
    const sessionsAfterFirst = await sessionCount(org.member.id);
    expectRejected(await postCallback(org.orgId, response));
    expect(await sessionCount(org.member.id)).toBe(sessionsAfterFirst);
  });

  it('two concurrent submissions of one response yield exactly one session', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    const response = buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId });

    const results = await Promise.all([postCallback(org.orgId, response), postCallback(org.orgId, response)]);
    expect(results.filter((r) => r.succeeded)).toHaveLength(1);
    expect(await sessionCount(org.member.id)).toBe(1);
  });

  it('IdP-initiated SSO (no InResponseTo) is rejected by design', async () => {
    const org = await ssoOrg();
    expectRejected(await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: null })));
  });

  it('an InResponseTo this service never issued is rejected', async () => {
    const org = await ssoOrg();
    expectRejected(
      await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: '_never-issued' }))
    );
  });

  it('an expired request ID is rejected', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    await pool.query("UPDATE saml_request_ids SET expires_at = NOW() - interval '1 second' WHERE request_id = $1", [
      requestId,
    ]);
    expectRejected(await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId })));
  });

  it('a request ID issued for one org cannot be redeemed at another org (even with a shared IdP cert)', async () => {
    const orgA = await ssoOrg();
    const orgB = await ssoOrg(); // same IdP key/cert as orgA
    const user = await insertUser('both');
    await addMembership(orgB.orgId, user.id, 'member');
    const requestIdForA = await initiate(orgA.orgId);

    // Addressed to B in every respect except the request ID, which A issued.
    const result = await postCallback(orgB.orgId, buildResponse(orgB.orgId, { email: user.email, inResponseTo: requestIdForA }));
    expectRejected(result);
    // ...and A's request ID was not consumed by the failed attempt at B.
    const { rows } = await pool.query('SELECT 1 FROM saml_request_ids WHERE request_id = $1', [requestIdForA]);
    expect(rows).toHaveLength(1);
  });

  it('a response addressed to another org is rejected at this org\'s callback', async () => {
    const orgA = await ssoOrg();
    const orgB = await ssoOrg();
    const user = await insertUser('both');
    await addMembership(orgA.orgId, user.id, 'member');
    await addMembership(orgB.orgId, user.id, 'member');
    const requestIdForB = await initiate(orgB.orgId);
    // Built for A (A's audience/Destination/Recipient), posted to B.
    expectRejected(await postCallback(orgB.orgId, buildResponse(orgA.orgId, { email: user.email, inResponseTo: requestIdForB })));
  });

  it('Response and SubjectConfirmationData InResponseTo must name the same request', async () => {
    const org = await ssoOrg();
    // Both genuinely issued for this org, so each would pass on its own.
    const idA = await initiate(org.orgId);
    const idB = await initiate(org.orgId);

    expectRejected(
      await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: idA, subjectInResponseTo: idB }))
    );
    expectRejected(
      await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: idB, subjectInResponseTo: idA }))
    );
    expect(await sessionCount(org.member.id)).toBe(0);
    // Neither mismatched attempt redeemed either request...
    expect(await requestIdOutstanding(idA)).toBe(true);
    expect(await requestIdOutstanding(idB)).toBe(true);
    // ...and a consistent response still completes the real login.
    const genuine = await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: idA }));
    expect(genuine.succeeded).toBe(true);
    expect(await requestIdOutstanding(idA)).toBe(false);
  });

  it('an issued ID in SubjectConfirmationData cannot rescue an unissued or missing Response InResponseTo', async () => {
    const org = await ssoOrg();
    const issued = await initiate(org.orgId);

    expectRejected(
      await postCallback(
        org.orgId,
        buildResponse(org.orgId, { email: org.member.email, inResponseTo: '_never-issued', subjectInResponseTo: issued })
      )
    );
    expectRejected(
      await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: null, subjectInResponseTo: issued }))
    );
    expect(await sessionCount(org.member.id)).toBe(0);
    expect(await requestIdOutstanding(issued)).toBe(true);
  });

  it.each([
    ['wrong Destination', { destination: 'https://evil.example.test/acs' }],
    ['missing Destination', { destination: null }],
    ['wrong Recipient', { recipient: 'https://evil.example.test/acs' }],
    ['wrong audience', { audience: 'https://evil.example.test/sp' }],
    ['expired assertion (beyond clock-skew tolerance)', { notBeforeMs: -5 * 60 * 1000, notOnOrAfterMs: -2 * 60 * 1000 }],
    ['signed by an untrusted key', { signingKey: 'ROGUE' }],
    ['unsigned', { signingKey: null }],
  ] as const)('%s is rejected and the request ID stays redeemable', async (_label, override) => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    const opts: ResponseOptions = { email: org.member.email, inResponseTo: requestId, ...override } as ResponseOptions;
    if ((override as any).signingKey === 'ROGUE') opts.signingKey = rogueKey;

    expectRejected(await postCallback(org.orgId, buildResponse(org.orgId, opts)));
    expect(await sessionCount(org.member.id)).toBe(0);

    // A forged/misaddressed response must not burn the user's real login.
    const genuine = await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId }));
    expect(genuine.succeeded).toBe(true);
  });

  it('a missing SAMLResponse is rejected', async () => {
    const org = await ssoOrg();
    const res = await fetch(`${baseUrl}/callback?orgId=${org.orgId}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '',
    });
    expect(new URL(res.headers.get('location')!).pathname).toBe('/login');
  });
});

// ─── IdP-shaped valid responses (dependency batch A1 review, N-1) ───────────
//
// buildResponse emits one shape: minified, samlp:/saml: prefixes, no XML
// declaration, comments, CDATA or entities. Real IdPs send all of those. The
// callback's well-formedness pre-check (saml.service.ts assertWellFormedXml)
// and node-saml must accept every one of these, so a check that refuses valid
// XML (e.g. anything with a comment) fails here instead of locking IdPs out.
// Shapes follow the A1 reviewer's template; all values are fictional.

interface IdpCtx {
  orgId: string;
  requestId: string;
  email: string;
  now: number;
}

const SAML_P = 'urn:oasis:names:tc:SAML:2.0:protocol';
const SAML_A = 'urn:oasis:names:tc:SAML:2.0:assertion';
const isoAt = (ms: number) => new Date(ms).toISOString();
const audienceFor = (orgId: string) => `${process.env.BACKEND_URL || 'http://localhost:8080'}/saml/${orgId}`;

/** Okta-like: saml2p/saml2 prefixes, XML declaration, prefixes redeclared, xsi:type values. */
function oktaLike(c: IdpCtx): string {
  const acs = samlCallbackUrl(c.orgId);
  const nooa = isoAt(c.now + 300000);
  const id = () => `id${crypto.randomUUID().replace(/-/g, '')}`;
  const xsi = 'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string"';
  return (
    `<?xml version="1.0" encoding="UTF-8"?><saml2p:Response xmlns:saml2p="${SAML_P}" Destination="${acs}" ID="${id()}" InResponseTo="${c.requestId}" IssueInstant="${isoAt(c.now)}" Version="2.0" xmlns:xs="http://www.w3.org/2001/XMLSchema">` +
    `<saml2:Issuer xmlns:saml2="${SAML_A}" Format="urn:oasis:names:tc:SAML:2.0:nameid-format:entity">${IDP_ENTITY_ID}</saml2:Issuer>` +
    `<saml2p:Status xmlns:saml2p="${SAML_P}"><saml2p:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></saml2p:Status>` +
    `<saml2:Assertion xmlns:saml2="${SAML_A}" ID="${id()}" IssueInstant="${isoAt(c.now)}" Version="2.0" xmlns:xs="http://www.w3.org/2001/XMLSchema">` +
    `<saml2:Issuer Format="urn:oasis:names:tc:SAML:2.0:nameid-format:entity" xmlns:saml2="${SAML_A}">${IDP_ENTITY_ID}</saml2:Issuer>` +
    `<saml2:Subject xmlns:saml2="${SAML_A}"><saml2:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified">${c.email}</saml2:NameID>` +
    `<saml2:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml2:SubjectConfirmationData InResponseTo="${c.requestId}" NotOnOrAfter="${nooa}" Recipient="${acs}"/></saml2:SubjectConfirmation></saml2:Subject>` +
    `<saml2:Conditions NotBefore="${isoAt(c.now - 60000)}" NotOnOrAfter="${nooa}" xmlns:saml2="${SAML_A}"><saml2:AudienceRestriction><saml2:Audience>${audienceFor(c.orgId)}</saml2:Audience></saml2:AudienceRestriction></saml2:Conditions>` +
    `<saml2:AuthnStatement AuthnInstant="${isoAt(c.now)}" SessionIndex="${id()}" xmlns:saml2="${SAML_A}"><saml2:AuthnContext><saml2:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml2:AuthnContextClassRef></saml2:AuthnContext></saml2:AuthnStatement>` +
    `<saml2:AttributeStatement xmlns:saml2="${SAML_A}"><saml2:Attribute Name="email" NameFormat="urn:oasis:names:tc:SAML:2.0:attrname-format:unspecified"><saml2:AttributeValue ${xsi}>${c.email}</saml2:AttributeValue></saml2:Attribute>` +
    `<saml2:Attribute Name="groups"><saml2:AttributeValue ${xsi}>Everyone</saml2:AttributeValue><saml2:AttributeValue ${xsi}>Engineering</saml2:AttributeValue></saml2:Attribute></saml2:AttributeStatement>` +
    `</saml2:Assertion></saml2p:Response>`
  );
}

/** Entra ID / ADFS-like: default namespaces (Issuer, Assertion unprefixed), claim-URI attribute names. */
function entraLike(c: IdpCtx): string {
  const acs = samlCallbackUrl(c.orgId);
  const nooa = isoAt(c.now + 300000);
  const claim = (uri: string, v: string) => `<Attribute Name="${uri}"><AttributeValue>${v}</AttributeValue></Attribute>`;
  return (
    `<samlp:Response ID="_${crypto.randomUUID()}" Version="2.0" IssueInstant="${isoAt(c.now)}" Destination="${acs}" InResponseTo="${c.requestId}" xmlns:samlp="${SAML_P}">` +
    `<Issuer xmlns="${SAML_A}">${IDP_ENTITY_ID}</Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    `<Assertion ID="_${crypto.randomUUID()}" IssueInstant="${isoAt(c.now)}" Version="2.0" xmlns="${SAML_A}"><Issuer>${IDP_ENTITY_ID}</Issuer>` +
    `<Subject><NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${c.email}</NameID><SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><SubjectConfirmationData InResponseTo="${c.requestId}" NotOnOrAfter="${nooa}" Recipient="${acs}"/></SubjectConfirmation></Subject>` +
    `<Conditions NotBefore="${isoAt(c.now - 60000)}" NotOnOrAfter="${nooa}"><AudienceRestriction><Audience>${audienceFor(c.orgId)}</Audience></AudienceRestriction></Conditions>` +
    `<AttributeStatement>` +
    claim('http://schemas.microsoft.com/identity/claims/tenantid', '00000000-0000-0000-0000-000000000000') +
    claim('http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', c.email) +
    claim('http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name', c.email) +
    `</AttributeStatement>` +
    `<AuthnStatement AuthnInstant="${isoAt(c.now)}" SessionIndex="_${crypto.randomUUID()}"><AuthnContext><AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</AuthnContextClassRef></AuthnContext></AuthnStatement>` +
    `</Assertion></samlp:Response>`
  );
}

interface GenericShape {
  /** XML declaration before everything. */
  decl?: string;
  /** Line ending; empty = minified. */
  nl?: string;
  /** Indent unit when nl is set. */
  indent?: string;
  /** Comments before the root, between elements and after the root. */
  comments?: boolean;
  /** Raw XML content of the displayName AttributeValue. */
  nameXml?: string;
  /** Extra Attribute elements, raw XML. */
  extraAttrXml?: string;
}

/** A saml:/samlp: response whose whitespace, comments and character data vary. */
function genericShape(c: IdpCtx, o: GenericShape = {}): string {
  const acs = samlCallbackUrl(c.orgId);
  const nooa = isoAt(c.now + 300000);
  const nl = o.nl ?? '';
  const I = (n: number) => (nl ? (o.indent ?? '  ').repeat(n) : '');
  const cm = (t: string) => (o.comments ? `<!-- ${t} -->` : '');
  return (
    (o.decl ?? '') + cm('IdP build 1.2.3') + nl +
    `<samlp:Response xmlns:samlp="${SAML_P}" xmlns:saml="${SAML_A}" ID="_r${crypto.randomUUID()}" Version="2.0" IssueInstant="${isoAt(c.now)}" Destination="${acs}" InResponseTo="${c.requestId}">${nl}` +
    `${I(1)}<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>${nl}${I(1)}${cm('status')}${nl}` +
    `${I(1)}<samlp:Status>${nl}${I(2)}<samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/>${nl}${I(1)}</samlp:Status>${nl}` +
    `${I(1)}<saml:Assertion ID="_a${crypto.randomUUID()}" Version="2.0" IssueInstant="${isoAt(c.now)}">${nl}` +
    `${I(2)}<saml:Issuer>${IDP_ENTITY_ID}</saml:Issuer>${nl}${I(2)}${cm('subject follows')}${nl}` +
    `${I(2)}<saml:Subject>${nl}${I(3)}<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${c.email}</saml:NameID>${nl}` +
    `${I(3)}<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">${nl}${I(4)}<saml:SubjectConfirmationData NotOnOrAfter="${nooa}" Recipient="${acs}" InResponseTo="${c.requestId}"/>${nl}${I(3)}</saml:SubjectConfirmation>${nl}${I(2)}</saml:Subject>${nl}` +
    `${I(2)}<saml:Conditions NotBefore="${isoAt(c.now - 60000)}" NotOnOrAfter="${nooa}">${nl}${I(3)}<saml:AudienceRestriction>${nl}${I(4)}<saml:Audience>${audienceFor(c.orgId)}</saml:Audience>${nl}${I(3)}</saml:AudienceRestriction>${nl}${I(2)}</saml:Conditions>${nl}` +
    `${I(2)}<saml:AuthnStatement AuthnInstant="${isoAt(c.now)}" SessionIndex="_s1">${nl}${I(3)}<saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext>${nl}${I(2)}</saml:AuthnStatement>${nl}` +
    `${I(2)}<saml:AttributeStatement>${nl}${I(3)}${cm('attributes')}${nl}` +
    `${I(3)}<saml:Attribute Name="email">${nl}${I(4)}<saml:AttributeValue>${c.email}</saml:AttributeValue>${nl}${I(3)}</saml:Attribute>${nl}` +
    `${I(3)}<saml:Attribute Name="displayName"><saml:AttributeValue>${o.nameXml ?? 'Plain Name'}</saml:AttributeValue></saml:Attribute>${nl}` +
    (o.extraAttrXml ?? '') +
    `${I(2)}</saml:AttributeStatement>${nl}${I(1)}</saml:Assertion>${nl}</samlp:Response>${nl}${cm('end')}`
  );
}

const XML_DECL = '<?xml version="1.0" encoding="UTF-8"?>';

/** [label, unsigned builder, expected display name (null: not asserted)]. */
const IDP_SHAPED_RESPONSES: Array<[string, (c: IdpCtx) => string, string | null]> = [
  ['Okta-like (saml2p/saml2, XML declaration, xsi:type, redeclared prefixes)', oktaLike, null],
  ['Entra/ADFS-like (default namespaces, claim URIs)', entraLike, null],
  ['XML comments before the root, between elements and after the root', (c) => genericShape(c, { comments: true, decl: XML_DECL }), 'Plain Name'],
  ['pretty-printed, 2-space indent, LF', (c) => genericShape(c, { nl: '\n', indent: '  ' }), 'Plain Name'],
  ['pretty-printed, tab indent, CRLF line endings', (c) => genericShape(c, { nl: '\r\n', indent: '\t' }), 'Plain Name'],
  ['CDATA in an attribute value', (c) => genericShape(c, { nameXml: '<![CDATA[Jane & <Doe> "Q" ]]>' }), 'Jane & <Doe> "Q" '],
  [
    'encoded characters (&amp; &lt; &#233; &#x1F600; &quot;) and raw UTF-8',
    (c) => genericShape(c, { nameXml: 'Ren&#233;e &amp; O&apos;Brien &lt;ops&gt; &#x1F600; &quot;José 日本&quot;' }),
    'Renée & O\'Brien <ops> 😀 "José 日本"',
  ],
  [
    'Google-like, larger: xs:anyType and 40 group values',
    (c) =>
      genericShape(c, {
        extraAttrXml:
          '<saml:Attribute Name="groups">' +
          Array.from(
            { length: 40 },
            (_, i) =>
              `<saml:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:anyType">group-${i}@example.com</saml:AttributeValue>`
          ).join('') +
          '</saml:Attribute>',
      }),
    'Plain Name',
  ],
  [
    'all combined: XML declaration, comments, CRLF and tabs, CDATA, entities',
    (c) => genericShape(c, { decl: XML_DECL, comments: true, nl: '\r\n', indent: '\t', nameXml: 'A&amp;B <![CDATA[<x>]]> &#233;' }),
    'A&B <x> é',
  ],
];

describe('SAML callback -- IdP-shaped valid responses are accepted', () => {
  it.each(IDP_SHAPED_RESPONSES)(
    '(a) %s: signs in as the right user, nothing refused',
    async (_label, build, expectedName) => {
      const org = await ssoOrg();
      const requestId = await initiate(org.orgId);
      const signedXml = signAsIdp(build({ orgId: org.orgId, requestId, email: org.viewer.email, now: Date.now() }));
      const rejections: string[] = [];
      jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        rejections.push(args.map(String).join(' '));
      });
      const validate = jest.spyOn(samlService, 'validateCallback');

      const result = await postCallback(org.orgId, Buffer.from(signedXml, 'utf8').toString('base64'));

      expect(rejections).toEqual([]);
      expect(result.succeeded).toBe(true);
      expect(result.token).toMatchObject({ userId: org.viewer.id, organizationId: org.orgId, role: 'viewer', type: 'access' });
      const identity = await (validate.mock.results[0].value as Promise<{ email: string; name: string }>);
      expect(identity.email).toBe(org.viewer.email);
      if (expectedName != null) expect(identity.name).toBe(expectedName);
      expect(await requestIdOutstanding(requestId)).toBe(false);
    }
  );
});

// ─── Tampered and hostile XML (dependency batch A1) ─────────────────────────
//
// The callback is reachable before login, and node-saml parses the posted XML
// with @xmldom/xmldom before it checks any signature. A response altered
// after signing must fail the signature check; a hostile document must be
// refused within a bounded time, without taking the process down, and
// without burning the user's real login.

/** The form body postCallback sends; under 100 kB it reaches the XML parser. */
function callbackBodyLength(samlResponse: string): number {
  return new URLSearchParams({ SAMLResponse: samlResponse }).toString().length;
}
const BODY_CAP_BYTES = 100 * 1024; // express.urlencoded's default limit

/** Decode a built response, replace exactly one occurrence, re-encode. */
function tamper(samlResponse: string, from: string, to: string): string {
  const xml = Buffer.from(samlResponse, 'base64').toString('utf8');
  expect(xml.split(from)).toHaveLength(2);
  return Buffer.from(xml.replace(from, to), 'utf8').toString('base64');
}

/**
 * Each of these took 7-29 s per request to parse on @xmldom/xmldom 0.8.11
 * (deepUnclosed ~29 s, malformedRecovery ~25 s, endTagWhitespace ~7 s, measured
 * with DOMParser.parseFromString directly); 0.8.15 parses each in
 * milliseconds. The bound is loose for a loaded CI runner but far below that.
 */
const HOSTILE_XML_BOUND_MS = 5000;
const OPEN_RESPONSE =
  '<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_hostile" Version="2.0">';
/** Each builder gets a genuinely signed response for the same login, as XML. */
const HOSTILE_XML: Array<[string, (signedXml: string) => string]> = [
  ['truncated (half of a genuinely signed response)', (signedXml) => signedXml.slice(0, Math.floor(signedXml.length / 2))],
  ['not XML at all', () => 'not xml at all \u0000\u0001'],
  ['deeply nested elements (9000 levels)', () => OPEN_RESPONSE + '<a>'.repeat(9000) + '</a>'.repeat(9000) + '</samlp:Response>'],
  ['deeply nested, never closed (18000 levels)', () => OPEN_RESPONSE + '<a>'.repeat(18000)],
  ['10000 duplicate attributes on one element', () => OPEN_RESPONSE + '<x' + ' a="1"'.repeat(10000) + '/></samlp:Response>'],
  [
    '2800 nested elements each declaring a new namespace prefix',
    () => OPEN_RESPONSE + Array.from({ length: 2800 }, (_, i) => `<p${i}:e xmlns:p${i}="u">`).join('') + '</samlp:Response>',
  ],
  ['an end tag followed by 65000 spaces', () => OPEN_RESPONSE + '<a></a' + ' '.repeat(65000) + 'x</samlp:Response>'],
  ['16000 malformed start tags (error-recovery path)', () => OPEN_RESPONSE + '<a <'.repeat(16000) + '</samlp:Response>'],
  [
    'nested internal entities (billion-laughs shape)',
    () =>
      '<?xml version="1.0"?><!DOCTYPE r [<!ENTITY a "' + 'x'.repeat(100) + '">' +
      '<!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;">' +
      '<!ENTITY d "&c;&c;&c;&c;&c;&c;&c;&c;&c;&c;">]>' + OPEN_RESPONSE + '&d;&d;&d;</samlp:Response>',
  ],
];

describe('SAML callback -- tampered and hostile XML', () => {
  it.each([
    ['email attribute', (victim: string, attacker: string) => [
      `<saml:AttributeValue>${victim}</saml:AttributeValue>`, `<saml:AttributeValue>${attacker}</saml:AttributeValue>`,
    ]],
    ['NameID', (victim: string, attacker: string) => [`>${victim}</saml:NameID>`, `>${attacker}</saml:NameID>`]],
  ] as const)('(b) a signed assertion whose %s is changed after signing is rejected', async (_label, edit) => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    // Signed for the viewer; the owner's email substituted afterwards.
    const signed = buildResponse(org.orgId, { email: org.viewer.email, inResponseTo: requestId });
    const [from, to] = edit(org.viewer.email, org.owner.email);
    const result = await postCallback(org.orgId, tamper(signed, from, to));

    expectRejected(result);
    expect(await sessionCount(org.owner.id)).toBe(0);
    expect(await sessionCount(org.viewer.id)).toBe(0);
    expect(await requestIdOutstanding(requestId)).toBe(true);
    // The untampered original still signs the viewer in, as the viewer.
    const genuine = await postCallback(org.orgId, signed);
    expect(genuine.succeeded).toBe(true);
    expect(genuine.token).toMatchObject({ userId: org.viewer.id, role: 'viewer' });
  });

  it('(b) changing both the attribute and the NameID after signing is rejected', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    const signed = buildResponse(org.orgId, { email: org.viewer.email, inResponseTo: requestId });
    const swapped = Buffer.from(
      Buffer.from(signed, 'base64').toString('utf8').split(org.viewer.email).join(org.owner.email),
      'utf8'
    ).toString('base64');
    expectRejected(await postCallback(org.orgId, swapped));
    expect(await sessionCount(org.owner.id)).toBe(0);
  });

  it.each(HOSTILE_XML)(
    '(e) %s: rejected within the bound, process unharmed, real login intact',
    async (_label, build) => {
      const org = await ssoOrg();
      const requestId = await initiate(org.orgId);
      const signedXml = Buffer.from(
        buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId }),
        'base64'
      ).toString('utf8');
      const samlResponse = Buffer.from(build(signedXml), 'utf8').toString('base64');
      // Under the body cap, so it reaches the XML parser, not the 413 path.
      expect(callbackBodyLength(samlResponse)).toBeLessThan(BODY_CAP_BYTES);

      const started = Date.now();
      const result = await postCallback(org.orgId, samlResponse);
      const elapsed = Date.now() - started;

      expectRejected(result);
      expect(elapsed).toBeLessThan(HOSTILE_XML_BOUND_MS);
      expect(await requestIdOutstanding(requestId)).toBe(true);
      // Same server, same process: the real login still completes.
      const genuine = await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId }));
      expect(genuine.succeeded).toBe(true);
    }
  );

  it('(e) an oversized body is refused by the body parser (413) before any XML is parsed', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    // A genuinely signed response, padded past the cap with a signed attribute.
    const oversized = buildResponse(org.orgId, {
      email: org.member.email,
      inResponseTo: requestId,
      extraAttributes: { padding: 'x'.repeat(BODY_CAP_BYTES) },
    });
    expect(callbackBodyLength(oversized)).toBeGreaterThan(BODY_CAP_BYTES);
    const parseSpy = jest.spyOn(samlService, 'validateCallback');

    const started = Date.now();
    const res = await fetch(`${baseUrl}/callback?orgId=${org.orgId}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ SAMLResponse: oversized }).toString(),
    });
    expect(Date.now() - started).toBeLessThan(HOSTILE_XML_BOUND_MS);

    expect(res.status).toBe(413);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.json()).toEqual({ success: false, error: 'Request body too large', code: 'PAYLOAD_TOO_LARGE' });
    expect(parseSpy).not.toHaveBeenCalled();
    expect(await sessionCount(org.member.id)).toBe(0);
    expect(await requestIdOutstanding(requestId)).toBe(true);
    const genuine = await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId }));
    expect(genuine.succeeded).toBe(true);
  });
});

// ─── Configuration / tier gating ────────────────────────────────────────────
//
// These are refused BEFORE protocol validation (requireUsableConfig), so an
// in-flight login's request ID must still be outstanding afterwards.

describe('SAML -- configuration and Enterprise gating', () => {
  it('missing SSO configuration: initiate and callback are rejected', async () => {
    const orgId = await insertOrg('enterprise');
    const user = await memberOf(orgId, 'owner');
    const init = await fetch(`${baseUrl}/initiate?orgId=${orgId}`, { redirect: 'manual' });
    expect(new URL(init.headers.get('location')!).pathname).toBe('/login');
    expectRejected(await postCallback(orgId, buildResponse(orgId, { email: user.email, inResponseTo: '_x' })));
    expect(await sessionCount(user.id)).toBe(0);
  });

  it('inactive configuration: initiate is refused, and an in-flight login is rejected', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    await pool.query('UPDATE sso_configurations SET is_active = false WHERE organization_id = $1', [org.orgId]);

    const init = await fetch(`${baseUrl}/initiate?orgId=${org.orgId}`, { redirect: 'manual' });
    expect(new URL(init.headers.get('location')!).pathname).toBe('/login');
    expectRejected(await postCallback(org.orgId, buildResponse(org.orgId, { email: org.owner.email, inResponseTo: requestId })));
    expect(await requestIdOutstanding(requestId)).toBe(true);
    expect(await sessionCount(org.owner.id)).toBe(0);
  });

  it('downgraded from Enterprise: initiate is refused, and an in-flight login is rejected', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    await pool.query("UPDATE organizations SET subscription_tier = 'pro' WHERE id = $1", [org.orgId]);

    const init = await fetch(`${baseUrl}/initiate?orgId=${org.orgId}`, { redirect: 'manual' });
    expect(new URL(init.headers.get('location')!).pathname).toBe('/login');
    expectRejected(await postCallback(org.orgId, buildResponse(org.orgId, { email: org.owner.email, inResponseTo: requestId })));
    expect(await requestIdOutstanding(requestId)).toBe(true);
    expect(await sessionCount(org.owner.id)).toBe(0);
  });

  it('soft-deleted organization: initiate is refused and an in-flight login is rejected, until restored', async () => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    await pool.query('UPDATE organizations SET deleted_at = NOW() WHERE id = $1', [org.orgId]);

    const init = await fetch(`${baseUrl}/initiate?orgId=${org.orgId}`, { redirect: 'manual' });
    expect(new URL(init.headers.get('location')!).pathname).toBe('/login');
    const response = buildResponse(org.orgId, { email: org.owner.email, inResponseTo: requestId });
    expectRejected(await postCallback(org.orgId, response));
    expect(await requestIdOutstanding(requestId)).toBe(true);
    expect(await sessionCount(org.owner.id)).toBe(0);

    // Positive control: the org's deleted state was the only obstacle.
    await pool.query('UPDATE organizations SET deleted_at = NULL WHERE id = $1', [org.orgId]);
    const restored = await postCallback(org.orgId, response);
    expect(restored.succeeded).toBe(true);
    expect(restored.token).toMatchObject({ userId: org.owner.id, organizationId: org.orgId, role: 'owner' });
  });

  it('malformed orgId is rejected', async () => {
    const init = await fetch(`${baseUrl}/initiate?orgId=not-a-uuid`, { redirect: 'manual' });
    expect(new URL(init.headers.get('location')!).pathname).toBe('/login');
  });
});

// ─── SSO discovery: check-domain and initiate by domain ────────────────────
//
// check-domain answers only whether a domain signs in through SSO and where
// the login page goes to start it. /initiate starts SSO from that domain;
// ?orgId= is used only when no domain is given.

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function testDomain(): string {
  return `sso-${uniqueSuffix()}.example.test`.toLowerCase();
}

async function ssoDomainOrg(opts: { tier?: string; isActive?: boolean } = {}) {
  const orgId = await insertOrg(opts.tier ?? 'enterprise');
  const domain = testDomain();
  await samlService.saveConfig(orgId, {
    providerName: 'Discovery Test IdP',
    idpEntityId: IDP_ENTITY_ID,
    idpSsoUrl: IDP_SSO_URL,
    idpCertificate: idpCert,
    allowedDomains: [domain],
    isActive: opts.isActive ?? true,
  });
  return { orgId, domain };
}

async function checkDomain(domain: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`${baseUrl}/check-domain?domain=${encodeURIComponent(domain)}`);
  return { status: res.status, text: await res.text() };
}

/** GET /initiate with `query`: the IdP redirect's RelayState (the org it started for), or 'login' for the failure page. */
async function initiateWith(query: string): Promise<{ status: number; started: string | 'login' }> {
  const res = await fetch(`${baseUrl}/initiate?${query}`, { redirect: 'manual' });
  if (res.status !== 302) return { status: res.status, started: 'login' };
  const location = new URL(res.headers.get('location')!);
  if (location.pathname === '/login') return { status: 302, started: 'login' };
  expect(location.origin + location.pathname).toBe(IDP_SSO_URL);
  return { status: 302, started: location.searchParams.get('RelayState')! };
}

describe('SAML -- check-domain', () => {
  it('a domain with SSO: whether it has SSO and where to start it, nothing about the organization', async () => {
    const { orgId, domain } = await ssoDomainOrg();

    const { status, text } = await checkDomain(domain);

    expect(status).toBe(200);
    expect(JSON.parse(text)).toEqual({
      success: true,
      data: { hasSSO: true, initiatePath: `/api/auth/saml/initiate?domain=${encodeURIComponent(domain)}` },
    });
    expect(text).not.toContain(orgId);
    expect(text).not.toMatch(UUID_PATTERN);
    expect(text).not.toContain('Discovery Test IdP');
  });

  it('the domain is matched as stored: case and surrounding spaces do not matter', async () => {
    const { domain } = await ssoDomainOrg();

    const { text } = await checkDomain(`  ${domain.toUpperCase()} `);

    expect(JSON.parse(text).data.initiatePath).toBe(`/api/auth/saml/initiate?domain=${encodeURIComponent(domain)}`);
  });

  it('a domain without SSO', async () => {
    expect(JSON.parse((await checkDomain(testDomain())).text)).toEqual({ success: true, data: { hasSSO: false } });
  });

  it('an inactive configuration is not offered', async () => {
    const { domain } = await ssoDomainOrg({ isActive: false });

    expect(JSON.parse((await checkDomain(domain)).text)).toEqual({ success: true, data: { hasSSO: false } });
  });

  it('no domain is 400', async () => {
    const res = await fetch(`${baseUrl}/check-domain`);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: 'domain query param is required' });
  });

  it('a failed lookup is 500 with a fixed message', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(samlService, 'getConfigByDomain').mockRejectedValue(new Error('lookup failed SENTINEL'));

    const { status, text } = await checkDomain(testDomain());

    expect(status).toBe(500);
    expect(JSON.parse(text)).toEqual({ success: false, error: 'Failed to check domain' });
  });
});

describe('SAML -- initiate by domain', () => {
  it('starts SSO for the organization whose active Enterprise configuration lists the domain', async () => {
    const { orgId, domain } = await ssoDomainOrg();

    expect(await initiateWith(`domain=${encodeURIComponent(domain.toUpperCase())}`)).toEqual({ status: 302, started: orgId });
  });

  it('the path check-domain returns starts the same flow', async () => {
    const { orgId, domain } = await ssoDomainOrg();
    const { initiatePath } = JSON.parse((await checkDomain(domain)).text).data;

    expect(await initiateWith(initiatePath.split('?')[1])).toEqual({ status: 302, started: orgId });
  });

  it.each([
    ['an unknown domain', async () => testDomain()],
    ['an inactive configuration', async () => (await ssoDomainOrg({ isActive: false })).domain],
    ['an organization no longer on Enterprise', async () => (await ssoDomainOrg({ tier: 'pro' })).domain],
  ])('%s goes to the login page with the fixed failure message', async (_label, domainFor) => {
    const domain = await domainFor();

    expect(await initiateWith(`domain=${encodeURIComponent(domain)}`)).toEqual({ status: 302, started: 'login' });
  });

  it('when both are sent the domain wins, and orgId is not tried when the domain fails', async () => {
    const a = await ssoDomainOrg();
    const b = await ssoDomainOrg();

    expect(await initiateWith(`domain=${encodeURIComponent(a.domain)}&orgId=${b.orgId}`)).toEqual({
      status: 302,
      started: a.orgId,
    });
    expect(await initiateWith(`domain=${encodeURIComponent(testDomain())}&orgId=${b.orgId}`)).toEqual({
      status: 302,
      started: 'login',
    });
  });

  it.each([
    ['a repeated', (domain: string) => `domain=${encodeURIComponent(domain)}&domain=${encodeURIComponent(domain)}`],
    ['an empty', () => 'domain='],
    ['a whitespace-only', () => 'domain=%20%20'],
  ])('%s domain goes to the login page, and orgId is not tried', async (_label, domainQuery) => {
    const { orgId, domain } = await ssoDomainOrg();

    expect(await initiateWith(`${domainQuery(domain)}&orgId=${orgId}`)).toEqual({ status: 302, started: 'login' });
  });

  it('orgId alone still starts SSO (login pages served before this change)', async () => {
    const { orgId } = await ssoDomainOrg();

    expect(await initiateWith(`orgId=${orgId}`)).toEqual({ status: 302, started: orgId });
  });

  it('neither is 400', async () => {
    const res = await fetch(`${baseUrl}/initiate`, { redirect: 'manual' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: 'domain query param is required' });
  });
});

// ─── Clock-skew tolerance ───────────────────────────────────────────────────
//
// node-saml applies acceptedClockSkewMs to NotBefore/NotOnOrAfter only:
//   rejected if now + skew <  NotBefore
//   rejected if now - skew >= NotOnOrAfter
// Offsets are half and one-and-a-half times the tolerance, so test runtime
// (milliseconds) can't move a case across the boundary.

describe('SAML callback -- clock-skew tolerance', () => {
  it('is 60 seconds', () => {
    expect(SAML_CLOCK_SKEW_MS).toBe(60 * 1000);
  });

  const within = SAML_CLOCK_SKEW_MS / 2;
  const beyond = (SAML_CLOCK_SKEW_MS * 3) / 2;

  it.each([
    ['NotBefore in the future, within tolerance (IdP clock ahead)', { notBeforeMs: within }, true],
    ['NotBefore in the future, beyond tolerance', { notBeforeMs: beyond }, false],
    ['NotOnOrAfter in the past, within tolerance (IdP clock behind)', { notBeforeMs: -5 * 60 * 1000, notOnOrAfterMs: -within }, true],
    ['NotOnOrAfter in the past, beyond tolerance', { notBeforeMs: -5 * 60 * 1000, notOnOrAfterMs: -beyond }, false],
  ] as const)('%s', async (_label, timing, accepted) => {
    const org = await ssoOrg();
    const requestId = await initiate(org.orgId);
    const result = await postCallback(
      org.orgId,
      buildResponse(org.orgId, { email: org.member.email, inResponseTo: requestId, ...timing })
    );

    if (accepted) {
      expect(result.succeeded).toBe(true);
      expect(result.token).toMatchObject({ userId: org.member.id, organizationId: org.orgId, role: 'member' });
      expect(await requestIdOutstanding(requestId)).toBe(false);
    } else {
      expectRejected(result);
      expect(await sessionCount(org.member.id)).toBe(0);
      // Rejected during protocol validation: the login wasn't redeemed.
      expect(await requestIdOutstanding(requestId)).toBe(true);
    }
  });
});

// ─── Membership / account-linking ──────────────────────────────────────────
//
// Each rejection below is pinned to membership resolution by two
// behavioral facts, not by log output:
//   1. the request ID was CONSUMED -- the callback redeems it only after the
//      response passed every protocol check, so the rejection came later;
//   2. a positive control -- correcting exactly the one membership-state
//      defect under test makes the same flow succeed, with the role from
//      THIS org's membership row.
// Together these rule out an unrelated failure (the pre-PR JIT path, for
// instance, rejected several of these only because its user INSERT violated
// users.password_hash NOT NULL -- and never consumed anything). Each also
// asserts the intended state outcome: nothing created, activated, or linked.

describe('SAML callback -- membership is required, never manufactured', () => {
  async function attempt(orgId: string, email: string): Promise<{ result: CallbackResult; requestId: string }> {
    const requestId = await initiate(orgId);
    const result = await postCallback(orgId, buildResponse(orgId, { email, inResponseTo: requestId }));
    return { result, requestId };
  }

  /** Rejected, with no token, AFTER full protocol validation. */
  async function expectRejectedAtMembership(orgId: string, email: string): Promise<void> {
    const requestId = await initiate(orgId);
    // Outstanding before, consumed after -- never vacuously "not there".
    expect(await requestIdOutstanding(requestId)).toBe(true);
    const result = await postCallback(orgId, buildResponse(orgId, { email, inResponseTo: requestId }));
    expectRejected(result);
    expect(await requestIdOutstanding(requestId)).toBe(false);
  }

  async function expectSignsInAs(orgId: string, email: string, userId: string, role: string): Promise<void> {
    const { result } = await attempt(orgId, email);
    expect(result.succeeded).toBe(true);
    expect(result.token).toMatchObject({ userId, organizationId: orgId, role });
  }

  async function userRow(userId: string) {
    const { rows } = await pool.query(
      'SELECT email, is_active, deleted_at, last_login_at FROM users WHERE id = $1',
      [userId]
    );
    return rows[0];
  }

  it('unknown email: rejected, no user or membership is created; an invited-and-accepted account then signs in', async () => {
    const org = await ssoOrg();
    const email = `sso-authz-nobody-${uniqueSuffix()}@example.com`;
    await expectRejectedAtMembership(org.orgId, email);
    const { rows } = await pool.query('SELECT 1 FROM users WHERE lower(email) = lower($1)', [email]);
    expect(rows).toHaveLength(0);

    // Positive control: the only missing piece was an account with an active membership.
    const { rows: created } = await pool.query(
      `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Later') RETURNING id`,
      [email]
    );
    createdUserIds.push(created[0].id);
    await addMembership(org.orgId, created[0].id, 'viewer');
    await expectSignsInAs(org.orgId, email, created[0].id, 'viewer');
  });

  it.each(['owner', 'admin'] as const)(
    'the email of another org\'s %s grants nothing here: no membership, no session, account untouched',
    async (role) => {
      const org = await ssoOrg();
      const elsewhere = await ssoOrg();
      const victim = elsewhere[role];
      const before = await userRow(victim.id);

      await expectRejectedAtMembership(org.orgId, victim.email);
      expect(await membershipRow(org.orgId, victim.id)).toBeNull();
      expect(await sessionCount(victim.id)).toBe(0);
      expect(await userRow(victim.id)).toEqual(before);
      expect((await membershipRow(elsewhere.orgId, victim.id)).role).toBe(role);

      // Positive control: once they genuinely belong here (as a viewer), SSO
      // signs them in with THIS org's role -- never their role elsewhere.
      await addMembership(org.orgId, victim.id, 'viewer');
      await expectSignsInAs(org.orgId, victim.email, victim.id, 'viewer');
    }
  );

  it('an inactive (deactivated) membership is rejected and NOT reactivated', async () => {
    const org = await ssoOrg();
    const user = await insertUser('inactive');
    await addMembership(org.orgId, user.id, 'admin', { isActive: false });

    await expectRejectedAtMembership(org.orgId, user.email);
    const row = await membershipRow(org.orgId, user.id);
    expect(row.is_active).toBe(false);
    expect(row.role).toBe('admin');
    expect(await sessionCount(user.id)).toBe(0);

    // Positive control: reactivation (by an owner/admin, not by SSO) is the only obstacle.
    await pool.query(
      'UPDATE organization_memberships SET is_active = true WHERE organization_id = $1 AND user_id = $2',
      [org.orgId, user.id]
    );
    await expectSignsInAs(org.orgId, user.email, user.id, 'admin');
  });

  it.each([
    ['stored inactive (current invite path)', false],
    ['legacy row stored active', true],
  ])('a pending invitation (%s) is not accepted by SSO and stays pending', async (_label, isActive) => {
    const org = await ssoOrg();
    const user = await insertUser('pending');
    const invitationToken = `tok-${uniqueSuffix()}`;
    await addMembership(org.orgId, user.id, 'admin', { isActive, invitationToken });

    await expectRejectedAtMembership(org.orgId, user.email);
    const row = await membershipRow(org.orgId, user.id);
    expect(row.is_active).toBe(isActive);
    expect(row.invitation_token).toBe(invitationToken);
    expect(row.joined_at).toBeNull();
    expect(await sessionCount(user.id)).toBe(0);

    // Positive control: the state acceptInvitation() produces (token cleared,
    // joined, active) is what SSO requires.
    await pool.query(
      `UPDATE organization_memberships
       SET invitation_token = NULL, invitation_expires_at = NULL, joined_at = NOW(), is_active = true
       WHERE organization_id = $1 AND user_id = $2`,
      [org.orgId, user.id]
    );
    await expectSignsInAs(org.orgId, user.email, user.id, 'admin');
  });

  it('a deactivated user account is rejected and stays deactivated', async () => {
    const org = await ssoOrg();
    await pool.query('UPDATE users SET is_active = false WHERE id = $1', [org.member.id]);

    await expectRejectedAtMembership(org.orgId, org.member.email);
    expect((await userRow(org.member.id)).is_active).toBe(false);
    expect(await sessionCount(org.member.id)).toBe(0);

    await pool.query('UPDATE users SET is_active = true WHERE id = $1', [org.member.id]);
    await expectSignsInAs(org.orgId, org.member.email, org.member.id, 'member');
  });

  it('a deleted user account is rejected and stays deleted', async () => {
    const org = await ssoOrg();
    await pool.query('UPDATE users SET deleted_at = NOW() WHERE id = $1', [org.member.id]);

    await expectRejectedAtMembership(org.orgId, org.member.email);
    expect((await userRow(org.member.id)).deleted_at).not.toBeNull();
    expect(await sessionCount(org.member.id)).toBe(0);

    await pool.query('UPDATE users SET deleted_at = NULL WHERE id = $1', [org.member.id]);
    await expectSignsInAs(org.orgId, org.member.email, org.member.id, 'member');
  });

  it('an inactive organization is rejected at membership resolution', async () => {
    const org = await ssoOrg();
    await pool.query('UPDATE organizations SET is_active = false WHERE id = $1', [org.orgId]);

    await expectRejectedAtMembership(org.orgId, org.owner.email);
    expect(await sessionCount(org.owner.id)).toBe(0);

    await pool.query('UPDATE organizations SET is_active = true WHERE id = $1', [org.orgId]);
    await expectSignsInAs(org.orgId, org.owner.email, org.owner.id, 'owner');
  });

  it('a membership with an invalid stored role is rejected, and the role is not rewritten', async () => {
    const org = await ssoOrg();
    await pool.query(
      "UPDATE organization_memberships SET role = 'superuser' WHERE organization_id = $1 AND user_id = $2",
      [org.orgId, org.member.id]
    );

    await expectRejectedAtMembership(org.orgId, org.member.email);
    expect((await membershipRow(org.orgId, org.member.id)).role).toBe('superuser');
    expect(await sessionCount(org.member.id)).toBe(0);

    await pool.query(
      "UPDATE organization_memberships SET role = 'member' WHERE organization_id = $1 AND user_id = $2",
      [org.orgId, org.member.id]
    );
    await expectSignsInAs(org.orgId, org.member.email, org.member.id, 'member');
  });

  it('every rejection redirects with the same generic message, naming no user or org', async () => {
    const org = await ssoOrg();
    const messages: (string | null)[] = [];
    const collect = (r: CallbackResult) => {
      expectRejected(r);
      messages.push(r.location.searchParams.get('message'));
    };

    // Non-member (membership stage).
    collect((await attempt(org.orgId, `sso-authz-nobody-${uniqueSuffix()}@example.com`)).result);
    // Replay (consume stage).
    const replayId = await initiate(org.orgId);
    const response = buildResponse(org.orgId, { email: org.member.email, inResponseTo: replayId });
    await postCallback(org.orgId, response);
    collect(await postCallback(org.orgId, response));
    // Bad signature (protocol stage).
    const sigId = await initiate(org.orgId);
    collect(await postCallback(org.orgId, buildResponse(org.orgId, { email: org.member.email, inResponseTo: sigId, signingKey: rogueKey })));
    // No SSO configuration (config stage).
    const bare = await insertOrg('enterprise');
    collect(await postCallback(bare, buildResponse(bare, { email: org.member.email, inResponseTo: '_x' })));
    // Missing orgId on the callback URL.
    const noOrg = await fetch(`${baseUrl}/callback`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ SAMLResponse: response }).toString(),
    });
    collect({ status: noOrg.status, succeeded: false, location: new URL(noOrg.headers.get('location')!) });

    expect(new Set(messages).size).toBe(1);
    const message = messages[0]!;
    expect(message).toBeTruthy();
    for (const leak of [org.orgId, bare, org.member.email, 'member', 'replay', 'signature', 'configured']) {
      expect(message.toLowerCase()).not.toContain(leak.toLowerCase());
    }
  });
});

// ─── Configuration mutations ───────────────────────────────────────────────

describe('/config mutations are owner-only', () => {
  function as(userId: string, orgId: string, jwtRole: string) {
    jest.spyOn(authService, 'verifyToken').mockReturnValue({
      userId,
      email: 'sso-authz-caller@example.com',
      organizationId: orgId,
      role: jwtRole,
      type: 'access',
    } as any);
    const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
    return {
      save: (body: Record<string, unknown>) =>
        fetch(`${baseUrl}/config`, { method: 'POST', headers, body: JSON.stringify(body) }),
      remove: () => fetch(`${baseUrl}/config`, { method: 'DELETE', headers }),
    };
  }

  const newConfig = () => ({
    providerName: 'Replacement IdP',
    idpEntityId: 'https://attacker-idp.example.test/metadata',
    idpSsoUrl: 'https://attacker-idp.example.test/sso',
    idpCertificate: idpCert,
    isActive: true,
  });

  async function storedEntityId(orgId: string): Promise<string | null> {
    const { rows } = await pool.query('SELECT idp_entity_id FROM sso_configurations WHERE organization_id = $1', [orgId]);
    return rows[0]?.idp_entity_id ?? null;
  }

  it('owner may create, update, and delete the configuration', async () => {
    const orgId = await insertOrg('enterprise');
    const owner = await memberOf(orgId, 'owner');
    expect((await as(owner.id, orgId, 'owner').save(newConfig())).status).toBe(200);
    expect(await storedEntityId(orgId)).toBe('https://attacker-idp.example.test/metadata');
    expect((await as(owner.id, orgId, 'owner').save({ ...newConfig(), idpEntityId: 'https://idp2.example.test' })).status).toBe(200);
    expect(await storedEntityId(orgId)).toBe('https://idp2.example.test');
    expect((await as(owner.id, orgId, 'owner').remove()).status).toBe(200);
    expect(await storedEntityId(orgId)).toBeNull();
  });

  it.each(['admin', 'member', 'viewer'] as const)(
    '%s cannot create, replace, or delete it -- even holding an owner claim',
    async (role) => {
      const org = await ssoOrg();
      const caller = org[role];
      for (const claim of [role, 'owner']) {
        expect((await as(caller.id, org.orgId, claim).save(newConfig())).status).toBe(403);
        expect((await as(caller.id, org.orgId, claim).remove()).status).toBe(403);
      }
      expect(await storedEntityId(org.orgId)).toBe(IDP_ENTITY_ID);
    }
  );

  it('an Enterprise org\'s member cannot create a configuration where none exists', async () => {
    const orgId = await insertOrg('enterprise');
    const user = await memberOf(orgId, 'member');
    expect((await as(user.id, orgId, 'owner').save(newConfig())).status).toBe(403);
    expect(await storedEntityId(orgId)).toBeNull();
  });

  it('a non-Enterprise owner is refused by the (pre-existing) tier gate', async () => {
    const orgId = await insertOrg('pro');
    const owner = await memberOf(orgId, 'owner');
    // requireEnterprise answers 402 TIER_REQUIRED, unchanged by this PR.
    expect((await as(owner.id, orgId, 'owner').save(newConfig())).status).toBe(402);
    expect(await storedEntityId(orgId)).toBeNull();
  });
});

// ─── Through the production input sanitizer (sanitizer hardening, S-1) ─────
//
// The app above mounts applyInputSanitizer exactly as server.ts does. Before
// the hardening it rewrote every "/" in the SAMLResponse base64, the IdP
// certificate and the entity ID as "&#x2F;", so SSO set up through the
// settings page never signed anyone in, and a response whose base64 had a "/"
// was refused. Whether a response's base64 has a "/" depends on its byte
// layout, so each fixture below is given one deterministically.

/**
 * The signed response, base64-encoded with at least one "/". A comment before
 * the root shifts every byte offset by its length; with 0, 1 or 2 extra
 * characters the "?" of the ACS URL (?orgId=, in Destination) lands at an
 * offset of 2 (mod 3) in one of them, and base64 encodes that byte as "/".
 */
function signedWithSlash(unsignedXml: string): string {
  for (let pad = 0; pad < 3; pad++) {
    const comment = `<!--${'p'.repeat(pad)}-->`;
    const xml = unsignedXml.startsWith('<?xml') ? unsignedXml.replace('?>', `?>${comment}`) : comment + unsignedXml;
    const base64 = Buffer.from(signAsIdp(xml), 'utf8').toString('base64');
    if (base64.includes('/')) return base64;
  }
  throw new Error('no padding gave the base64 a "/"');
}

const unsignedDefault = (c: IdpCtx, extraAttributes?: Record<string, string>) =>
  Buffer.from(
    buildResponse(c.orgId, { email: c.email, inResponseTo: c.requestId, signingKey: null, extraAttributes }),
    'base64'
  ).toString('utf8');

const SLASH_LAYOUTS: Array<[string, (c: IdpCtx) => string, string | null]> = [
  ['default (samlp/saml, minified)', (c) => unsignedDefault(c), null],
  ['Okta-like', oktaLike, null],
  ['Entra/ADFS-like', entraLike, null],
  ['non-ASCII display name in raw UTF-8', (c) => genericShape(c, { nameXml: 'Zoë Ångström 日本' }), 'Zoë Ångström 日本'],
];

describe('SAML through the production input sanitizer', () => {
  it.each(SLASH_LAYOUTS)(
    '%s, with a "/" in the base64: signs in as the right user',
    async (_label, build, expectedName) => {
      const org = await ssoOrg();
      const requestId = await initiate(org.orgId);
      const samlResponse = signedWithSlash(build({ orgId: org.orgId, requestId, email: org.viewer.email, now: Date.now() }));
      expect(samlResponse).toContain('/');
      const validate = jest.spyOn(samlService, 'validateCallback');

      const result = await postCallback(org.orgId, samlResponse, 'https://app.example.com/after?x=1');

      expect(result.succeeded).toBe(true);
      expect(result.token).toMatchObject({ userId: org.viewer.id, organizationId: org.orgId, role: 'viewer', type: 'access' });
      const identity = await (validate.mock.results[0].value as Promise<{ email: string; name: string }>);
      if (expectedName != null) expect(identity.name).toBe(expectedName);
    }
  );

  it('an owner saves SSO through POST /config: certificate, entity ID and claim URIs are stored as sent, and sign-in works', async () => {
    // The certificate's base64 body has "/" (a 2048-bit certificate without one is
    // practically impossible); asserted so the test cannot pass vacuously.
    expect(idpCert).toContain('/');
    const orgId = await insertOrg('enterprise');
    const owner = await memberOf(orgId, 'owner');
    const member = await memberOf(orgId, 'member');
    jest.spyOn(authService, 'verifyToken').mockReturnValue({
      userId: owner.id,
      email: owner.email,
      organizationId: orgId,
      role: 'owner',
      type: 'access',
    } as any);
    const NAME_CLAIM = 'https://claims.example.test/identity/display-name';
    const config = {
      providerName: 'Test IdP',
      idpEntityId: IDP_ENTITY_ID,
      idpSsoUrl: IDP_SSO_URL,
      idpCertificate: idpCert,
      attributeMapping: { email: 'https://claims.example.test/identity/email', name: NAME_CLAIM },
      isActive: true,
    };

    const saved = await fetch(`${baseUrl}/config`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    });
    expect(saved.status).toBe(200);

    const row = await samlService.getConfig(orgId);
    expect(encryptionService.decrypt(row!.idp_certificate)).toBe(idpCert.trim());
    expect(row!.idp_entity_id).toBe(IDP_ENTITY_ID);
    expect(row!.attribute_mapping).toEqual(config.attributeMapping);

    // The mapped name claim is the only name in this response, so the name
    // read back proves the stored claim URI is intact.
    const requestId = await initiate(orgId);
    const samlResponse = signedWithSlash(
      unsignedDefault({ orgId, requestId, email: member.email, now: Date.now() }, { [NAME_CLAIM]: 'Mapped Name' })
    );
    expect(samlResponse).toContain('/');
    const validate = jest.spyOn(samlService, 'validateCallback');

    const result = await postCallback(orgId, samlResponse);

    expect(result.succeeded).toBe(true);
    expect(result.token).toMatchObject({ userId: member.id, organizationId: orgId, role: 'member', type: 'access' });
    const identity = await (validate.mock.results[0].value as Promise<{ email: string; name: string }>);
    expect(identity.name).toBe('Mapped Name');
  });
});
