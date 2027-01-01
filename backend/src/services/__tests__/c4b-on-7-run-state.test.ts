/**
 * C4b-on ON-7, pure: what a run's result says of its EC2 rightsizing check, the served run after a
 * downgrade, the one message for the account now (FD-10) and the template v2 links.
 */
import { buildCostRunResult, RIGHTSIZING_STATE_RAN } from '../cost-run-result';
import { servedRun } from '../cost-finding-visibility';
import { summarizeDetectors, type CostAnalysisCheck } from '../cost-analysis-outcome';
import { ISSUE_EC2_RIGHTSIZING } from '../../config/optimization-rules';
import { computeOptimizerAccountState, computeOptimizerView, type StoredComputeOptimizerReadiness } from '../compute-optimizer-readiness';
import { computeOptimizerRoleKey, type PolicyCompareResult } from '../connect-policy-compare';
import { resetLaunchStackWarnings, templateV2Links } from '../launch-stack';

const resultOf = (checks: CostAnalysisCheck[]) => buildCostRunResult({
  id: 'run', state: 'completed', completedAt: null, checks, newCount: 0, openCount: 0, unknownResourceCount: 0, message: null, findingsUnchanged: false,
});
/** A real scan summary: the low-activity check, and the rightsizing check in `state`. */
const scanned = (state: string) => summarizeDetectors([
  { issue: 'Idle Instance', success: true, recommendations: [] },
  { issue: ISSUE_EC2_RIGHTSIZING, success: true, recommendations: [], ec2Rightsizing: { state } as any },
], true, []).checks;

/** Written out, not read from the code: ON-7 plan §2.1's nine states. */
const RAN = ['checked', 'no_instances', 'active_not_ready'];
const NOT_READ = ['not_enrolled', 'enrollment_pending', 'enrollment_failed', 'not_available_in_region', 'update_connection', 'not_capable'];

describe('the run result', () => {
  it('knows exactly the nine states', () => expect(Object.keys(RIGHTSIZING_STATE_RAN).sort()).toEqual([...RAN, ...NOT_READ].sort()));
  it.each([...RAN.map((state) => [state, true] as const), ...NOT_READ.map((state) => [state, false] as const)])('%s: carried through JSON; counted as run: %s', (state, ran) => {
    const result = JSON.parse(JSON.stringify(resultOf(scanned(state))));
    expect(result).toMatchObject({ ec2RightsizingState: state, checksTotal: 3, checksRan: ran ? 3 : 2 });
  });
  it.each(['placeholder_state', 'toString'])('a state DevControl does not know (%s) is carried, and not counted as run', (state) => {
    expect(resultOf(scanned(state))).toMatchObject({ ec2RightsizingState: state, checksRan: 2 });
  });
  it('a check that recorded no state: null, and not counted as run', () => {
    expect(resultOf([{ rule_id: 'ec2_rightsizing', issue: ISSUE_EC2_RIGHTSIZING, outcome: 'complete', detected: 0, unknown: 0 }])).toMatchObject({ ec2RightsizingState: null, checksRan: 0 });
  });
  it('no rightsizing check: no key at all', () => {
    expect(resultOf([{ rule_id: 'ec2_idle', issue: 'Idle Instance', outcome: 'complete', detected: 0, unknown: 0 }])).not.toHaveProperty('ec2RightsizingState');
  });
});

describe('servedRun', () => {
  const hidden: CostAnalysisCheck = { rule_id: 'ec2_rightsizing', issue: ISSUE_EC2_RIGHTSIZING, outcome: 'failed', detected: 0, unknown: 3 };
  const idle: CostAnalysisCheck = { rule_id: 'ec2_idle', issue: 'Idle Instance', outcome: 'complete', detected: 0, unknown: 1 };
  const run = { run_state: 'partial' as const, checks: [idle, hidden], failed_detector_count: 1, unknown_resource_count: 4 };
  it('the very same run when nothing is hidden: a visible check, no check recorded, no rightsizing check', () => {
    const older = { ...run, checks: null };
    const without = { ...run, checks: [idle] };
    expect([servedRun(run, true), servedRun(older, false), servedRun(without, false)].map((r, i) => r === [run, older, without][i])).toEqual([true, true, true]);
  });
  it.each(['running', 'failed', 'interrupted', 'completed'] as const)('%s never changes', (run_state) => {
    expect(servedRun({ ...run, run_state }, false).run_state).toBe(run_state);
  });
  it('a count that wasn\'t recorded stays null', () => {
    expect(servedRun({ ...run, failed_detector_count: null, unknown_resource_count: null }, false)).toMatchObject({ run_state: 'completed', failed_detector_count: null, unknown_resource_count: null });
  });

  it('partial, and every check it sees failed: failed; unless the plan couldn\'t be read, when the completed check still counts', () => {
    const ran: CostAnalysisCheck = { ...hidden, outcome: 'complete', unknown: 0, ec2_rightsizing: { state: 'checked' } as any };
    const recorded = { ...run, checks: [{ ...idle, outcome: 'failed' as const, unknown: 0 }, ran] };
    expect(servedRun(recorded, false)).toMatchObject({ run_state: 'failed', failed_detector_count: 1 });
    expect(servedRun(recorded, null)).toBe(recorded);
  });

  describe('partial, every other check failed (ON-7 review, L-3b)', () => {
    const only = (state?: string) => ({
      ...run, checks: [{ ...idle, outcome: 'failed' as const, unknown: 0 }, { ...hidden, outcome: 'complete' as const, unknown: 0, ...(state ? { ec2_rightsizing: { state } as any } : {}) }],
    });
    it.each([...NOT_READ, undefined])('the rightsizing check read nothing (%s): failed, on Pro and with an unreadable plan; only the state changes', (state) => {
      for (const visible of [true, null]) expect(servedRun(only(state), visible)).toEqual({ ...only(state), run_state: 'failed' });
    });
    it.each(RAN)('it did run (%s): as recorded', (state) => {
      const recorded = only(state);
      for (const visible of [true, null]) expect(servedRun(recorded, visible)).toBe(recorded);
    });
  });

  describe('the plan couldn\'t be read (null): a gap is never hidden', () => {
    const rightsizing = (over: object): CostAnalysisCheck => ({ ...hidden, outcome: 'complete', unknown: 0, ...over });
    const completed = (check: CostAnalysisCheck) => ({ run_state: 'completed' as const, checks: [{ ...idle, unknown: 0 }, check], failed_detector_count: 0, unknown_resource_count: check.unknown });
    it('a partial run is served as recorded', () => expect(servedRun(run, null)).toBe(run));
    it.each([...NOT_READ, 'active_not_ready', 'placeholder_state', undefined])('a completed run whose check recorded %s is served as recorded', (state) => {
      const recorded = completed(rightsizing(state ? { ec2_rightsizing: { state } } : {}));
      expect(servedRun(recorded, null)).toBe(recorded);
    });
    it('so is one with an instance it couldn\'t check', () => {
      const recorded = completed(rightsizing({ unknown: 1, ec2_rightsizing: { state: 'checked' } }));
      expect(servedRun(recorded, null)).toBe(recorded);
    });
    it.each(['checked', 'no_instances'])('with no gap (%s), the check is left out, as before', (state) => {
      const recorded = completed(rightsizing({ ec2_rightsizing: { state } }));
      expect(servedRun(recorded, null)).toEqual(servedRun(recorded, false));
      expect(servedRun(recorded, null).checks).toHaveLength(1);
    });
  });
});

describe('the one message for the account (FD-10): each state wins over the next', () => {
  const NOW = new Date('2026-12-31T12:00:00.000Z');
  const compare = (over: object = {}) => ({
    unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
    otherAwsManaged: [], otherCount: 0, contractVersion: 2, computeOptimizerRead: 'matches', denyExtras: 'matches', ...over,
  }) as unknown as PolicyCompareResult;
  const V2 = compare();
  const V1 = compare({ contractVersion: 1, computeOptimizerRead: 'missing', denyExtras: 'missing' });
  const NOT_CAPABLE = compare({ securityAudit: 'missing', readExtras: 'missing', computeOptimizerRead: 'missing', denyExtras: 'missing' });
  const UNREADABLE = { unreadable: true } as unknown as PolicyCompareResult;
  const stored = (policy: PolicyCompareResult, over: object): StoredComputeOptimizerReadiness => ({
    v: 1, checked_at: '2026-12-31T08:00:00.000Z', trigger: 'scan', permission: 'v2_ready', role_key: computeOptimizerRoleKey(policy),
    call: 'succeeded', enrollment: 'active', readiness: 'available', failure: null, hold: null, ...over,
  } as StoredComputeOptimizerReadiness);
  const denied = { enrollment: 'couldnt_check', readiness: 'couldnt_check', call: 'failed', failure: 'access_denied', hold: { reason: 'access_denied', until: '2026-12-31T13:00:00.000Z' } };
  const transient = { ...denied, failure: 'timeout', hold: { reason: 'transient', until: '2026-12-31T12:20:00.000Z' } };
  const key = (policyResult: PolicyCompareResult, over: object | null, { entitled = true, region = 'us-east-1' } = {}) => {
    const row = over && stored(policyResult, over);
    const view = computeOptimizerView({ policyResult, stored: row, region, gateOn: true, offered: 1 });
    return computeOptimizerAccountState({ policyResult, stored: row, region, readiness: view.readiness, entitled, now: NOW }).messageKey;
  };
  it.each([
    ['plan, over an unsupported Region', key(V1, denied, { entitled: false, region: 'ca-west-1' }), 'plan'],
    ['Region, over an update', key(V1, denied, { region: 'ca-west-1' }), 'not_available_in_region'],
    ['Region, over a hold', key(V2, denied, { region: 'ca-west-1' }), 'not_available_in_region'],
    ['update, over an access-denied hold', key(V1, denied), 'update_connection'],
    ['policies, over an access-denied hold', key(NOT_CAPABLE, denied), 'policies_incomplete'],
    ['access-denied hold, over couldn\'t check', key(V2, denied), 'access_denied_hold'],
    ['transient hold, over couldn\'t check', key(V2, transient), 'transient_hold'],
    ['couldn\'t check, once the hold is over', key(V2, { ...transient, hold: null }), 'couldnt_check'],
    ['couldn\'t check: unreadable policies, over an old hold', key(UNREADABLE, denied), 'couldnt_check'],
    ['not enrolled', key(V2, { enrollment: 'inactive', readiness: 'not_enrolled' }), 'turn_on_compute_optimizer'],
    ['pending', key(V2, { enrollment: 'pending', readiness: 'enrollment_pending' }), 'turning_on'],
    ['failed', key(V2, { enrollment: 'failed', readiness: 'enrollment_failed' }), 'enrollment_failed'],
    ['still analysing', key(V2, { enrollment: 'active_not_ready', readiness: 'active_not_ready' }), 'still_analysing'],
    ['never checked', key(V2, null), 'not_checked'],
    ['available', key(V2, {}), 'available'],
  ])('%s', (_name, actual, expected) => expect(actual).toBe(expected));
});

describe('the template v2 links', () => {
  const V2_URL = 'https://template-bucket.s3.us-east-1.amazonaws.com/cloudformation/devcontrol-role/v2/devcontrol-role.v2.json';
  const env = (over: object = {}) => ({ CONNECT_LAUNCH_STACK_ENABLED: 'true', CONNECT_TEMPLATE_URL: V2_URL, CONNECT_TEMPLATE_VERSION: '2', ...over }) as unknown as NodeJS.ProcessEnv;
  const NONE = { stacksUrl: null, templateV2Url: null };
  beforeEach(() => {
    resetLaunchStackWarnings();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());
  it('v2 offered and hosted: the locked stack-list link, never quick-create', () => {
    const links = templateV2Links(env(), 2);
    expect(links).toEqual({ stacksUrl: 'https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks?filteringText=DevControl', templateV2Url: V2_URL });
    expect(links.stacksUrl).not.toMatch(/create|ExternalId/);
  });
  it.each([
    ['v2 not offered (today)', env(), 1],
    ['off', env({ CONNECT_LAUNCH_STACK_ENABLED: 'false' }), 2],
    ['misconfigured', env({ CONNECT_TEMPLATE_URL: 'https://example.com/template.json' }), 2],
    ['a v1 template', env({ CONNECT_TEMPLATE_URL: V2_URL.replace(/v2/g, 'v1'), CONNECT_TEMPLATE_VERSION: '1' }), 1],
  ] as const)('%s: both null', (_name, config, offered) => expect(templateV2Links(config, offered)).toEqual(NONE));
});
