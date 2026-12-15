/**
 * Compute Optimizer PR-2, founder ruling D2 (N-3): computeOptimizerCallDecision is the ONE
 * place that decides whether DevControl may call AWS Compute Optimizer for a role. v2-ready
 * (call) requires ALL THREE: the role implements contract 2 (so the Compute Optimizer inline
 * policy matches), SecurityAudit attached, ViewOnlyAccess attached. Anything else is not
 * v2-ready. A known v1 role with both managed policies is update_required (D3, no call); no
 * usable compare is unknown_role (D3, no call).
 *
 * Every combination of the three inline verdicts x SecurityAudit x ViewOnlyAccess x
 * ReadOnlyAccess is decided here against an independent statement of the rule. Pure.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  COMPUTE_OPTIMIZER_CALL_DECISIONS,
  computeOptimizerCallDecision,
  computeOptimizerRoleKey,
  savedContractStatus,
  type PolicyCompareResult,
} from '../connect-policy-compare';
import { computeOptimizerView } from '../compute-optimizer-readiness';

const VERDICTS = ['matches', 'missing', 'differs', 'unreadable'] as const;
const ATTACHED = ['attached', 'missing'] as const;

const compare = (overrides: Record<string, unknown> = {}) => ({
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches', ...overrides,
}) as PolicyCompareResult;

/** The rule restated without the code's helpers (role contract manifest: v1 = ReadExtras; v2 = all three). */
function expected(c: { readExtras: string; computeOptimizerRead: string; denyExtras: string; sa: string; voa: string; roa: boolean }): string {
  const managed = c.sa === 'attached' && c.voa === 'attached';
  // L-1 (D7): an inline policy that could not be read is unknown evidence, whatever else is attached.
  if ([c.readExtras, c.computeOptimizerRead, c.denyExtras].includes('unreadable')) return 'unknown_role';
  const v2 = c.readExtras === 'matches' && c.computeOptimizerRead === 'matches' && c.denyExtras === 'matches';
  if (v2) return managed ? 'call' : 'not_capable';
  if (c.roa) return 'not_capable';
  const v1 = c.readExtras === 'matches' && c.computeOptimizerRead === 'missing' && c.denyExtras === 'missing';
  if (v1) return managed ? 'update_required' : 'not_capable';
  return 'not_capable';
}

describe('D2: the decision over every combination', () => {
  const cases: Array<[string, string, string, string, string, boolean]> = [];
  for (const readExtras of VERDICTS) for (const computeOptimizerRead of VERDICTS) for (const denyExtras of VERDICTS)
    for (const sa of ATTACHED) for (const voa of ATTACHED) for (const roa of [false, true])
      cases.push([readExtras, computeOptimizerRead, denyExtras, sa, voa, roa]);

  it(`all ${cases.length} combinations match the rule; only contract 2 with SecurityAudit AND ViewOnlyAccess is "call"`, () => {
    const calls: string[] = [];
    for (const [readExtras, computeOptimizerRead, denyExtras, sa, voa, roa] of cases) {
      const got = computeOptimizerCallDecision(compare({ readExtras, computeOptimizerRead, denyExtras, securityAudit: sa, viewOnlyAccess: voa, readOnlyAccess: roa }));
      expect([readExtras, computeOptimizerRead, denyExtras, sa, voa, roa, got]).toEqual([readExtras, computeOptimizerRead, denyExtras, sa, voa, roa, expected({ readExtras, computeOptimizerRead, denyExtras, sa, voa, roa })]);
      if (got === 'call') calls.push(`${sa}/${voa}/${roa}`);
    }
    expect(calls.sort()).toEqual(['attached/attached/false', 'attached/attached/true']);
  });

  it('each of the three inputs alone turns "call" off', () => {
    expect(computeOptimizerCallDecision(compare())).toBe('call');
    expect(computeOptimizerCallDecision(compare({ computeOptimizerRead: 'missing' }))).not.toBe('call');
    expect(computeOptimizerCallDecision(compare({ computeOptimizerRead: 'differs' }))).not.toBe('call');
    expect(computeOptimizerCallDecision(compare({ securityAudit: 'missing' }))).toBe('not_capable');
    expect(computeOptimizerCallDecision(compare({ viewOnlyAccess: 'missing' }))).toBe('not_capable');
    expect(computeOptimizerCallDecision(compare({ securityAudit: 'unknown' }))).toBe('not_capable');
  });

  it('a known v1 role is update_required only with both managed policies; ReadOnlyAccess ("capable") is never v2-ready', () => {
    const v1 = { computeOptimizerRead: 'missing', denyExtras: 'missing' };
    expect(computeOptimizerCallDecision(compare(v1))).toBe('update_required');
    expect(computeOptimizerCallDecision(compare({ ...v1, securityAudit: 'missing' }))).toBe('not_capable');
    expect(computeOptimizerCallDecision(compare({ ...v1, viewOnlyAccess: 'missing' }))).toBe('not_capable');
    expect(computeOptimizerCallDecision(compare({ ...v1, readOnlyAccess: true }))).toBe('not_capable');
  });

  describe('L-1 (D7): an inline policy that could not be read is "Couldn\'t check", never "policies incomplete"', () => {
    const view = (c: PolicyCompareResult) => computeOptimizerView({ policyResult: c, stored: null, region: 'us-east-1', gateOn: false, offered: 1 });

    it.each(['readExtras', 'computeOptimizerRead', 'denyExtras'])(
      'ReadOnlyAccess + SecurityAudit + ViewOnlyAccess, %s unreadable (timeout, AccessDenied, any read error): unknown_role, couldnt_check, no call',
      (field) => {
        const c = compare({ readOnlyAccess: true, [field]: 'unreadable' });
        expect(computeOptimizerCallDecision(c)).toBe('unknown_role');
        expect(view(c)).toMatchObject({ permission: 'unknown_role', readiness: 'unknown_role', messageKey: 'couldnt_check' });
        expect(view(c).messageKey).not.toBe('policies_incomplete');
        // The PR-1b standing is unchanged by this fix (still "capable"): only the Compute Optimizer decision moved.
        expect(savedContractStatus(c)).toBe('capable');
      }
    );

    it('the reviewer\'s case (ReadExtras + ComputeOptimizerRead match, DenyExtras unreadable, ReadOnlyAccess): Couldn\'t check', () => {
      const c = compare({ readOnlyAccess: true, readExtras: 'matches', computeOptimizerRead: 'matches', denyExtras: 'unreadable' });
      expect(view(c)).toMatchObject({ permission: 'unknown_role', messageKey: 'couldnt_check' });
    });

    it('unreadable with a managed policy missing, or beside a policy that differs: still Couldn\'t check', () => {
      expect(computeOptimizerCallDecision(compare({ readOnlyAccess: true, denyExtras: 'unreadable', securityAudit: 'missing' }))).toBe('unknown_role');
      expect(computeOptimizerCallDecision(compare({ readOnlyAccess: true, denyExtras: 'unreadable', readExtras: 'differs' }))).toBe('unknown_role');
    });

    it.each([
      ['ReadOnlyAccess, every policy read, DenyExtras missing', { readOnlyAccess: true, denyExtras: 'missing' }],
      ['ReadOnlyAccess, every policy read, ComputeOptimizerRead missing', { readOnlyAccess: true, computeOptimizerRead: 'missing' }],
      ['no ReadOnlyAccess, every policy read, DenyExtras missing', { denyExtras: 'missing' }],
    ])('%s: incomplete (not_capable, policies_incomplete), unchanged', (_label, overrides) => {
      const c = compare(overrides);
      expect(computeOptimizerCallDecision(c)).toBe('not_capable');
      expect(view(c)).toMatchObject({ permission: 'not_capable', readiness: 'not_capable', messageKey: 'policies_incomplete' });
    });
  });

  it('D3: no usable compare is unknown_role', () => {
    expect(computeOptimizerCallDecision(null)).toBe('unknown_role');
    expect(computeOptimizerCallDecision(undefined)).toBe('unknown_role');
    expect(computeOptimizerCallDecision({ unreadable: true } as PolicyCompareResult)).toBe('unknown_role');
    expect(computeOptimizerCallDecision({ ...compare(), unreadable: undefined } as unknown as PolicyCompareResult)).toBe('unknown_role');
    expect(computeOptimizerCallDecision(compare({ denyExtras: undefined }))).toBe('unknown_role');
    expect(computeOptimizerCallDecision(compare({ computeOptimizerRead: 'bogus' }))).toBe('unknown_role');
  });

  it('B3: a #416-era saved "2" (no DenyExtras verdict) is unknown; the stored scalar never decides', () => {
    const saved416 = { ...compare({ denyExtras: undefined }), roleContractVersion: 2 } as unknown as PolicyCompareResult;
    expect(computeOptimizerCallDecision(saved416)).toBe('unknown_role');
    const savedV1Scalar = { ...compare(), roleContractVersion: 1 } as unknown as PolicyCompareResult;
    expect(computeOptimizerCallDecision(savedV1Scalar)).toBe('call');
  });

  it('the decisions are exactly the four the readiness model knows', () => {
    expect([...COMPUTE_OPTIMIZER_CALL_DECISIONS].sort()).toEqual(['call', 'not_capable', 'unknown_role', 'update_required']);
  });
});

describe('the role key (D5: an AccessDenied hold ends when the role changes)', () => {
  it('fixed words only; changes with the contract and each managed policy; unknown without a usable compare', () => {
    expect(computeOptimizerRoleKey(compare())).toBe('contract:2;sa:1;voa:1;roa:0');
    expect(computeOptimizerRoleKey(compare({ computeOptimizerRead: 'missing', denyExtras: 'missing' }))).toBe('contract:1;sa:1;voa:1;roa:0');
    const keys = new Set([
      compare(), compare({ securityAudit: 'missing' }), compare({ viewOnlyAccess: 'missing' }), compare({ readOnlyAccess: true }),
      compare({ computeOptimizerRead: 'missing', denyExtras: 'missing' }),
    ].map(computeOptimizerRoleKey));
    expect(keys.size).toBe(5);
    expect(computeOptimizerRoleKey(null)).toBe('unknown');
    expect(computeOptimizerRoleKey({ unreadable: true } as PolicyCompareResult)).toBe('unknown');
    expect(computeOptimizerRoleKey(compare())).not.toMatch(/arn:|\d{12}/);
  });
});

describe('B3 static guard: PR-2 code never decides from the stored contract scalar', () => {
  const ROOT = join(__dirname, '..', '..');
  const FILES = [
    'services/compute-optimizer-readiness.ts',
    'services/compute-optimizer-scan-read.ts',
    'services/compute-optimizer-ec2-source.ts',
    'services/ec2-rightsizing-evaluation.ts',
  ];
  it.each(FILES)('%s reads neither roleContractVersion nor policy_contract_version', (file) => {
    const code = readFileSync(join(ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    expect(code).not.toMatch(/roleContractVersion\b|policy_contract_version/);
  });

  it('the decision function itself reads only savedVerdicts and the managed-policy fields', () => {
    const src = readFileSync(join(ROOT, 'services/connect-policy-compare.ts'), 'utf8');
    const body = src.slice(src.indexOf('export function computeOptimizerCallDecision'), src.indexOf('export function computeOptimizerRoleKey'));
    expect(body).toContain('savedVerdicts(compare)');
    expect(body).not.toMatch(/\.roleContractVersion|policy_contract_version|contractVersion/);
  });
});
