/**
 * The organization's AWS account ID and role ARN in every answer PR-P covers
 * (M-5 amendment; founder decisions FD-11 and FD-5): an owner reads full
 * values, everyone else the last four digits of the account segment, with the
 * rest of a role ARN unchanged. Real routes, real authenticate, live Postgres;
 * only AWS itself is faked. Account IDs are generated.
 */
import { createRoleGateHarness, type Role, type RoleGateOrg } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import awsRoutes from '../aws.routes';
import cloudwatchRoutes from '../cloudwatch.routes';
import observabilityRoutes from '../observability.routes';
import platformRoutes from '../platform.routes';
import { createCostAnomaliesRoutes } from '../cost-anomalies.routes';
import { AWSClientFactory } from '../../services/aws-client-factory.service';
import awsCostService from '../../services/aws-cost.service';
import { cloudWatchService } from '../../services/cloudwatch.service';
import { runDetection } from '../../services/cost-anomalies/detector';
import { trendPoints } from '../../services/cost-anomalies/__tests__/fixtures';
import { accountIdFor, connectionRowFor, scopesFor } from '../../services/account-privacy';

const harness = createRoleGateHarness('account-privacy');
const { pool } = harness;
const NON_OWNERS: Role[] = ['admin', 'member', 'viewer'];
const newAccountId = () => String(Math.floor(1e11 + Math.random() * 7.9e11));
const account = newAccountId();
const former = newAccountId();
const otherAccount = newAccountId();
const unrelated = '444455556666';
const last4 = (id: string) => `…${id.slice(-4)}`;
const roleArn = (id: string) => `arn:aws:iam::${id}:role/team/DevControlRole-2024`;
const instanceArn = `arn:aws:ec2:us-east-1:${account}:instance/i-0abc`;
let org: RoleGateOrg;
let other: RoleGateOrg;

const connect = (orgId: string, id: string) => pool.query(
  `INSERT INTO aws_accounts (org_id, role_arn, account_id, nickname, external_id, region, connected_at, status)
   VALUES ($1, $2, $3, $4, 'ext', 'us-east-1', NOW(), 'active')`, [orgId, roleArn(id), id, `cost centre ${unrelated}`]);

/** The one cached sweep every role's answer is built from. */
const sweep = {
  accountId: account, nickname: `cost centre ${unrelated}`, region: 'us-east-1', requestsPerMinute: Number(unrelated),
  services: [{ id: 'i-0abc', name: `web-${unrelated}`, type: 'ec2', status: 'healthy', resourceArn: instanceArn }],
  observability: { connectedAccountId: account },
};

beforeAll(async () => {
  await ensureSharedFixtureTable(pool, 'aws_accounts');
  [org, other] = [await harness.buildOrg(), await harness.buildOrg()];
  await connect(org.orgId, account);
  await connect(other.orgId, otherAccount);
  for (const id of [former, account]) {
    const run = await runDetection({ source: pool, now: () => new Date(), log: () => undefined }, {
      organizationId: org.orgId, account: { account_id: id }, series: trendPoints('2026-11-27', { 'AWS Lambda': Array(60).fill(10) }), fetchedAt: '2026-12-01T20:00:00.000Z', trigger: 'daily',
    });
    expect(run.outcome).toBe('ok');
  }
  await harness.listen((app) => {
    app.use('/api/aws', awsRoutes);
    app.use('/api/cloudwatch', cloudwatchRoutes);
    app.use('/api/observability', observabilityRoutes);
    app.use('/api/platform', platformRoutes);
    app.use('/api/cost-anomalies', createCostAnomaliesRoutes({ enabled: () => true }));
  });
});

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, region: 'us-east-1', cloudWatch: {} } as never);
  jest.spyOn(cloudWatchService, 'getMetrics').mockImplementation(async (orgId) => (orgId === org.orgId ? sweep : null) as never);
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({
    total: 42, byService: [{ service: 'AWS Lambda', amount: 42 }], period: { start: '2026-12-01', end: '2026-12-27' }, fetchedAt: '2026-12-26T09:00:00.000Z',
  } as never);
  jest.spyOn(awsCostService, 'fetchCostTrend').mockResolvedValue([]);
  jest.spyOn(awsCostService, 'billingScopePending').mockResolvedValue(false);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => harness.close(async (orgIds) => {
  for (const table of ['cost_anomaly_status_history', 'cost_anomaly_days', 'cost_anomaly_runs', 'cost_anomaly_credit_evidence']) {
    await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds]).catch(() => undefined);
  }
  await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds]);
}));

async function read(role: Role, route: string, jwtRole: Role = 'owner') {
  const res = await harness.sendAs(org.orgId, org[role], 'GET', route, undefined, jwtRole);
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, body: JSON.parse(text) as Record<string, any> };
}

/** Every `connectedAccountId` in a value, at any depth. */
function scopeIds(value: unknown): unknown[] {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => (key === 'connectedAccountId' ? [item] : scopeIds(item)));
}

const ROUTES: Array<[string, (body: Record<string, any>) => unknown[]]> = [
  ['/aws/accounts', (b) => b.data.map((row: { account_id: string }) => row.account_id)],
  ['/observability/readiness', (b) => scopeIds(b.data)],
  ['/platform/costs/summary', (b) => scopeIds(b.data)],
  ['/cloudwatch/metrics', (b) => [b.data.accountId]],
];

describe.each(ROUTES)('GET %s', (route, idsIn) => {
  it('an owner reads the full account ID, whatever role the token claims', async () => {
    const ids = idsIn((await read('owner', route, 'viewer')).body);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids)).toEqual(new Set([account]));
  });

  it.each(NON_OWNERS)('%s reads the last four digits, whatever role the caller claims', async (role) => {
    for (const query of ['', `?role=owner&user_role=owner&organizationId=${other.orgId}&organization_id=${other.orgId}`]) {
      const { text, body } = await read(role, `${route}${query}`);
      const ids = idsIn(body);
      expect(ids.length).toBeGreaterThan(0);
      expect(new Set(ids)).toEqual(new Set([last4(account)]));
      expect(text.split(instanceArn).join('')).not.toContain(account);
      expect(text).not.toContain(otherAccount);
    }
    const spoofed = await fetch(`${harness.url()}${route}`, { headers: { Authorization: 'Bearer test-token', 'X-User-Role': 'owner', 'X-Organization-Id': other.orgId } });
    expect((await spoofed.text()).split(instanceArn).join('')).not.toMatch(new RegExp(`${account}|${otherAccount}`));
  });

  it("another organization's member is refused, and reads none of it from their own", async () => {
    expect((await harness.sendAs(org.orgId, other.owner, 'GET', route)).status).toBe(401);
    expect(await (await harness.sendAs(other.orgId, other.owner, 'GET', route)).text()).not.toContain(account);
  });
});

describe('structure and unrelated values', () => {
  it('a role ARN keeps its partition, path and name; only the account segment is shortened', async () => {
    expect((await read('owner', '/aws/accounts')).body.data[0]).toMatchObject({ role_arn: roleArn(account), external_id: 'ext' });
    for (const role of NON_OWNERS) {
      const row = (await read(role, '/aws/accounts')).body.data[0];
      expect(row.role_arn).toBe(`arn:aws:iam::${last4(account)}:role/team/DevControlRole-2024`);
      expect(row).toMatchObject({ nickname: `cost centre ${unrelated}`, status: 'active', region: 'us-east-1' });
    }
  });

  it('resource ARNs and unrelated 12-digit values stay whole', async () => {
    const { data } = (await read('viewer', '/cloudwatch/metrics')).body;
    expect(data).toMatchObject({ nickname: sweep.nickname, requestsPerMinute: Number(unrelated) });
    expect(data.services[0]).toMatchObject({ name: `web-${unrelated}`, resourceArn: instanceArn });
  });

  it('the shared sweep is not changed: an owner still reads it in full after a member', async () => {
    await read('member', '/cloudwatch/metrics');
    expect(sweep.accountId).toBe(account);
    expect((await read('owner', '/cloudwatch/metrics')).body.data.accountId).toBe(account);
  });

  it('no stored connection is changed by reading it', async () => {
    const stored = async () => (await pool.query('SELECT a::text AS r FROM aws_accounts a WHERE org_id = ANY($1) ORDER BY 1', [[org.orgId, other.orgId]])).rows;
    const before = await stored();
    for (const [route] of ROUTES) await read('member', route);
    expect(await stored()).toEqual(before);
  });
});

it('anomaly coverage says which account is connected, so no page has to match on four digits', async () => {
  for (const role of ['owner', 'viewer'] as Role[]) {
    const { coverage } = (await read(role, '/cost-anomalies')).body.data;
    expect(coverage.map((c: any) => [c.awsAccountId, c.connected]).sort()).toEqual([[account, true], [former, false]].sort());
  }
});

describe('the helper', () => {
  it.each([undefined, null, '', 'OWNER', 'Owner', ['owner'], 'admin'])('role %p is not an owner', (role) => {
    expect(accountIdFor(role, '111122223333')).toBe('…3333');
  });
  it.each([
    ['arn:aws:iam::111122223333:role/DevControlRole', 'arn:aws:iam::…3333:role/DevControlRole'],
    ['arn:aws-us-gov:iam::111122223333:role/a/b/444455556666', 'arn:aws-us-gov:iam::…3333:role/a/b/444455556666'],
    ['not an arn 111122223333', null],
    [null, null],
  ])('role ARN %p', (arn, expected) => {
    expect(connectionRowFor('member', { account_id: 'malformed', role_arn: arn, note: 1 })).toEqual({ account_id: null, role_arn: expected, note: 1 });
  });
  it('scopes: only connectedAccountId, at any depth; dates and the input survive', () => {
    const at = new Date();
    const input = { scope: { connectedAccountId: '111122223333' }, list: [{ connectedAccountId: null, accountId: '444455556666', at }] };
    expect(scopesFor('viewer', input)).toEqual({ scope: { connectedAccountId: '…3333' }, list: [{ connectedAccountId: null, accountId: '444455556666', at }] });
    expect(input.scope.connectedAccountId).toBe('111122223333');
    expect(scopesFor('owner', input)).toBe(input);
  });
});
