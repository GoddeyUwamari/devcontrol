/**
 * C4b-on ON-7 with the gate on (a test spy only), over the real routes and a real database:
 *   - GET /cost-recommendations/stats `ec2_rightsizing` (FD-5): plan, owner, readiness, hold, dates;
 *   - the `connect` links and the plan condition on GET /aws/accounts/checks;
 *   - the served run: its rightsizing state on both routes, and its values after a downgrade.
 * No AWS call is made. Placeholders only.
 */
import awsRoutes from '../aws.routes';
import costRecommendationsRoutes from '../cost-recommendations.routes';
import * as rightsizingRule from '../../config/ec2-rightsizing-rule';
import { getImplementedOptimizationRules, ISSUE_EC2_AWS_IDLE, ISSUE_EC2_RIGHTSIZING } from '../../config/optimization-rules';
import * as roleTemplate from '../../services/customer-role-template';
import * as launchStack from '../../services/launch-stack';
import * as accountsRepository from '../../repositories/aws-accounts.repository';
import * as checksRepository from '../../repositories/aws-connection-checks.repository';
import * as subscriptionMiddleware from '../../middleware/subscription.middleware';
import costOptimizationService, { type DetectorObservation } from '../../services/cost-optimization.service';
import { computeOptimizerRoleKey, type PolicyCompareResult } from '../../services/connect-policy-compare';
import type { StoredComputeOptimizerReadiness } from '../../services/compute-optimizer-readiness';
import { connectPlaceholderAccount, removePlaceholderAccounts } from '../../services/__tests__/helpers/scan-source';
import { createRoleGateHarness, type Role, type RoleGateOrg } from './role-gate-harness';

const h = createRoleGateHarness('c4b-on7');
const V2 = {
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 2, computeOptimizerRead: 'matches', denyExtras: 'matches',
} as unknown as PolicyCompareResult;
const UNREADABLE = { unreadable: true } as unknown as PolicyCompareResult;
const CHECKED_AT = '2026-12-31T08:00:00.000Z';
const POLICY_AT = '2026-12-30T07:00:00.000Z';
const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

let org: RoleGateOrg;
let accountRowId: string;

beforeAll(async () => {
  await h.listen((app) => {
    app.use('/api/aws', awsRoutes);
    app.use('/api/cost-recommendations', costRecommendationsRoutes);
  });
});
afterAll(async () => {
  await h.close(async (orgIds) => {
    for (const table of ['cost_recommendations', 'cost_analysis_runs']) await h.pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds]);
    await removePlaceholderAccounts(h.pool, orgIds);
  });
});
beforeEach(async () => {
  for (const method of ['error', 'warn', 'log'] as const) jest.spyOn(console, method).mockImplementation(() => {});
  jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(true);
  org = await h.buildOrg();
  await connectPlaceholderAccount(h.pool, org.orgId);
  accountRowId = (await h.pool.query(`SELECT id FROM aws_accounts WHERE org_id = $1`, [org.orgId])).rows[0].id;
});
afterEach(() => jest.restoreAllMocks());

const GONE = Object.assign(new Error('connection terminated'), { code: '57P01' });
const onPlan = (tier: string, billing = 'healthy') =>
  h.pool.query(`UPDATE organizations SET subscription_tier = $2, billing_lifecycle_state = $3 WHERE id = $1`, [org.orgId, tier, billing]);
async function saved(policy: PolicyCompareResult | null, readiness: Partial<StoredComputeOptimizerReadiness> | null = null) {
  const stored = readiness && {
    v: 1, checked_at: CHECKED_AT, trigger: 'scan', permission: 'v2_ready', role_key: computeOptimizerRoleKey(policy),
    call: 'succeeded', enrollment: 'active', readiness: 'available', failure: null, hold: null, ...readiness,
  };
  await h.pool.query(
    `INSERT INTO aws_connection_checks (aws_account_id, organization_id, policy_result, policy_checked_at, compute_optimizer_readiness) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (aws_account_id) DO UPDATE SET policy_result = EXCLUDED.policy_result, policy_checked_at = EXCLUDED.policy_checked_at, compute_optimizer_readiness = EXCLUDED.compute_optimizer_readiness`,
    [accountRowId, org.orgId, policy && JSON.stringify(policy), POLICY_AT, stored && JSON.stringify(stored)]
  );
}
async function openFinding(id: string, issue: string, evaluatedAt: string | null, status = 'ACTIVE') {
  await h.pool.query(
    `INSERT INTO cost_recommendations (organization_id, resource_id, resource_name, resource_type, issue, description, potential_savings, severity, status, aws_region, metadata)
     VALUES ($1, $2, $2, 'EC2', $3, 'placeholder', 0, 'LOW', $4, 'us-east-1', $5)`,
    [org.orgId, id, issue, status, JSON.stringify(evaluatedAt ? { ec2_rightsizing: { evaluated_at: evaluatedAt } } : {})]
  );
}
async function get(route: string, role: Role = 'owner') {
  const res = await h.sendAs(org.orgId, org[role], 'GET', route);
  const text = await res.text();
  expect(text).not.toContain('123456789012');
  // UUIDs aside: a random one can end in 12 digits.
  expect(text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'uuid')).not.toMatch(/arn:|placeholder-external-id|(?<!\d)\d{12}(?!\d)/);
  return { status: res.status, data: JSON.parse(text).data };
}
const block = async (role: Role = 'owner') => (await get('/cost-recommendations/stats', role)).data.ec2_rightsizing;

describe('/stats ec2_rightsizing', () => {
  it('Pro, available: the whole block', async () => {
    await saved(V2, {});
    await openFinding('i-0aaaaaaaaaaaaaaaa', ISSUE_EC2_RIGHTSIZING, '2026-12-28T08:00:00.000Z');
    await openFinding('i-0bbbbbbbbbbbbbbbb', ISSUE_EC2_AWS_IDLE, '2026-12-29T08:00:00.000Z');
    await openFinding('i-0cccccccccccccccc', ISSUE_EC2_RIGHTSIZING, '2026-12-30T08:00:00.000Z', 'RESOLVED');
    await openFinding('i-0dddddddddddddddd', 'Idle Instance', null);
    expect(await block()).toEqual({
      entitled: true, planHold: null, regionAvailable: true, updatePrompt: false, readiness: 'available', hold: null, failure: null, messageKey: 'available',
      checkedAt: CHECKED_AT, policyCheckedAt: null, owner: true, findingsEvaluatedAt: '2026-12-29T08:00:00.000Z', hiddenFindings: false,
    });
  });

  it('never checked for this role: nothing is guessed', async () => {
    await saved(V2);
    expect(await block()).toMatchObject({ readiness: null, messageKey: 'not_checked', checkedAt: null, hold: null, failure: null, findingsEvaluatedAt: null });
  });

  it('the policies couldn\'t be read: when they were last compared, and no readiness of an earlier role', async () => {
    await saved(UNREADABLE, { role_key: 'another role', hold: { reason: 'access_denied', until: inHours(5) }, failure: 'access_denied' });
    expect(await block()).toMatchObject({ readiness: 'unknown_role', messageKey: 'couldnt_check', policyCheckedAt: POLICY_AT, checkedAt: null, hold: null, failure: null });
  });

  it.each([
    ['not enrolled', { enrollment: 'inactive', readiness: 'not_enrolled' }, 'not_enrolled', 'turn_on_compute_optimizer'],
    ['access denied', { enrollment: 'couldnt_check', readiness: 'couldnt_check', call: 'failed', failure: 'access_denied' }, 'access_denied', 'access_denied_hold'],
    ['a temporary failure', { enrollment: 'couldnt_check', readiness: 'couldnt_check', call: 'failed', failure: 'rate_limited' }, 'transient', 'transient_hold'],
  ] as const)('%s: the hold is served while it runs, never after', async (_name, state, reason, messageKey) => {
    const until = inHours(1);
    await saved(V2, { ...state, hold: { reason, until } });
    expect(await block()).toMatchObject({ hold: { reason, until }, messageKey, failure: 'failure' in state ? state.failure : null });
    await saved(V2, { ...state, hold: { reason, until: inHours(-1) } });
    expect(await block()).toMatchObject({ hold: null, messageKey: reason === 'not_enrolled' ? messageKey : 'couldnt_check' });
  });

  it.each([
    ['Starter', 'starter', 'healthy', null],
    ['Pro with billing on hold', 'pro', 'restricted', 'payment'],
  ])('%s: not entitled, no readiness detail; hidden findings are a yes or no', async (_name, tier, billing, planHold) => {
    await onPlan(tier, billing);
    await saved(V2, { failure: 'access_denied', hold: { reason: 'access_denied', until: inHours(5) } });
    const readiness = jest.spyOn(checksRepository, 'readComputeOptimizerReadinessOrNull');
    const none = {
      entitled: false, planHold, regionAvailable: true, updatePrompt: false, readiness: null, hold: null, failure: null, messageKey: 'plan',
      checkedAt: null, policyCheckedAt: null, owner: true, findingsEvaluatedAt: null, hiddenFindings: false,
    };
    await openFinding('i-0aaaaaaaaaaaaaaaa', ISSUE_EC2_RIGHTSIZING, CHECKED_AT, 'DISMISSED');
    expect(await block()).toEqual(none);
    await openFinding('i-0bbbbbbbbbbbbbbbb', ISSUE_EC2_AWS_IDLE, CHECKED_AT);
    await openFinding('i-0cccccccccccccccc', ISSUE_EC2_RIGHTSIZING, CHECKED_AT);
    expect(await block()).toEqual({ ...none, hiddenFindings: true });
    expect(readiness).not.toHaveBeenCalled();
  });

  it('Starter with a v1 role: no readiness and no update prompt, though the role alone gives one (ON-7 review, N-1)', async () => {
    jest.replaceProperty(roleTemplate, 'OFFERED_ROLE_CONTRACT', 2);
    await saved({ ...V2, contractVersion: 1, computeOptimizerRead: 'missing', denyExtras: 'missing' } as unknown as PolicyCompareResult);
    expect(await block()).toMatchObject({ entitled: true, readiness: 'update_required', messageKey: 'update_connection', updatePrompt: true });
    await onPlan('starter');
    expect(await block()).toMatchObject({ entitled: false, readiness: null, messageKey: 'plan', updatePrompt: false, policyCheckedAt: null });
  });

  describe('a plan that can\'t be read is unknown, never a lower plan (ON-7 review, L-2): no block, and the statistics still answer', () => {
    const planReads = { first: 'organizationHasEntitlement', second: 'getOrganizationEntitlement' } as const;
    it.each([
      ['Pro, the first read fails', 'healthy', ['first']],
      ['Pro, both reads fail', 'healthy', ['first', 'second']],
      ['Pro with billing on hold, the read of the hold fails', 'restricted', ['second']],
    ] as const)('%s', async (_name, billing, failing) => {
      await onPlan('pro', billing);
      await saved(V2, {});
      await openFinding('i-0aaaaaaaaaaaaaaaa', ISSUE_EC2_RIGHTSIZING, CHECKED_AT);
      for (const read of failing) jest.spyOn(subscriptionMiddleware, planReads[read]).mockRejectedValue(GONE);
      const { status, data } = await get('/cost-recommendations/stats');
      expect(status).toBe(200);
      expect(data).toHaveProperty('active_recommendations');
      expect(data).not.toHaveProperty('ec2_rightsizing');
    });
    it('the plan became Pro between the two reads: no block', async () => {
      await saved(V2, {});
      await openFinding('i-0aaaaaaaaaaaaaaaa', ISSUE_EC2_RIGHTSIZING, CHECKED_AT);
      jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement').mockResolvedValue(false);
      expect((await get('/cost-recommendations/stats')).data).not.toHaveProperty('ec2_rightsizing');
    });
  });

  it('owner comes from the membership now, not the token (every token here claims owner), and is all that differs', async () => {
    await saved(V2, {});
    const { owner, ...rest } = await block('owner');
    expect(owner).toBe(true);
    for (const role of ['admin', 'member', 'viewer'] as const) expect(await block(role)).toEqual({ ...rest, owner: false });
  });

  it.each([
    ['the connection', () => jest.spyOn(accountsRepository, 'findEligibleAwsAccount')],
    ['the saved checks', () => jest.spyOn(checksRepository, 'readConnectionChecksOrNull')],
    ['the readiness', () => jest.spyOn(checksRepository, 'readComputeOptimizerReadinessOrNull')],
  ])('%s can\'t be read: no block, never a state, and the statistics still answer', async (_name, spy) => {
    await saved(V2, {});
    await openFinding('i-0dddddddddddddddd', 'Idle Instance', null);
    const healthy = (await get('/cost-recommendations/stats')).data;
    spy().mockRejectedValue(new Error('placeholder'));
    const { status, data } = await get('/cost-recommendations/stats');
    const { ec2_rightsizing: _block, ...statistics } = healthy;
    expect(status).toBe(200);
    expect(data).toEqual(statistics);
  });

  it('no connected account: no block', async () => {
    await h.pool.query(`UPDATE aws_accounts SET status = 'disconnected' WHERE org_id = $1`, [org.orgId]);
    expect((await get('/cost-recommendations/stats')).data).not.toHaveProperty('ec2_rightsizing');
  });
});

describe('GET /aws/accounts/checks', () => {
  const view = async () => (await get('/aws/accounts/checks')).data.computeOptimizer;
  it('the links are null while v1 is offered, and what the configuration gives otherwise', async () => {
    await saved(V2, {});
    expect((await view()).connect).toEqual({ stacksUrl: null, templateV2Url: null });
    const links = { stacksUrl: 'https://us-east-1.console.aws.amazon.com/placeholder', templateV2Url: 'https://template-bucket.s3.us-east-1.amazonaws.com/placeholder' };
    jest.spyOn(launchStack, 'templateV2Links').mockReturnValue(links);
    expect((await view()).connect).toEqual(links);
  });

  it('the update prompt needs template v2 offered and the plan, here and in /stats', async () => {
    await saved({ ...V2, contractVersion: 1, computeOptimizerRead: 'missing', denyExtras: 'missing' } as unknown as PolicyCompareResult);
    const prompts = async () => [(await view()).updatePrompt, (await block()).updatePrompt];
    expect(await prompts()).toEqual([false, false]);
    jest.replaceProperty(roleTemplate, 'OFFERED_ROLE_CONTRACT', 2);
    expect(await prompts()).toEqual([true, true]);
    await onPlan('starter');
    expect(await prompts()).toEqual([false, false]);
  });
});

describe('the served run', () => {
  const check = (rule_id: string, issue: string, over: Record<string, unknown> = {}) => ({ rule_id, issue, outcome: 'complete', detected: 0, unknown: 0, ...over });
  const IDLE = check('ec2_idle', 'Idle Instance', { unknown: 2 });
  const RIGHTSIZING_FAILED = check('ec2_rightsizing', ISSUE_EC2_RIGHTSIZING, { outcome: 'failed', failure_reason: 'timeout' });
  const EBS_FAILED = check('ebs_unattached', 'Unattached EBS Volume', { outcome: 'failed', failure_reason: 'permissions' });
  async function storedRun(checks: unknown[], status = 'partial') {
    const { rows } = await h.pool.query(
      `INSERT INTO cost_analysis_runs (organization_id, status, source, initiated_by_user_id, completed_at, error_message, new_count, open_count, failed_detector_count, unknown_resource_count, checks)
       VALUES ($1, $2, 'manual', $3, NOW(), $4, 1, 3, $5, 5, $6) RETURNING *`,
      [org.orgId, status, org.owner, status === 'partial' ? 'PLACEHOLDER: stored text' : null, checks.filter((c: any) => c.outcome === 'failed').length, JSON.stringify(checks)]
    );
    return rows[0];
  }
  const serve = async () => ({
    run: (await get('/cost-recommendations/analysis-runs')).data[0],
    result: (await get('/cost-recommendations/analysis-runs/my-result')).data,
  });

  it('after a downgrade: partial only because of the hidden check is completed, with the counts of the visible checks; the row is untouched', async () => {
    const before = await storedRun([IDLE, RIGHTSIZING_FAILED]);
    const entitled = await serve();
    expect(entitled.run).toMatchObject({ run_state: 'partial', failed_detector_count: 1, unknown_resource_count: 5 });
    expect(entitled.result).toMatchObject({ state: 'partial', checksTotal: 2, checksRan: 1, ec2RightsizingState: null });
    await onPlan('starter');
    const starter = await serve();
    expect(starter.run).toMatchObject({ status: 'completed', run_state: 'completed', error_message: null, failed_detector_count: 0, unknown_resource_count: 2, new_count: 1 });
    expect(starter.run.checks).toEqual([IDLE]);
    expect(starter.result).toMatchObject({ state: 'completed', checksTotal: 1, checksRan: 1, failedChecks: [], unknownResourceCount: 2, newCount: 1, openCount: 3 });
    expect(starter.result).not.toHaveProperty('ec2RightsizingState');
    expect((await h.pool.query(`SELECT * FROM cost_analysis_runs WHERE id = $1`, [before.id])).rows[0]).toEqual(before);
  });

  it('after a downgrade: a run with another failed check stays partial', async () => {
    await storedRun([IDLE, RIGHTSIZING_FAILED, EBS_FAILED]);
    await onPlan('starter');
    const starter = await serve();
    expect(starter.run).toMatchObject({ run_state: 'partial', failed_detector_count: 1 });
    expect(starter.result).toMatchObject({ state: 'partial', checksTotal: 2, checksRan: 1, failedChecks: [{ reason: 'permissions', count: 1 }] });
  });

  it('after a downgrade: a run where every visible check failed is served as failed, in the text of a run with no completed check (ON-7 review, L-3)', async () => {
    const idleFailed = { ...IDLE, unknown: 0, outcome: 'failed', failure_reason: 'timeout' };
    await storedRun([idleFailed, EBS_FAILED, check('ec2_rightsizing', ISSUE_EC2_RIGHTSIZING, { ec2_rightsizing: { state: 'checked' } })]);
    expect((await serve()).result).toMatchObject({ state: 'partial', checksTotal: 3, checksRan: 1 });
    await onPlan('starter');
    const starter = await serve();
    const message = 'None of the cost checks could complete. Try again.';
    expect(starter.run).toMatchObject({ status: 'failed', run_state: 'failed', error_message: message, failed_detector_count: 2 });
    expect(starter.result).toMatchObject({ state: 'failed', checksTotal: 2, checksRan: 0, message, findingsUnchanged: false });
  });

  it('on Pro: 0 of 16 checks ran, 15 failed and Compute Optimizer is off: served as failed; the row is untouched (ON-7 review, L-3b)', async () => {
    const others = getImplementedOptimizationRules().map((rule) => check(rule.id, rule.issue!, { outcome: 'failed', failure_reason: 'timeout' }));
    expect(others).toHaveLength(15);
    const before = await storedRun([...others, check('ec2_rightsizing', ISSUE_EC2_RIGHTSIZING, { ec2_rightsizing: { state: 'not_enrolled' } })]);
    const { run, result } = await serve();
    const message = 'None of the cost checks could complete. Try again.';
    expect(run).toMatchObject({ status: 'failed', run_state: 'failed', error_message: message, failed_detector_count: 15 });
    expect(result).toMatchObject({ state: 'failed', checksTotal: 16, checksRan: 0, failedChecks: [{ reason: 'timeout', count: 15 }], message, findingsUnchanged: false });
    expect((await h.pool.query(`SELECT * FROM cost_analysis_runs WHERE id = $1`, [before.id])).rows[0]).toEqual(before);
  });

  it('the plan can\'t be read: a run whose rightsizing check failed is served as on Pro, never as completed (ON-7 review, L-1)', async () => {
    await storedRun([{ ...IDLE, unknown: 0 }, RIGHTSIZING_FAILED]);
    const onPro = await serve();
    jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement').mockRejectedValue(GONE);
    const unreadable = await serve();
    expect(unreadable).toEqual(onPro);
    expect(unreadable.run).toMatchObject({ status: 'failed', run_state: 'partial', failed_detector_count: 1 });
    expect(unreadable.result).toMatchObject({ state: 'partial', checksTotal: 2, checksRan: 1, failedChecks: [{ reason: 'timeout', count: 1 }], ec2RightsizingState: null });
  });

  describe('POST /analyze and my-result say the same of one run', () => {
    async function both(rightsizing: Partial<DetectorObservation>, downgradeDuring = false, planUnreadable = false, othersFail = false) {
      jest.spyOn(costOptimizationService, 'analyzeAllResources').mockImplementation(async () => {
        if (downgradeDuring) await onPlan('starter');
        if (planUnreadable) jest.spyOn(subscriptionMiddleware, 'organizationHasEntitlement').mockRejectedValue(GONE);
        return {
          observations: [
            othersFail
              ? { issue: 'Idle Instance', success: false, recommendations: [], failureReason: 'timeout' }
              : { issue: 'Idle Instance', success: true, recommendations: [], unknownResourceIds: ['i-0aaaaaaaaaaaaaaaa'] },
            { issue: ISSUE_EC2_RIGHTSIZING, success: true, recommendations: [], ...rightsizing } as DetectorObservation,
          ],
          riRecommendations: [], riSucceeded: !othersFail, homeRegion: 'us-east-1',
        };
      });
      const res = await h.sendAs(org.orgId, org.owner, 'POST', '/cost-recommendations/analyze', {});
      expect(res.status).toBe(200);
      const { data } = (await res.json()) as any;
      const mine = (await get('/cost-recommendations/analysis-runs/my-result')).data;
      expect({ ...data.result, completedAt: null }).toEqual({ ...mine, completedAt: null });
      expect([data.runState, data.unknownResourceCount]).toEqual([mine.state, mine.unknownResourceCount]);
      return data;
    }
    it('an account state', async () => {
      const data = await both({ ec2Rightsizing: { state: 'not_enrolled' } as any });
      expect(data.result).toMatchObject({ state: 'completed', checksTotal: 3, checksRan: 2, ec2RightsizingState: 'not_enrolled' });
    });
    it('the check failed', async () => {
      const data = await both({ success: false, failureReason: 'timeout' });
      expect(data).toMatchObject({ runState: 'partial', failedDetectorCount: 1, result: { checksRan: 2, checksTotal: 3, ec2RightsizingState: null } });
    });
    it('the check failed and the plan can\'t be read: still partial (ON-7 review, L-1)', async () => {
      const data = await both({ success: false, failureReason: 'timeout' }, false, true);
      expect(data).toMatchObject({ runState: 'partial', failedDetectorCount: 1, result: { checksRan: 2, checksTotal: 3, failedChecks: [{ reason: 'timeout', count: 1 }], ec2RightsizingState: null } });
    });
    it('the plan changed while the run was going', async () => {
      const data = await both({ success: false, failureReason: 'timeout' }, true);
      expect(data).toMatchObject({ runState: 'completed', failedDetectorCount: 0, unknownResourceCount: 1, result: { checksRan: 2, checksTotal: 2 } });
      expect(data.result).not.toHaveProperty('ec2RightsizingState');
    });
    it('on Pro, every other check failed and Compute Optimizer is off: failed (ON-7 review, L-3b)', async () => {
      const data = await both({ ec2Rightsizing: { state: 'not_enrolled' } as any }, false, false, true);
      expect(data).toMatchObject({ runState: 'failed', failedDetectorCount: 2, result: { state: 'failed', checksRan: 0, checksTotal: 3, message: 'None of the cost checks could complete. Try again.', findingsUnchanged: false } });
    });
    it('the plan changed while the run was going, and only the hidden check completed: failed (ON-7 review, L-3)', async () => {
      const data = await both({ ec2Rightsizing: { state: 'checked' } as any }, true, false, true);
      expect(data).toMatchObject({ runState: 'failed', failedDetectorCount: 2, result: { state: 'failed', checksRan: 0, checksTotal: 2, message: 'None of the cost checks could complete. Try again.', findingsUnchanged: false } });
    });
  });
});
