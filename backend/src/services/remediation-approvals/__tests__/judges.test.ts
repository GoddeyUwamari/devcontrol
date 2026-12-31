/** The approval rules with no database: flag, risk, instance reads and pre-check judgements, evidence, and what the source may not contain. */
import * as fs from 'fs';
import * as path from 'path';
import { HIGH_RISK_CONFIRM_CHARACTERS, RISK_RULES_PROVISIONAL, RISK_RULES_VERSION, remediationApprovalsEnabled, selfProtection } from '../../../config/remediation-approvals';
import { buildEvidence, canonicalJson, evidenceHash } from '../evidence';
import { InstanceFacts, readInstance } from '../instance-read';
import { judgeAgainstApproval, judgeInstance, judgeWorkspace, refusalSentence, WorkspaceFacts } from '../prechecks';
import { assessRisk, riskIncreased } from '../risk';
import { FakeAws, fakeClients, instanceOf } from './fixtures';

const INSTANCE = 'i-0123456789abcdef0';
const WINDOW_END = new Date('2026-12-20T00:00:00Z');
const NOW = new Date('2026-12-21T12:00:00Z');
const read = (aws: FakeAws = {}) => readInstance(fakeClients({ accountId: '123456789012', instanceId: INSTANCE }, aws), INSTANCE, WINDOW_END, NOW);
const refusals = async (aws: FakeAws) => judgeInstance(await read(aws));

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => jest.restoreAllMocks());

describe('the flag', () => {
  it.each([[undefined, false], ['', false], ['TRUE', false], ['1', false], ['true ', false], ['true', true]])('%p -> %p', (value, expected) => {
    expect(remediationApprovalsEnabled({ REMEDIATION_APPROVALS_ENABLED: value } as NodeJS.ProcessEnv)).toBe(expected);
  });
  it('is not the execution flag (Q22)', () => {
    expect(remediationApprovalsEnabled({ ENABLE_AUTOMATED_REMEDIATION: 'true' } as NodeJS.ProcessEnv)).toBe(false);
  });
});

describe('risk (provisional)', () => {
  const base = { environment: 'dev', owner: 'a', team: null, autoAssignedPublicIp: false };
  it('is marked provisional and versioned', () => {
    expect(RISK_RULES_PROVISIONAL).toBe(true);
    expect(RISK_RULES_VERSION).toMatch(/^provisional-/);
  });
  it.each(['prod', 'Production', ' PRD ', 'live', 'prod-eu'])('%p is high', (environment) => {
    expect(assessRisk({ ...base, environment })).toEqual({ level: 'high', reasons: ['production'] });
  });
  it('no environment tag is never low (Q19)', () => {
    expect(assessRisk({ ...base, environment: null })).toEqual({ level: 'medium', reasons: ['no_environment_tag'] });
  });
  it('no owner and no team, or an auto-assigned public IP, is medium; a team alone is enough', () => {
    expect(assessRisk({ ...base, owner: null })).toEqual({ level: 'medium', reasons: ['no_owner'] });
    expect(assessRisk({ ...base, owner: null, team: 'core' }).level).toBe('low');
    expect(assessRisk({ ...base, autoAssignedPublicIp: true })).toEqual({ level: 'medium', reasons: ['auto_assigned_public_ip'] });
  });
  it('everything known and not production is low; "preprod" is not production', () => {
    expect(assessRisk(base).level).toBe('low');
    expect(assessRisk({ ...base, environment: 'preprod' }).level).toBe('low');
  });
  it('only a rise counts as a rise', () => {
    expect([riskIncreased('low', 'medium'), riskIncreased('medium', 'medium'), riskIncreased('high', 'low')]).toEqual([true, false, false]);
  });
});

describe('self-protection', () => {
  const env = { DEVCONTROL_PROD_INSTANCE_ID: INSTANCE, DEVCONTROL_OPERATIONAL_ORG_ID: 'own' } as NodeJS.ProcessEnv;
  it("refuses DevControl's own instance and workspace, and everything while either is unset", () => {
    expect(selfProtection('other', INSTANCE, env)).toBe('protected');
    expect(selfProtection('own', 'i-1', env)).toBe('protected');
    expect(selfProtection('other', 'i-1', env)).toBe('clear');
    expect(selfProtection('other', 'i-1', { DEVCONTROL_PROD_INSTANCE_ID: INSTANCE } as NodeJS.ProcessEnv)).toBe('unverified');
    expect(selfProtection('other', 'i-1', {} as NodeJS.ProcessEnv)).toBe('unverified');
  });
});

describe('the instance, as read from AWS', () => {
  it('an ordinary idle instance has nothing against it', async () => {
    expect(await refusals({})).toEqual([]);
  });

  const tags = (...list: Array<[string, string]>) => ({ instance: instanceOf(INSTANCE, { Tags: list.map(([Key, Value]) => ({ Key, Value })) }) });
  it.each<[string, FakeAws, string[]]>([
    ['protect tag, any case and value', tags(['DevControl:Protect', 'false']), ['protected']],
    ["DevControl's own tag", tags(['App', 'DevControl']), ['not_allowed']],
    ['stopped', { instance: instanceOf(INSTANCE, { State: { Name: 'stopped' } }) }, ['already_stopped']],
    ['pending', { instance: instanceOf(INSTANCE, { State: { Name: 'pending' } }) }, ['not_running']],
    ['no state', { instance: instanceOf(INSTANCE, { State: undefined }) }, ['not_running']],
    ['Auto Scaling tag', tags(['aws:autoscaling:groupName', 'g']), ['managed_instance']],
    ['Auto Scaling membership', { asgMembers: [INSTANCE] }, ['managed_instance']],
    ['EKS node', tags(['kubernetes.io/cluster/x', 'owned']), ['managed_instance']],
    ['load balancer target', { targets: [INSTANCE] }, ['behind_load_balancer']],
    ['load balancers unreadable (Q9)', { fail: { DescribeTargetGroupsCommand: 'AccessDenied' } }, ['topology_unreadable']],
    ['Spot', { instance: instanceOf(INSTANCE, { InstanceLifecycle: 'spot' }) }, ['not_stoppable']],
    ['instance-store root', { instance: instanceOf(INSTANCE, { RootDeviceType: 'instance-store' }) }, ['not_stoppable']],
    ['instance-store disks (Q8)', { instanceStorage: true }, ['instance_store']],
    ['instance type unreadable', { fail: { DescribeInstanceTypesCommand: 'AccessDenied' } }, ['instance_store_unreadable']],
    ['no root volume', { instance: instanceOf(INSTANCE, { BlockDeviceMappings: [] }) }, ['no_root_volume']],
    ['root volume unreadable', { fail: { DescribeVolumesCommand: 'Throttling' } }, ['root_volume_unreadable']],
    ['CPU above the threshold since', { metrics: { cpu: { values: [1, 60] } } }, ['became_active']],
    ['network above the threshold since, over a day', { metrics: { net_in: { values: Array(12).fill(5e9) } } }, ['became_active']],
    ['metrics missing', { metrics: { net_out: { values: [] } } }, ['activity_unreadable']],
    ['metrics refused', { metrics: { cpu: { values: [], status: 'Forbidden' } } }, ['activity_unreadable']],
    ['gone', { instance: null }, ['instance_not_found']],
    ['gone (AWS says so)', { fail: { DescribeInstancesCommand: 'InvalidInstanceID.NotFound' } }, ['instance_not_found']],
    ['unreadable', { fail: { DescribeInstancesCommand: 'UnauthorizedOperation' } }, ['instance_unreadable']],
  ])('%s', async (_name, aws, expected) => {
    expect(await refusals(aws)).toEqual(expected);
  });

  it('tells an auto-assigned address from an Elastic IP', async () => {
    const eni = (IpOwnerId: string) => ({ instance: instanceOf(INSTANCE, { PublicIpAddress: '203.0.113.5', NetworkInterfaces: [{ Association: { PublicIp: '203.0.113.5', IpOwnerId } }] }) });
    const facts = async (aws: FakeAws) => ((await read(aws)) as { facts: InstanceFacts }).facts;
    expect(await facts(eni('amazon'))).toMatchObject({ autoAssignedPublicIp: true, elasticIp: false });
    expect(await facts(eni('123456789012'))).toMatchObject({ autoAssignedPublicIp: false, elasticIp: true });
  });

  it('logs an AWS failure without its text', async () => {
    await read({ fail: { DescribeInstancesCommand: 'UnauthorizedOperation' } });
    const logged = (console.error as jest.Mock).mock.calls.flat().join(' ');
    expect(logged).toContain('[Remediation] instance read failed');
    expect(logged).not.toContain('AWS text that must never be shown');
  });
});

describe('the workspace', () => {
  const ok: WorkspaceFacts = {
    approvalsEnabled: true, executionEnabled: true, planEligible: true, allowlisted: true, workspaceOpen: true, paused: false, approvalStatus: 'approved', approvalExpired: false, epochMatches: true, approverRole: 'admin',
    connectionMatches: true, roleReady: true, selfProtection: 'clear', findingEligible: true, findingUnchanged: true, regionSupported: true,
  };
  it('passes only when every fact does', () => {
    expect(judgeWorkspace(ok, 'before_snapshot')).toEqual([]);
  });
  it.each<[Partial<WorkspaceFacts>, string]>([
    [{ approvalsEnabled: false }, 'approvals_disabled'], [{ executionEnabled: false }, 'execution_disabled'], [{ planEligible: false }, 'plan_not_eligible'], [{ allowlisted: false }, 'not_allowlisted'], [{ workspaceOpen: false }, 'workspace_closed'], [{ paused: true }, 'paused'],
    [{ paused: null }, 'paused'], [{ epochMatches: false }, 'approval_not_usable'], [{ paused: true, epochMatches: false }, 'paused'], [{ paused: null, epochMatches: false }, 'paused'], [{ approvalStatus: 'executed' }, 'approval_not_usable'],
    [{ approvalExpired: true }, 'approval_expired'], [{ approverRole: 'member' }, 'approver_not_allowed'], [{ approverRole: null }, 'approver_not_allowed'],
    [{ connectionMatches: false }, 'connection_changed'], [{ roleReady: false }, 'role_not_ready'], [{ selfProtection: 'unverified' }, 'not_allowed'],
    [{ findingEligible: false }, 'finding_not_eligible'], [{ findingUnchanged: false }, 'finding_changed'], [{ regionSupported: false }, 'region_not_supported'],
  ])('%p -> %s, in both passes', (change, code) => {
    expect(judgeWorkspace({ ...ok, ...change }, 'before_snapshot')).toEqual([code]);
    if (code !== 'approval_expired' && code !== 'approval_not_usable') {
      expect(judgeWorkspace({ ...ok, approvalStatus: 'executing', ...change }, 'before_stop')).toEqual([code]);
    }
  });
  it('the second pass needs the approval in use, and AWS taking past 24 hours over the snapshot does not expire it', () => {
    expect(judgeWorkspace({ ...ok, approvalStatus: 'executing', approvalExpired: true }, 'before_stop')).toEqual([]);
    expect(judgeWorkspace(ok, 'before_stop')).toEqual(['approval_not_usable']);
  });
});

describe('against what was approved', () => {
  it('a restart, resize or new root disk is a change; a higher risk needs a new approval', async () => {
    const { facts } = (await read()) as { facts: InstanceFacts };
    const approved = { instanceType: facts.instanceType, launchTime: facts.launchTime, rootVolumeId: 'vol-0123456789abcdef0', riskLevel: 'low' as const };
    expect(judgeAgainstApproval(approved, facts, 'low')).toEqual([]);
    expect(judgeAgainstApproval({ ...approved, instanceType: 't3.large' }, facts, 'low')).toEqual(['instance_changed']);
    expect(judgeAgainstApproval({ ...approved, launchTime: '2026-10-02T00:00:00.000Z' }, facts, 'low')).toEqual(['instance_changed']);
    expect(judgeAgainstApproval({ ...approved, rootVolumeId: 'vol-0aaaaaaaaaaaaaaaa' }, facts, 'low')).toEqual(['instance_changed']);
    expect(judgeAgainstApproval({ ...approved, launchTime: null }, { ...facts, launchTime: null }, 'low')).toEqual(['instance_changed']);
    expect(judgeAgainstApproval(approved, facts, 'medium')).toEqual(['risk_changed']);
  });
  it('says what happened in AWS, by pass', () => {
    expect(refusalSentence('protected')).toMatch(/No change was made in AWS\.$/);
    expect(refusalSentence('protected', 'before_stop')).toMatch(/A snapshot of the root disk was made and is kept .* The instance was not stopped\.$/);
  });
});

describe('evidence', () => {
  it('has no price, account number, ARN or email, and hashes by content', async () => {
    const { facts } = (await read()) as { facts: InstanceFacts };
    const evidence = buildEvidence({
      region: 'us-east-1', instanceId: INSTANCE, accountNickname: 'Sandbox', facts, risk: { level: 'low', reasons: [] },
      finding: { id: 'f', ruleVersion: 2, evaluatedAt: 'x', windowStart: undefined, windowEnd: undefined, worst: undefined },
    });
    expect(evidence.savings).toEqual({ state: 'no_price', reason: 'ec2_pricing_not_available' });
    expect(evidence).toMatchObject({ instance: { root_volume: { size_gb: 30 } }, tags: { owner: 'platform', environment: 'dev', team: null } });
    expect(JSON.stringify(evidence)).not.toMatch(/\d{12}|arn:|@|\$/);
    expect(canonicalJson({ b: 1, a: [{ d: null, c: 'x' }] })).toBe('{"a":[{"c":"x","d":null}],"b":1}');
    expect(evidenceHash({ a: 1, b: 2 }).equals(evidenceHash({ b: 2, a: 1 }))).toBe(true);
    expect(evidenceHash({ a: 1 }).equals(evidenceHash({ a: 2 }))).toBe(false);
  });
});

describe('source rules', () => {
  const src = path.join(__dirname, '../../..');
  const files = [
    ...['evidence.ts', 'instance-read.ts', 'prechecks.ts', 'risk.ts', 'service.ts'].map((f) => `services/remediation-approvals/${f}`),
    'repositories/remediation-approvals.repository.ts', 'routes/remediation-approvals.routes.ts', 'config/remediation-approvals.ts',
  ];
  const text = (f: string) => fs.readFileSync(path.join(src, f), 'utf8');

  it('the list is every file of the module', () => {
    expect(fs.readdirSync(path.join(src, 'services/remediation-approvals')).filter((f) => f.endsWith('.ts')).sort())
      .toEqual(['evidence.ts', 'instance-read.ts', 'prechecks.ts', 'risk.ts', 'service.ts']);
  });
  it('constructs only read commands, deletes nothing, writes no audit log and reads no price', () => {
    for (const f of files) {
      for (const [, command] of text(f).matchAll(/new (\w+Command)\(/g)) expect(command).toMatch(/^(Describe|Get|List)/);
      expect(text(f)).not.toMatch(/DELETE FROM|audit_logs|potential_savings|estimated_savings/);
    }
  });
  it('only the apply route and the runner call the claims', () => {
    const callers = (fs.readdirSync(src, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && !f.includes('__tests__') && f !== path.join('services', 'remediation-approvals', 'service.ts'))
      .filter((f) => /\bclaimApproval\b|\bclaimStep\b/.test(text(f)));
    expect(callers.sort()).toEqual(['routes/remediation-approvals.routes.ts', 'services/remediation-execution/runner.ts']);
  });
  it('the confirm length is the approved 4', () => {
    expect(HIGH_RISK_CONFIRM_CHARACTERS).toBe(4);
  });
});
