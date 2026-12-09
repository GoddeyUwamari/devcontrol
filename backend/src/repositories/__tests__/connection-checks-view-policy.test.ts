/**
 * PR-1b part 2, B1-B3 and B5: what GET /api/aws/accounts/checks serves for the policy compare.
 * connectionChecksView is pure (a saved row in, the view out), so no database is used.
 *
 * The v1 compatibility matrix (pr1b-part2-stage-a.md §4, rows 1-6) for both offered modes:
 * offered 1 (today) and offered 2 (simulated here only, by mocking customer-role-template).
 * Under either, a correct v1 role is never "differs" and nothing served says "outdated".
 */
import type { ConnectionChecksRow, ServedPolicyCheck } from '../aws-connection-checks.repository';
import type { PolicyCompareResult } from '../../services/connect-policy-compare';

const AT = new Date('2026-12-09T09:12:00Z');

function rowWith(policy: PolicyCompareResult | Record<string, unknown>): ConnectionChecksRow {
  return {
    aws_account_id: 'a', organization_id: 'o', role_unique_id: null, role_unique_id_source: null, role_unique_id_recorded_at: null,
    role_replaced_at: null, permission_results: null, permission_checked_at: null, permission_trigger: null,
    policy_result: policy as PolicyCompareResult, policy_checked_at: AT, policy_trigger: 'connect', policy_contract_version: (policy as { contractVersion?: number }).contractVersion ?? null,
    scan_sources: null, scan_sources_job_id: null, scan_sources_at: null, check_again_started_at: null,
    last_attempt_at: null, last_attempt_result: null, last_conclusive_at: null, last_ok_at: null, health_state: null, failing_since: null, lost_at: null, consecutive_role_failures: 0,
  } as unknown as ConnectionChecksRow;
}

/** The repository with the offered template version simulated as `version`. */
function repositoryOffering(version: '1' | '2'): typeof import('../aws-connection-checks.repository') {
  let mod: typeof import('../aws-connection-checks.repository') | undefined;
  jest.isolateModules(() => {
    jest.doMock('../../services/customer-role-template', () => {
      const actual = jest.requireActual('../../services/customer-role-template');
      return { ...actual, CURRENT_TEMPLATE_VERSION: version, OFFERED_ROLE_CONTRACT: actual.CUSTOMER_ROLE_TEMPLATES[version].contractVersion };
    });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('../aws-connection-checks.repository');
  });
  jest.dontMock('../../services/customer-role-template');
  return mod!;
}

const serve = (version: '1' | '2', policy: PolicyCompareResult | Record<string, unknown>): ServedPolicyCheck =>
  repositoryOffering(version).connectionChecksView(rowWith(policy), AT).policyCheck!;

const base = {
  unreadable: false as const, securityAudit: 'attached' as const, viewOnlyAccess: 'attached' as const, readExtras: 'matches' as const,
  readOnlyAccess: false, otherAwsManaged: [] as string[], otherCount: 0, contractVersion: 1,
};
const V1_ROLE = { ...base, computeOptimizerRead: 'missing' as const, denyExtras: 'missing' as const, roleContractVersion: 1 as const };

describe('B1: the served policy compare carries the v2 verdicts, the recomputed contract and status, and the causes', () => {
  it('serves exactly these fields for a readable compare (no policy document, no inline names)', () => {
    const served = serve('1', V1_ROLE);
    expect(served).toEqual({
      unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
      otherAwsManaged: [], otherCount: 0, contractVersion: 1,
      computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 1, contractStatus: 'current', unreadableCause: {},
      checkedAt: AT.toISOString(), trigger: 'connect',
    });
  });

  it('a whole-compare unreadable is unknown, with no verdicts', () => {
    expect(serve('1', { unreadable: true, contractVersion: 1, roleContractVersion: 2 })).toEqual({
      unreadable: true, contractVersion: 1, roleContractVersion: 'unknown', contractStatus: 'unknown', checkedAt: AT.toISOString(), trigger: 'connect',
    });
  });

  it('an unknown saved verdict is served as null, never passed through', () => {
    const served = serve('1', { ...V1_ROLE, computeOptimizerRead: 'outdated', denyExtras: 42 });
    expect(served).toMatchObject({ computeOptimizerRead: null, denyExtras: null, roleContractVersion: 'unknown', contractStatus: 'unknown' });
  });
});

describe.each([
  ['1', { v1: 'current', v2: 'supported' }],
  ['2', { v1: 'supported', v2: 'current' }],
] as const)('the v1 compatibility matrix, offered %s', (version, standing) => {
  const noOutdated = (served: unknown) => expect(JSON.stringify(served)).not.toMatch(/outdated|update/i);

  it('row 1, a correct v1 role: ReadExtras matches, both v2 policies missing, contract 1, never differs', () => {
    const served = serve(version, { ...V1_ROLE, contractVersion: Number(version) });
    expect(served).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 1, contractStatus: standing.v1 });
    expect(JSON.stringify(served)).not.toMatch(/differs/);
    noOutdated(served);
  });

  it('row 2, v1 + ReadOnlyAccess: capable (not v2)', () => {
    const served = serve(version, { ...V1_ROLE, readOnlyAccess: true, roleContractVersion: 'capable' });
    expect(served).toMatchObject({ readOnlyAccess: true, computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 'capable', contractStatus: 'capable' });
    noOutdated(served);
  });

  it('row 2b, pure ReadOnlyAccess (legacy): capable, its own verdicts unchanged', () => {
    const served = serve(version, { ...V1_ROLE, securityAudit: 'missing', viewOnlyAccess: 'missing', readExtras: 'missing', readOnlyAccess: true, roleContractVersion: 'capable' });
    expect(served).toMatchObject({ securityAudit: 'missing', viewOnlyAccess: 'missing', readExtras: 'missing', contractStatus: 'capable' });
  });

  it.each([
    ['row 3, v1 + DevControlComputeOptimizerRead only', 'matches', 'missing'],
    ['row 3b, v1 + DevControlDenyExtras only', 'missing', 'matches'],
  ] as const)('%s: partial, each verdict served', (_row, co, de) => {
    const served = serve(version, { ...V1_ROLE, computeOptimizerRead: co, denyExtras: de, roleContractVersion: 'none' });
    expect(served).toMatchObject({ computeOptimizerRead: co, denyExtras: de, roleContractVersion: 'none', contractStatus: 'partial' });
    noOutdated(served);
  });

  it('row 4, ReadExtras edited: differs', () => {
    expect(serve(version, { ...V1_ROLE, readExtras: 'differs', roleContractVersion: 'none' })).toMatchObject({ readExtras: 'differs', contractStatus: 'differs' });
  });

  it.each([
    ['DevControlComputeOptimizerRead', { computeOptimizerRead: 'differs', denyExtras: 'matches' }],
    ['DevControlDenyExtras', { computeOptimizerRead: 'matches', denyExtras: 'differs' }],
  ] as const)('row 4b, %s edited: its own verdict differs', (_name, over) => {
    expect(serve(version, { ...V1_ROLE, ...over, roleContractVersion: 'none' })).toMatchObject({ ...over, readExtras: 'matches', contractStatus: 'differs' });
  });

  it('row 5, unreadable policies: each verdict unreadable with its stored cause; status unknown', () => {
    const served = serve(version, {
      ...V1_ROLE, readExtras: 'unreadable', computeOptimizerRead: 'unreadable', denyExtras: 'unreadable', roleContractVersion: 'unknown',
      unreadableCause: { readExtras: 'failed', computeOptimizerRead: 'denied', denyExtras: 'failed' },
    });
    expect(served).toMatchObject({ contractStatus: 'unknown', unreadableCause: { readExtras: 'failed', computeOptimizerRead: 'denied', denyExtras: 'failed' } });
  });

  it('row 5b, the whole compare unreadable: unknown', () => {
    expect(serve(version, { unreadable: true, contractVersion: 1 })).toMatchObject({ unreadable: true, contractStatus: 'unknown', roleContractVersion: 'unknown' });
  });

  it('row 6, a compare saved before #416 (no v2 verdicts): unknown, the v2 verdicts null', () => {
    const served = serve(version, base);
    expect(served).toMatchObject({ readExtras: 'matches', computeOptimizerRead: null, denyExtras: null, roleContractVersion: 'unknown', contractStatus: 'unknown' });
  });

  it('a complete v2 role', () => {
    expect(serve(version, { ...V1_ROLE, computeOptimizerRead: 'matches', denyExtras: 'matches', roleContractVersion: 2 }))
      .toMatchObject({ roleContractVersion: 2, contractStatus: standing.v2 });
  });
});

describe('B3: a stored roleContractVersion is never served as is', () => {
  it('a #416-era stored "2" (ReadExtras + Compute Optimizer, no DenyExtras verdict) reads unknown', () => {
    for (const version of ['1', '2'] as const) {
      expect(serve(version, { ...base, computeOptimizerRead: 'matches', roleContractVersion: 2 }))
        .toMatchObject({ computeOptimizerRead: 'matches', denyExtras: null, roleContractVersion: 'unknown', contractStatus: 'unknown' });
    }
  });

  it('a stored scalar that disagrees with the verdicts is replaced by the recomputed one', () => {
    expect(serve('1', { ...V1_ROLE, roleContractVersion: 2 })).toMatchObject({ roleContractVersion: 1, contractStatus: 'current' });
    expect(serve('1', { ...V1_ROLE, computeOptimizerRead: 'matches', roleContractVersion: 2 })).toMatchObject({ roleContractVersion: 'none', contractStatus: 'partial' });
  });
});

describe('B5: the served causes', () => {
  it('only known causes, only for unreadable verdicts', () => {
    const served = serve('1', { ...V1_ROLE, readExtras: 'unreadable', unreadableCause: { readExtras: 'denied', denyExtras: 'failed', computeOptimizerRead: 'whatever' } });
    expect(served).toMatchObject({ unreadableCause: { readExtras: 'denied' } });
    expect((served as { unreadableCause: object }).unreadableCause).toEqual({ readExtras: 'denied' });
  });
});
