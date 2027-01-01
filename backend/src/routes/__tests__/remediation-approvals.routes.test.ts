/**
 * /api/remediation-approvals over HTTP against live Postgres, with the service
 * on the devcontrol role. Only authService.verifyToken is stubbed (to choose
 * the caller); role and plan are the database's. AWS is faked.
 */
import express from 'express';
import http from 'http';
import { Pool } from 'pg';
import { pool as appPool } from '../../config/database';
import { errorHandler } from '../../middleware/error-handler';
import * as accounts from '../../repositories/aws-accounts.repository';
import { authService } from '../../services/auth.service';
import * as service from '../../services/remediation-approvals/service';
import { RemediationRefusal } from '../../services/remediation-approvals/service';
import { adminPool, dbConfig, devcontrolPool, FakeAws, fakeClients, Fixtures, instanceOf, prepare, setSelfProtection, Workspace } from '../../services/remediation-approvals/__tests__/fixtures';
import { createRemediationApprovalsRoutes, errorAnswer } from '../remediation-approvals.routes';

const admin = adminPool();
const source = devcontrolPool();
const fx = new Fixtures(admin);
let restoreEnv: () => void;
let enabled = true;
let executionEnabled = true;
let current: Workspace;
let aws: FakeAws = {};
let reads: string[] = [];
const clients = jest.fn(async () => fakeClients(current, aws, reads));
const connect = jest.fn(() => source.connect());
let server: http.Server;
let baseUrl = '';

/** The token always claims "owner": only the database's role may count. */
async function send(ws: Workspace, userId: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any; text: string }> {
  current = ws;
  jest.spyOn(authService, 'verifyToken').mockReturnValue({ userId, email: 'token-claim@example.com', organizationId: ws.id, role: 'owner', type: 'access' } as unknown as ReturnType<typeof authService.verifyToken>);
  const res = await fetch(`${baseUrl}${path}`, { method, headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text };
}
const count = async (ws: Workspace) => (await admin.query('SELECT count(*)::int AS n FROM remediation_approvals WHERE organization_id = $1', [ws.id])).rows[0].n;

beforeAll(async () => {
  restoreEnv = setSelfProtection();
  await prepare(admin);
  const app = express();
  app.use(express.json());
  app.use('/api/remediation-approvals', createRemediationApprovalsRoutes({ source: { connect } as never, enabled: () => enabled, executionEnabled: () => executionEnabled, clients, platformRoleArn: () => 'arn:aws:iam::111122223333:role/ExamplePlatform', assume: async () => { throw new Error('not reached'); } }));
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/remediation-approvals`;
});
beforeEach(() => {
  enabled = true;
  executionEnabled = true;
  aws = {};
  reads = [];
  clients.mockClear();
  connect.mockClear();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  restoreEnv();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await fx.cleanup();
  await source.end();
  await admin.end();
  await appPool.end();
});

const ID = '00000000-0000-4000-8000-000000000000';
const GATED: Array<[string, string, unknown?]> = [
  ['GET', '/'], ['GET', `/${ID}`], ['POST', '/', { findingId: ID }], ['POST', `/${ID}/revoke`], ['POST', `/${ID}/precheck`], ['POST', `/${ID}/apply`],
  ['GET', `/findings/${ID}/preview`], ['GET', '/access'], ['POST', '/access/setup'], ['POST', '/access/check'], ['DELETE', '/access'],
];

describe('what a failed request answers', () => {
  it("a refusal: its own status, code, text and details, and nothing else it carries", () => {
    const refusal = Object.assign(new RemediationRefusal(409, 'PAUSED', 'Fixed text.'), { cause: new Error('secret cause'), extra: 'secret extra' });
    expect(errorAnswer(refusal)).toEqual({ status: 409, body: { success: false, code: 'PAUSED', error: 'Fixed text.' } });
    expect(errorAnswer(new RemediationRefusal(409, 'PAUSED', 'Fixed text.', { characters: 4 })).body).toEqual({ success: false, code: 'PAUSED', error: 'Fixed text.', details: { characters: 4 } });
  });

  it.each<[string, unknown]>([
    ['an Error', new Error('secret text')],
    ['an AWS error', Object.assign(new Error('secret arn'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })],
    ['a database error', Object.assign(new Error('secret row'), { code: '23505', detail: 'secret detail' })],
    ["another class with a refusal's name and fields", Object.assign(new Error('secret text'), { name: 'RemediationRefusal', statusCode: 409, code: 'PAUSED', details: { secret: 1 } })],
    ['a string', 'secret text'],
    ['null', null],
    ['undefined', undefined],
  ])('%s: the generic 500 text only', (_name, error) => {
    expect(errorAnswer(error)).toEqual({ status: 500, body: { success: false, error: 'Something went wrong. Try again.' } });
  });
});

describe('gates', () => {
  it('no token: 401 on every route', async () => {
    for (const [method, path] of [...GATED, ['GET', '/pause'], ['POST', '/pause'], ['POST', '/resume']] as Array<[string, string]>) {
      expect({ path, status: (await fetch(`${baseUrl}${path}`, { method })).status }).toEqual({ path, status: 401 });
    }
  });

  it('flag off: every approval route answers 503 and touches no remediation table or AWS client', async () => {
    const ws = await fx.workspace();
    enabled = false;
    for (const [method, path, body] of GATED) {
      expect({ path, ...(await send(ws, ws.owner, method, path, body)) }).toMatchObject({ path, status: 503, body: { code: 'REMEDIATION_APPROVALS_NOT_ENABLED' } });
    }
    expect(connect).not.toHaveBeenCalled();
    expect(clients).not.toHaveBeenCalled();
  });

  it('below Enterprise: 402, flag on or off', async () => {
    const ws = await fx.workspace('pro');
    for (const flag of [true, false]) {
      enabled = flag;
      for (const [method, path, body] of GATED) expect({ path, status: (await send(ws, ws.owner, method, path, body)).status }).toEqual({ path, status: 402 });
    }
    expect(connect).not.toHaveBeenCalled();
  });

  it('pause and resume work below Enterprise with the flag off; resume is for owners', async () => {
    const ws = await fx.workspace('free');
    enabled = false;
    expect((await send(ws, ws.viewer, 'GET', '/pause')).body.data).toMatchObject({ paused: false });
    expect((await send(ws, ws.member, 'POST', '/pause')).status).toBe(403);
    expect((await send(ws, ws.admin, 'POST', '/pause')).body.data).toMatchObject({ paused: true, pausedBy: 'Rem admin', approvalsVoided: 0 });
    expect((await send(ws, ws.admin, 'POST', '/resume')).status).toBe(403);
    expect((await send(ws, ws.viewer, 'GET', '/pause')).body.data).toMatchObject({ paused: true });
    expect((await send(ws, ws.owner, 'POST', '/resume')).body.data).toMatchObject({ paused: false, resumedBy: 'Rem owner' });
  });
});

describe('approvals', () => {
  it('approves, lists, shows history, revokes; members read but never write; emails only to owners and admins (Q21)', async () => {
    const ws = await fx.workspace();
    for (const who of [ws.member, ws.viewer]) expect((await send(ws, who, 'POST', '/', { findingId: ws.findingId })).status).toBe(403);
    // Anything but the finding and the confirmation is ignored.
    const made = await send(ws, ws.admin, 'POST', '/', { findingId: ws.findingId, mode: 'approve_and_apply', risk: 'low', resourceId: 'i-0ffffffffffffffff', organizationId: ID });
    expect(made.status).toBe(201);
    const { approval } = made.body.data;
    expect(approval).toMatchObject({
      status: 'approved', mode: 'approve_only', resourceId: ws.instanceId, account: { nickname: 'Sandbox', lastFour: ws.accountId.slice(-4) },
      risk: { level: 'low', provisional: true }, evidence: { savings: { state: 'no_price' } }, approvedBy: { name: 'Rem admin', email: expect.stringContaining('@example.com') }, approvedByYou: true,
    });
    const seen = await send(ws, ws.member, 'GET', `/${approval.id}`);
    expect(seen.body.data).toMatchObject({ approval: { approvedBy: { name: 'Rem admin' }, approvedByYou: false }, history: [{ event: 'approval.created', actorName: 'Rem admin' }] });
    const listed = await send(ws, ws.viewer, 'GET', '/');
    expect(listed.body.data).toMatchObject({ truncated: false, approvals: [{ id: approval.id }] });
    for (const { text } of [seen, listed]) expect(text).not.toMatch(/@example\.com/);
    for (const { text } of [made, seen, listed]) {
      expect(text).not.toContain(ws.accountId);
      expect(text).not.toMatch(/arn:aws|\$|[:"]50(\.0+)?[",}]/);
    }
    expect((await send(ws, ws.member, 'POST', `/${approval.id}/revoke`)).status).toBe(403);
    expect((await send(ws, ws.owner, 'POST', `/${approval.id}/revoke`)).status).toBe(200);
    expect((await send(ws, ws.owner, 'GET', `/${approval.id}`)).body.data.approval).toMatchObject({ status: 'revoked', approvedByYou: false });
  });

  it('apply: each switch refuses and uses nothing up; then 202 for the approver only, once, with no AWS call in the request', async () => {
    const ws = await fx.workspace();
    const { id } = (await send(ws, ws.admin, 'POST', '/', { findingId: ws.findingId })).body.data.approval;
    clients.mockClear();
    const row = async () => (await admin.query(`SELECT a.status, (SELECT count(*)::int FROM remediation_executions e WHERE e.approval_id = a.id) AS runs FROM remediation_approvals a WHERE a.id = $1`, [id])).rows[0];
    executionEnabled = false;
    expect(await send(ws, ws.admin, 'POST', `/${id}/apply`)).toMatchObject({ status: 503, body: { code: 'EXECUTION_DISABLED' } });
    executionEnabled = true;
    await fx.allowlist(ws.id, false);
    expect(await send(ws, ws.admin, 'POST', `/${id}/apply`)).toMatchObject({ status: 409, body: { code: 'NOT_ALLOWLISTED', error: "Applying isn't turned on for this workspace. No change was made in AWS." } });
    await fx.allowlist(ws.id, true);
    for (const who of [ws.member, ws.viewer]) expect((await send(ws, who, 'POST', `/${id}/apply`)).status).toBe(403);
    expect(await send(ws, ws.owner, 'POST', `/${id}/apply`)).toMatchObject({ status: 403, body: { error: 'Only the person who approved this can apply it.' } });
    expect(await row()).toEqual({ status: 'approved', runs: 0 });
    // Nothing in the body counts: the target is the approval's.
    const applied = await send(ws, ws.admin, 'POST', `/${id}/apply`, { instanceId: 'i-0ffffffffffffffff', region: 'eu-west-1', mode: 'approve_and_apply' });
    expect(applied).toMatchObject({ status: 202, body: { data: { run: { status: 'in_progress', phase: 'prechecks', snapshot: null, confirmedStoppedAt: null } } } });
    expect(await row()).toEqual({ status: 'executing', runs: 1 });
    expect(await send(ws, ws.admin, 'POST', `/${id}/apply`)).toMatchObject({ status: 409, body: { code: 'APPROVAL_NOT_USABLE' } });
    const seen = await send(ws, ws.viewer, 'GET', `/${id}`);
    expect(seen.body.data.run).toEqual(applied.body.data.run);
    expect(applied.text + seen.text).not.toMatch(/lease|fencing|request_id|arn:aws|external/i);
    expect(applied.text + seen.text).not.toContain(ws.accountId);
    expect(clients).not.toHaveBeenCalled();
  });

  it('applyingEnabled: both switches, per workspace, the same for every role; when off, it is the only word about applying (B-3)', async () => {
    const [on, off] = [await fx.workspace(), await fx.workspace()];
    await fx.allowlist(off.id, false);
    for (const [ws, allowed] of [[on, true], [off, false]] as const) {
      const { id } = (await send(ws, ws.admin, 'POST', '/', { findingId: ws.findingId })).body.data.approval;
      for (const global of [true, false]) {
        executionEnabled = global;
        for (const who of [ws.owner, ws.admin, ws.member, ws.viewer]) {
          for (const path of ['/', `/${id}`]) {
            const seen = await send(ws, who, 'GET', path);
            expect([path, seen.status, seen.body.data.applyingEnabled]).toEqual([path, 200, allowed && global]);
            expect(seen.text.replace('"applyingEnabled":', '')).not.toMatch(/appl(y|ied)|allowlist|execution_|feature|ENABLE_|flag/i);
          }
        }
        if (!(allowed && global)) {
          expect((await send(ws, ws.admin, 'POST', `/${id}/precheck`)).body.data.passed).toBe(false);
          expect((await send(ws, ws.admin, 'POST', `/${id}/apply`)).body.success).toBe(false);
        }
      }
      executionEnabled = true;
    }
    // No row at all is off, as a workspace nobody has switched on.
    const never = await fx.workspace('enterprise', { ready: false });
    expect((await send(never, never.owner, 'GET', '/')).body.data).toEqual({ applyingEnabled: false, approvals: [], truncated: false });
  });

  it('the list has each run in short, the same for every role, in as many queries for three as for one (Step 3b)', async () => {
    const [ws, other] = [await fx.workspace(), await fx.workspace()];
    const queries = jest.fn();
    const approve = async (findingId: string) => (await send(ws, ws.admin, 'POST', '/', { findingId })).body.data.approval.id as string;
    const list = async (who: string) => {
      queries.mockClear();
      connect.mockImplementation(async () => {
        const client = await source.connect();
        return new Proxy(client, { get: (target, key) => {
          const value = Reflect.get(target, key);
          if (key === 'query') queries();
          return typeof value === 'function' ? value.bind(target) : value;
        } });
      });
      try { return await send(ws, who, 'GET', '/'); } finally { connect.mockImplementation(() => source.connect()); }
    };
    const id = await approve(ws.findingId);
    expect((await list(ws.owner)).body.data.approvals).toMatchObject([{ id, run: null }]);
    const forOne = queries.mock.calls.length;
    expect(forOne).toBeGreaterThan(0);
    await send(ws, ws.admin, 'POST', `/${id}/apply`);
    for (const last of ['a', 'b']) {
      const instanceId = `i-0123456789abcdef${last}`;
      aws = { instance: instanceOf(instanceId) };
      await approve(await fx.finding(ws.id, instanceId));
    }
    for (const who of [ws.owner, ws.admin, ws.member, ws.viewer]) {
      const seen = await list(who);
      expect(queries.mock.calls.length).toBe(forOne);
      expect(seen.body.data.approvals.map((a: { run: unknown }) => a.run)).toEqual([null, null, {
        state: 'running', status: 'in_progress', message: "Started. DevControl is checking the instance. It hasn't been stopped.", code: null, snapshotId: null, startedAt: expect.any(String), finishedAt: null, cancelledByPause: false,
      }]);
      expect(seen.text).not.toMatch(/lease|fencing|request_?id|arn:aws|external/i);
      expect(seen.text).not.toContain(ws.accountId);
    }
    expect((await send(other, other.owner, 'GET', '/')).body.data.approvals).toEqual([]);
  });

  it('approving never applies: the two stay separate (D-12)', async () => {
    const ws = await fx.workspace();
    const { id } = (await send(ws, ws.admin, 'POST', '/', { findingId: ws.findingId, apply: true, mode: 'approve_and_apply' })).body.data.approval;
    expect((await send(ws, ws.admin, 'GET', `/${id}`)).body.data).toMatchObject({ approval: { status: 'approved', mode: 'approve_only' }, run: null });
  });

  it('the remediation role: owners set up and remove, admins check, others only see its status', async () => {
    const ws = await fx.workspace('enterprise', { ready: false });
    for (const who of [ws.admin, ws.member, ws.viewer]) {
      expect((await send(ws, who, 'POST', '/access/setup')).status).toBe(403);
      expect((await send(ws, who, 'DELETE', '/access')).status).toBe(403);
    }
    for (const who of [ws.member, ws.viewer]) expect((await send(ws, who, 'POST', '/access/check')).status).toBe(403);
    expect(await send(ws, ws.admin, 'POST', '/access/check')).toMatchObject({ status: 409, body: { code: 'ROLE_NOT_SET_UP' } });
    const made = await send(ws, ws.owner, 'POST', '/access/setup');
    expect(made.body.data).toMatchObject({ status: 'not_set_up', templateStatus: 'pending_sandbox_checks', externalId: expect.stringMatching(/^[A-Za-z0-9_-]{32}$/) });
    expect((await send(ws, ws.admin, 'POST', '/access/check')).body.data).toMatchObject({ status: 'assume_denied', statusCode: 'role_not_found' });
    expect((await send(ws, ws.admin, 'GET', '/access')).body.data.externalId).toBe(made.body.data.externalId);
    for (const who of [ws.member, ws.viewer]) expect((await send(ws, who, 'GET', '/access')).text).not.toContain(made.body.data.externalId);
    expect((await send(ws, ws.owner, 'DELETE', '/access')).body).toEqual({ success: true, data: { approvalsVoided: 0 } });
    expect((await send(ws, ws.viewer, 'GET', '/access')).body.data.status).toBe('not_set_up');
  });

  it('paused: approving is refused with a fixed message', async () => {
    const ws = await fx.workspace();
    await send(ws, ws.admin, 'POST', '/pause');
    expect(await send(ws, ws.admin, 'POST', '/', { findingId: ws.findingId })).toMatchObject({ status: 409, body: { code: 'PAUSED' } });
    expect(await count(ws)).toBe(0);
  });

  it("another workspace's id, an unknown id and a malformed one all answer 404; a bad body 400", async () => {
    const [a, b] = [await fx.workspace(), await fx.workspace()];
    const { id } = (await send(a, a.admin, 'POST', '/', { findingId: a.findingId })).body.data.approval;
    for (const target of [id, ID, 'nope']) {
      for (const [method, path] of [['GET', ''], ['POST', '/revoke'], ['POST', '/precheck'], ['POST', '/apply']]) {
        expect({ target, path, status: (await send(b, b.owner, method, `/${target}${path}`)).status }).toEqual({ target, path, status: 404 });
      }
    }
    expect((await send(b, b.owner, 'POST', '/', { findingId: a.findingId })).status).toBe(404);
    for (const body of [{}, { findingId: 'x' }, { findingId: b.findingId, confirm: 5 }]) expect((await send(b, b.owner, 'POST', '/', body)).status).toBe(400);
  });

  it('a database failure shows nothing of itself; missing tables answer 503', async () => {
    const ws = await fx.workspace();
    connect.mockRejectedValueOnce(Object.assign(new Error('relation "remediation_approvals" does not exist'), { code: '42P01' }));
    const missing = await send(ws, ws.owner, 'GET', '/');
    expect(missing).toMatchObject({ status: 503, body: { code: 'REMEDIATION_NOT_AVAILABLE' } });
    connect.mockRejectedValueOnce(new Error('secret database text'));
    const failed = await send(ws, ws.owner, 'GET', '/');
    expect(failed.status).toBe(500);
    for (const { text } of [missing, failed]) expect(text).not.toMatch(/relation|secret/);
  });
});

describe('the preview of a finding, before any approval (B-4)', () => {
  const preview = (ws: Workspace, who = ws.admin, finding = ws.findingId) => send(ws, who, 'GET', `/findings/${finding}/preview`);
  const AWS_TEXT = /AWS text that must never be shown|arn:aws/;
  /** Every row of every table that names a workspace, for this one. */
  const rowsOf = async (ws: Workspace) => {
    const tables = (await admin.query(`SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c JOIN information_schema.tables USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND table_type = 'BASE TABLE' AND c.column_name IN ('organization_id', 'org_id') ORDER BY 1`)).rows;
    expect(tables.map((r) => r.t)).toEqual(expect.arrayContaining(['remediation_approvals', 'remediation_events', 'remediation_pause_states', 'audit_logs', 'aws_accounts']));
    const out: Record<string, string> = {};
    for (const { t, c } of tables) out[t] = (await admin.query(`SELECT count(*) || ':' || COALESCE(max(xmin::text::bigint), 0) AS n FROM public."${t}" WHERE ${c}::text = $1`, [ws.id])).rows[0].n;
    return out;
  };

  it('risk and reasons, public IP, instance store, root disk and tags, as an approval then records them', async () => {
    const ws = await fx.workspace();
    const seen = await preview(ws);
    expect(seen).toMatchObject({ status: 200 });
    expect(seen.body).toEqual({ success: true, data: { preview: {
      findingId: ws.findingId, resourceId: ws.instanceId, region: 'us-east-1', risk: { level: 'low', reasons: [], rulesVersion: 'provisional-2026-12-19', provisional: true },
      autoAssignedPublicIp: false, elasticIp: false, instanceStore: false, rootDisk: { sizeGb: expect.any(Number), type: expect.any(String) }, tags: { environment: 'dev', owner: 'platform' },
    } } });
    expect(seen.text).not.toContain(ws.accountId);
    const { preview: p } = seen.body.data;
    const { approval } = (await send(ws, ws.admin, 'POST', '/', { findingId: ws.findingId })).body.data;
    expect(approval.risk).toEqual(p.risk);
    expect(approval.evidence).toMatchObject({ instance: { root_volume: { size_gb: p.rootDisk.sizeGb, type: p.rootDisk.type }, auto_assigned_public_ip: false }, tags: p.tags });
  });

  it('a production instance: shown as high risk, with nothing to type; missing tags are null', async () => {
    const ws = await fx.workspace();
    aws = { instance: instanceOf(ws.instanceId, { Tags: [{ Key: 'env', Value: 'x' }, { Key: 'Environment', Value: 'Production' }], NetworkInterfaces: [{ Association: { PublicIp: '203.0.113.9', IpOwnerId: 'amazon' } }], PublicIpAddress: '203.0.113.9' }) };
    const { status, body } = await preview(ws, ws.owner);
    expect([status, body.data.preview.risk, body.data.preview.autoAssignedPublicIp, body.data.preview.tags]).toEqual([
      200, { level: 'high', reasons: ['production', 'no_owner', 'auto_assigned_public_ip'], rulesVersion: expect.any(String), provisional: true }, true, { environment: 'Production', owner: null },
    ]);
  });

  it('an Elastic IP is told apart from an auto-assigned address, and is no risk reason; an instance can have both', async () => {
    const ws = await fx.workspace();
    const address = (last: number, IpOwnerId: string) => ({ Association: { PublicIp: `203.0.113.${last}`, IpOwnerId } });
    const [auto, elastic] = [address(9, 'amazon'), address(10, '123456789012')];
    for (const [NetworkInterfaces, autoAssignedPublicIp, elasticIp] of [[[], false, false], [[auto], true, false], [[elastic], false, true], [[auto, elastic], true, true]] as const) {
      aws = { instance: instanceOf(ws.instanceId, { NetworkInterfaces: [...NetworkInterfaces] }) };
      const seen = await preview(ws);
      expect(seen.body.data.preview).toMatchObject({ autoAssignedPublicIp, elasticIp, risk: { reasons: autoAssignedPublicIp ? ['auto_assigned_public_ip'] : [] } });
      // Yes or no: neither the address nor its owner's account.
      expect(seen.text).not.toMatch(/203\.0\.113|123456789012/);
    }
    // Approving then records the same.
    const { approval } = (await send(ws, ws.admin, 'POST', '/', { findingId: ws.findingId })).body.data;
    expect(approval.evidence.instance).toMatchObject({ auto_assigned_public_ip: true, elastic_ip: true });
  });

  it("owners and admins only; another workspace's finding, an unknown and a malformed id: 404, and AWS is not read", async () => {
    const [a, b] = [await fx.workspace(), await fx.workspace()];
    for (const who of [a.member, a.viewer]) expect((await preview(a, who)).status).toBe(403);
    for (const finding of [a.findingId, ID, 'nope']) expect(await preview(b, b.owner, finding)).toMatchObject({ status: 404, body: { success: false, code: 'NOT_FOUND', error: 'Not found.' } });
    expect(clients).not.toHaveBeenCalled();
  });

  const twoAccounts = () => {
    const find = accounts.findEligibleAwsAccount;
    // aws_accounts allows one row per workspace today, so the real rule is given two.
    jest.spyOn(accounts, 'findEligibleAwsAccount').mockImplementation(async (db, id) => { const row = await find(db, id); return find({ query: async () => ({ rows: [row, row] }) }, id); });
  };
  it.each<[string, number, string, (ws: Workspace) => unknown]>([
    ['no account', 409, 'AWS_NOT_CONNECTED', (ws) => admin.query(`UPDATE aws_accounts SET status = 'inactive' WHERE org_id = $1`, [ws.id])],
    ['two accounts', 409, 'MORE_THAN_ONE_ACCOUNT', twoAccounts],
    ['an unusable account ID', 503, 'REMEDIATION_NOT_AVAILABLE', (ws) => admin.query('UPDATE aws_accounts SET account_id = $2 WHERE org_id = $1', [ws.id, `bad-${ws.instanceId.slice(-12)}`])],
    ['paused', 409, 'PAUSED', (ws) => service.pause({ ...service.defaultDeps, source }, ws.id, ws.owner)],
    ['a finding of another rule', 409, 'FINDING_NOT_ELIGIBLE', (ws) => admin.query(`UPDATE cost_recommendations SET metadata = metadata - 'rule' WHERE id = $1`, [ws.findingId])],
    ['another region', 409, 'REGION_NOT_SUPPORTED', (ws) => admin.query(`UPDATE cost_recommendations SET aws_region = 'eu-west-1' WHERE id = $1`, [ws.findingId])],
    ['the sign-in fails', 409, 'INSTANCE_UNREADABLE', () => { clients.mockImplementation(async () => { throw new Error('AWS text that must never be shown'); }); }],
    ['the instance cannot be read', 409, 'INSTANCE_UNREADABLE', () => { aws = { fail: { DescribeInstancesCommand: 'UnauthorizedOperation' } }; }],
    ['the instance is gone', 409, 'INSTANCE_NOT_FOUND', () => { aws = { instance: null }; }],
    ['instance store', 409, 'INSTANCE_STORE', () => { aws = { instanceStorage: true }; }],
    ['protected', 409, 'PROTECTED', (ws) => { aws = { instance: instanceOf(ws.instanceId, { Tags: [{ Key: 'devcontrol:protect', Value: '' }] }) }; }],
    ['approved already', 409, 'ALREADY_APPROVED', (ws) => send(ws, ws.owner, 'POST', '/', { findingId: ws.findingId })],
  ])('refused as approving is, word for word: %s', async (_label, status, code, change) => {
    const ws = await fx.workspace();
    current = ws;
    try {
      await change(ws);
      const seen = await preview(ws);
      expect(seen).toMatchObject({ status, body: { success: false, code } });
      const approving = await send(ws, ws.admin, 'POST', '/', { findingId: ws.findingId });
      expect([approving.status, approving.body]).toEqual([seen.status, seen.body]);
      expect(seen.text).not.toMatch(AWS_TEXT);
    } finally {
      clients.mockImplementation(async () => fakeClients(current, aws, reads));
    }
  });

  it('writes nothing: no row of the workspace is added or changed, only AWS reads are made, and it works where the database refuses every write', async () => {
    const ws = await fx.workspace();
    const before = await rowsOf(ws);
    expect((await preview(ws)).status).toBe(200);
    aws = { instance: null };
    expect((await preview(ws)).status).toBe(409);
    expect(await rowsOf(ws)).toEqual(before);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.filter((name) => !/^(Describe|Get|List)/.test(name))).toEqual([]);
    const readOnly = new Pool({ ...dbConfig(), max: 2, options: '-c role=devcontrol -c default_transaction_read_only=on' });
    try {
      const deps = { ...service.defaultDeps, source: readOnly, clients: async () => fakeClients(ws) };
      await expect(service.previewFinding(deps, ws.id, ws.admin, ws.findingId)).resolves.toMatchObject({ findingId: ws.findingId });
      await expect(service.approve(deps, ws.id, ws.admin, { findingId: ws.findingId })).rejects.toMatchObject({ code: '25006' });
    } finally {
      await readOnly.end();
    }
  });

  it('counts toward the same hourly limit as approving, per workspace', async () => {
    const ws = await fx.workspace();
    const left = async (method: string, path: string, body?: unknown) => {
      await send(ws, ws.admin, 'GET', '/pause');
      const res = await fetch(`${baseUrl}${path}`, { method, headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return Number(res.headers.get('ratelimit-remaining'));
    };
    const first = await left('GET', `/findings/${ws.findingId}/preview`);
    expect(first).toBe(59);
    expect(await left('POST', '/', { findingId: ws.findingId })).toBe(58);
    expect(await left('GET', `/findings/${ws.findingId}/preview`)).toBe(57);
  });
});
