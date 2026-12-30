/**
 * The organization's AWS account ID and role ARN in every answer PR-P covers
 * (M-5 amendment; founder decisions FD-11 and FD-5): an owner reads full
 * values, everyone else the last four digits of the account segment, with the
 * rest of a role ARN unchanged. Real routes, real authenticate, live Postgres;
 * only AWS itself is faked. Account IDs are generated.
 */
import { createHash } from 'crypto';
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
      organizationId: org.orgId, account: { account_id: id }, series: trendPoints('2026-11-27', { 'AWS Lambda': Array.from({ length: 60 }, (_, i) => (i === 56 ? 70 : 10 + ((i * 7) % 5) / 10)) }), fetchedAt: '2026-12-01T20:00:00.000Z', trigger: 'daily',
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

/** A value without the opaque account keys a non-owner also gets. */
const withoutKeys = (value: unknown) => JSON.parse(JSON.stringify(value, (key, item) => (key === 'accountKey' ? undefined : item)));

/** Every `field` in a value, at any depth. */
function idsAt(value: unknown, field: string): unknown[] {
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => (key === field ? [item] : idsAt(item, field)));
}
const scopeIds = (value: unknown) => idsAt(value, 'connectedAccountId');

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

describe('GET /cost-anomalies (Amendment 3)', () => {
  const list = async (role: Role, query = '') => (await read(role, `/cost-anomalies${query}`));
  const stored = async () => (await pool.query(
    `SELECT id::text AS id, aws_account_id, status FROM cost_anomaly_days WHERE organization_id = $1 ORDER BY id`, [org.orgId])).rows;

  it('an owner reads full IDs everywhere, and which account is connected', async () => {
    const { body } = await list('owner', '');
    expect(body.data.coverage.map((c: any) => [c.awsAccountId, c.connected]).sort()).toEqual([[account, true], [former, false]].sort());
    for (const part of ['days', 'groups', 'coverage']) {
      expect(new Set(idsAt(body.data[part], 'awsAccountId'))).toEqual(new Set([account, former]));
    }
  });

  it.each(NON_OWNERS)('%s reads the last four digits on days, groups, coverage and runs; the flag and figures stay', async (role) => {
    const full = (await list('owner')).body.data;
    for (const query of ['', `?role=owner&user_role=owner&organizationId=${other.orgId}`]) {
      const { text, body } = await list(role, query);
      expect(text).not.toMatch(new RegExp(`${account}|${former}|${otherAccount}`));
      expect(body.data.coverage.map((c: any) => [c.awsAccountId, c.connected]).sort()).toEqual([[last4(account), true], [last4(former), false]].sort());
      expect(withoutKeys(body.data)).toEqual(JSON.parse(JSON.stringify(full).split(account).join(last4(account)).split(former).join(last4(former))));
    }
  });

  it('one finding, and the answer to a status change', async () => {
    const id = (await stored()).find((row) => row.aws_account_id === account).id;
    const owner = await read('owner', `/cost-anomalies/${id}`);
    expect(new Set(idsAt(owner.body.data, 'awsAccountId'))).toEqual(new Set([account]));
    for (const role of NON_OWNERS) {
      const { text, body } = await read(role, `/cost-anomalies/${id}`);
      expect(text).not.toContain(account);
      expect(new Set(idsAt(body.data, 'awsAccountId'))).toEqual(new Set([last4(account)]));
    }
    const before = await stored();
    const changed = await harness.sendAs(org.orgId, org.member, 'POST', `/cost-anomalies/${id}/acknowledge`, {});
    expect(changed.status).toBe(200);
    expect((await changed.json() as any).data.day).toMatchObject({ awsAccountId: last4(account), status: 'acknowledged' });
    expect(await stored()).toEqual(before.map((row) => (row.id === id ? { ...row, status: 'acknowledged' } : row)));
  });

  it("another organization is refused, and reads none of it from its own", async () => {
    const id = (await stored())[0].id;
    expect((await harness.sendAs(org.orgId, other.owner, 'GET', '/cost-anomalies')).status).toBe(401);
    expect((await harness.sendAs(other.orgId, other.owner, 'GET', `/cost-anomalies/${id}`)).status).toBe(404);
    expect((await (await harness.sendAs(other.orgId, other.owner, 'GET', '/cost-anomalies')).json() as any).data).toMatchObject({ days: [], coverage: [] });
  });
});

describe('two accounts with the same last four digits (review L-2)', () => {
  const tail = String(Math.floor(1000 + Math.random() * 9000));
  const [first, second] = ['31415926', '27182818'].map((head) => `${head}${tail}`);
  let twin: RoleGateOrg;
  let sameAccounts: RoleGateOrg;
  /** One flagged day per account: adjacent days of one service, so grouping by the last four digits would join them. */
  const detect = async (orgId: string, id: string, spikeAt: number) => {
    const run = await runDetection({ source: pool, now: () => new Date(), log: () => undefined }, {
      organizationId: orgId, account: { account_id: id }, series: trendPoints('2026-11-27', { 'AWS Lambda': Array.from({ length: 60 }, (_, i) => (i === spikeAt ? 70 : 10 + ((i * 7) % 5) / 10)) }), fetchedAt: '2026-12-01T20:00:00.000Z', trigger: 'daily',
    });
    expect(run.outcome).toBe('ok');
  };
  const send = async (of: RoleGateOrg, role: Role, method: string, route: string) => {
    const res = await harness.sendAs(of.orgId, of[role], method, `/cost-anomalies${route}`, method === 'POST' ? {} : undefined);
    expect(res.status).toBe(200);
    return (await res.json() as any).data;
  };
  const rows = async () => (await pool.query(
    `SELECT id::text AS id, aws_account_id, status FROM cost_anomaly_days WHERE organization_id = $1 ORDER BY aws_account_id`, [twin.orgId])).rows;

  beforeAll(async () => {
    [twin, sameAccounts] = [await harness.buildOrg(), await harness.buildOrg()];
    await connect(twin.orgId, first);
    for (const of of [twin, sameAccounts]) {
      await detect(of.orgId, first, 56);
      await detect(of.orgId, second, 57);
    }
  });

  it.each(NON_OWNERS)('%s: the shown IDs are the same, the keys keep days, groups and coverage apart', async (role) => {
    const data = await send(twin, role, 'GET', '');
    const connectedKey = data.coverage.find((c: any) => c.connected).accountKey;
    const formerKey = data.coverage.find((c: any) => !c.connected).accountKey;
    expect(connectedKey).not.toBe(formerKey);
    for (const part of ['days', 'groups', 'coverage']) {
      expect(data[part]).toHaveLength(2);
      expect(new Set(idsAt(data[part], 'awsAccountId'))).toEqual(new Set([`…${tail}`]));
      expect(new Set(idsAt(data[part], 'accountKey'))).toEqual(new Set([connectedKey, formerKey]));
    }
    for (const c of data.coverage) expect(new Set(idsAt(c, 'accountKey'))).toEqual(new Set([c.accountKey]));
    // Each key names its own account, on the list, on one finding and on every request.
    for (const row of await rows()) {
      const key = row.aws_account_id === first ? connectedKey : formerKey;
      expect(data.days.find((d: any) => d.id === row.id).accountKey).toBe(key);
      expect(new Set(idsAt(await send(twin, role, 'GET', `/${row.id}`), 'accountKey'))).toEqual(new Set([key]));
    }
    expect(idsAt(await send(twin, 'viewer', 'GET', ''), 'accountKey')).toEqual(idsAt(data, 'accountKey'));
  });

  it('a key shows no digits of the ID, is no plain hash of it, and differs in another organization', async () => {
    // One after the other: the harness's token stub names one caller at a time.
    const mine = new Set(idsAt(await send(twin, 'viewer', 'GET', ''), 'accountKey') as string[]);
    const theirs = new Set(idsAt(await send(sameAccounts, 'viewer', 'GET', ''), 'accountKey') as string[]);
    expect([mine.size, theirs.size]).toEqual([2, 2]);
    expect([...mine].filter((key) => theirs.has(key))).toEqual([]);
    for (const key of [...mine, ...theirs]) {
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
      for (const id of [first, second]) {
        expect(key).not.toContain(id.slice(0, 8));
        for (const text of [id, `${twin.orgId}\n${id}`]) expect(key).not.toBe(createHash('sha256').update(text).digest('base64url'));
      }
    }
  });

  it('an owner reads the full IDs and no key', async () => {
    const data = await send(twin, 'owner', 'GET', '');
    expect(new Set(idsAt(data, 'awsAccountId'))).toEqual(new Set([first, second]));
    expect(idsAt([data, await send(twin, 'owner', 'GET', `/${data.days[0].id}`)], 'accountKey')).toEqual([]);
  });

  it("a member's status change on one account's group changes only that account", async () => {
    const before = await rows();
    const data = await send(twin, 'member', 'GET', '');
    const key = data.coverage.find((c: any) => c.connected).accountKey;
    const group = data.groups.find((g: any) => g.accountKey === key);
    expect(group.dayIds).toHaveLength(1);
    const changed = await send(twin, 'member', 'POST', `/${group.dayIds[0]}/acknowledge`);
    expect(changed.day).toMatchObject({ awsAccountId: `…${tail}`, accountKey: key, status: 'acknowledged' });
    expect(await rows()).toEqual(before.map((row) => (row.aws_account_id === first ? { ...row, status: 'acknowledged' } : row)));
  });

  // A constant or unkeyed fallback would answer 200 with keys anyone could work out; leaving the key out would merge accounts again.
  describe.each([['missing', undefined], ['empty', '']])('JWT_SECRET %s', (_, value) => {
    const secret = process.env.JWT_SECRET;
    beforeEach(() => {
      if (value === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = value;
    });
    afterEach(() => {
      if (secret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = secret;
    });

    const findings = async () => (await pool.query(
      `SELECT id::text AS id FROM cost_anomaly_days WHERE organization_id = $1 AND status = 'open' ORDER BY aws_account_id`, [sameAccounts.orgId])).rows;
    const expectSafeError = async (role: Role, method: string, route: string) => {
      const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
      const res = await harness.sendAs(sameAccounts.orgId, sameAccounts[role], method, `/cost-anomalies${route}`, method === 'POST' ? {} : undefined);
      const text = await res.text();
      expect(res.status).toBe(500);
      expect(JSON.parse(text)).toEqual({ success: false, error: 'Something went wrong' });
      expect(JSON.stringify(logged.mock.calls)).not.toMatch(new RegExp(`${first}|${second}`));
    };

    it.each(NON_OWNERS)('%s gets a generic error, with no account key and no account ID', async (role) => {
      await expectSafeError(role, 'GET', '');
      await expectSafeError(role, 'GET', `/${(await findings())[0].id}`);
    });

    it("the answer to a member's status change is the same generic error", async () => {
      await expectSafeError('member', 'POST', `/${(await findings())[0].id}/acknowledge`);
    });

    it('an owner, who gets no key, still reads the list', async () => {
      expect(idsAt(await send(sameAccounts, 'owner', 'GET', ''), 'accountKey')).toEqual([]);
    });
  });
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
