/**
 * D4 (M8 V1-B): a remediation's finding, its resource and the AWS account DevControl would act
 * in must agree. Otherwise 409 with the founder's text, before any status change, audit row,
 * AWS sign-in or write.
 *
 * As a role like devcontrol, through the service and the routes. The kill-switch is on and the
 * execution role stood in for, so this check is what refuses. No AWS call. Serial
 * (jest.serial-files.js): it takes the one-account keys off and puts them back.
 */
import { A, B, TwoAccountFixture, useAppRole } from './helpers/two-account-workspace';
const ROLE = `v1b_rem_${process.pid}`;
const restoreOptions = useAppRole(ROLE);

import http from 'http';
import express from 'express';
import type { PoolClient } from 'pg';

/* eslint-disable @typescript-eslint/no-require-imports */
const { pool, requestContext } = require('../../config/database') as typeof import('../../config/database');
const { workspaceTagSql } = require('../../config/aws-account-scope') as typeof import('../../config/aws-account-scope');
const { ensureSharedFixtureTable } = require('../../routes/__tests__/shared-fixture-tables') as typeof import('../../routes/__tests__/shared-fixture-tables');
const { runInAwsAccount } = require('../aws-account-selection') as typeof import('../aws-account-selection');
const { RemediationService, RemediationAccountMismatchError } = require('../remediation.service') as typeof import('../remediation.service');
const { configureSelfProtectionPlaceholders, currentWorkflowParams, standInForExecutionRole } =
  require('../../routes/__tests__/remediation-test-env') as typeof import('../../routes/__tests__/remediation-test-env');
const { insertEligibleStopFinding } = require('../../routes/__tests__/eligible-stop-finding') as typeof import('../../routes/__tests__/eligible-stop-finding');
/* eslint-enable @typescript-eslint/no-require-imports */

const fixture = new TwoAccountFixture(ROLE);
const { admin } = fixture;
const savedEnv = { ...process.env };
let user: string;
let signIn: jest.SpyInstance;
let send: jest.SpyInstance;

beforeAll(async () => {
  for (const table of ['aws_accounts', 'remediation_workflows', 'remediation_audit_log'] as const) await ensureSharedFixtureTable(admin, table);
  await fixture.createRole();
  await fixture.allowTwoAccounts();
  user = (await admin.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'V1-B') RETURNING id::text AS id`, [`v1b-rem-${process.pid}-${Date.now()}@example.com`])).rows[0].id;
  configureSelfProtectionPlaceholders();
  process.env.ENABLE_AUTOMATED_REMEDIATION = 'true';
}, 60_000);

afterAll(async () => {
  await fixture.cleanup();
  await admin.query('DELETE FROM users WHERE id = $1', [user]);
  await pool.end();
  await fixture.end();
  process.env = savedEnv;
  restoreOptions();
});

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
  standInForExecutionRole();
  signIn = jest.spyOn(RemediationService.prototype as any, 'getAWSCredentials').mockResolvedValue({ accessKeyId: 'x', secretAccessKey: 'x', sessionToken: 'x' });
  jest.spyOn(RemediationService.prototype as any, 'assertNotDevControlInfrastructureByTag').mockResolvedValue(undefined);
  send = jest.spyOn(RemediationService.prototype as any, 'sendWrite').mockResolvedValue({});
  jest.spyOn(RemediationService.prototype as any, 'dispatchAction').mockResolvedValue({ log: 'stopped', rollbackAvailable: true });
});
afterEach(async () => {
  jest.restoreAllMocks();
  await admin.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [fixture.orgs]);
});

type Operation = 'execute' | 'rollback';
const OPERATIONS: Operation[] = ['execute', 'rollback'];

/** An eligible finding for `instance`, as `account`'s. */
async function finding(org: string, account: string, instance: string): Promise<string> {
  const id = await insertEligibleStopFinding(admin, org, instance, { awsRegion: 'us-east-1' });
  await admin.query('UPDATE cost_recommendations SET aws_account_ref = $2 WHERE id = $1', [id, await fixture.ref(account)]);
  return id;
}
async function workflow(org: string, operation: Operation, recommendation: string | null, instance: string): Promise<string> {
  const { rows } = await admin.query(
    `INSERT INTO remediation_workflows (organization_id, recommendation_id, resource_id, resource_type, action_type, action_params, risk_level, status, rollback_available)
     VALUES ($1, $2, $3, 'EC2', 'stop_instance', $4, 'low', $5, $6) RETURNING id::text AS id`,
    [org, recommendation, instance, JSON.stringify(currentWorkflowParams({ resource_id: instance, region: 'us-east-1' })), operation === 'execute' ? 'approved' : 'completed', operation === 'rollback']);
  return rows[0].id;
}
/** The operation, as a request of the workspace working in one of its connections. */
const operate = (org: string, connection: string, operation: Operation, id: string) => runInAwsAccount(pool, org, connection, async () => {
  const request: PoolClient = await pool.connect();
  try {
    await request.query(workspaceTagSql(), [org]);
    return await requestContext.run(request, () => new RemediationService(pool)[operation](id, org, user));
  } finally {
    request.release();
  }
});
const stateOf = async (id: string) => ({
  row: (await admin.query('SELECT * FROM remediation_workflows WHERE id = $1', [id])).rows[0],
  audit: (await admin.query('SELECT count(*)::int AS n FROM remediation_audit_log WHERE workflow_id = $1', [id])).rows[0].n,
});

async function refused(org: string, connection: string, operation: Operation, id: string): Promise<void> {
  const before = await stateOf(id);
  await expect(operate(org, connection, operation, id)).rejects.toBeInstanceOf(RemediationAccountMismatchError);
  expect(await stateOf(id)).toEqual(before);
  expect(signIn).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
}
async function proceeds(org: string, connection: string, operation: Operation, id: string): Promise<void> {
  await operate(org, connection, operation, id);
  expect((await stateOf(id)).row.status).toBe(operation === 'execute' ? 'completed' : 'rolled_back');
  expect(signIn).toHaveBeenCalledTimes(1);
}
async function twoAccounts() {
  const org = await fixture.workspace('enterprise');
  const [a, b] = [await fixture.connect(org, A), await fixture.connect(org, B, { connectedAt: '2026-02-01' })];
  await fixture.resource(org, A, 'i-0a');
  await fixture.resource(org, B, 'i-0b');
  return { org, a, b };
}

describe.each(OPERATIONS)('%s with two accounts', (operation) => {
  it("proceeds in the finding's own account and is refused in the other", async () => {
    const { org, a, b } = await twoAccounts();
    const id = await workflow(org, operation, await finding(org, A, 'i-0a'), 'i-0a');
    await refused(org, b, operation, id);
    await proceeds(org, a, operation, id);
  });

  it("is refused when the resource is not in the account's inventory, or the finding is about another resource", async () => {
    const { org, a } = await twoAccounts();
    // The finding is A's, but its instance is only in B's inventory.
    await refused(org, a, operation, await workflow(org, operation, await finding(org, A, 'i-0b'), 'i-0b'));
    await refused(org, a, operation, await workflow(org, operation, await finding(org, A, 'i-0a'), 'i-0c'));
  });

  it('is refused with no finding: nothing says which account it means', async () => {
    const { org, a } = await twoAccounts();
    await refused(org, a, operation, await workflow(org, operation, null, 'i-0a'));
  });
});

describe('with one account', () => {
  it.each(OPERATIONS)("%s of an earlier account's finding is refused after the workspace moved to another account", async (operation) => {
    const org = await fixture.workspace('enterprise');
    await fixture.connect(org, A, { status: 'disconnected' });
    const now = await fixture.connect(org, B);
    await refused(org, now, operation, await workflow(org, operation, await finding(org, A, 'i-0a'), 'i-0a'));
  });

  it('a rollback still works once a scan has deleted the finding, and with no finding, as before', async () => {
    const org = await fixture.workspace('enterprise');
    const a = await fixture.connect(org, A);
    await proceeds(org, a, 'rollback', await workflow(org, 'rollback', '00000000-0000-4000-8000-00000000dead', 'i-0a'));
    signIn.mockClear();
    await proceeds(org, a, 'rollback', await workflow(org, 'rollback', null, 'i-0a'));
  });

  it('executing its own finding works as before', async () => {
    const org = await fixture.workspace('enterprise');
    const a = await fixture.connect(org, A);
    await proceeds(org, a, 'execute', await workflow(org, 'execute', await finding(org, A, 'i-0a'), 'i-0a'));
  });
});

describe('the answer', () => {
  it.each(OPERATIONS)('%s: 409 with the exact body', async (operation) => {
    jest.resetModules();
    jest.doMock('../../middleware/auth.middleware', () => ({ authenticateToken: (req: any, _res: any, next: () => void) => { req.user = { userId: user, organizationId: 'org', role: 'owner' }; next(); } }));
    jest.doMock('../../middleware/subscription.middleware', () => ({ ...jest.requireActual('../../middleware/subscription.middleware'), requireEnterprise: (_req: any, _res: any, next: () => void) => next() }));
    const fresh = require('../remediation.service') as typeof import('../remediation.service');
    jest.spyOn(fresh.RemediationService.prototype, operation).mockRejectedValue(new fresh.RemediationAccountMismatchError());
    const routes = require('../../routes/remediation.routes');
    const app = express();
    app.use(express.json());
    app.use('/r', routes.createRemediationRoutes(pool));
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/r/00000000-0000-4000-8000-000000000001/${operation}`, { method: 'POST' });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        success: false, code: 'REMEDIATION_ACCOUNT_MISMATCH',
        error: "This finding isn't in the AWS account DevControl would act in. No change was made in AWS.",
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
      jest.dontMock('../../middleware/auth.middleware');
      jest.dontMock('../../middleware/subscription.middleware');
    }
  });
});
