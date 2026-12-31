/**
 * FD-6 and "one AWS account, one workspace" with PRODUCTION's constraints on
 * aws_accounts (soft-delete PR 1), through the real connect route. The shared test
 * fixture names its constraint differently and has no partial indexes, so this
 * file builds the production shape in a schema of its own, first on the
 * search_path of every connection the app opens here. Schema changes, so it is
 * listed in jest.serial-files.js. Placeholders only.
 */
const SCHEMA = `sd1_prod_constraints_${process.pid}`;
const savedPgOptions = process.env.PGOPTIONS;
process.env.PGOPTIONS = `-c search_path=${SCHEMA},public`; // read by node-pg when config/database builds its pool

import express from 'express';
import http from 'http';
import { Pool } from 'pg';
import awsRoutes, { connectTestHooks, resetConnectTestHooks } from '../aws.routes';
import { authService } from '../../services/auth.service';
import { organizationService } from '../../services/organization.service';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import { ensureSharedFixtureTable } from './shared-fixture-tables';

const mockStsSend = jest.fn();
jest.mock('@aws-sdk/client-sts', () => ({
  STSClient: jest.fn().mockImplementation(() => ({ send: (...args: unknown[]) => mockStsSend(...args) })),
  AssumeRoleCommand: jest.fn().mockImplementation((input: unknown) => input),
}));

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
  options: `-c search_path=${SCHEMA},public`,
});
const orgIds: string[] = [];
const userIds: string[] = [];
const savedPlatformAccountId = process.env.AWS_ACCOUNT_ID;
const roleArn = (accountId: string) => `arn:aws:iam::${accountId}:role/DevControlRole`;
let server: http.Server;
let baseUrl: string;
let logged: string[] = [];

async function workspace() {
  const s = `prod-constraints-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const orgId = (await pool.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [s])).rows[0].id as string;
  const userId = (await pool.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'PC') RETURNING id`, [`${s}@example.com`])).rows[0].id as string;
  orgIds.push(orgId);
  userIds.push(userId);
  await pool.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'owner', NOW(), true)`, [orgId, userId]);
  return { orgId, userId };
}

async function connect(ws: { orgId: string; userId: string }, accountId: string) {
  jest.spyOn(authService, 'verifyToken').mockReturnValue({ ...ws, organizationId: ws.orgId, email: 'pc@example.com', role: 'owner', type: 'access' } as never);
  const res = await fetch(`${baseUrl}/accounts`, {
    method: 'POST', headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' }, body: JSON.stringify({ roleArn: roleArn(accountId) }) });
  return { status: res.status, body: (await res.json()) as any };
}

/** The constraint Postgres names when a second workspace inserts this account (rolled back). */
async function reportedConstraint(accountId: string): Promise<string> {
  const { orgId } = await workspace();
  return pool.query(`INSERT INTO aws_accounts (org_id, role_arn, account_id, status) VALUES ($1, $2, $3, 'active')`, [orgId, roleArn(accountId), accountId])
    .then(() => 'none', (e) => `${e.code} ${e.constraint}`);
}

beforeAll(async () => {
  process.env.AWS_ACCOUNT_ID = '123456789012';
  await pool.query(`CREATE SCHEMA ${SCHEMA}`);
  await pool.query(`
    CREATE TABLE ${SCHEMA}.aws_accounts (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      org_id UUID, role_arn TEXT NOT NULL, account_id VARCHAR(32), nickname VARCHAR(255), external_id VARCHAR(64),
      region VARCHAR(32) DEFAULT 'us-east-1', connected_at TIMESTAMPTZ, status VARCHAR(32) DEFAULT 'active',
      disconnect_requested_at TIMESTAMPTZ, disconnect_requested_by UUID, disconnecting_at TIMESTAMPTZ, disconnected_at TIMESTAMPTZ,
      cleanup_attempts INTEGER NOT NULL DEFAULT 0, cleanup_last_error_code VARCHAR(64), cleanup_stalled_at TIMESTAMPTZ,
      CONSTRAINT aws_accounts_org_id_key UNIQUE (org_id),
      CONSTRAINT aws_accounts_account_id_unique UNIQUE (account_id)
    );
    CREATE UNIQUE INDEX aws_accounts_live_org_uidx ON ${SCHEMA}.aws_accounts (org_id) WHERE status IN ('active', 'disconnecting');
    CREATE UNIQUE INDEX aws_accounts_live_account_uidx ON ${SCHEMA}.aws_accounts (account_id) WHERE status IN ('active', 'disconnecting');`);
  await ensureSharedFixtureTable(pool, 'aws_connect_sessions');
  const app = express();
  app.use(express.json());
  app.use('/api/aws', awsRoutes);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api/aws`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pool.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [userIds]);
  await pool.end();
  if (savedPgOptions === undefined) delete process.env.PGOPTIONS;
  else process.env.PGOPTIONS = savedPgOptions;
  if (savedPlatformAccountId === undefined) delete process.env.AWS_ACCOUNT_ID;
  else process.env.AWS_ACCOUNT_ID = savedPlatformAccountId;
});

beforeEach(() => {
  logged = [];
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
  mockStsSend.mockReset().mockResolvedValue({ Credentials: { AccessKeyId: 'ASIAEXAMPLE', SecretAccessKey: 'secret-example', SessionToken: 'token-example' } });
  jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverAllResources').mockResolvedValue({ errors: [], warnings: [] } as never);
  // The policy compare too: nothing here reaches AWS.
  connectTestHooks.iam = { send: jest.fn(async () => { throw new Error('stubbed') }) } as never;
  const probe = () => ({ send: jest.fn(async () => ({})) });
  connectTestHooks.probeClients = { ec2: probe(), s3: probe(), lambda: probe(), cloudWatch: probe(), costExplorer: probe(), resourceExplorer: probe() } as never;
});
afterEach(() => { resetConnectTestHooks(); jest.restoreAllMocks(); });

/** `ws` is refused with FD-6's 409; its own request logs none of `hidden`. */
async function expectInUse(ws: { orgId: string; userId: string }, accountId: string, hidden: string[]): Promise<void> {
  logged = [];
  const result = await connect(ws, accountId);
  expect(result).toEqual({ status: 409, body: {
    success: false, code: 'AWS_ACCOUNT_IN_USE',
    message: 'This AWS account is connected to another DevControl workspace. Disconnect it there first, or contact us.' } });
  for (const value of hidden) expect(logged.join('\n')).not.toContain(value);
}

// In order: the second test drops the full constraint, which no later test needs.
it('the full constraint: a live connection and a retired one (deleted workspace) both answer AWS_ACCOUNT_IN_USE', async () => {
  const accountId = '111122223333';
  const owner = await workspace();
  expect((await connect(owner, accountId)).status).toBe(201);
  expect(await reportedConstraint(accountId)).toBe('23505 aws_accounts_account_id_unique');
  await expectInUse(await workspace(), accountId, [accountId, owner.orgId]);

  await organizationService.deleteOrganization(owner.orgId, owner.userId);
  const retired = async () => (await pool.query('SELECT org_id, status FROM aws_accounts WHERE account_id = $1', [accountId])).rows;
  expect(await retired()).toEqual([{ org_id: owner.orgId, status: 'disconnected' }]);
  await expectInUse(await workspace(), accountId, [accountId, owner.orgId]);
  expect(await retired()).toEqual([{ org_id: owner.orgId, status: 'disconnected' }]);
});

it('the live index alone answers AWS_ACCOUNT_IN_USE too', async () => {
  await pool.query(`ALTER TABLE ${SCHEMA}.aws_accounts DROP CONSTRAINT aws_accounts_account_id_unique`);
  const accountId = '444455556666';
  const owner = await workspace();
  expect((await connect(owner, accountId)).status).toBe(201);
  expect(await reportedConstraint(accountId)).toBe('23505 aws_accounts_live_account_uidx');
  await expectInUse(await workspace(), accountId, [accountId, owner.orgId]);
});
