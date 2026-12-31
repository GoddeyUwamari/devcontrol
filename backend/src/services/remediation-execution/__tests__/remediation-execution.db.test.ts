/**
 * Remediation execution against the real database, AS THE devcontrol ROLE, with
 * AWS faked: every row of the plan's failure matrix (pr2-plan.md section 4), who
 * and what may apply, and what each run's record says afterwards.
 */
import { STSClient } from '@aws-sdk/client-sts';
import { RemediationExecutionJob } from '../../../jobs/remediation-execution.job';
import * as accounts from '../../../repositories/aws-accounts.repository';
import * as approvals from '../../../repositories/remediation-approvals.repository';
import * as runs from '../../../repositories/remediation-execution.repository';
import { withOrgClient, withOrgTransaction } from '../../github-app/db';
import { PlatformAwsCredentialsUnavailableError, type RemediationRoleRequest } from '../../platform-sts';
import { installedRole, PLATFORM_ROLE_ARN } from '../../remediation-access/__tests__/fake-role';
import * as access from '../../remediation-access/service';
import { adminPool, devcontrolPool, FakeAws, fakeClients, Fixtures, instanceOf, prepare, setSelfProtection, Workspace } from '../../remediation-approvals/__tests__/fixtures';
import * as service from '../../remediation-approvals/service';
import { refusalSentence, type RefusalCode } from '../../remediation-approvals/prechecks';
import { runSummary, runView } from '../outcomes';
import { advance, type ExecutionDeps } from '../runner';

/** The time limit on a read, shortened so that a hanging one can be waited for. Its real value is pinned below. */
jest.mock('../../../config/remediation-execution', () => ({ ...jest.requireActual('../../../config/remediation-execution'), READ_TIMEOUT_MS: 1_500 }));

const admin = adminPool();
const app = devcontrolPool();
const fx = new Fixtures(admin);
let restoreEnv: () => void;
const SNAPSHOT = 'snap-0123456789abcdef0';
const awsError = (name: string, httpStatusCode?: number) => Object.assign(new Error('AWS text that must never be shown'), { name, $metadata: { httpStatusCode } });

/** One workspace with a fake AWS that changes as DevControl writes to it. */
class World {
  readonly aws: FakeAws;
  readonly writes: string[] = [];
  readonly assumed: RemediationRoleRequest[] = [];
  readonly alerts: service.RemediationAlert[] = [];
  readonly reads: string[] = [];
  onSnapshot: () => unknown = () => { this.aws.snapshots = [{ SnapshotId: SNAPSHOT, State: 'pending' }]; return { SnapshotId: SNAPSHOT, $metadata: { requestId: 'req-snap' } }; };
  onStop: () => unknown = () => { this.state('stopping'); return { StoppingInstances: [{ InstanceId: this.ws.instanceId, PreviousState: { Name: 'running' } }], $metadata: { requestId: 'req-stop' } }; };
  onAssume: (request: RemediationRoleRequest) => void = () => undefined;
  enabled = true;
  executionEnabled = true;
  keepGoing = true;
  approvalId = '';
  executionId = '';

  private constructor(readonly ws: Workspace) {
    this.aws = { role: installedRole(ws.accountId, ws.id.replace(/-/g, '')) };
  }

  static async create(): Promise<World> {
    return new World(await fx.workspace());
  }

  readonly deps: ExecutionDeps = {
    source: app, enabled: () => this.enabled, executionEnabled: () => this.executionEnabled, now: () => new Date(),
    clients: async () => fakeClients(this.ws, this.aws, this.reads), platformRoleArn: () => PLATFORM_ROLE_ARN,
    assume: async (request) => { this.assumed.push(request); this.onAssume(request); return { accessKeyId: 'x', secretAccessKey: 'y', sessionToken: 'z' }; },
    writeClient: () => ({
      send: (async (command: object) => {
        const name = command.constructor.name;
        this.writes.push(name);
        if (name === 'CreateSnapshotCommand') return this.onSnapshot();
        if (name === 'StopInstancesCommand') return this.onStop();
        throw new Error(`unexpected write ${name}`);
      }) as never,
    }),
    alert: (a) => { this.alerts.push(a); }, keepGoing: () => this.keepGoing,
  };

  instance(change: Record<string, unknown>) { this.aws.instance = { ...(this.aws.instance ?? instanceOf(this.ws.instanceId)), ...change }; }
  state(name: string) { this.instance({ State: { Name: name } }); }
  snapshot(State: string) { this.aws.snapshots = [{ SnapshotId: SNAPSHOT, State }]; }

  async approve(by = this.ws.admin) {
    this.approvalId = await service.approve(this.deps, this.ws.id, by, { findingId: this.ws.findingId });
    return this;
  }
  apply = (by = this.ws.admin) => service.claimApproval(this.deps, this.ws.id, by, this.approvalId);
  async applied() {
    await this.approve();
    this.executionId = (await this.apply()).executionId;
    return this;
  }
  /** One visit of a worker. */
  visit = () => advance(this.deps, this.ws.id, this.executionId);
  /** Up to the snapshot being made and waited for. */
  async waiting() { await this.applied(); await this.visit(); expect(this.writes).toEqual(['CreateSnapshotCommand']); return this; }
  /** Up to the stop having been answered. */
  async stopping() { await this.waiting(); this.snapshot('completed'); await this.visit(); return this; }

  async view() {
    const run = await withOrgClient(app, this.ws.id, (db) => runs.readRun(db, this.ws.id, this.executionId));
    return runView(run as runs.RunRow);
  }
  approval = async () => (await admin.query('SELECT status, closed_reason FROM remediation_approvals WHERE id = $1', [this.approvalId])).rows[0];
  events = async (): Promise<string[]> => (await admin.query(`SELECT event || COALESCE(':' || reason_code, '') AS e FROM remediation_events WHERE organization_id = $1 ORDER BY seq`, [this.ws.id])).rows.map((r) => r.e);
  age = (table: string, column: string, interval: string) => fx.withoutTriggers(`UPDATE ${table} SET ${column} = ${column} - $2::interval WHERE ${table === 'remediation_executions' ? 'id' : 'execution_id'} = $1`, [this.executionId, interval]);
  stops = () => this.writes.filter((w) => w === 'StopInstancesCommand').length;
}
const code = (p: Promise<unknown>) => p.then(() => 'allowed', (e) => e.code ?? String(e));
const KEPT = /snapshot of the root disk was made and is kept/;

beforeAll(async () => {
  restoreEnv = setSelfProtection();
  await prepare(admin);
});
let logged: jest.SpyInstance;
beforeEach(() => { logged = jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => {
  expect(JSON.stringify(logged.mock.calls)).not.toMatch(/AWS text that must never be shown|\b\d{12}\b|arn:aws/);
  jest.restoreAllMocks();
});
afterAll(async () => {
  restoreEnv();
  await fx.cleanup();
  await app.end();
  await admin.end();
});

describe('the whole path', () => {
  it('checks, snapshot, wait, checks again, one stop, confirmation: "Stopped by DevControl"', async () => {
    const w = await World.create();
    await w.applied();
    expect(w.writes).toEqual([]);
    expect(await w.view()).toMatchObject({ status: 'in_progress', phase: 'prechecks' });
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'in_progress', phase: 'waiting_for_snapshot', snapshot: { id: SNAPSHOT, state: 'pending' } });
    await w.visit();
    expect(w.writes).toEqual(['CreateSnapshotCommand']);
    w.snapshot('completed');
    await w.visit();
    expect(w.writes).toEqual(['CreateSnapshotCommand', 'StopInstancesCommand']);
    expect(await w.view()).toMatchObject({ status: 'stop_accepted', message: 'Stop request sent. Waiting for AWS to confirm.' });
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'stop_accepted' }); // `stopping` is not stopped
    w.state('stopped');
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'stopped_by_devcontrol', message: expect.stringMatching(/^Stopped by DevControl\./), confirmedStoppedAt: expect.any(Date) });
    expect(await w.approval()).toEqual({ status: 'executed', closed_reason: 'stopped_by_devcontrol' });
    await w.visit();
    expect(w.writes).toHaveLength(2);
    expect(w.alerts).toEqual([]);
    expect(await w.events()).toEqual(['approval.created', 'execution.started', 'precheck.passed', 'step.claimed:create_snapshot', 'step.succeeded:create_snapshot',
      'snapshot.state_changed:completed', 'precheck.passed', 'step.claimed:stop_instances', 'step.succeeded:stop_instances',
      'verification.verified:stopped_by_devcontrol', 'execution.closed:stopped_by_devcontrol']);
  });

  it('each write has its own session: the approval as SourceIdentity (Q4), narrowed to one volume, then one instance (D-10)', async () => {
    const w = await World.create();
    await w.stopping();
    const writing = w.assumed.filter((r) => r.sourceIdentity === w.approvalId);
    expect(writing).toHaveLength(2);
    for (const r of w.assumed) expect(r).toMatchObject({ platformRoleArn: PLATFORM_ROLE_ARN, roleArn: `arn:aws:iam::${w.ws.accountId}:role/DevControlRemediation`, externalId: w.ws.id.replace(/-/g, ''), accountId: w.ws.accountId });
    expect(writing[0].sessionPolicy).toContain('volume/vol-0123456789abcdef0');
    expect(writing[0].sessionPolicy).not.toContain('StopInstances');
    expect(JSON.parse(writing[1].sessionPolicy).Statement).toEqual([{ Effect: 'Allow', Action: 'ec2:StopInstances', Resource: expect.stringContaining(`:instance/${w.ws.instanceId}`) }]);
  });

  it('request IDs are stored on the claims', async () => {
    const w = await World.create();
    await w.stopping();
    expect((await admin.query('SELECT step, aws_request_id FROM remediation_step_claims WHERE execution_id = $1 ORDER BY step', [w.executionId])).rows)
      .toEqual([{ step: 'create_snapshot', aws_request_id: 'req-snap' }, { step: 'stop_instances', aws_request_id: 'req-stop' }]);
  });
});

describe('who and what may apply; a refusal uses nothing up', () => {
  async function refusedApply(w: World, by: string, want: string) {
    expect(await code(w.apply(by))).toBe(want);
    expect((await admin.query('SELECT status FROM remediation_approvals WHERE id = $1', [w.approvalId])).rows[0].status).toBe('approved');
    expect((await admin.query('SELECT count(*)::int AS n FROM remediation_executions WHERE approval_id = $1', [w.approvalId])).rows[0].n).toBe(0);
    expect(w.writes).toEqual([]);
  }

  it('only the approver, still an owner or admin (Q23)', async () => {
    const w = await (await World.create()).approve();
    for (const by of [w.ws.owner, w.ws.member, w.ws.viewer, (await fx.workspace()).owner]) await refusedApply(w, by, 'FORBIDDEN');
    await admin.query(`UPDATE organization_memberships SET role = 'member' WHERE user_id = $1`, [w.ws.admin]);
    await refusedApply(w, w.ws.admin, 'FORBIDDEN');
  });

  it.each<[string, string, (w: World) => unknown]>([
    ['approvals flag off', 'APPROVALS_DISABLED', (w) => { w.enabled = false; }],
    ['execution flag off (Q22)', 'EXECUTION_DISABLED', (w) => { w.executionEnabled = false; }],
    ['not Enterprise', 'PLAN_NOT_ELIGIBLE', (w) => admin.query(`UPDATE organizations SET subscription_tier = 'pro' WHERE id = $1`, [w.ws.id])],
    ['off the allowlist (D-6)', 'NOT_ALLOWLISTED', (w) => fx.allowlist(w.ws.id, false)],
    ['no allowlist row', 'NOT_ALLOWLISTED', (w) => admin.query('DELETE FROM organization_feature_flags WHERE organization_id = $1', [w.ws.id])],
    ['role not ready', 'ROLE_NOT_READY', (w) => admin.query(`UPDATE remediation_access_roles SET status = 'policy_differs' WHERE organization_id = $1`, [w.ws.id])],
    ['finding gone', 'FINDING_NOT_ELIGIBLE', (w) => admin.query('DELETE FROM cost_recommendations WHERE organization_id = $1', [w.ws.id])],
    ['connection replaced', 'CONNECTION_CHANGED', (w) => admin.query(`UPDATE aws_accounts SET status = 'inactive' WHERE org_id = $1`, [w.ws.id])],
  ])('%s: %s', async (_label, want, change) => {
    const w = await (await World.create()).approve();
    await change(w);
    await refusedApply(w, w.ws.admin, want);
  });

  it('applied twice at once: one run, one snapshot', async () => {
    const w = await (await World.create()).approve();
    const results = await Promise.allSettled([w.apply(), w.apply(), w.apply()]);
    const won = results.filter((r): r is PromiseFulfilledResult<{ executionId: string }> => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    w.executionId = won[0].value.executionId;
    await Promise.all([w.visit(), w.visit(), w.visit()]);
    expect(w.writes).toEqual(['CreateSnapshotCommand']);
    expect(await code(w.apply())).toBe('APPROVAL_NOT_USABLE');
  });
});

describe('a finding made again by a scan (D-3)', () => {
  const rescan = async (w: World, metadata: Record<string, unknown> = {}, instanceId = w.ws.instanceId, region = 'us-east-1') => {
    await admin.query('DELETE FROM cost_recommendations WHERE organization_id = $1', [w.ws.id]);
    return fx.finding(w.ws.id, instanceId, metadata, region);
  };

  it('the same instance, region and rule version: goes on, before Apply and during the run', async () => {
    const w = await (await World.create()).approve();
    await rescan(w);
    w.executionId = (await w.apply()).executionId;
    await w.visit();
    await rescan(w);
    w.snapshot('completed');
    await w.visit();
    expect(w.stops()).toBe(1);
  });

  it.each<[string, (w: World) => Promise<unknown>]>([
    ['another instance', (w) => rescan(w, {}, 'i-0ffffffffffffffff')],
    ['another region', (w) => rescan(w, {}, w.ws.instanceId, 'eu-west-1')],
    ['another rule version', (w) => rescan(w, { rule_version: 1 })],
    ['too old', (w) => rescan(w, { low_activity: { evaluated_at: '2026-01-01T00:00:00.000Z' } })],
    ['resolved', (w) => admin.query(`UPDATE cost_recommendations SET status = 'RESOLVED' WHERE organization_id = $1`, [w.ws.id])],
  ])('%s: refused at Apply, and before the stop with the snapshot kept', async (_label, change) => {
    const early = await (await World.create()).approve();
    await change(early);
    expect(await code(early.apply())).toBe('FINDING_NOT_ELIGIBLE');
    const w = await (await World.create()).waiting();
    await change(w);
    w.snapshot('completed');
    await w.visit();
    expect(w.stops()).toBe(0);
    expect(await w.view()).toMatchObject({ status: 'refused', code: 'finding_not_eligible', message: expect.stringMatching(/snapshot/i) });
  });
});

/** What the instance or the workspace can become; every one refuses a write. */
const REFUSALS: Array<[string, string, (w: World) => unknown]> = [
  ['protected', 'protected', (w) => w.instance({ Tags: [{ Key: ' DevControl:Protect ', Value: '' }, { Key: 'Environment', Value: 'dev' }, { Key: 'Owner', Value: 'platform' }] })],
  ['restarted (D-11)', 'instance_changed', (w) => w.instance({ LaunchTime: new Date('2026-12-29T00:00:00Z') })],
  ['resized (D-11)', 'instance_changed', (w) => w.instance({ InstanceType: 't3.large' })],
  ['new root disk (D-11)', 'instance_changed', (w) => w.instance({ BlockDeviceMappings: [{ DeviceName: '/dev/xvda', Ebs: { VolumeId: 'vol-0aaaaaaaaaaaaaaaa' } }] })],
  ['higher risk (D-11)', 'risk_changed', (w) => w.instance({ Tags: [{ Key: 'Environment', Value: 'production' }, { Key: 'Owner', Value: 'platform' }] })],
  ['busier (D-11)', 'became_active', async (w) => {
    // Whole hours since the finding's window ended are read; one hour of high CPU is activity.
    await admin.query(`UPDATE cost_recommendations SET metadata = jsonb_set(metadata, '{low_activity,window_end}', to_jsonb(to_char(now() at time zone 'utc' - interval '5 hours', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) WHERE organization_id = $1`, [w.ws.id]);
    w.aws.metrics = { cpu: { values: [95] } };
  }],
  ['managed by EKS (D-11)', 'managed_instance', (w) => w.instance({ Tags: [{ Key: 'eks:cluster-name', Value: 'x' }, { Key: 'Environment', Value: 'dev' }, { Key: 'Owner', Value: 'platform' }] })],
  ['in a scaling group (D-11)', 'managed_instance', (w) => { w.aws.asgMembers = [w.ws.instanceId]; }],
  ['Spot (D-11)', 'not_stoppable', (w) => w.instance({ InstanceLifecycle: 'spot' })],
  ['behind a load balancer', 'behind_load_balancer', (w) => { w.aws.targets = [w.ws.instanceId]; }],
  ['unreadable', 'instance_unreadable', (w) => { w.aws.fail = { DescribeInstancesCommand: 'UnauthorizedOperation' }; }],
  ['read throttled', 'instance_unreadable', (w) => { w.aws.fail = { DescribeInstancesCommand: 'RequestLimitExceeded' }; }],
  ['already stopped', 'already_stopped', (w) => w.state('stopped')],
  ['role policy changed', 'role_not_ready', (w) => { w.aws.role = installedRole(w.ws.accountId, w.ws.id.replace(/-/g, ''), { policy: (d) => d.Statement.pop() }); }],
  ['role deleted', 'role_not_ready', (w) => { w.aws.role = undefined; }],
  ['role refuses DevControl', 'role_not_ready', (w) => { w.onAssume = () => { throw awsError('AccessDenied', 403); }; }],
  ['role removed in DevControl', 'role_not_ready', (w) => access.removeAccess(w.deps, w.ws.id, w.ws.owner)],
  ["DevControl's own identity fails", 'platform_unavailable', (w) => { w.onAssume = () => { throw new PlatformAwsCredentialsUnavailableError(new Error('x')); }; }],
  ['approver demoted', 'approver_not_allowed', (w) => admin.query(`UPDATE organization_memberships SET role = 'viewer' WHERE user_id = $1`, [w.ws.admin])],
  ['not Enterprise any more (Q17)', 'plan_not_eligible', (w) => admin.query(`UPDATE organizations SET subscription_tier = 'free' WHERE id = $1`, [w.ws.id])],
  ['execution flag off', 'execution_disabled', (w) => { w.executionEnabled = false; }],
  ['approvals flag off', 'approvals_disabled', (w) => { w.enabled = false; }],
  ['off the allowlist', 'not_allowlisted', (w) => fx.allowlist(w.ws.id, false)],
];

describe('a refusal found by the first checks: nothing is written', () => {
  it.each(REFUSALS)('%s', async (_label, want, change) => {
    const w = await (await World.create()).applied();
    await change(w);
    await w.visit();
    await w.visit();
    expect(w.writes).toEqual([]);
    const view = await w.view();
    expect(view).toMatchObject({ status: want === 'already_stopped' ? 'already_stopped' : 'refused', snapshot: null, message: expect.stringMatching(/No change was made in AWS\.$/) });
    expect((await admin.query('SELECT precheck FROM remediation_executions WHERE id = $1', [w.executionId])).rows[0].precheck.refusals).toContain(want);
    expect((await w.approval()).status).toBe('failed');
    // Used up by the attempt (Q10): it cannot be applied again, whatever is put right.
    await admin.query(`UPDATE organization_memberships SET role = 'admin' WHERE user_id = $1`, [w.ws.admin]);
    await admin.query(`UPDATE organizations SET subscription_tier = 'enterprise' WHERE id = $1`, [w.ws.id]);
    await fx.allowlist(w.ws.id, true);
    w.enabled = w.executionEnabled = true;
    expect(await code(w.apply())).toBe('APPROVAL_NOT_USABLE');
  });
});

describe('the same found by the second checks: the instance is not stopped, the snapshot is kept', () => {
  it.each(REFUSALS)('%s', async (_label, want, change) => {
    const w = await (await World.create()).waiting();
    await change(w);
    w.snapshot('completed');
    await w.visit();
    await w.visit();
    expect(w.writes).toEqual(['CreateSnapshotCommand']);
    const view = await w.view();
    expect(view).toMatchObject({ snapshot: { id: SNAPSHOT, state: 'completed' } });
    expect(view.message).toMatch(/snapshot/i);
    expect(view.message).not.toMatch(/Stopped by DevControl|No change was made/);
    expect((await admin.query('SELECT repeat_precheck FROM remediation_executions WHERE id = $1', [w.executionId])).rows[0].repeat_precheck.refusals).toContain(want);
  });
});

describe('evidence at most 60 seconds old (D-13), by the database itself', () => {
  const slow = (w: World, column: string, step: string) => {
    // Time passes between the checks and the claim: the session for the write takes over a minute.
    w.onAssume = (r) => { if (r.sourceIdentity === w.approvalId) slowly = fx.withoutTriggers(`UPDATE remediation_executions SET ${column} = jsonb_set(${column}, '{evidence_from}', to_jsonb((clock_timestamp() - interval '61 seconds')::text)) WHERE id = $1`, [w.executionId]); };
    return step;
  };
  let slowly: Promise<unknown> = Promise.resolve();
  const assumeSlowly = (w: World) => { const { assume } = w.deps; w.deps.assume = async (r, o) => { const s = await assume(r, o); await slowly; return s; }; };

  it('too old before the snapshot: nothing sent', async () => {
    const w = await (await World.create()).applied();
    slow(w, 'precheck', 'create_snapshot');
    assumeSlowly(w);
    await w.visit();
    expect(w.writes).toEqual([]);
    expect(await w.view()).toMatchObject({ status: 'refused', code: 'evidence_too_old' });
  });

  it('too old before the stop: not stopped', async () => {
    const w = await (await World.create()).waiting();
    slow(w, 'repeat_precheck', 'stop_instances');
    assumeSlowly(w);
    w.snapshot('completed');
    await w.visit();
    expect(w.stops()).toBe(0);
    expect(await w.view()).toMatchObject({ status: 'refused', code: 'evidence_too_old' });
  });

  it('switches flipped between the checks and the claim are seen by the claim', async () => {
    for (const flip of [(w: World) => { w.executionEnabled = false; }, (w: World) => { slowly = fx.allowlist(w.ws.id, false); }, (w: World) => { slowly = admin.query(`UPDATE organizations SET subscription_tier = 'pro' WHERE id = $1`, [w.ws.id]); }]) {
      const w = await (await World.create()).waiting();
      w.onAssume = (r) => { if (r.sourceIdentity === w.approvalId) flip(w); };
      assumeSlowly(w);
      w.snapshot('completed');
      await w.visit();
      expect(w.stops()).toBe(0);
      expect(await w.view()).toMatchObject({ status: 'refused' });
    }
  });

  it('as devcontrol by direct SQL: no stop claim without a completed snapshot, passed checks and fresh evidence', async () => {
    const w = await (await World.create()).waiting();
    const claimStop = `INSERT INTO remediation_step_claims (organization_id, execution_id, step) VALUES ($1, $2, 'stop_instances')`;
    const attempt = async (...before: string[]) => withOrgClient(app, w.ws.id, async (c) => {
      await c.query('BEGIN');
      try {
        for (const sql of before) await c.query(sql, [w.executionId]);
        return await code(c.query(claimStop, [w.ws.id, w.executionId]));
      } finally { await c.query('ROLLBACK'); }
    });
    const completed = `UPDATE remediation_snapshots SET state = 'completed' WHERE execution_id = $1`;
    const checks = (passed: boolean, from: string) => `UPDATE remediation_executions SET repeat_precheck = jsonb_build_object('passed', ${passed}, 'evidence_from', ${from}) WHERE id = $1`;
    const at = (interval: string) => `(clock_timestamp() - interval '${interval}')::text`;
    expect(await attempt(checks(true, at('1 second')))).toBe('RM005');
    expect(await attempt(completed)).toBe('RM005');
    expect(await attempt(completed, checks(false, at('1 second')))).toBe('RM005');
    expect(await attempt(completed, checks(true, 'NULL::text'))).toBe('RM006');
    expect(await attempt(completed, checks(true, at('61 seconds')))).toBe('RM006');
    expect(await attempt(completed, checks(true, at('-61 seconds')))).toBe('RM006');
    expect(await attempt(completed, checks(true, at('1 second')))).toBe('allowed');
  });
});

describe('the snapshot', () => {
  it.each([['KMSKeyNotAccessibleFault', 400, 'kms_refused'], ['SnapshotLimitExceeded', 400, 'limit_reached'], ['RequestLimitExceeded', 503, 'throttled'], ['UnauthorizedOperation', 403, 'access_denied']])('%s: not stopped, nothing sent again', async (name, status, want) => {
    const w = await (await World.create()).applied();
    w.onSnapshot = () => { throw awsError(name, status); };
    await w.visit();
    await w.visit();
    expect(w.writes).toEqual(['CreateSnapshotCommand']);
    expect(await w.view()).toMatchObject({ status: 'failed', code: `snapshot_refused_${want}`, snapshot: null, message: expect.stringMatching(/No change was made in AWS\.$/) });
    expect(await w.events()).toContain(`step.failed:${want}`);
  });

  it('answer lost, then found by its tag: adopted, and the run goes on', async () => {
    const w = await (await World.create()).applied();
    const make = w.onSnapshot;
    w.onSnapshot = () => { make(); throw awsError('TimeoutError'); };
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'in_progress', snapshot: null });
    w.snapshot('completed');
    await w.visit();
    expect(w.writes).toEqual(['CreateSnapshotCommand', 'StopInstancesCommand']);
    expect(await w.events()).toEqual(expect.arrayContaining(['step.outcome_unknown:create_snapshot', 'step.succeeded:found_by_tag']));
  });

  it('answer lost, none found for 10 minutes: closed as unknown, not stopped, alert', async () => {
    const w = await (await World.create()).applied();
    w.onSnapshot = () => { throw awsError('InternalError', 500); };
    await w.visit();
    await w.visit();
    expect((await w.view()).status).toBe('in_progress');
    await w.age('remediation_step_claims', 'claimed_at', '11 minutes');
    await w.visit();
    expect(w.writes).toEqual(['CreateSnapshotCommand']);
    expect(await w.view()).toMatchObject({ status: 'unknown', code: 'snapshot_not_confirmed', message: expect.stringMatching(/couldn't confirm whether a snapshot was made/) });
    expect(w.alerts).toHaveLength(1);
  });

  it('answer lost, two found: not guessed, not stopped', async () => {
    const w = await (await World.create()).applied();
    w.onSnapshot = () => { w.aws.snapshots = [{ SnapshotId: SNAPSHOT, State: 'completed' }, { SnapshotId: 'snap-0ffffffffffffffff', State: 'completed' }]; throw awsError('TimeoutError'); };
    await w.visit();
    await w.visit();
    expect(w.stops()).toBe(0);
    expect(await w.view()).toMatchObject({ code: 'snapshot_not_confirmed' });
  });

  it('not completed after 6 hours: not stopped, even if it completes at that moment (D-4)', async () => {
    const w = await (await World.create()).waiting();
    await w.age('remediation_step_claims', 'claimed_at', '5 hours 59 minutes');
    await w.visit();
    expect((await w.view()).status).toBe('in_progress');
    await w.age('remediation_step_claims', 'claimed_at', '2 minutes');
    w.snapshot('completed');
    await w.visit();
    expect(w.stops()).toBe(0);
    expect(await w.view()).toMatchObject({ status: 'failed', code: 'snapshot_timeout', message: expect.stringMatching(/may still complete and be billed/) });
  });

  it('ends in error, or disappears: not stopped', async () => {
    const w = await (await World.create()).waiting();
    w.snapshot('error');
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'failed', code: 'snapshot_error' });
    const gone = await (await World.create()).waiting();
    gone.aws.fail = { DescribeSnapshotsCommand: 'InvalidSnapshot.NotFound' };
    await gone.visit();
    expect((await gone.view()).status).toBe('in_progress'); // just made: AWS may not list it yet
    await gone.age('remediation_step_claims', 'claimed_at', '11 minutes');
    await gone.visit();
    expect(await gone.view()).toMatchObject({ status: 'failed', code: 'snapshot_gone' });
    expect([w.stops(), gone.stops()]).toEqual([0, 0]);
  });

  it('a throttled read while waiting is read again', async () => {
    const w = await (await World.create()).waiting();
    w.snapshot('completed');
    w.aws.fail = { DescribeSnapshotsCommand: 'RequestLimitExceeded' };
    await w.visit();
    expect((await w.view()).status).toBe('in_progress');
    w.aws.fail = undefined;
    await w.visit();
    expect(w.stops()).toBe(1);
  });

  it('the approval expiring during the wait does not matter: it was used in time', async () => {
    const w = await (await World.create()).waiting();
    await fx.ageApproval(w.approvalId, '25 hours');
    w.snapshot('completed');
    await w.visit();
    expect(w.stops()).toBe(1);
  });
});

describe('the stop', () => {
  it.each([['RequestLimitExceeded', 503, 'throttled'], ['OperationNotPermitted', 400, 'stop_protected'], ['UnauthorizedOperation', 403, 'access_denied'], ['IncorrectInstanceState', 400, 'wrong_state']])('%s: AWS refused; not stopped, never sent again, snapshot kept', async (name, status, want) => {
    const w = await (await World.create()).waiting();
    w.onStop = () => { throw awsError(name, status); };
    w.snapshot('completed');
    await w.visit();
    await w.visit();
    expect(w.stops()).toBe(1);
    expect(await w.view()).toMatchObject({ status: 'failed', code: `stop_refused_${want}`, message: expect.stringMatching(KEPT) });
    expect(w.alerts).toEqual([expect.objectContaining({ outcome: `stop_refused_${want}` })]);
  });

  it.each<[string, () => never]>([['a timeout', () => { throw awsError('TimeoutError'); }], ['a 5xx', () => { throw awsError('InternalError', 500); }], ['a dropped connection', () => { throw new Error('AWS text that must never be shown'); }]])('%s: sent once, never again; later "stopped" is not credited to DevControl (D-7)', async (_label, lost) => {
    const w = await (await World.create()).waiting();
    w.onStop = lost;
    w.snapshot('completed');
    await w.visit();
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'in_progress', message: expect.stringMatching(/didn't receive AWS's answer.*won't send the request again/) });
    w.state('stopped');
    await w.visit();
    expect(w.stops()).toBe(1);
    expect(await w.view()).toMatchObject({
      status: 'unknown', code: 'reply_lost_stopped',
      message: "AWS reports this instance as stopped. DevControl sent a stop request but didn't receive AWS's answer, so it can't confirm that its request stopped it.",
    });
    expect(w.alerts.map((a) => a.outcome)).toEqual(['stop_outcome_unknown', 'reply_lost_stopped']);
  });

  it('answer lost and still running after 30 minutes: unknown, not sent again', async () => {
    const w = await (await World.create()).waiting();
    w.onStop = () => { throw awsError('TimeoutError'); };
    w.snapshot('completed');
    await w.visit();
    await w.age('remediation_step_claims', 'claimed_at', '29 minutes');
    await w.visit();
    await w.age('remediation_step_claims', 'claimed_at', '2 minutes');
    await w.visit();
    expect(w.stops()).toBe(1);
    expect(await w.view()).toMatchObject({ status: 'unknown', code: 'reply_lost_not_confirmed' });
  });

  it.each(['stopped', 'stopping'])('AWS says it was already %s: not credited to DevControl', async (previous) => {
    const w = await (await World.create()).waiting();
    w.onStop = () => ({ StoppingInstances: [{ InstanceId: w.ws.instanceId, PreviousState: { Name: previous } }] });
    w.snapshot('completed');
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'already_stopped', message: expect.stringMatching(/DevControl didn't stop it/) });
  });

  it('not `stopped` within 30 minutes: not confirmed, alert, and final (D-5)', async () => {
    const w = await (await World.create()).stopping();
    await w.age('remediation_step_claims', 'claimed_at', '29 minutes');
    await w.visit();
    expect((await w.view()).status).toBe('stop_accepted');
    await w.age('remediation_step_claims', 'claimed_at', '2 minutes');
    w.state('stopped');
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'not_confirmed', message: expect.stringMatching(/^Not confirmed\./) });
    expect(w.alerts).toHaveLength(1);
    expect(await w.events()).toContain('verification.not_confirmed:not_confirmed');
  });

  /** The worker is down past the 30 minutes: never asked at all, or asked once early on. */
  const down = async (w: World, asked: boolean) => {
    if (asked) { await w.visit(); await w.age('remediation_verifications', 'last_polled_at', '31 minutes'); }
    await w.age('remediation_step_claims', 'claimed_at', '31 minutes');
  };
  const NOBODY_ASKED = /didn't report/;
  it.each<[string, (w: World) => unknown, string, string, string]>([
    ['stopped', (w) => w.state('stopped'), 'stopped_by_devcontrol', 'reply_lost_stopped', ''],
    ['terminated', (w) => w.state('terminated'), 'instance_gone', 'instance_gone', ''],
    ['still running', (w) => w.state('running'), 'could_not_confirm', 'reply_lost_could_not_confirm', "couldn't confirm"],
    ['stopped, but started again in between', (w) => w.instance({ State: { Name: 'stopped' }, LaunchTime: new Date('2026-12-30T00:00:00Z') }), 'could_not_confirm', 'reply_lost_could_not_confirm', "couldn't confirm"],
    ['unreadable', (w) => { w.aws.fail = { DescribeInstancesCommand: 'RequestLimitExceeded' }; }, 'could_not_confirm', 'reply_lost_could_not_confirm', "couldn't confirm"],
  ])('the worker was down for over 30 minutes, and AWS now says %s: AWS is asked first, and never said to have reported nothing (review L-5)', async (_label, becomes, whenAccepted, whenLost, says) => {
    for (const lost of [false, true]) {
      for (const asked of [false, true]) {
        const w = await (await World.create()).waiting();
        if (lost) w.onStop = () => { throw awsError('TimeoutError'); };
        w.snapshot('completed');
        await w.visit();
        await down(w, asked);
        await becomes(w);
        const reads = w.reads.length;
        await w.visit();
        expect(w.reads.length).toBeGreaterThan(reads);
        const view = await w.view();
        expect(view.code).toBe(lost ? whenLost : whenAccepted);
        expect(view.message).toContain(says);
        expect(view.message).not.toMatch(NOBODY_ASKED);
        expect(w.stops()).toBe(1);
      }
    }
  });

  it.each(['terminated', 'shutting-down', null])('the instance is %s afterwards: failed, alert', async (state) => {
    const w = await (await World.create()).stopping();
    if (state) w.state(state); else w.aws.instance = null;
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'failed', code: 'instance_gone', message: expect.stringMatching(/DevControl never terminates instances/) });
    expect(w.alerts).toHaveLength(1);
  });

  it('confirmation uses the read role only, and goes on with the role removed and every switch off', async () => {
    const w = await (await World.create()).stopping();
    const sessions = w.assumed.length;
    await access.removeAccess(w.deps, w.ws.id, w.ws.owner);
    w.enabled = false;
    w.executionEnabled = false;
    await fx.allowlist(w.ws.id, false);
    w.aws.fail = { DescribeInstancesCommand: 'RequestLimitExceeded' };
    await w.visit();
    w.aws.fail = undefined;
    w.state('stopped');
    await w.visit();
    expect(w.assumed).toHaveLength(sessions);
    expect((await w.view()).status).toBe('stopped_by_devcontrol');
  });
});

describe('pause, disconnect and closure during a run', () => {
  it('paused before the snapshot: cancelled, no change in AWS', async () => {
    const w = await (await World.create()).applied();
    await service.pause(w.deps, w.ws.id, w.ws.owner);
    await w.visit();
    expect(w.writes).toEqual([]);
    expect(await w.view()).toMatchObject({ status: 'cancelled', message: expect.stringMatching(/No change was made in AWS\.$/) });
  });

  it('paused while waiting: no stop', async () => {
    const w = await (await World.create()).waiting();
    await service.pause(w.deps, w.ws.id, w.ws.owner);
    w.snapshot('completed');
    await w.visit();
    expect(w.stops()).toBe(0);
    expect(await w.view()).toMatchObject({ status: 'cancelled', message: expect.stringMatching(KEPT) });
  });

  it('paused DURING the snapshot call: the snapshot is still recorded, also when the answer was lost', async () => {
    for (const lost of [false, true]) {
      const w = await (await World.create()).applied();
      const make = w.onSnapshot;
      const answers = async () => { const answer = make(); await service.pause(w.deps, w.ws.id, w.ws.owner); if (lost) throw awsError('TimeoutError'); return answer; };
      w.onSnapshot = answers;
      await w.visit();
      await w.visit();
      expect(await w.view()).toMatchObject({ status: 'cancelled', snapshot: { id: SNAPSHOT }, message: expect.stringMatching(KEPT) });
      expect(w.stops()).toBe(0);
    }
  });

  it('paused after the stop was sent: it cannot be recalled, and is confirmed', async () => {
    const w = await (await World.create()).stopping();
    await service.pause(w.deps, w.ws.id, w.ws.owner);
    w.state('stopped');
    await w.visit();
    expect((await w.view()).status).toBe('stopped_by_devcontrol');
  });

  const CLOSURES: Array<[string, (w: World) => Promise<unknown>]> = [
    ['connection retired', (w) => admin.query(`UPDATE aws_accounts SET status = 'inactive' WHERE org_id = $1`, [w.ws.id])],
    ['workspace closed', (w) => admin.query(`UPDATE organizations SET is_active = false, deleted_at = now() WHERE id = $1`, [w.ws.id])],
  ];
  it.each(CLOSURES)('%s while waiting: no further AWS call, stopped_by_disconnect (D-9)', async (_label, close) => {
    const w = await (await World.create()).waiting();
    await close(w);
    w.snapshot('completed');
    const reads = w.reads.length;
    await w.visit();
    expect([w.stops(), w.reads.length]).toEqual([0, reads]);
    expect(await w.view()).toMatchObject({ status: 'stopped_by_disconnect', message: expect.stringMatching(/closed before the instance was stopped/) });
  });

  it.each(CLOSURES)('%s after the stop was sent: ended, the result left unknown', async (_label, close) => {
    const w = await (await World.create()).stopping();
    await close(w);
    w.state('stopped');
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'stopped_by_disconnect', message: expect.stringMatching(/can't confirm the result/) });
    expect(w.alerts).toEqual([]);
  });

  it.each(CLOSURES)('%s while the first or the second checks are being made: ended for that reason, no write, never a word about the plan (review L-2)', async (_label, close) => {
    for (const second of [false, true]) {
      // The closure lands on the checks' first use of the connection (the role), or on their second (the instance).
      for (const use of [1, 2]) {
        const w = second ? await (await World.create()).waiting() : await (await World.create()).applied();
        const before = w.writes.length;
        // The visit that finds the snapshot completed uses the connection once more, before the checks.
        const at = use + (second ? 1 : 0);
        w.snapshot('completed');
        const { clients } = w.deps;
        let used = 0;
        w.deps.clients = async (id) => { used += 1; if (used === at) await close(w); return clients(id); };
        await w.visit();
        await w.visit();
        expect(used).toBeGreaterThanOrEqual(at);
        expect(w.writes).toHaveLength(before);
        const view = await w.view();
        expect(view).toMatchObject({ status: 'stopped_by_disconnect', code: 'disconnected_before_stop', message: expect.stringMatching(/^The AWS connection or the workspace was closed before the instance was stopped\./) });
        expect(view.message).toMatch(second ? KEPT : /No change was made in AWS\.$/);
        expect((await w.events()).join()).not.toMatch(/plan_not_eligible/);
      }
    }
  });

  it.each(CLOSURES)('%s between the second checks and the stop: the claim refuses', async (_label, close) => {
    const w = await (await World.create()).waiting();
    const { assume } = w.deps;
    w.deps.assume = async (r, o) => { const s = await assume(r, o); if (r.sourceIdentity === w.approvalId) await close(w); return s; };
    w.snapshot('completed');
    await w.visit();
    expect(w.stops()).toBe(0);
    expect((await w.view()).status).toBe('stopped_by_disconnect');
  });
});

describe('a run works in the account its approval was given for, whatever other accounts the workspace has (PR2-X)', () => {
  /**
   * Connects a second account. aws_accounts allows one row per workspace today, so,
   * as PR-1's MORE_THAN_ONE_ACCOUNT test does, the real selection rule is given two
   * rows. The approval's own connection is always read from its real row. Clients
   * behave as the factory's: asked for without naming a connection, they are refused
   * while there are two. `used`: the connections named.
   */
  const secondAccount = (w: World) => {
    const second: { connected: boolean; used: Set<string | undefined>; onAsked?: () => void } = { connected: true, used: new Set() };
    const find = accounts.findEligibleAwsAccount;
    jest.spyOn(accounts, 'findEligibleAwsAccount').mockImplementation(async (db, organizationId) => {
      const own = await find(db, organizationId);
      const other = { ...own, id: '00000000-0000-4000-8000-0000000000b2', account_id: '444455556666' };
      const rows = [...(own ? [own] : []), ...(second.connected ? [other] : [])];
      second.onAsked?.();
      return find({ query: async () => ({ rows }) }, organizationId);
    });
    const { clients } = w.deps;
    w.deps.clients = async (organizationId, signal, connectionId) => {
      second.used.add(connectionId);
      if (connectionId === undefined) await accounts.findEligibleAwsAccount(admin, organizationId);
      else if (connectionId !== w.ws.accountRowId) throw new Error('not the connection of the approval');
      return clients(organizationId, signal, connectionId);
    };
    return second;
  };
  const finish = async (w: World) => { w.snapshot('completed'); await w.visit(); w.state('stopped'); await w.visit(); };
  const completed = async (w: World) => {
    expect(await w.view()).toMatchObject({ status: 'stopped_by_devcontrol' });
    expect(w.writes).toEqual(['CreateSnapshotCommand', 'StopInstancesCommand']);
    expect(w.alerts).toEqual([]);
    // Every session was in the approval's own account.
    expect(new Set(w.assumed.map((r) => r.accountId))).toEqual(new Set([w.ws.accountId]));
  };

  it('(a) two connected accounts: the run goes on and completes for its own account', async () => {
    const w = await (await World.create()).applied();
    const second = secondAccount(w);
    await expect(accounts.findEligibleAwsAccount(admin, w.ws.id)).rejects.toBeInstanceOf(accounts.AwsAccountAmbiguousError);
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'in_progress', phase: 'waiting_for_snapshot' });
    await finish(w);
    await completed(w);
    expect(second.used).toEqual(new Set([w.ws.accountRowId]));
  });

  it("(a) two connected accounts, AWS's answers lost: the snapshot is still found by its tags, and the stop still watched", async () => {
    const w = await (await World.create()).applied();
    secondAccount(w);
    w.onSnapshot = () => { w.snapshot('pending'); throw awsError('TimeoutError'); };
    w.onStop = () => { throw awsError('TimeoutError'); };
    await w.visit();
    await w.visit();
    expect(await w.events()).toContain('step.succeeded:found_by_tag');
    await finish(w);
    expect(await w.view()).toMatchObject({ code: 'reply_lost_stopped' });
    expect(w.writes).toEqual(['CreateSnapshotCommand', 'StopInstancesCommand']);
  });

  it.each([['inactive', 'before'], ['disconnected', 'before'], ['inactive', 'after'], ['disconnected', 'after']])("(b) the run's own account %s %s the stop, the other still connected: disconnected, and the other is never used instead", async (status, when) => {
    const w = await (await World.create()).applied();
    const second = secondAccount(w);
    await w.visit();
    if (when === 'after') { w.snapshot('completed'); await w.visit(); expect(w.stops()).toBe(1); }
    await admin.query('UPDATE aws_accounts SET status = $2 WHERE org_id = $1', [w.ws.id, status]);
    // What is left is one eligible account, and it is not the run's.
    expect((await accounts.findEligibleAwsAccount(admin, w.ws.id))?.account_id).toBe('444455556666');
    const before = [w.reads.length, w.assumed.length, w.writes.length];
    await finish(w);
    expect([w.reads.length, w.assumed.length, w.writes.length]).toEqual(before);
    expect(await w.view()).toMatchObject({ status: 'stopped_by_disconnect', code: `disconnected_${when}_stop` });
    expect(second.used).toEqual(new Set([w.ws.accountRowId]));
  });

  it.each(['before', 'after'])('(c) the OTHER account disconnected %s the stop: the run is unaffected', async (when) => {
    const w = await (await World.create()).applied();
    const second = secondAccount(w);
    await w.visit();
    if (when === 'before') second.connected = false;
    w.snapshot('completed');
    await w.visit();
    second.connected = false;
    w.state('stopped');
    await w.visit();
    await completed(w);
    expect(second.used).toEqual(new Set([w.ws.accountRowId]));
  });

  it('(d) one account, as today: completes; the run names its own connection, approving names none', async () => {
    const w = await World.create();
    const named: Array<string | undefined> = [];
    const { clients } = w.deps;
    w.deps.clients = async (organizationId, signal, connectionId) => { named.push(connectionId); return clients(organizationId, signal, connectionId); };
    await w.approve();
    expect(named).toEqual([undefined]);
    w.executionId = (await w.apply()).executionId;
    await w.visit();
    await finish(w);
    await completed(w);
    expect(new Set(named.slice(1))).toEqual(new Set([w.ws.accountRowId]));
  });

  it('the connection now being for another AWS account is not the account approved: disconnected', async () => {
    const w = await (await World.create()).waiting();
    await admin.query('UPDATE aws_accounts SET account_id = $2 WHERE org_id = $1', [w.ws.id, String(Number(w.ws.accountId) + 1)]);
    await finish(w);
    expect(await w.view()).toMatchObject({ status: 'stopped_by_disconnect', code: 'disconnected_before_stop' });
    expect(w.stops()).toBe(0);
  });

  it('before a run: with two accounts Apply is refused as that, starts nothing, uses nothing up and reads no AWS (K-3)', async () => {
    const w = await (await World.create()).approve();
    const second = secondAccount(w);
    const reads = w.reads.length;
    const refusal = await w.apply().then(() => 'allowed', (e) => e);
    expect(refusal).toBeInstanceOf(service.RemediationRefusal);
    expect({ status: refusal.statusCode, code: refusal.code, message: refusal.message }).toEqual({
      status: 409, code: 'MORE_THAN_ONE_ACCOUNT', message: 'Auto-Remediation works with one AWS account for now. No change was made in AWS.',
    });
    expect(await w.approval()).toMatchObject({ status: 'approved' });
    expect(await w.events()).toEqual(['approval.created']);
    expect([w.reads.length, w.writes]).toEqual([reads, []]);
    // Once there is one again, the same approval can be applied; and applied twice, it is "already used", whatever the accounts.
    second.connected = false;
    await w.apply();
    second.connected = true;
    expect(await code(w.apply())).toBe('APPROVAL_NOT_USABLE');
  });

  const MORE_THAN_ONE = { statusCode: 409, code: 'MORE_THAN_ONE_ACCOUNT', message: 'Auto-Remediation works with one AWS account for now. No change was made in AWS.' };

  it('the pre-check with two accounts: refused in the same words, reads no AWS and stores nothing (K-3b)', async () => {
    const w = await (await World.create()).approve();
    const second = secondAccount(w);
    const reads = w.reads.length;
    const check = () => service.previewPrecheck(w.deps, w.ws.id, w.approvalId);
    await expect(check()).rejects.toMatchObject(MORE_THAN_ONE);
    expect([w.reads.length, await w.events(), await w.approval()]).toEqual([reads, ['approval.created'], { status: 'approved', closed_reason: null }]);
    const other = await World.create();
    expect(await code(service.previewPrecheck(other.deps, other.ws.id, w.approvalId))).toBe('NOT_FOUND');
    second.connected = false;
    expect(await check()).toMatchObject({ passed: true, refusals: [] });
    // Once used, "No change was made in AWS" may be untrue: it says that it was used.
    await w.apply();
    second.connected = true;
    expect((await check()).refusals.map((r) => r.code)).toEqual(['approval_not_usable']);
  });

  it.each<[string, string, (w: World) => Promise<unknown>]>([
    ['used', 'approval_not_usable', (w) => w.apply()],
    ['revoked', 'approval_not_usable', (w) => service.revoke(w.deps, w.ws.id, w.ws.owner, w.approvalId)],
    ['voided by a pause', 'approval_not_usable', (w) => service.pause(w.deps, w.ws.id, w.ws.owner)],
    ['expired', 'approval_expired', (w) => fx.withoutTriggers(`UPDATE remediation_approvals SET approved_at = approved_at - $2::interval, expires_at = expires_at - $2::interval WHERE id = $1`, [w.approvalId, '25 hours'])],
  ])('the pre-check of an approval that was %s gives that reason only, with one account or two, and reads no AWS (review L-2)', async (_label, want, happen) => {
    const w = await (await World.create()).approve();
    await happen(w);
    const second = secondAccount(w);
    w.state('stopped'); // Would be a reason of its own, as would every switch.
    w.executionEnabled = false;
    const before = [w.reads.length, await w.approval(), await w.events()];
    for (const connected of [true, false]) {
      second.connected = connected;
      expect(await service.previewPrecheck(w.deps, w.ws.id, w.approvalId)).toEqual({
        passed: false, instanceChecked: false, refusals: [{ code: want, message: refusalSentence(want as RefusalCode) }],
      });
    }
    expect([w.reads.length, await w.approval(), await w.events()]).toEqual(before);
  });

  it.each<[string, RefusalCode, (w: World) => Promise<unknown>]>([
    ['used', 'approval_not_usable', (w) => w.apply()],
    ['revoked', 'approval_not_usable', (w) => service.revoke(w.deps, w.ws.id, w.ws.owner, w.approvalId)],
    ['voided with the role', 'approval_not_usable', (w) => access.removeAccess(w.deps, w.ws.id, w.ws.owner)],
    ['voided by a pause', 'paused', (w) => service.pause(w.deps, w.ws.id, w.ws.owner)],
    ['expired', 'approval_expired', (w) => fx.withoutTriggers(`UPDATE remediation_approvals SET approved_at = approved_at - $2::interval, expires_at = expires_at - $2::interval WHERE id = $1`, [w.approvalId, '25 hours'])],
  ])('applying an approval that was %s: refused for that reason only, with one account or two; starts nothing and reads no AWS (L-2b)', async (_label, want, happen) => {
    const w = await (await World.create()).approve();
    await happen(w);
    const second = secondAccount(w);
    await fx.allowlist(w.ws.id, false); // Would be a reason of its own.
    const count = async () => [(await admin.query('SELECT count(*)::int AS n FROM remediation_executions WHERE approval_id = $1', [w.approvalId])).rows[0].n, w.reads.length, w.writes.length];
    const before = await count();
    for (const connected of [true, false]) {
      second.connected = connected;
      const refusal = await w.apply().then(() => 'allowed', (e) => e);
      expect(refusal).toBeInstanceOf(service.RemediationRefusal);
      expect({ status: refusal.statusCode, code: refusal.code, message: refusal.message, details: refusal.details }).toEqual({
        status: 409, code: want.toUpperCase(), message: refusalSentence(want), details: { refusals: [{ code: want, message: refusalSentence(want) }] },
      });
    }
    expect(await count()).toEqual(before);
  });

  it('role setup and its check with two accounts: refused in the same words, nothing set up, no AWS call (K-3b)', async () => {
    const w = await World.create();
    const { ws, deps } = w;
    await access.removeAccess(deps, ws.id, ws.owner);
    const second = secondAccount(w);
    const stored = async () => [
      (await admin.query('SELECT id, status, last_checked_at FROM remediation_access_roles WHERE organization_id = $1 ORDER BY id', [ws.id])).rows, await w.events(), w.reads.length, w.assumed.length,
    ];
    const before = await stored();
    await expect(access.setUpAccess(deps, ws.id, ws.owner)).rejects.toMatchObject(MORE_THAN_ONE);
    for (const who of [ws.owner, ws.admin]) await expect(access.recheckAccess(deps, ws.id, who)).rejects.toMatchObject(MORE_THAN_ONE);
    // Who may ask comes first.
    expect(await code(access.setUpAccess(deps, ws.id, ws.admin))).toBe('FORBIDDEN');
    expect(await code(access.recheckAccess(deps, ws.id, ws.member))).toBe('FORBIDDEN');
    expect(await stored()).toEqual(before);
    second.connected = false;
    expect(await access.setUpAccess(deps, ws.id, ws.owner)).toMatchObject({ status: 'not_set_up' });
    expect(await access.recheckAccess(deps, ws.id, ws.admin)).toMatchObject({ status: 'ready' });
  });

  it("the role's status with two accounts: refused in the same words for every role, never \"not set up\"; the role can still be removed (review L-1)", async () => {
    const w = await World.create();
    const second = secondAccount(w);
    for (const role of ['owner', 'admin', 'member', 'viewer']) {
      second.connected = true;
      await expect(access.readAccess(w.deps, w.ws.id, role)).rejects.toMatchObject(MORE_THAN_ONE);
      second.connected = false;
      expect(await access.readAccess(w.deps, w.ws.id, role)).toMatchObject({ status: 'ready', lastReadyAt: expect.any(Date) });
    }
    second.connected = true;
    await access.removeAccess(w.deps, w.ws.id, w.ws.owner);
    second.connected = false;
    expect(await access.readAccess(w.deps, w.ws.id, 'viewer')).toMatchObject({ status: 'not_set_up' });
  });

  it('a second account connected while approving reads AWS: refused as that, nothing stored (review N-1)', async () => {
    const w = await World.create();
    const second = secondAccount(w);
    second.connected = false;
    const { clients } = w.deps;
    w.deps.clients = async (...args) => { const own = await clients(...args); second.connected = true; return own; };
    await expect(w.approve()).rejects.toMatchObject(MORE_THAN_ONE);
    expect((await admin.query('SELECT 1 FROM remediation_approvals WHERE organization_id = $1', [w.ws.id])).rows).toEqual([]);
    expect(await w.events()).toEqual([]);
  });

  it('a second account connected between the two looks of "Check setup": refused as that, not as "not set up", no AWS call (review N-2)', async () => {
    const w = await World.create();
    const second = secondAccount(w);
    second.connected = false;
    second.onAsked = () => { second.connected = true; };
    await expect(access.recheckAccess(w.deps, w.ws.id, w.ws.admin)).rejects.toMatchObject(MORE_THAN_ONE);
    expect([w.reads, w.assumed, await w.events()]).toEqual([[], [], []]);
  });

  it("the connection is found by its id, in its own workspace, and only while active", async () => {
    const [ws, other] = [await fx.workspace(), await fx.workspace()];
    const find = (organizationId: string, id: string) => withOrgClient(app, organizationId, (db) => accounts.findEligibleAwsConnection(db, organizationId, id));
    expect(await find(ws.id, ws.accountRowId)).toMatchObject({ id: ws.accountRowId, account_id: ws.accountId });
    expect(await find(ws.id, other.accountRowId)).toBeNull();
    await admin.query(`UPDATE aws_accounts SET status = 'disconnecting' WHERE org_id = $1`, [ws.id]);
    expect(await find(ws.id, ws.accountRowId)).toBeNull();
  });
});

describe('the run in short, on the list (Step 3b)', () => {
  const listed = async (w: World) => {
    const rows = await service.list(w.deps, w.ws.id, 10);
    expect(rows.map((r) => r.approval.id)).toEqual([w.approvalId]);
    const summary = rows[0].run && runSummary(rows[0].run);
    // The very sentence of the approval's own page.
    if (summary) expect(summary.message).toBe((await w.view()).message);
    return summary;
  };
  const running = { state: 'running', status: 'in_progress', message: expect.stringMatching(/\.$/), code: null, snapshotId: null, startedAt: expect.any(Date), finishedAt: null, cancelledByPause: false };
  const ended = { ...running, finishedAt: expect.any(Date) };

  it('from approved to stopped: none, checking, snapshot made, stop accepted, stopped by DevControl', async () => {
    const w = await (await World.create()).approve();
    expect(await listed(w)).toBeNull();
    w.executionId = (await w.apply()).executionId;
    expect(await listed(w)).toEqual(running);
    await w.visit();
    expect(await listed(w)).toEqual({ ...running, snapshotId: SNAPSHOT });
    w.snapshot('completed');
    await w.visit();
    expect(await listed(w)).toEqual({ ...running, status: 'stop_accepted', snapshotId: SNAPSHOT });
    w.state('stopped');
    await w.visit();
    expect(await listed(w)).toEqual({ ...ended, state: 'completed', status: 'stopped_by_devcontrol', message: expect.stringMatching(/^Stopped by DevControl\. AWS reported it as stopped\./), code: 'stopped_by_devcontrol', snapshotId: SNAPSHOT });
    // The same as the approval's own page says.
    const { status, code: outcome, startedAt, finishedAt } = await w.view();
    expect(await listed(w)).toMatchObject({ status, code: outcome, startedAt, finishedAt });
  });

  it.each<[string, (w: World) => Promise<unknown>, Record<string, unknown>]>([
    ['paused before the snapshot', async (w) => { await w.applied(); await service.pause(w.deps, w.ws.id, w.ws.owner); },
      { state: 'cancelled', status: 'cancelled', code: 'paused', snapshotId: null, cancelledByPause: true }],
    ['paused while waiting', async (w) => { await w.waiting(); await service.pause(w.deps, w.ws.id, w.ws.owner); },
      { state: 'cancelled', status: 'cancelled', code: 'paused', snapshotId: SNAPSHOT, cancelledByPause: true }],
    ['paused after the stop was sent: not cancelled', async (w) => { await w.stopping(); await service.pause(w.deps, w.ws.id, w.ws.owner); w.state('stopped'); await w.visit(); },
      { state: 'completed', status: 'stopped_by_devcontrol', code: 'stopped_by_devcontrol', snapshotId: SNAPSHOT, cancelledByPause: false }],
    ['the account disconnected: ended, but not by a pause', async (w) => { await w.waiting(); await admin.query(`UPDATE aws_accounts SET status = 'inactive' WHERE org_id = $1`, [w.ws.id]); await w.visit(); },
      { state: 'stopped_by_disconnect', status: 'stopped_by_disconnect', code: 'disconnected_before_stop', snapshotId: SNAPSHOT, cancelledByPause: false }],
    ["the stop's answer lost: never credited to DevControl", async (w) => { w.onStop = () => { throw awsError('TimeoutError'); }; await w.stopping(); w.state('stopped'); await w.visit(); },
      { state: 'outcome_unknown', status: 'unknown', message: expect.stringContaining("it can't confirm that its request stopped it"), code: 'reply_lost_stopped', snapshotId: SNAPSHOT, cancelledByPause: false }],
    ['AWS refused the snapshot', async (w) => { w.onSnapshot = () => { throw awsError('UnauthorizedOperation', 403); }; await w.applied(); await w.visit(); },
      { state: 'failed', status: 'failed', code: 'snapshot_refused_access_denied', snapshotId: null, cancelledByPause: false }],
    ['the snapshot is no longer in AWS: no id to look for', async (w) => { await w.waiting(); w.aws.fail = { DescribeSnapshotsCommand: 'InvalidSnapshot.NotFound' }; await w.age('remediation_step_claims', 'claimed_at', '11 minutes'); await w.visit(); },
      { state: 'failed', status: 'failed', code: 'snapshot_gone', snapshotId: null, cancelledByPause: false }],
  ])('%s', async (_label, happen, want) => {
    const w = await World.create();
    await happen(w);
    expect(await listed(w)).toEqual({ ...ended, ...want });
  });

  it("each workspace sees its own runs only, even asked for another's approval", async () => {
    const [a, b] = [await (await World.create()).applied(), await (await World.create()).applied()];
    for (const [w, other] of [[a, b], [b, a]]) {
      expect((await service.list(w.deps, w.ws.id, 10)).map((r) => r.run?.id)).toEqual([w.executionId]);
      const asked = await withOrgClient(app, w.ws.id, (db) => runs.readRunsOfApprovals(db, w.ws.id, [w.approvalId, other.approvalId]));
      expect([...asked.keys()]).toEqual([w.approvalId]);
      expect((await withOrgClient(app, w.ws.id, (db) => runs.readRunsOfApprovals(db, other.ws.id, [other.approvalId]))).size).toBe(0);
    }
  });
});

it("the list's two queries name the workspace themselves: they keep others out even where row security does not apply (review N-4)", async () => {
  const [a, b] = [await (await World.create()).applied(), await (await World.create()).applied()];
  const both = [a.approvalId, b.approvalId];
  // This connection is a superuser's: row security hides nothing from it.
  expect((await admin.query('SELECT approval_id FROM remediation_executions WHERE approval_id = ANY($1::uuid[])', [both])).rows).toHaveLength(2);
  for (const w of [a, b]) {
    expect([...(await runs.readRunsOfApprovals(admin, w.ws.id, both)).keys()]).toEqual([w.approvalId]);
    expect((await approvals.listApprovals(admin, w.ws.id, 200)).map((r) => r.id)).toEqual([w.approvalId]);
  }
});

describe('workers', () => {
  const expire = (w: World) => admin.query(`UPDATE remediation_executions SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [w.executionId]);

  it('many at once: one holds the run', async () => {
    const w = await (await World.create()).waiting();
    w.snapshot('completed');
    const held = await Promise.all(Array.from({ length: 6 }, () => w.visit()));
    expect(held.filter(Boolean).length).toBeGreaterThanOrEqual(1);
    expect(w.writes).toEqual(['CreateSnapshotCommand', 'StopInstancesCommand']);
  });

  it('a crash between the claim and the answer: the next worker treats it as unknown and sends nothing', async () => {
    const w = await (await World.create()).waiting();
    const lease = await fx.readyFor('stop_instances', w.executionId);
    await service.claimStep(w.deps, w.ws.id, w.executionId, 'stop_instances', lease);
    await expire(w);
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'in_progress', phase: 'stop' }); // its answer may still be on the way
    await w.age('remediation_step_claims', 'claimed_at', '61 seconds');
    await w.visit();
    expect(w.stops()).toBe(0);
    expect(await w.view()).toMatchObject({ status: 'in_progress', phase: 'verification' });
    w.state('stopped');
    await w.visit();
    expect((await w.view()).code).toBe('reply_lost_stopped');
  });

  it('a crash after AWS refused the snapshot was recorded: ends as refused, not as unknown', async () => {
    const w = await (await World.create()).applied();
    const lease = await fx.readyFor('create_snapshot', w.executionId);
    const { fencingToken } = await service.claimStep(w.deps, w.ws.id, w.executionId, 'create_snapshot', lease);
    await withOrgTransaction(app, w.ws.id, (db) => runs.recordOutcome(db, w.ws.id, fencingToken, 'claimed', 'failed', 'kms_refused', null));
    await expire(w);
    await w.visit();
    expect(w.writes).toEqual([]);
    expect(await w.view()).toMatchObject({ status: 'failed', code: 'snapshot_refused_kms_refused', message: expect.stringMatching(/AWS didn't make the snapshot.*No change was made in AWS\.$/) });
  });

  /** AWS's answers to the stop, and how each is reported when the lease did not end. */
  const ANSWERS: Array<[string, (w: World) => () => unknown, string, string]> = [
    ['accepted', (w) => w.onStop, 'accepted', 'stopped_by_devcontrol'],
    ['refused', () => () => { throw awsError('OperationNotPermitted', 400); }, 'stop_protected', 'stop_refused_stop_protected'],
    ['already stopped', (w) => () => ({ StoppingInstances: [{ InstanceId: w.ws.instanceId, PreviousState: { Name: 'stopped' } }] }), 'already_stopped', 'already_stopped'],
  ];
  it.each(ANSWERS)('the lease ends during the stop call, with or without another worker looking meanwhile; AWS answered "%s": kept and reported as that (review L-1)', async (_label, answering, saved, want) => {
    for (const another of [false, true]) {
      const w = await (await World.create()).waiting();
      w.snapshot('completed');
      const answer = answering(w);
      w.onStop = async () => { await expire(w); if (another) await w.visit(); return answer(); };
      await w.visit();
      expect((await admin.query(`SELECT outcome_code FROM remediation_step_claims WHERE execution_id = $1 AND step = 'stop_instances'`, [w.executionId])).rows).toEqual([{ outcome_code: saved }]);
      await w.visit();
      if ((await w.view()).status === 'stop_accepted') w.state('stopped');
      await w.visit();
      expect(w.stops()).toBe(1);
      const view = await w.view();
      expect(view.code).toBe(want);
      expect(view.message).not.toMatch(/didn't receive/);
      expect(w.alerts.map((a) => a.outcome)).not.toContain('stop_outcome_unknown');
    }
  });

  it('an answer later than any request can take: another worker has recorded it as unknown, and that stands', async () => {
    const w = await (await World.create()).waiting();
    w.snapshot('completed');
    const answer = w.onStop;
    w.onStop = async () => { await expire(w); await w.age('remediation_step_claims', 'claimed_at', '61 seconds'); await w.visit(); return answer(); };
    await w.visit();
    expect(w.stops()).toBe(1);
    w.state('stopped');
    await w.visit();
    expect((await w.view()).code).toBe('reply_lost_stopped');
  });

  it('a worker without the lease can claim, record and end nothing', async () => {
    const w = await (await World.create()).waiting();
    await fx.readyFor('stop_instances', w.executionId);
    const other = '00000000-0000-4000-8000-0000000000ff';
    expect(await code(service.claimStep(w.deps, w.ws.id, w.executionId, 'stop_instances', other))).toBe('LEASE_LOST');
    expect(await code(withOrgTransaction(app, w.ws.id, (db) => runs.updateRun(db, w.ws.id, w.executionId, other, { end: { state: 'completed', outcomeCode: 'x' } })))).toBe('LEASE_LOST');
  });

  it('shutting down: no new step is claimed; the next worker goes on', async () => {
    const w = await (await World.create()).applied();
    w.keepGoing = false;
    await w.visit();
    expect(w.writes).toEqual([]);
    w.keepGoing = true;
    await w.visit();
    expect(w.writes).toEqual(['CreateSnapshotCommand']);
  });

  it('the job finds due runs of every workspace, through the devcontrol role', async () => {
    const [a, b] = [await (await World.create()).applied(), await (await World.create()).applied()];
    const worlds = new Map([a, b].map((w) => [w.ws.id, w]));
    const of = (id: string) => worlds.get(id) as World;
    const job = new RemediationExecutionJob({
      ...a.deps, clients: (id) => (worlds.has(id) ? of(id).deps.clients(id) : Promise.reject(new Error('another suite'))), assume: (r, id) => of(id).deps.assume(r, id),
      writeClient: a.deps.writeClient, keepGoing: () => true,
    });
    // Only this test's runs: others left by this file are not due.
    await admin.query(`UPDATE remediation_executions SET next_run_at = now() + interval '1 hour' WHERE id <> ALL($1::uuid[])`, [[a.executionId, b.executionId]]);
    expect(await job.tick()).toBe(2);
    expect(await job.tick()).toBe(0);
    for (const w of [a, b]) expect((await w.view()).phase).toBe('waiting_for_snapshot');
  });

  it('a server shutting down waits for the AWS call in progress, saves its answer, and takes nothing new', async () => {
    const w = await (await World.create()).applied();
    await admin.query(`UPDATE remediation_executions SET next_run_at = now() + interval '1 hour' WHERE id <> $1`, [w.executionId]);
    const make = w.onSnapshot;
    let sent = () => undefined as void;
    const sending = new Promise<void>((resolve) => { sent = resolve; });
    w.onSnapshot = async () => { sent(); await new Promise((resolve) => setTimeout(resolve, 200)); return make(); };
    const { keepGoing: _own, ...deps } = w.deps;
    const job = new RemediationExecutionJob(deps);
    void job.tick();
    await sending;
    await job.stop(20_000);
    expect(await w.view()).toMatchObject({ phase: 'waiting_for_snapshot', snapshot: { id: SNAPSHOT } });
    expect(await job.tick()).toBe(0);
  });
});

describe('an AWS call that never answers (review M-1)', () => {
  const later = (...ids: string[]) => admin.query(`UPDATE remediation_executions SET next_run_at = now() + interval '1 hour' WHERE id <> ALL($1::uuid[])`, [ids]);
  const due = (...worlds: World[]) => admin.query('UPDATE remediation_executions SET next_run_at = now() WHERE id = ANY($1::uuid[])', [worlds.map((w) => w.executionId)]);
  const jobFor = (...worlds: World[]) => {
    const of = (id: string) => (worlds.find((w) => w.ws.id === id) as World).deps;
    return new RemediationExecutionJob({ ...worlds[0].deps, clients: (id) => of(id).clients(id), assume: (r, id) => of(id).assume(r, id), alert: (a) => of(a.organizationId).alert(a), keepGoing: () => true });
  };
  /** Every use of the connection hangs from the moment it is called: the sign-in, or the calls made with it. */
  const hang = (w: World, what: 'sign-in' | 'reads') => {
    const { clients } = w.deps;
    const never = () => new Promise<never>(() => undefined);
    w.deps.clients = what === 'sign-in' ? never : async (id) => {
      const real = await clients(id);
      return { ...real, ...Object.fromEntries(['ec2', 'cloudWatch', 'elb', 'elbClassic', 'autoScaling', 'iam'].map((name) => [name, { send: never }])) } as never;
    };
    return () => { w.deps.clients = clients; };
  };

  it('the limits: 15 seconds for a read, 30 for a write', () => {
    expect(jest.requireActual('../../../config/remediation-execution')).toMatchObject({ READ_TIMEOUT_MS: 15_000, WRITE_TIMEOUT_MS: 30_000 });
  });

  it.each(['sign-in', 'reads'] as const)("workspace A's %s hangs: B's finished stop is confirmed meanwhile, and A's run ends as refused, with nothing sent", async (what) => {
    const [a, b] = [await (await World.create()).applied(), await (await World.create()).stopping()];
    b.state('stopped');
    hang(a, what);
    await later(a.executionId);
    const job = jobFor(a, b);
    let aEnded = false;
    const first = job.tick().then((held) => { aEnded = true; return held; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await due(b);
    expect(await job.tick()).toBe(1);
    expect((await b.view()).status).toBe('stopped_by_devcontrol');
    expect(aEnded).toBe(false);
    expect(await first).toBe(1);
    expect(await a.view()).toMatchObject({ status: 'refused', message: expect.stringMatching(/No change was made in AWS\.$/) });
    expect(a.writes).toEqual([]);
  }, 30_000);

  it('more workspaces hanging than any one workspace may run at once: the others still have their turn', async () => {
    const hung = await Promise.all(Array.from({ length: 6 }, async () => (await World.create()).applied()));
    const b = await (await World.create()).stopping();
    b.state('stopped');
    hung.forEach((w) => hang(w, 'sign-in'));
    await later(...hung.map((w) => w.executionId));
    const job = jobFor(...hung, b);
    let ended = false;
    const first = job.tick().then((held) => { ended = true; return held; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await due(b);
    await job.tick();
    expect((await b.view()).status).toBe('stopped_by_devcontrol');
    expect(ended).toBe(false);
    expect(await first).toBe(6);
  }, 30_000);

  it('while waiting for the snapshot, and after the stop: read again at the next visit, never taken as completed or stopped', async () => {
    const w = await (await World.create()).waiting();
    w.snapshot('completed');
    let answer = hang(w, 'reads');
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'in_progress', phase: 'waiting_for_snapshot' });
    answer();
    await w.visit();
    expect(w.stops()).toBe(1);
    w.state('stopped');
    answer = hang(w, 'reads');
    await w.visit();
    expect((await w.view()).status).toBe('stop_accepted');
    await w.age('remediation_step_claims', 'claimed_at', '31 minutes');
    await w.visit();
    expect(await w.view()).toMatchObject({ status: 'not_confirmed', code: 'could_not_confirm' }); // AWS never answered
  }, 30_000);

  it("one workspace with more due runs than a pass takes does not keep another's out", async () => {
    const [a, b] = [await (await World.create()).applied(), await (await World.create()).applied()];
    const c = await admin.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE remediation_executions SET next_run_at = now() + interval '1 hour'`);
      await c.query(`INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, aws_connection_id, next_run_at)
                     SELECT $1, n.id, n.id, $2, now() - interval '1 day' FROM (SELECT gen_random_uuid() AS id FROM generate_series(1, 30)) n`, [a.ws.id, a.ws.accountRowId]);
      await c.query('UPDATE remediation_executions SET next_run_at = now() WHERE id = $1', [b.executionId]);
      const { rows } = await c.query('SELECT organization_id AS id FROM remediation_due_runs(5)');
      expect(rows).toHaveLength(5);
      expect(rows[1].id).toBe(b.ws.id);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });
});

describe('alerts: a started run that was refused, failed, or ended not confirmed or unknown (D-13, review L-3)', () => {
  /** The events marked for an alert, and the run's ending. Nothing is delivered: G-7 sets the target. */
  const marked = async (w: World) => (await admin.query(`SELECT reason_code AS r FROM remediation_events WHERE organization_id = $1 AND details->>'alert' = 'true' ORDER BY seq`, [w.ws.id])).rows.map((e) => e.r);
  const ENDINGS: Array<[string, string, (w: World) => Promise<unknown>]> = [
    ['AWS refuses the snapshot', 'snapshot_refused_limit_reached', async (w) => { w.onSnapshot = () => { throw awsError('SnapshotLimitExceeded', 400); }; await w.visit(); }],
    ['the snapshot does not finish in 6 hours', 'snapshot_timeout', async (w) => { await w.visit(); await w.age('remediation_step_claims', 'claimed_at', '7 hours'); await w.visit(); }],
    ['the snapshot ends in error', 'snapshot_error', async (w) => { await w.visit(); w.snapshot('error'); await w.visit(); }],
    ['the snapshot cannot be confirmed', 'snapshot_not_confirmed', async (w) => { w.onSnapshot = () => { throw awsError('TimeoutError'); }; await w.visit(); await w.age('remediation_step_claims', 'claimed_at', '11 minutes'); await w.visit(); }],
    ['the first checks refuse', 'protected', async (w) => { w.instance({ Tags: [{ Key: 'devcontrol:protect', Value: '' }] }); await w.visit(); }],
    ['the second checks refuse', 'execution_disabled', async (w) => { await w.visit(); w.executionEnabled = false; w.snapshot('completed'); await w.visit(); }],
    ['the claim refuses', 'execution_disabled', async (w) => { w.onAssume = (r) => { if (r.sourceIdentity === w.approvalId) w.executionEnabled = false; }; await w.visit(); }],
    ['the checks are never completed', 'checks_not_completed', async (w) => { await w.age('remediation_executions', 'started_at', '31 minutes'); await w.visit(); }],
    ['AWS refuses the stop', 'stop_refused_stop_protected', async (w) => { await w.visit(); w.onStop = () => { throw awsError('OperationNotPermitted', 400); }; w.snapshot('completed'); await w.visit(); }],
    ['the stop cannot be confirmed', 'could_not_confirm', async (w) => { await w.visit(); w.snapshot('completed'); await w.visit(); await w.age('remediation_step_claims', 'claimed_at', '31 minutes'); await w.visit(); }],
  ];
  it.each(ENDINGS)('%s: one alert, marked in the history', async (_label, want, happen) => {
    const w = await (await World.create()).applied();
    await happen(w);
    expect((await w.view()).code).toBe(want);
    expect(w.alerts).toEqual([{ organizationId: w.ws.id, executionId: w.executionId, outcome: want }]);
    expect(await marked(w)).toEqual([want]);
  });

  const QUIET: Array<[string, string, (w: World) => Promise<unknown>]> = [
    ['someone else had stopped it', 'already_stopped', async (w) => { await w.visit(); w.onStop = () => ({ StoppingInstances: [{ InstanceId: w.ws.instanceId, PreviousState: { Name: 'stopped' } }] }); w.snapshot('completed'); await w.visit(); }],
    ['the workspace is closed before the stop', 'disconnected_before_stop', async (w) => { await admin.query(`UPDATE organizations SET is_active = false, deleted_at = now() WHERE id = $1`, [w.ws.id]); await w.visit(); }],
    ['the workspace is closed after the stop was sent', 'disconnected_after_stop', async (w) => { await w.visit(); w.snapshot('completed'); await w.visit(); expect(w.stops()).toBe(1); await admin.query(`UPDATE organizations SET is_active = false, deleted_at = now() WHERE id = $1`, [w.ws.id]); await w.visit(); }],
    ['the connection is retired', 'disconnected_before_stop', async (w) => { await admin.query(`UPDATE aws_accounts SET status = 'inactive' WHERE org_id = $1`, [w.ws.id]); await w.visit(); }],
    ['the checks find it already stopped', 'already_stopped', async (w) => { w.state('stopped'); await w.visit(); }],
    ['applying is paused before the stop', 'paused', async (w) => { await service.pause(w.deps, w.ws.id, w.ws.owner); await w.visit(); }],
  ];
  it.each(QUIET)('%s: no alert, and none marked or logged', async (_label, want, happen) => {
    const w = await (await World.create()).applied();
    await happen(w);
    expect((await w.view()).code).toBe(want);
    expect([w.alerts, await marked(w)]).toEqual([[], []]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('ALERT');
  });

  it('a refusal before Apply took the approval is not a run: no alert, nothing marked, nothing logged as one', async () => {
    const w = await (await World.create()).approve();
    await fx.allowlist(w.ws.id, false);
    expect(await code(w.apply())).toBe('NOT_ALLOWLISTED');
    await fx.allowlist(w.ws.id, true);
    w.executionEnabled = false;
    expect(await code(w.apply())).toBe('EXECUTION_DISABLED');
    w.executionEnabled = true;
    expect(await code(w.apply(w.ws.owner))).toBe('FORBIDDEN');
    await service.pause(w.deps, w.ws.id, w.ws.owner);
    expect(await code(w.apply())).toBe('PAUSED');
    expect([w.alerts, await marked(w)]).toEqual([[], []]);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('ALERT');
  });

  it('a confirmed stop: no alert. What is logged for an alert says that it was not delivered', async () => {
    const w = await (await World.create()).stopping();
    w.state('stopped');
    await w.visit();
    expect([w.alerts, await marked(w)]).toEqual([[], []]);
    service.logAlert({ organizationId: 'org', executionId: 'run', outcome: 'x' });
    expect(logged.mock.calls.at(-1)).toEqual(['[Remediation] ALERT outcome=x org=org execution=run (delivery not configured)']);
  });
});

describe('the record cannot say more than happened, as devcontrol by direct SQL', () => {
  const direct = (w: World, ...sql: string[]) => withOrgClient(app, w.ws.id, async (c) => {
    await c.query('BEGIN');
    try {
      for (const s of sql.slice(0, -1)) await c.query(s, [w.executionId]);
      return await code(c.query(sql[sql.length - 1], [w.executionId]));
    } finally { await c.query('ROLLBACK'); }
  });
  const CREDIT = `UPDATE remediation_executions SET state = 'completed', finished_at = now(), outcome_code = 'stopped_by_devcontrol' WHERE id = $1`;
  const VERIFIED = `UPDATE remediation_verifications SET outcome = 'verified', observed_state = 'stopped', verified_at = now() WHERE execution_id = $1`;

  it('"stopped_by_devcontrol" needs an accepted stop and its confirmation (D-7)', async () => {
    const accepted = await (await World.create()).stopping();
    expect(await direct(accepted, CREDIT)).toBe('RM004');
    expect(await direct(accepted, VERIFIED, CREDIT)).toBe('allowed');
    const lost = await (await World.create()).waiting();
    lost.onStop = () => { throw awsError('TimeoutError'); };
    lost.snapshot('completed');
    await lost.visit();
    expect(await direct(lost, VERIFIED, CREDIT)).toBe('RM004');
  });

  it('nor can it be written ready-made: a run starts without a result, a step claim without an answer (review L-4)', async () => {
    // An approval in use without a run, as at the moment Apply inserts it.
    const inUse = async () => {
      const w = await (await World.create()).approve();
      await fx.withoutTriggers(`UPDATE remediation_approvals SET status = 'executing' WHERE id = $1`, [w.approvalId]);
      return w;
    };
    const insertRun = (w: World, columns: string, values: string) => withOrgClient(app, w.ws.id, async (c) => {
      await c.query('BEGIN');
      try {
        return await code(c.query(`INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, kind, aws_connection_id${columns}) VALUES ($1, $2, $2, 'execute', $3${values})`, [w.ws.id, w.approvalId, w.ws.accountRowId]));
      } finally { await c.query('ROLLBACK'); }
    });
    const fresh = await inUse();
    expect(await insertRun(fresh, ', outcome_code', `, 'stopped_by_devcontrol'`)).toBe('RM004');
    expect(await insertRun(fresh, ', finished_at', ', now()')).toBe('RM004');
    expect(await insertRun(fresh, '', '')).toBe('allowed');

    // A row that says so already, however it came to: it cannot be ended as completed either.
    const w = await (await World.create()).applied();
    await fx.withoutTriggers(`UPDATE remediation_executions SET outcome_code = 'stopped_by_devcontrol' WHERE id = $1`, [w.executionId]);
    expect(await direct(w, `UPDATE remediation_executions SET state = 'completed', finished_at = now() WHERE id = $1`)).toBe('RM004');

    // Everything the stop's claim needs is there; only the ready-made answer is refused.
    const ready = await (await World.create()).waiting();
    await fx.readyFor('stop_instances', ready.executionId);
    const claim = (columns: string, values: string) => `INSERT INTO remediation_step_claims (organization_id, execution_id, step${columns}) SELECT organization_id, id, 'stop_instances'${values} FROM remediation_executions WHERE id = $1`;
    expect(await direct(ready, claim(', state, outcome_code, outcome_at', `, 'succeeded', 'accepted', now()`))).toBe('RM004');
    expect(await direct(ready, claim(', state', `, 'succeeded'`))).toBe('RM004');
    expect(await direct(ready, claim(', outcome_code', `, 'accepted'`))).toBe('RM004');
    expect(await direct(ready, claim('', ''))).toBe('allowed');
  });

  it("a stop's outcome and an ended run's ending are final; nothing is verified without a stop", async () => {
    const w = await (await World.create()).waiting();
    expect(await direct(w, `INSERT INTO remediation_verifications (organization_id, execution_id, outcome, observed_state, verified_at) SELECT organization_id, id, 'verified', 'stopped', now() FROM remediation_executions WHERE id = $1`)).toBe('RM004');
    w.onStop = () => { throw awsError('TimeoutError'); };
    w.snapshot('completed');
    await w.visit();
    expect(await direct(w, `UPDATE remediation_step_claims SET state = 'succeeded', outcome_code = 'accepted' WHERE execution_id = $1 AND step = 'stop_instances'`)).toBe('RM003');
    w.state('stopped');
    await w.visit();
    expect(await direct(w, `UPDATE remediation_executions SET outcome_code = 'other' WHERE id = $1`)).toBe('RM003');
  });
});

describe('the remediation role in DevControl (D-8, Q2)', () => {
  it('owners set up and remove, owners and admins check; the External ID never changes and is not for members', async () => {
    const w = await World.create();
    const { ws, deps } = w;
    await access.removeAccess(deps, ws.id, ws.owner);
    for (const who of [ws.admin, ws.member, ws.viewer]) {
      expect(await code(access.setUpAccess(deps, ws.id, who))).toBe('FORBIDDEN');
      expect(await code(access.removeAccess(deps, ws.id, who))).toBe('FORBIDDEN');
    }
    const first = await access.setUpAccess(deps, ws.id, ws.owner);
    expect(first).toMatchObject({ status: 'not_set_up', templateStatus: 'pending_sandbox_checks', externalId: ws.id.replace(/-/g, '') });
    expect((await access.setUpAccess(deps, ws.id, ws.owner)).externalId).toBe(first.externalId);
    for (const who of [ws.member, ws.viewer]) expect(await code(access.recheckAccess(deps, ws.id, who))).toBe('FORBIDDEN');
    expect(await access.recheckAccess(deps, ws.id, ws.admin)).toMatchObject({ status: 'ready' });
    w.aws.role = undefined;
    expect(await access.recheckAccess(deps, ws.id, ws.owner)).toMatchObject({ status: 'assume_denied', statusCode: 'role_not_found' });
    // Removed, set up and both checks: each says which connection's role it is about (E1).
    expect((await admin.query(`SELECT event, reason_code AS reason, aws_connection_id::text AS connection FROM remediation_events WHERE organization_id = $1 ORDER BY seq`, [ws.id])).rows)
      .toEqual(['removed', 'set_up', 'ready', 'assume_denied'].map((reason) => ({ event: 'role.checked', reason, connection: ws.accountRowId })));
    for (const role of ['member', 'viewer']) expect(await access.readAccess(deps, ws.id, role)).not.toHaveProperty('externalId');
    expect(w.writes).toEqual([]);
  });

  it("the real sign-in assumes only the role stored for the approval's own account, with its External ID (K-1)", async () => {
    const [w, other] = [await (await World.create()).approve(), await (await World.create()).approve()];
    const before = process.env.REMEDIATION_PLATFORM_ROLE_ARN;
    process.env.REMEDIATION_PLATFORM_ROLE_ARN = PLATFORM_ROLE_ARN;
    const answers = { Credentials: { AccessKeyId: 'x', SecretAccessKey: 'y', SessionToken: 'z' }, Account: w.ws.accountId };
    const sts = jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => answers) as never);
    try {
      const { assume } = access.defaultAccessDeps(app);
      const own: RemediationRoleRequest = {
        platformRoleArn: PLATFORM_ROLE_ARN, roleArn: `arn:aws:iam::${w.ws.accountId}:role/DevControlRemediation`, externalId: w.ws.id.replace(/-/g, ''),
        sourceIdentity: w.approvalId, sessionPolicy: '{}', accountId: w.ws.accountId,
      };
      const record = async (x: World) => (await admin.query('SELECT id::text AS id FROM remediation_access_roles WHERE organization_id = $1', [x.ws.id])).rows[0].id;
      await assume(own, w.ws.id);
      await assume({ ...own, sourceIdentity: await record(w) }, w.ws.id);
      expect(sts).toHaveBeenCalledTimes(6);
      sts.mockClear();
      const others = { roleArn: `arn:aws:iam::${other.ws.accountId}:role/DevControlRemediation`, accountId: other.ws.accountId };
      for (const change of [
        { roleArn: `arn:aws:iam::${w.ws.accountId}:role/DevControlRole` }, others, { ...others, externalId: other.ws.id.replace(/-/g, '') }, { externalId: other.ws.id.replace(/-/g, '') },
        { sourceIdentity: other.approvalId }, { sourceIdentity: await record(other) }, { sourceIdentity: '00000000-0000-4000-8000-000000000000' },
        { platformRoleArn: 'arn:aws:iam::111122223333:role/Another' },
      ]) expect([change, await code(assume({ ...own, ...change }, w.ws.id))]).toEqual([change, 'REMEDIATION_ROLE_NOT_STORED']);
      // Another workspace's own, valid request is no request of this workspace.
      expect(await code(assume({ ...own, ...others, externalId: other.ws.id.replace(/-/g, ''), sourceIdentity: other.approvalId }, w.ws.id))).toBe('REMEDIATION_ROLE_NOT_STORED');
      await admin.query(`UPDATE aws_accounts SET status = 'inactive' WHERE org_id = $1`, [w.ws.id]);
      expect(await code(assume(own, w.ws.id))).toBe('REMEDIATION_ROLE_NOT_STORED');
      await admin.query(`UPDATE aws_accounts SET status = 'active' WHERE org_id = $1`, [w.ws.id]);
      await access.removeAccess(w.deps, w.ws.id, w.ws.owner);
      expect(await code(assume(own, w.ws.id))).toBe('REMEDIATION_ROLE_NOT_STORED');
      expect(sts).not.toHaveBeenCalled();
    } finally {
      if (before === undefined) delete process.env.REMEDIATION_PLATFORM_ROLE_ARN;
      else process.env.REMEDIATION_PLATFORM_ROLE_ARN = before;
    }
  });

  it('a new workspace gets its own random External ID', async () => {
    const [a, b] = [await fx.workspace('enterprise', { ready: false }), await fx.workspace('enterprise', { ready: false })];
    const { deps } = await World.create();
    const ids = [await access.setUpAccess(deps, a.id, a.owner), await access.setUpAccess(deps, b.id, b.owner)].map((v) => v.externalId);
    expect(ids[0]).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('removing voids unused approvals and calls no AWS', async () => {
    const w = await (await World.create()).approve();
    const reads = w.reads.length;
    expect(await access.removeAccess(w.deps, w.ws.id, w.ws.owner)).toEqual({ approvalsVoided: 1 });
    expect(await w.approval()).toEqual({ status: 'voided', closed_reason: 'role_removed' });
    expect([w.reads.length, w.assumed.length]).toEqual([reads, 0]);
  });

  it("DevControl's own identity unset: 503, and the customer's status is left alone", async () => {
    const w = await World.create();
    w.deps.platformRoleArn = () => null;
    expect(await code(access.recheckAccess(w.deps, w.ws.id, w.ws.owner))).toBe('PLATFORM_UNAVAILABLE');
    expect(await access.readAccess(w.deps, w.ws.id, 'owner')).toMatchObject({ status: 'ready' });
  });
});

it("another workspace's run cannot be read, held or claimed", async () => {
  const w = await (await World.create()).waiting();
  const other = await World.create();
  expect(await advance(other.deps, other.ws.id, w.executionId)).toBe(false);
  expect(await withOrgClient(app, other.ws.id, (db) => runs.readRun(db, w.ws.id, w.executionId))).toBeNull();
  expect(await code(service.claimStep(other.deps, other.ws.id, w.executionId, 'stop_instances', await fx.readyFor('stop_instances', w.executionId)))).toBe('LEASE_LOST');
});
