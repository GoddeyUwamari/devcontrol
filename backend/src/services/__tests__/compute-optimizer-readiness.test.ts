/**
 * Compute Optimizer PR-2: the readiness model (compute-optimizer-readiness.ts). Pure.
 *   - D5 holds: not enrolled 24 h; AccessDenied until the role changes or 24 h; transient 30 min;
 *     Check again bypasses application holds but respects AWS throttling.
 *   - D7 wording: unknown_role and any AccessDenied are "Couldn't check"; only a known v1 role
 *     (decided without a call) is "update your connection".
 *   - D1: the served view is data only; deliverable is false unless the gate is on AND v2 offered.
 *   - The stored value is read back strictly (never a guess) and carries no AWS text.
 */
import {
  COMPUTE_OPTIMIZER_READINESS,
  HOLD_MS,
  READINESS_MESSAGE_KEY,
  computeOptimizerView,
  heldRead,
  holdFor,
  holdInForce,
  outcomeOfEnrollment,
  outcomeOfRead,
  outcomeWithoutCall,
  parseStoredReadiness,
  readWithoutCall,
  storedReadiness,
  type ReadinessOutcome,
  type StoredComputeOptimizerReadiness,
} from '../compute-optimizer-readiness';
import { computeOptimizerRoleKey, type PolicyCompareResult } from '../connect-policy-compare';

const AT = new Date('2026-12-14T12:00:00.000Z');
const after = (ms: number) => new Date(AT.getTime() + ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const compare = (overrides: Record<string, unknown> = {}) => ({
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches', ...overrides,
}) as PolicyCompareResult;
const V2 = compare();
const V1 = compare({ computeOptimizerRead: 'missing', denyExtras: 'missing' });
const KEY = computeOptimizerRoleKey(V2);

const NOT_ENROLLED: ReadinessOutcome = { call: 'succeeded', enrollment: 'inactive', readiness: 'not_enrolled', failure: null };
const DENIED: ReadinessOutcome = { call: 'access_denied', enrollment: 'couldnt_check', readiness: 'couldnt_check', failure: 'access_denied' };
const failed = (failure: 'rate_limited' | 'timeout' | 'error'): ReadinessOutcome => ({ call: 'failed', enrollment: 'couldnt_check', readiness: 'couldnt_check', failure });
const store = (outcome: ReadinessOutcome, roleKey = KEY) => storedReadiness({ outcome, decision: 'call', roleKey, at: AT, trigger: 'scan' });

describe('D5: the hold each outcome leaves', () => {
  it('not enrolled: 24 hours', () => {
    expect(holdFor(NOT_ENROLLED, AT)).toEqual({ reason: 'not_enrolled', until: after(24 * HOUR).toISOString() });
    expect(HOLD_MS.not_enrolled).toBe(24 * HOUR);
  });
  it('AccessDenied: 24 hours', () => {
    expect(holdFor(DENIED, AT)).toEqual({ reason: 'access_denied', until: after(24 * HOUR).toISOString() });
    expect(HOLD_MS.access_denied).toBe(24 * HOUR);
  });
  it.each(['rate_limited', 'timeout', 'error'] as const)('a transient failure (%s): 30 minutes', (failure) => {
    expect(holdFor(failed(failure), AT)).toEqual({ reason: 'transient', until: after(30 * MIN).toISOString() });
    expect(HOLD_MS.transient).toBe(30 * MIN);
  });
  it('no hold for a success, a no-call outcome or an unrecognized enrollment that answered', () => {
    expect(holdFor(outcomeOfEnrollment('active'), AT)).toBeNull();
    expect(holdFor(outcomeOfEnrollment('active_not_ready'), AT)).toBeNull();
    expect(holdFor(outcomeOfEnrollment('pending'), AT)).toBeNull();
    expect(holdFor(outcomeOfEnrollment('failed'), AT)).toBeNull();
    expect(holdFor(outcomeWithoutCall('update_required'), AT)).toBeNull();
    expect(holdFor(outcomeWithoutCall('unknown_role'), AT)).toBeNull();
    expect(holdFor(outcomeWithoutCall('not_capable'), AT)).toBeNull();
  });
  it('an unrecognized enrollment status (answered, unknown value) is held as transient', () => {
    expect(holdFor(outcomeOfEnrollment('unrecognized'), AT)?.reason).toBe('transient');
  });
});

describe('D5: the hold in force', () => {
  it('not enrolled: the scan is held for 24 hours, not a millisecond more', () => {
    const s = store(NOT_ENROLLED);
    expect(holdInForce(s, after(24 * HOUR - 1), KEY, 'scan')?.reason).toBe('not_enrolled');
    expect(holdInForce(s, after(24 * HOUR), KEY, 'scan')).toBeNull();
  });
  it('AccessDenied: held for the same role for 24 hours; a changed role ends it at once', () => {
    const s = store(DENIED);
    expect(holdInForce(s, after(24 * HOUR - 1), KEY, 'scan')?.reason).toBe('access_denied');
    expect(holdInForce(s, after(24 * HOUR), KEY, 'scan')).toBeNull();
    expect(holdInForce(s, after(MIN), computeOptimizerRoleKey(compare({ readOnlyAccess: true })), 'scan')).toBeNull();
  });
  it('a role change does NOT end a not-enrolled or transient hold (enrollment is the account\'s, throttling is AWS\'s)', () => {
    expect(holdInForce(store(NOT_ENROLLED), after(MIN), 'other', 'scan')?.reason).toBe('not_enrolled');
    expect(holdInForce(store(failed('timeout')), after(MIN), 'other', 'scan')?.reason).toBe('transient');
  });
  it('transient: 30 minutes', () => {
    const s = store(failed('timeout'));
    expect(holdInForce(s, after(30 * MIN - 1), KEY, 'scan')?.reason).toBe('transient');
    expect(holdInForce(s, after(30 * MIN), KEY, 'scan')).toBeNull();
  });
  it('Check again bypasses not-enrolled, AccessDenied and non-throttling transient holds', () => {
    expect(holdInForce(store(NOT_ENROLLED), after(MIN), KEY, 'check_again')).toBeNull();
    expect(holdInForce(store(DENIED), after(MIN), KEY, 'check_again')).toBeNull();
    expect(holdInForce(store(failed('timeout')), after(MIN), KEY, 'check_again')).toBeNull();
    expect(holdInForce(store(failed('error')), after(MIN), KEY, 'check_again')).toBeNull();
  });
  it('Check again respects a hold left by AWS throttling, until it ends', () => {
    const s = store(failed('rate_limited'));
    expect(holdInForce(s, after(MIN), KEY, 'check_again')?.reason).toBe('transient');
    expect(holdInForce(s, after(30 * MIN), KEY, 'check_again')).toBeNull();
  });
  it('nothing stored, or no hold: none in force', () => {
    expect(holdInForce(null, AT, KEY, 'scan')).toBeNull();
    expect(holdInForce(store(outcomeOfEnrollment('active')), AT, KEY, 'scan')).toBeNull();
  });
  it('what a held scan reads: the held state, never a guess', () => {
    const ne = store(NOT_ENROLLED);
    expect(heldRead(ne, ne.hold!)).toEqual({ state: 'not_enrolled' });
    const d = store(DENIED);
    expect(heldRead(d, d.hold!)).toEqual({ state: 'couldnt_check', reason: 'error', accessDenied: true });
    const t = store(failed('rate_limited'));
    expect(heldRead(t, t.hold!)).toEqual({ state: 'couldnt_check', reason: 'rate_limited' });
  });
});

describe('D7: wording families', () => {
  it('only update_required says "update your connection"; unknown_role and couldnt_check say "Couldn\'t check"', () => {
    const update = COMPUTE_OPTIMIZER_READINESS.filter((r) => READINESS_MESSAGE_KEY[r] === 'update_connection');
    expect(update).toEqual(['update_required']);
    expect(READINESS_MESSAGE_KEY.unknown_role).toBe('couldnt_check');
    expect(READINESS_MESSAGE_KEY.couldnt_check).toBe('couldnt_check');
    expect(READINESS_MESSAGE_KEY.not_capable).toBe('policies_incomplete');
    expect(READINESS_MESSAGE_KEY.active_not_ready).toBe('still_analysing');
    expect(READINESS_MESSAGE_KEY.not_available_in_region).toBe('not_available_in_region');
  });
  it('an AccessDenied read is "Couldn\'t check", never update_required', () => {
    expect(outcomeOfRead({ state: 'couldnt_check', reason: 'error', accessDenied: true })).toEqual(DENIED);
    expect(READINESS_MESSAGE_KEY[DENIED.readiness]).toBe('couldnt_check');
  });
  it('the scan\'s no-call reads: v1 -> update_connection, not capable -> not_capable, unknown -> couldn\'t check (error)', () => {
    expect(readWithoutCall('update_required')).toEqual({ state: 'update_connection' });
    expect(readWithoutCall('not_capable')).toEqual({ state: 'not_capable' });
    expect(readWithoutCall('unknown_role')).toEqual({ state: 'couldnt_check', reason: 'error' });
  });
});

describe('outcomes', () => {
  it.each([
    ['active', 'available'], ['active_not_ready', 'active_not_ready'], ['inactive', 'not_enrolled'],
    ['pending', 'enrollment_pending'], ['failed', 'enrollment_failed'], ['unrecognized', 'couldnt_check'],
  ] as const)('enrollment %s -> %s', (enrollment, readiness) => {
    expect(outcomeOfEnrollment(enrollment)).toMatchObject({ call: 'succeeded', enrollment, readiness });
  });
  it('the scan\'s reads map to the same readiness', () => {
    expect(outcomeOfRead({ state: 'available', records: [], idleRecords: [], resourceErrorIdentifiers: [], idleResourceErrorIdentifiers: [] }).readiness).toBe('available');
    expect(outcomeOfRead({ state: 'available', enrollment: 'active_not_ready', records: [], idleRecords: [], resourceErrorIdentifiers: [], idleResourceErrorIdentifiers: [] }).readiness).toBe('active_not_ready');
    expect(outcomeOfRead({ state: 'not_enrolled' })).toEqual(NOT_ENROLLED);
    expect(outcomeOfRead({ state: 'enrollment_pending' }).readiness).toBe('enrollment_pending');
    expect(outcomeOfRead({ state: 'enrollment_failed' }).readiness).toBe('enrollment_failed');
    expect(outcomeOfRead({ state: 'couldnt_check', reason: 'timeout' })).toEqual(failed('timeout'));
  });
});

describe('the stored value', () => {
  it('round-trips, fixed words and dates only', () => {
    const s = store(DENIED);
    expect(parseStoredReadiness(JSON.parse(JSON.stringify(s)))).toEqual(s);
    expect(JSON.stringify(s)).not.toMatch(/arn:|\d{12}|not authorized/);
    expect(s).toMatchObject({ v: 1, permission: 'v2_ready', role_key: KEY, trigger: 'scan' });
  });
  it.each([
    ['a wrong version', { v: 2 }],
    ['an unknown readiness', { readiness: 'maybe' }],
    ['an unknown enrollment', { enrollment: 'Active' }],
    ['an unknown failure', { failure: 'permissions' }],
    ['a bad date', { checked_at: 'yesterday' }],
    ['an unknown hold', { hold: { reason: 'forever', until: AT.toISOString() } }],
    ['a hold without an end', { hold: { reason: 'transient' } }],
    ['a long role key', { role_key: 'x'.repeat(129) }],
    ['an unknown trigger', { trigger: 'cron' }],
  ])('%s is read as nothing stored', (_label, change) => {
    expect(parseStoredReadiness({ ...store(DENIED), ...change })).toBeNull();
  });
  it('non-objects are nothing stored', () => {
    for (const value of [null, undefined, 'x', 1, []]) expect(parseStoredReadiness(value)).toBeNull();
  });
});

describe('D1: the served view', () => {
  const view = (over: Partial<Parameters<typeof computeOptimizerView>[0]> = {}) =>
    computeOptimizerView({ policyResult: V2, stored: null, region: 'us-east-1', gateOn: false, offered: 1, ...over });

  it('production today (gate off, v1 offered): never deliverable, never an update prompt, even for a v1 role', () => {
    expect(view({ policyResult: V1 })).toEqual({
      deliverable: false, permission: 'update_required', regionAvailable: true, updatePrompt: false,
      readiness: 'update_required', enrollment: null, messageKey: 'update_connection', checkedAt: null,
    });
    expect(view({ policyResult: V1, gateOn: true }).deliverable).toBe(false);
    expect(view({ policyResult: V1, offered: 2 }).deliverable).toBe(false);
  });

  it('C4b-on (gate on and v2 offered): a known v1 role gets the update prompt; v2-ready, unknown and not capable do not', () => {
    const on = { gateOn: true, offered: 2 as const };
    expect(view({ ...on, policyResult: V1 })).toMatchObject({ deliverable: true, updatePrompt: true, permission: 'update_required' });
    expect(view({ ...on, policyResult: V2 }).updatePrompt).toBe(false);
    expect(view({ ...on, policyResult: null })).toMatchObject({ updatePrompt: false, permission: 'unknown_role', readiness: 'unknown_role', messageKey: 'couldnt_check' });
    expect(view({ ...on, policyResult: compare({ viewOnlyAccess: 'missing' }) })).toMatchObject({ updatePrompt: false, permission: 'not_capable' });
  });

  it('a home region with no endpoint: not available in this region, no update prompt, whatever the role', () => {
    for (const policyResult of [V1, V2, null]) {
      expect(view({ policyResult, region: 'ca-west-1', gateOn: true, offered: 2 })).toMatchObject({
        regionAvailable: false, updatePrompt: false, readiness: 'not_available_in_region', messageKey: 'not_available_in_region',
      });
    }
  });

  it('v2-ready: the stored readiness for this role, or null; a stored value for another role is not used', () => {
    expect(view()).toMatchObject({ permission: 'v2_ready', readiness: null, messageKey: null, enrollment: null, checkedAt: null });
    const s = store(NOT_ENROLLED);
    expect(view({ stored: s })).toMatchObject({ readiness: 'not_enrolled', enrollment: 'inactive', messageKey: 'turn_on_compute_optimizer', checkedAt: AT.toISOString() });
    expect(view({ stored: store(NOT_ENROLLED, 'contract:2;sa:1;voa:1;roa:1') })).toMatchObject({ readiness: null, checkedAt: null });
  });

  it('a stored readiness never overrides the compare: a v1 role reads update_required whatever was stored', () => {
    const s = store(outcomeOfEnrollment('active'), computeOptimizerRoleKey(V1));
    expect(view({ policyResult: V1, stored: s })).toMatchObject({ readiness: 'update_required', enrollment: null, checkedAt: null });
  });
});
