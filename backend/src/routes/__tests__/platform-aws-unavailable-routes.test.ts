/**
 * Routes when the platform's own AWS identity is unavailable, and what any
 * AWS failure is allowed to put in a response body.
 *
 * Policy under test:
 *   - GET /api/slos/:id/evaluate, GET /api/slos/evaluate and
 *     POST /api/services/discover answer 503 with the fixed "DevControl cannot
 *     reach AWS" message when AWSClientFactory.createClients rejects with
 *     PlatformAwsCredentialsUnavailableError -- through the real SLO
 *     evaluation and discovery code, never a "not connected" answer.
 *   - A 500 from POST /api/services/discover or GET /api/aws/costs/monthly
 *     carries a fixed message: no ARN, no account ID, no raw AWS message. The
 *     real error goes to the server log.
 *   - POST /api/services/discover refuses an organization with no connected
 *     account with 409 NOT_CONNECTED and records nothing (PR1); a connected
 *     organization whose AssumeRole fails still gets its 409, and a discovery
 *     run that fails stores only a fixed error_message (the user reads it on
 *     GET /discovery/jobs).
 *
 * Real routes over an in-process HTTP server against live Postgres. Stubbed:
 * authService.verifyToken (to choose the caller), AWSClientFactory.createClients
 * and the Cost Explorer fetch (the two calls that would reach AWS), and the
 * SLO definition lookup.
 */
import express from 'express';
import http from 'http';
import { Pool } from 'pg';
import servicesRoutes from '../services.routes';
import awsRoutes from '../aws.routes';
import { createSloRoutes } from '../slo.routes';
import { authService } from '../../services/auth.service';
import { AWSClientFactory } from '../../services/aws-client-factory.service';
import awsCostService from '../../services/aws-cost.service';
import { SloService, SloDefinition } from '../../services/slo.service';
import { PlatformAwsCredentialsUnavailableError, PLATFORM_AWS_UNAVAILABLE_MESSAGE } from '../../services/platform-sts';
import * as platformSts from '../../services/platform-sts';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import { AWSResourcesRepository } from '../../repositories/awsResources.repository';
import { connectPlaceholderAccount, stubScanSource } from '../../services/__tests__/helpers/scan-source';
import { publicErrorMessage } from '../../config/public-error-messages';
import { pool as appPool } from '../../config/database';
import { AWS_NOT_CONNECTED_CODE, SCAN_NOT_CONNECTED_MESSAGE } from '../../services/aws-connection-messages';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import { brokenConnectionError, codedText } from '../../__tests__/helpers/aws-connection-errors';

// Listeners issue their own fire-and-forget queries; irrelevant here.
jest.mock('../../services/onboardingEvents', () => ({ emitOnboardingEvent: jest.fn() }));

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

// Placeholder principals only.
const CALLER = 'arn:aws:sts::111122223333:assumed-role/DevControlInstanceRole/i-0123456789abcdef0';
const ROLE = 'arn:aws:iam::123456789012:role/DevControlRole';
const RAW_AWS_MESSAGE = `User: ${CALLER} is not authorized to perform: sts:AssumeRole on resource: ${ROLE}`;

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function buildOrg(): Promise<{ orgId: string; userId: string }> {
  const suffix = uniqueSuffix();
  const org = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'enterprise', 'active') RETURNING id`,
    [`Platform AWS ${suffix}`, `platform-aws-${suffix}`, `Platform AWS ${suffix}`]
  );
  const orgId = org.rows[0].id as string;
  createdOrgIds.push(orgId);
  const user = await pool.query(
    `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Platform AWS User') RETURNING id`,
    [`platform-aws-${suffix}@example.com`]
  );
  const userId = user.rows[0].id as string;
  createdUserIds.push(userId);
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active)
     VALUES ($1, $2, 'owner', NOW(), true)`,
    [orgId, userId]
  );
  return { orgId, userId };
}

/**
 * One eligible aws_accounts row: a scan runs only for a connected organization (PR1
 * no-account guard), so every discover test that reaches the AWS failure under test has one.
 */
async function connect(orgId: string): Promise<void> {
  await pool.query(
    `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, connected_at, status)
     VALUES ($1, $2, $3, 'placeholder-external-id', 'us-east-1', NOW(), 'active')`,
    [orgId, ROLE, `pau-${orgId}`.slice(0, 32)]
  );
}

function send(caller: { orgId: string; userId: string }, method: string, path: string) {
  jest.spyOn(authService, 'verifyToken').mockReturnValue({
    userId: caller.userId,
    email: 'platform-aws-caller@example.com',
    organizationId: caller.orgId,
    role: 'owner',
    type: 'access',
  } as unknown as ReturnType<typeof authService.verifyToken>);
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
  });
}

function definition(orgId: string): SloDefinition {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    organizationId: orgId,
    name: 'checkout availability',
    resourceType: 'ec2',
    resourceId: 'i-0123456789abcdef0',
    sli: 'ec2_availability',
    targetValue: 99.9,
    evaluationWindow: '24h',
    enabled: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function platformUnavailable(): PlatformAwsCredentialsUnavailableError {
  return new PlatformAwsCredentialsUnavailableError(
    Object.assign(new Error('Could not load credentials from any providers'), { name: 'CredentialsProviderError' })
  );
}

/** A response body that names no ARN, no 12-digit account ID, and none of the raw AWS message. */
function expectNothingInternal(body: unknown) {
  const text = JSON.stringify(body);
  expect(text).not.toMatch(/arn:aws:/);
  expect(text).not.toMatch(/\b\d{12}\b/);
  expect(text).not.toContain('is not authorized to perform');
  expect(text).not.toContain('i-0123456789abcdef0');
}

let server: http.Server;
let baseUrl: string;
let createClients: jest.SpyInstance;

beforeAll(async () => {
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  const app = express();
  app.use(express.json());
  app.use('/api/services', servicesRoutes);
  app.use('/api/aws', awsRoutes);
  app.use('/api/slos', createSloRoutes(appPool));
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}/api`;
});

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  createClients = jest.spyOn(AWSClientFactory, 'createClients');
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.query('DELETE FROM resource_discovery_jobs WHERE organization_id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM aws_scan_leases WHERE organization_id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM analytics_events WHERE organization_id = ANY($1)', [createdOrgIds]);
  await pool.query(
    'DELETE FROM organization_memberships WHERE organization_id = ANY($1) OR user_id = ANY($2)',
    [createdOrgIds, createdUserIds]
  );
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds]);
  await pool.end();
  await appPool.end();
});

describe('the platform identity unavailable: 503, not "not connected"', () => {
  it('GET /api/slos/:id/evaluate', async () => {
    const caller = await buildOrg();
    jest.spyOn(SloService.prototype, 'getSlo').mockResolvedValue(definition(caller.orgId));
    createClients.mockRejectedValue(platformUnavailable());

    const res = await send(caller, 'GET', `/slos/${definition(caller.orgId).id}/evaluate`);

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ success: false, message: PLATFORM_AWS_UNAVAILABLE_MESSAGE });
    // Reached through the real SLO evaluation, not short-circuited.
    // PR-5b (D14): the SLO check builds its own clients with the monitoring option.
    expect(createClients).toHaveBeenCalledWith(caller.orgId, { cloudWatchUse: 'monitoring' });
  });

  it('GET /api/slos/evaluate', async () => {
    const caller = await buildOrg();
    jest.spyOn(SloService.prototype, 'listSlos').mockResolvedValue([definition(caller.orgId)]);
    createClients.mockRejectedValue(platformUnavailable());

    const res = await send(caller, 'GET', '/slos/evaluate');

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ success: false, message: PLATFORM_AWS_UNAVAILABLE_MESSAGE });
    // PR-5b (D14): the SLO check builds its own clients with the monitoring option.
    expect(createClients).toHaveBeenCalledWith(caller.orgId, { cloudWatchUse: 'monitoring' });
  });

  it('control: an organization AssumeRole failure still evaluates as not connected, not 503', async () => {
    const caller = await buildOrg();
    jest.spyOn(SloService.prototype, 'listSlos').mockResolvedValue([definition(caller.orgId)]);
    createClients.mockRejectedValue(brokenConnectionError());

    const res = await send(caller, 'GET', '/slos/evaluate');

    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
  });

  it('POST /api/services/discover, through the real discovery run', async () => {
    const caller = await buildOrg();
    await connect(caller.orgId);
    createClients.mockRejectedValue(platformUnavailable());

    const res = await send(caller, 'POST', '/services/discover');

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ success: false, error: PLATFORM_AWS_UNAVAILABLE_MESSAGE });
    expect(createClients).toHaveBeenCalledWith(caller.orgId);
    // The run itself was recorded as failed, with the fixed message, not the internal tag.
    const { rows } = await pool.query('SELECT status, error_message FROM resource_discovery_jobs WHERE organization_id = $1', [caller.orgId]);
    expect(rows).toEqual([{ status: 'failed', error_message: PLATFORM_AWS_UNAVAILABLE_MESSAGE }]);
  });
});

describe('POST /api/services/discover for an organization that is not connected', () => {
  // Changed by PR1 (no-account guards, 2026-11-21): this case used to record a failed run and
  // answer 409 aws_not_connected. With no connected account the scan is now refused and records nothing.
  it('no account row (changed by PR1: refused, no longer recorded as a failed run): 409 NOT_CONNECTED, no AWS call, no run row', async () => {
    const caller = await buildOrg();

    const res = await send(caller, 'POST', '/services/discover');

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, code: AWS_NOT_CONNECTED_CODE, error: SCAN_NOT_CONNECTED_MESSAGE });
    expect(createClients).not.toHaveBeenCalled();
    const { rows } = await pool.query('SELECT status, error_message FROM resource_discovery_jobs WHERE organization_id = $1', [caller.orgId]);
    expect(rows).toEqual([]);
  });

  it('a connected organization whose AssumeRole fails (refused): 409 with the approved text, and the failed run stores that text', async () => {
    const caller = await buildOrg();
    await connect(caller.orgId);
    createClients.mockRejectedValue(brokenConnectionError());

    const res = await send(caller, 'POST', '/services/discover');

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toEqual({ success: false, code: 'connection_failed', error: expect.stringMatching(codedText('connection_failed')), reference: expect.any(String) });
    const { rows } = await pool.query('SELECT status, error_message FROM resource_discovery_jobs WHERE organization_id = $1', [caller.orgId]);
    expect(rows).toEqual([{ status: 'failed', error_message: body.error }]);
  });

  /** The error the real factory throws for what STS answered. */
  async function assumeRoleFails(fields: object) {
    jest.spyOn(platformSts, 'assumeRoleAsPlatform').mockRejectedValue(Object.assign(new Error(RAW_AWS_MESSAGE), fields));
    const failure = await AWSClientFactory.assumeAccountRole('org', { role_arn: 'arn:aws:iam::111122223333:role/x', external_id: 'placeholder' }).catch((error) => error);
    expect(failure.message).toMatch(/^AWS_NOT_CONNECTED:/);
    createClients.mockRejectedValue(failure);
  }

  it.each([
    ['throttled', { name: 'Throttling', $fault: 'client', $metadata: { httpStatusCode: 400 } }],
    ['aws_unavailable', { name: 'ServiceUnavailable', $fault: 'server', $metadata: { httpStatusCode: 503 } }],
    ['aws_unavailable', { code: 'ECONNRESET', $metadata: { attempts: 3 } }],
    ['internal', { name: 'TypeError' }],
    ['aws_error', { name: 'SomethingNew', $fault: 'client', $metadata: { httpStatusCode: 400 } }],
  ] as const)('round 3, PR-P2b: AWS temporarily unavailable, DevControl\'s side or not recognized (%s): never told to connect or check the connection, in the answer, the job or a joined scan', async (code, fields) => {
    const caller = await buildOrg();
    await connect(caller.orgId);
    await assumeRoleFails(fields);

    const res = await send(caller, 'POST', '/services/discover');

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ success: false, code, error: `${publicErrorMessage(code)} Reference: ${body.reference}.`, reference: expect.stringMatching(/^DC-[A-Z]{12}$/) });
    const { rows } = await pool.query('SELECT id, status, error_message FROM resource_discovery_jobs WHERE organization_id = $1', [caller.orgId]);
    expect(rows).toEqual([{ id: rows[0].id, status: 'failed', error_message: body.error }]);

    // Someone who joined that scan is answered from its stored job.
    const joined = await (new AWSResourceDiscoveryService(pool) as any).finishedJobResult(caller.orgId, rows[0].id);
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverOrJoin').mockResolvedValue(joined);
    const second = await send(caller, 'POST', '/services/discover');
    const answer = await second.json();
    // The scan it joined failed, so it is no success: the same status, text and reference.
    expect(second.status).toBe(500);
    expect(answer).toEqual({ ...body, jobId: rows[0].id });
    expect(JSON.stringify([body, answer])).not.toMatch(/connect/i);
  });

  it.each([
    { name: 'RequestTimeTooSkewed', $fault: 'client', $metadata: { httpStatusCode: 403 } },
    { name: 'RequestExpired', $fault: 'client', $metadata: { httpStatusCode: 400 } },
  ])('re-check R4: a clock error ($name): the job, the jobs list and a joined scan say exactly what the live answer says', async (fields) => {
    const caller = await buildOrg();
    await connect(caller.orgId);
    await assumeRoleFails(fields);

    const body = await (await send(caller, 'POST', '/services/discover')).json();
    const text = `${publicErrorMessage('request_expired')} Reference: ${body.reference}.`;
    expect(body).toMatchObject({ code: 'request_expired', error: text, reference: expect.stringMatching(/^DC-[A-Z]{12}$/) });

    const { rows } = await pool.query('SELECT id, error_message FROM resource_discovery_jobs WHERE organization_id = $1', [caller.orgId]);
    expect(rows).toEqual([{ id: rows[0].id, error_message: text }]);
    const [listed] = await new AWSResourcesRepository(pool).getDiscoveryJobs(caller.orgId, 5);
    expect(listed.error_message).toBe(text);
    const joined = await (new AWSResourceDiscoveryService(pool) as any).finishedJobResult(caller.orgId, rows[0].id);
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverOrJoin').mockResolvedValue(joined);
    const second = await send(caller, 'POST', '/services/discover');
    expect(second.status).toBe(500);
    expect(await second.json()).toEqual({ ...body, jobId: rows[0].id });
  });

  it('re-check R5: each failed step is in the log under the reference the customer gets, with AWS\'s redacted message; no answer or row has it', async () => {
    const caller = await buildOrg();
    await connectPlaceholderAccount(pool, caller.orgId);
    stubScanSource();
    const refusal = () => Object.assign(new Error(`User: ${CALLER} is not authorized to perform: ec2:DescribeInstances on resource: ${ROLE}`), { name: 'AccessDeniedException', $fault: 'client', $metadata: { httpStatusCode: 403 } });
    const refuses = { send: jest.fn(async () => { throw refusal(); }) };
    const services = ['costExplorer', 'ec2', 'rds', 's3', 's3Control', 'cloudWatch', 'lambda', 'ecs', 'elb', 'eks', 'dynamodb', 'cloudFront', 'apiGateway', 'elastiCache', 'sqs', 'sns', 'iam', 'backup', 'resourceExplorer'];
    createClients.mockResolvedValue({
      enabled: true, region: 'us-east-1', accountId: '123456789012', ...Object.fromEntries(services.map((name) => [name, refuses])),
      getDynamoDBClientForRegion: () => refuses, getApplicationAutoScalingClientForRegion: () => refuses, getCloudWatchClientForRegion: () => refuses,
    });
    const logged: string[] = [];
    jest.spyOn(console, 'error').mockImplementation((...args) => { logged.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')); });

    const res = await send(caller, 'POST', '/services/discover');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.errorCode).toBe('discovery_incomplete');
    const lines = logged.filter((line) => line.startsWith(`[ErrorReference] reference=${body.errorReference} surface=discovery.job `));
    const { rows } = await pool.query('SELECT error_message FROM resource_discovery_jobs WHERE organization_id = $1', [caller.orgId]);
    const steps = (rows[0].error_message as string).split('; ').filter((step) => /: [a-z_]+$/.test(step));
    expect(steps).toEqual(expect.arrayContaining(['EC2: access_denied', 'RDS: access_denied', 'S3: access_denied']));
    for (const step of steps) {
      const [name, code] = step.split(': ');
      expect(lines.filter((line) => line.includes(` step=${name.replace(/ /g, '_')} `) && line.includes(` code=${code} `))).not.toHaveLength(0);
    }
    expect(lines.find((line) => line.includes(' step=EC2 '))).toMatch(new RegExp(
      ` code=access_denied .* org=${caller.orgId} .* awsCode=AccessDeniedException message="User: \\[arn:sts:assumed-role\\] is not authorized to perform: ec2:DescribeInstances on resource: \\[arn:iam:role\\]"$`));
    expect(lines.join('\n')).not.toMatch(/arn:aws:|\b\d{12}\b|DevControlRole/);
    expectNothingInternal([body, rows]);

    // M1: the job is stored 'failed', and everyone who joined this scan gets the starter's own answer.
    expect(body.success).toBe(true);
    expect(body.errors).toEqual([`${publicErrorMessage('discovery_incomplete')} Reference: ${body.errorReference}.`]);
    const job = (await pool.query('SELECT id, status FROM resource_discovery_jobs WHERE organization_id = $1', [caller.orgId])).rows[0];
    expect(job.status).toBe('failed');
    const joined = await (new AWSResourceDiscoveryService(pool) as any).finishedJobResult(caller.orgId, job.id);
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverOrJoin').mockResolvedValue(joined);
    for (let joiner = 0; joiner < 2; joiner++) {
      const second = await send(caller, 'POST', '/services/discover');
      expect(second.status).toBe(200);
      expect(await second.json()).toEqual(body);
    }
  });

  it.each([
    { name: 'AccessDenied', $fault: 'client', $metadata: { httpStatusCode: 403 } },
    { name: 'NoSuchEntity', $fault: 'client', $metadata: { httpStatusCode: 404 } },
  ])('round 3: a connection that is really broken ($name) answers 409 connection_failed', async (fields) => {
    const caller = await buildOrg();
    await connect(caller.orgId);
    await assumeRoleFails(fields);
    const res = await send(caller, 'POST', '/services/discover');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ success: false, code: 'connection_failed', error: expect.stringMatching(codedText('connection_failed')) });
  });
});

describe('a 500 carries a fixed message, never the AWS error', () => {
  it('POST /api/services/discover', async () => {
    const caller = await buildOrg();
    await connect(caller.orgId);
    createClients.mockRejectedValue(Object.assign(new Error(RAW_AWS_MESSAGE), { name: 'Throttling' }));

    const res = await send(caller, 'POST', '/services/discover');

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ success: false, error: `AWS is limiting requests right now. This is temporary. Wait a few minutes, then try again. Reference: ${body.reference}.`, code: 'throttled', reference: expect.stringMatching(/^DC-[A-Z]{12}$/) });
    expectNothingInternal(body);
    const { rows } = await pool.query('SELECT error_message FROM resource_discovery_jobs WHERE organization_id = $1', [caller.orgId]);
    expect(rows).toEqual([{ error_message: expect.stringMatching(codedText('throttled')) }]);
    expectNothingInternal(rows[0].error_message);
  });

  it('GET /api/aws/costs/monthly', async () => {
    const caller = await buildOrg();
    const raw = Object.assign(new Error(RAW_AWS_MESSAGE), { name: 'AccessDenied' });
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockRejectedValue(raw);
    const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

    const res = await send(caller, 'GET', '/aws/costs/monthly');

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({
      error: 'Failed to fetch monthly costs',
      message: 'Monthly cost data is unavailable right now. Please try again later.',
    });
    expectNothingInternal(body);
    // S-1: the server log names the error, never AWS's message, an ARN or an account ID.
    expect(logged).toHaveBeenCalledWith('Error fetching monthly costs:', 'AccessDenied');
    const logText = JSON.stringify(logged.mock.calls);
    expect(logText).not.toContain(RAW_AWS_MESSAGE);
    expect(logText).not.toMatch(/arn:|[0-9]{12}/);
  });
});
