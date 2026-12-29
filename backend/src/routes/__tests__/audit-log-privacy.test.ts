/**
 * What each role reads back from the audit trails (PR-P; founder decisions N-1,
 * FD-5, FD-11): GET /api/audit-logs, the one source of the page and its CSV
 * export, and the remediation workflow's audit trail. Real routes, real
 * authenticate, live Postgres; account IDs are generated.
 */
import { Client } from 'pg';
import { createRoleGateHarness, type Role, type RoleGateOrg } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import auditLogsRoutes from '../auditLogs.routes';
import { createRemediationRoutes } from '../remediation.routes';
import { pool as appPool } from '../../config/database';

// The application's pool is a proxy, so a failing read is made at the driver.
const clientQuery = Client.prototype.query;
let failAccountReads = false;
Client.prototype.query = function (this: Client, ...args: unknown[]) {
  if (failAccountReads && String(args[0]).includes('FROM aws_accounts')) return Promise.reject(new Error('down'));
  return (clientQuery as (...a: unknown[]) => unknown).apply(this, args);
} as typeof clientQuery;

const harness = createRoleGateHarness('audit-privacy');
const { pool } = harness;
const NON_OWNERS: Role[] = ['admin', 'member', 'viewer'];
const newAccountId = () => String(Math.floor(1e11 + Math.random() * 7.9e11));

let org: RoleGateOrg;
let other: RoleGateOrg;
const account = newAccountId();
const retired = newAccountId();
const otherAccount = newAccountId();
const unrelated = '444455556666';
const roleArn = `arn:aws:iam::${account}:role/DevControlRole`;
const RAW = `User: arn:aws:sts::${account}:assumed-role/DevControlRole/s is not authorized to perform: ec2:DescribeSecurityGroups`;
const last4 = (id: string) => `…${id.slice(-4)}`;

const NESTED = {
  awsAccountId: account,
  before: { connection: { roleArn, accounts: [{ account_id: account }, account] } },
  note: `assumed ${roleArn}.`,
  // FD-5: resource ARNs stay whole, another role of the same account included.
  resource_arn: `arn:aws:lambda:us-east-1:${account}:function:api`,
  similar_role: `${roleArn}P7`,
  bucket: `logs-${account}`,
  // Not known AWS account IDs.
  ticket: unrelated,
  accountId: unrelated,
  bytes: Number(unrelated),
  longer: `${account}9`,
};

async function insertAudit(orgId: string, action: string, resourceType: string, metadata: unknown): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO audit_logs (organization_id, action, resource_type, metadata) VALUES ($1, $2, $3, $4) RETURNING id`,
    [orgId, action, resourceType, JSON.stringify(metadata)]
  );
  return rows[0].id;
}
const connect = (orgId: string, id: string, arn: string, status: string) => pool.query(
  `INSERT INTO aws_accounts (org_id, role_arn, account_id, status) VALUES ($1, $2, $3, $4)`, [orgId, arn, id, status]);

const ids: Record<string, string> = {};
let workflowId: string;

beforeAll(async () => {
  for (const table of ['aws_accounts', 'remediation_workflows', 'remediation_audit_log'] as const) await ensureSharedFixtureTable(pool, table);
  [org, other] = [await harness.buildOrg(), await harness.buildOrg()];
  // A connection that is no longer active is still the customer's.
  await connect(org.orgId, account, roleArn, 'disconnected');
  await connect(other.orgId, otherAccount, `arn:aws:iam::${otherAccount}:role/DevControlRole`, 'active');
  ids.nested = await insertAudit(org.orgId, 'aws_account.connected', 'aws_account', NESTED);
  // Its aws_accounts row is gone; only the audit log remembers it.
  ids.retired = await insertAudit(org.orgId, 'aws_account.checked', 'aws_account', { awsAccountId: retired, roleArn: `arn:aws:iam::${retired}:role/Old` });
  ids.mention = await insertAudit(org.orgId, 'service.created', 'service', { requestBody: { account: retired } });
  ids.rawScan = await insertAudit(org.orgId, 'security.scan.failed', 'account_security_finding', { error: RAW });
  ids.codedScan = await insertAudit(org.orgId, 'security.scan.failed', 'account_security_finding', { error_code: 'throttled' });
  ids.rawMessage = await insertAudit(org.orgId, 'service.updated', 'service', { errorMessage: RAW, statusCode: 500 });
  ids.other = await insertAudit(other.orgId, 'aws_account.connected', 'aws_account', { awsAccountId: otherAccount });

  workflowId = (await pool.query(
    `INSERT INTO remediation_workflows (organization_id, resource_id, resource_type, action_type, risk_level, status)
     VALUES ($1, 'i-1234567890abcdef0', 'EC2', 'stop_instance', 'low', 'failed') RETURNING id`, [org.orgId])).rows[0].id;
  for (const note of ['Workflow created', `Execution failed: ${RAW}`, 'Execution failed [throttled]', 'Rejected: Execution failed: by hand']) {
    await pool.query(`INSERT INTO remediation_audit_log (workflow_id, new_status, note) VALUES ($1, 'failed', $2)`, [workflowId, note]);
  }

  await harness.listen((app) => {
    app.use('/api/audit-logs', auditLogsRoutes);
    app.use('/api/remediation', createRemediationRoutes(appPool));
  });
});

afterEach(() => {
  failAccountReads = false;
  jest.restoreAllMocks();
});
afterAll(() => harness.close(async (orgIds) => {
  await pool.query('DELETE FROM remediation_workflows WHERE organization_id = ANY($1)', [orgIds]);
  await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]);
}).finally(() => { Client.prototype.query = clientQuery; }));

const stored = async () => (await pool.query(
  `SELECT al::text AS r FROM audit_logs al WHERE organization_id = ANY($1) UNION ALL
   SELECT ral::text FROM remediation_audit_log ral WHERE workflow_id = $2 ORDER BY 1`, [[org.orgId, other.orgId], workflowId])).rows;

async function read(role: Role, query = '', jwtRole: Role = 'owner') {
  const res = await harness.sendAs(org.orgId, org[role], 'GET', `/audit-logs${query}`, undefined, jwtRole);
  expect(res.status).toBe(200);
  const text = await res.text();
  const { data } = JSON.parse(text) as { data: Array<Record<string, any>> };
  return { text, row: (id: string) => data.find((entry) => entry.id === id)! };
}

describe('GET /api/audit-logs', () => {
  it('an owner reads every account ID and other detail as stored', async () => {
    // The token's own role claim says viewer: only the membership counts.
    const { row } = await read('owner', '', 'viewer');
    expect(row(ids.nested).metadata).toEqual(NESTED);
    expect(row(ids.retired).metadata.awsAccountId).toBe(retired);
  });

  // sendAs puts role "owner" in the token for every caller here.
  it.each(NON_OWNERS)('%s: last four digits at every depth, the connection role ARN included; everything else whole', async (role) => {
    const { row } = await read(role);
    const shortRole = `arn:aws:iam::${last4(account)}:role/DevControlRole`;
    expect(row(ids.nested).metadata).toEqual({
      ...NESTED,
      awsAccountId: last4(account),
      before: { connection: { roleArn: shortRole, accounts: [{ account_id: last4(account) }, last4(account)] } },
      note: `assumed ${shortRole}.`,
    });
    expect(row(ids.retired).metadata).toEqual({ awsAccountId: last4(retired), roleArn: `arn:aws:iam::${last4(retired)}:role/Old` });
    expect(row(ids.mention).metadata).toEqual({ requestBody: { account: last4(retired) } });
  });

  it.each(['owner', ...NON_OWNERS] as Role[])('%s: old raw error text is a code; a stored code and every other detail are kept', async (role) => {
    const { text, row } = await read(role);
    expect(text).not.toMatch(/not authorized|assumed-role/);
    expect(row(ids.rawScan).metadata).toEqual({ error_code: 'unspecified' });
    expect(row(ids.codedScan).metadata).toEqual({ error_code: 'throttled' });
    expect(row(ids.rawMessage)).toMatchObject({
      action: 'service.updated', resource_type: 'service', metadata: { errorMessage: 'unspecified', statusCode: 500 }, error_message: 'unspecified', status_code: 500,
    });
    expect(row(ids.mention).error_message).toBeNull();
  });

  it('no filter, page or caller-supplied role lifts it, and no organization parameter crosses over', async () => {
    const claims = `role=owner&user_role=owner&organization_id=${other.orgId}&organizationId=${other.orgId}`;
    for (const query of [`?${claims}`, `?${claims}&action=aws_account.connected`, `?${claims}&resource_type=aws_account&limit=1&offset=1`, `?${claims}&format=csv&export=true`]) {
      const { text } = await read('member', query);
      expect(text).not.toContain(`"${account}"`);
      expect(text).not.toContain(roleArn + '"');
      expect(text).not.toContain(otherAccount);
      expect(text).not.toContain(other.orgId);
    }
    const spoofed = await fetch(`${harness.url()}/audit-logs`, { headers: { Authorization: 'Bearer test-token', 'X-User-Role': 'owner', 'X-Organization-Id': other.orgId } });
    expect(await spoofed.text()).not.toContain(`"${account}"`);
  });

  it("another organization's owner is refused: a token for an organization they don't belong to, and none of its rows in their own", async () => {
    expect((await harness.sendAs(org.orgId, other.owner, 'GET', '/audit-logs')).status).toBe(401);
    const own = await (await harness.sendAs(other.orgId, other.owner, 'GET', '/audit-logs')).text();
    expect(own).toContain(otherAccount);
    expect(own).not.toContain(account);
  });

  it('when the connection values cannot be read, a member gets an error, never the full ID', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    failAccountReads = true;
    const res = await harness.sendAs(org.orgId, org.member, 'GET', '/audit-logs');
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain(account);
  });
});

describe('GET /api/remediation/:id, the audit trail', () => {
  const notes = async (role: Role) => {
    const res = await harness.sendAs(org.orgId, org[role], 'GET', `/remediation/${workflowId}`);
    const { data } = await res.json() as { data: { auditLog: Array<{ note: string }> } };
    return data.auditLog.map((entry) => entry.note).sort();
  };
  it.each(['owner', ...NON_OWNERS] as Role[])('%s: only the old raw failure note is replaced', async (role) => {
    expect(await notes(role)).toEqual(['Execution failed [throttled]', 'Execution failed [unspecified]', 'Rejected: Execution failed: by hand', 'Workflow created']);
  });
  it('another organization gets 404', async () => {
    expect((await harness.sendAs(other.orgId, other.owner, 'GET', `/remediation/${workflowId}`)).status).toBe(404);
  });
});

it('reading, as any role, leaves every stored row as it was', async () => {
  const before = await stored();
  expect(before).toHaveLength(11);
  for (const role of ['owner', ...NON_OWNERS] as Role[]) {
    await read(role);
    await harness.sendAs(org.orgId, org[role], 'GET', `/remediation/${workflowId}`);
  }
  expect(await stored()).toEqual(before);
});
