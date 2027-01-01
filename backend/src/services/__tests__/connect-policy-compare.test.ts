/**
 * The policy-set compare (AWS connect PR D1, CP-D4, CP-D8, D1-D8): canonical
 * comparison of DevControlReadExtras, the verdicts for every role shape, the
 * pagination cap, and that the policy document never leaves the module.
 * Version-aware (Compute Optimizer PR-1): DevControlComputeOptimizerRead's own
 * verdict and the role's contract (a v1 role is contract 1, never "differs").
 * Role contract v2's third inline policy, DevControlDenyExtras (Q5 rulings, Dec 7): its
 * own verdict, the contract read from the three-policy manifest, never from a count.
 * A fake IAM client; no AWS. Placeholders only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GetRolePolicyCommand, ListAttachedRolePoliciesCommand, ListRolePoliciesCommand } from '@aws-sdk/client-iam';
import {
  COMPUTE_OPTIMIZER_POLICY_NAME,
  DENY_EXTRAS_POLICY_NAME,
  ROLE_CONTRACT_STATUSES,
  SUPPORTED_ROLE_CONTRACTS,
  ROLE_CONTRACT_MANIFEST,
  ROLE_CONTRACT_POLICIES,
  MAX_PAGES,
  READ_ONLY_ACCESS_ARN,
  SECURITY_AUDIT_ARN,
  VIEW_ONLY_ACCESS_ARN,
  canonicalPolicy,
  compareRolePolicies,
  computeOptimizerPolicyFingerprint,
  computeOptimizerReadVerdict,
  contractFingerprint,
  contractStatusOf,
  denyExtrasPolicyFingerprint,
  denyExtrasVerdict,
  readExtrasVerdict,
  roleContractFingerprint,
  roleContractManifest,
  roleContractVersionOf,
  roleNameOf,
  savedContractStatus,
  savedRoleContractVersion,
  savedUnreadableCause,
  type ComputeOptimizerReadVerdict,
  type DenyExtrasVerdict,
  type IamSender,
  type PolicyCompareResult,
  type ReadExtrasVerdict,
  type RoleContractStatus,
  type RoleContractVersion,
} from '../connect-policy-compare';
import { CURRENT_TEMPLATE_VERSION, CUSTOMER_ROLE_TEMPLATES, OFFERED_ROLE_CONTRACT } from '../customer-role-template';

const ACCOUNT = '123456789012';
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/DevControlRole`;
const ROOT_POLICY = path.join(__dirname, '../../../../lib/aws/customer-role-inline-policy.json');
const BACKEND_COPY = path.join(__dirname, '../../config/customer-role-inline-policy.json');
const ROOT_CO_POLICY = path.join(__dirname, '../../../../lib/aws/customer-role-co-policy.json');
const BACKEND_CO_COPY = path.join(__dirname, '../../config/customer-role-co-policy.json');
const coPolicy = () => JSON.parse(fs.readFileSync(ROOT_CO_POLICY, 'utf8'));
/** SHA-256 of the canonical DevControlComputeOptimizerRead (role contract v2; re-pinned 2026-12-16: RDS read added, v2 unpublished, before G6). */
const CO_POLICY_FINGERPRINT = 'da0a632e370e337992e709f1bae72769789051228cda8b6ac6131cb13c2faca0';
const ROOT_DENY_EXTRAS = path.join(__dirname, '../../../../lib/aws/customer-role-deny-extras-policy.json');
const BACKEND_DENY_EXTRAS_COPY = path.join(__dirname, '../../config/customer-role-deny-extras-policy.json');
const denyPolicy = () => JSON.parse(fs.readFileSync(ROOT_DENY_EXTRAS, 'utf8'));
/** SHA-256 of the canonical DevControlDenyExtras (role contract v2, Q5 rulings Dec 7; re-pinned 2026-12-19: four Denies added, v2 unpublished, before G6). */
const DENY_EXTRAS_FINGERPRINT = '0996c37bc9d002a5858a6650b92e61fbffd87debc7b8ae9ee5be11e559d8976b';
/** SHA-256 of each contract's canonical three-policy manifest (roleContractManifest). 2 re-pinned 2026-12-16 with the CO policy and 2026-12-19 with DevControlDenyExtras; 1 unchanged. */
const MANIFEST_FINGERPRINT = { 1: '4da56a38ca7717ac4540cea7083baa1496439adee2e598652d96110a3144b401', 2: '4486a4ce90d96a453899ec93b64092e43f77f59790773cfa606ea139684f1464' } as const;

const contract = () => JSON.parse(fs.readFileSync(ROOT_POLICY, 'utf8').split('<ACCOUNT_ID>').join(ACCOUNT));
const encode = (doc: unknown) => encodeURIComponent(JSON.stringify(doc));

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('the contract', () => {
  it('the backend copy is byte-identical to lib/aws/customer-role-inline-policy.json', () => {
    expect(fs.readFileSync(BACKEND_COPY, 'utf8')).toBe(fs.readFileSync(ROOT_POLICY, 'utf8'));
  });

  it('DevControlReadExtras is this exact policy in contracts 1 and 2 (a change to the JSON needs a new contract version and this pin)', () => {
    expect(contractFingerprint()).toBe('691e9547453579c05af11cfcbd975eb08035990755007ae46754df09ca1dd6cf');
  });

  it('B2: the offered contract is the current template\'s (1 today, v2 prepared, not offered); 1 and 2 are both supported', () => {
    expect(CURRENT_TEMPLATE_VERSION).toBe('1');
    expect(OFFERED_ROLE_CONTRACT).toBe(CUSTOMER_ROLE_TEMPLATES[CURRENT_TEMPLATE_VERSION].contractVersion);
    expect(OFFERED_ROLE_CONTRACT).toBe(1);
    expect(SUPPORTED_ROLE_CONTRACTS).toEqual([1, 2]);
    // Every supported contract has a manifest entry, and every manifest entry is supported.
    expect(Object.keys(ROLE_CONTRACT_MANIFEST).map(Number)).toEqual([...SUPPORTED_ROLE_CONTRACTS]);
    expect(ROLE_CONTRACT_STATUSES).toEqual(['current', 'supported', 'partial', 'differs', 'capable', 'unknown']);
  });

  it('the backend copy of DevControlComputeOptimizerRead is byte-identical to lib/aws/customer-role-co-policy.json', () => {
    expect(fs.readFileSync(BACKEND_CO_COPY, 'utf8')).toBe(fs.readFileSync(ROOT_CO_POLICY, 'utf8'));
  });

  it('role contract v2\'s DevControlComputeOptimizerRead is this exact policy (a change needs a new contract version and this pin)', () => {
    expect(computeOptimizerPolicyFingerprint()).toBe(CO_POLICY_FINGERPRINT);
  });

  it('the backend copy of DevControlDenyExtras is byte-identical to lib/aws/customer-role-deny-extras-policy.json', () => {
    expect(fs.readFileSync(BACKEND_DENY_EXTRAS_COPY, 'utf8')).toBe(fs.readFileSync(ROOT_DENY_EXTRAS, 'utf8'));
  });

  it('role contract v2\'s DevControlDenyExtras is this exact policy (a change needs a new contract version and this pin)', () => {
    expect(denyExtrasPolicyFingerprint()).toBe(DENY_EXTRAS_FINGERPRINT);
  });

  it('the manifest: v1 is DevControlReadExtras alone, v2 is all three; each canonical manifest is pinned', () => {
    expect(ROLE_CONTRACT_POLICIES).toEqual(['DevControlReadExtras', 'DevControlComputeOptimizerRead', 'DevControlDenyExtras']);
    expect(ROLE_CONTRACT_MANIFEST).toEqual({ 1: ['DevControlReadExtras'], 2: ['DevControlReadExtras', 'DevControlComputeOptimizerRead', 'DevControlDenyExtras'] });
    const v1 = JSON.parse(roleContractManifest(1));
    const v2 = JSON.parse(roleContractManifest(2));
    expect(v1.map(([name, doc]: [string, string | null]) => [name, doc === null])).toEqual([['DevControlReadExtras', false], ['DevControlComputeOptimizerRead', true], ['DevControlDenyExtras', true]]);
    expect(v2.map(([name, doc]: [string, string | null]) => [name, doc === null])).toEqual([['DevControlReadExtras', false], ['DevControlComputeOptimizerRead', false], ['DevControlDenyExtras', false]]);
    // v1's DevControlReadExtras entry is v2's, unchanged.
    expect(v2[0]).toEqual(v1[0]);
    expect(roleContractFingerprint(1)).toBe(MANIFEST_FINGERPRINT[1]);
    expect(roleContractFingerprint(2)).toBe(MANIFEST_FINGERPRINT[2]);
    expect(roleContractManifest(2)).not.toMatch(/(?<!\d)\d{12}(?!\d)/);
  });
});

describe('denyExtrasVerdict', () => {
  it('the approved policy matches, in equivalent forms too', () => {
    expect(denyExtrasVerdict(encode(denyPolicy()))).toBe('matches');
    const doc = denyPolicy();
    doc.Statement.reverse();
    for (const st of doc.Statement) { delete st.Sid; st.Action = [...st.Action].reverse().map((a: string) => a.toUpperCase()); }
    expect(denyExtrasVerdict(encode(doc))).toBe('matches');
    expect(denyExtrasVerdict(JSON.stringify(denyPolicy()))).toBe('matches');
  });

  it.each([
    ['one Deny name dropped', (d: any) => { d.Statement[0].Action.pop(); }],
    ['one Deny name misspelled', (d: any) => { d.Statement[1].Action[3] = 'aidevops:DescribeSupportLevels'; }],
    ['a wildcard added', (d: any) => { d.Statement[1].Action.push('access-analyzer:Check*'); }],
    ['a name replaced by a wildcard', (d: any) => { d.Statement[1].Action = ['access-analyzer:Check*', 'aidevops:DescribeSupportLevel']; }],
    ['the ten-name policy from before the 2026-12-19 re-pin', (d: any) => { for (const st of d.Statement) st.Action = st.Action.filter((x: string) => !/^(apex|arc-region-switch):/.test(x)); }],
    ['apex:Search dropped', (d: any) => { d.Statement[0].Action = d.Statement[0].Action.filter((x: string) => x !== 'apex:Search'); }],
    ['the three apex names replaced by a wildcard', (d: any) => { d.Statement[0].Action = [...d.Statement[0].Action.filter((x: string) => !x.startsWith('apex:')), 'apex:*']; }],
    ['a statement removed', (d: any) => { d.Statement.pop(); }],
    ['Effect changed to Allow', (d: any) => { d.Statement[0].Effect = 'Allow'; }],
    ['a Condition added', (d: any) => { d.Statement[0].Condition = { Bool: { 'aws:SecureTransport': 'true' } }; }],
    ['the Compute Optimizer policy instead', () => coPolicy()],
  ])('%s differs', (_label, mutate) => {
    const doc = denyPolicy();
    const replaced = mutate(doc);
    expect(denyExtrasVerdict(encode(replaced ?? doc))).toBe('differs');
  });

  it('garbage differs', () => {
    expect(denyExtrasVerdict('%7Bnot json')).toBe('differs');
    expect(denyExtrasVerdict(undefined)).toBe('differs');
  });
});

describe('computeOptimizerReadVerdict', () => {
  it('the approved policy matches, in equivalent forms too', () => {
    expect(computeOptimizerReadVerdict(encode(coPolicy()))).toBe('matches');
    const doc = coPolicy();
    doc.Statement.reverse();
    for (const st of doc.Statement) { delete st.Sid; st.Action = [...st.Action].reverse(); }
    expect(computeOptimizerReadVerdict(encode(doc))).toBe('matches');
    expect(computeOptimizerReadVerdict(JSON.stringify(coPolicy()))).toBe('matches');
  });

  it.each([
    // Dec 16: GetRDSDatabaseRecommendations is now approved. Its projected-metrics read is not, and the policy
    // without the RDS read (v2's bytes before the Dec 16 re-pin) is no longer contract 2.
    ['GetRDSDatabaseRecommendationProjectedMetrics added (not approved)', (d: any) => { d.Statement[0].Action.push('compute-optimizer:GetRDSDatabaseRecommendationProjectedMetrics'); }],
    ['GetRDSDatabaseRecommendations removed (the four-read policy before the Dec 16 re-pin)', (d: any) => { d.Statement[0].Action = d.Statement[0].Action.filter((a: string) => !a.endsWith('GetRDSDatabaseRecommendations')); }],
    ['compute-optimizer:Get* added to the Allow', (d: any) => { d.Statement[0].Action.push('compute-optimizer:Get*'); }],
    ['GetIdleRecommendations removed', (d: any) => { d.Statement[0].Action = d.Statement[0].Action.filter((a: string) => !a.endsWith('GetIdleRecommendations')); }],
    ['a named write dropped from the Deny', (d: any) => { d.Statement[1].Action = d.Statement[1].Action.filter((a: string) => !a.endsWith('UpdateEnrollmentStatus')); }],
    ['the Deny removed', (d: any) => { d.Statement.pop(); }],
    ['v1\'s DevControlReadExtras instead', () => contract()],
  ])('%s differs', (_label, mutate) => {
    const doc = coPolicy();
    const replaced = mutate(doc);
    expect(computeOptimizerReadVerdict(encode(replaced ?? doc))).toBe('differs');
  });

  it('garbage differs', () => {
    expect(computeOptimizerReadVerdict('%7Bnot json')).toBe('differs');
    expect(computeOptimizerReadVerdict(undefined)).toBe('differs');
  });
});

describe('roleContractVersionOf', () => {
  const VERDICTS: ReadExtrasVerdict[] = ['matches', 'differs', 'missing', 'unreadable'];
  /** The founder's rule (Q5, Dec 7), written out independently for every combination. */
  function expected(readExtras: ReadExtrasVerdict, co: ComputeOptimizerReadVerdict, deny: DenyExtrasVerdict, readOnlyAccess: boolean): RoleContractVersion {
    if (readExtras === 'matches' && co === 'matches' && deny === 'matches') return 2;
    if (readOnlyAccess) return 'capable';
    if ([readExtras, co, deny].includes('unreadable')) return 'unknown';
    if (readExtras === 'matches' && co === 'missing' && deny === 'missing') return 1;
    return 'none';
  }

  it('every combination of verdicts (4 x 4 x 4 x 2 = 128)', () => {
    let n = 0;
    for (const readExtras of VERDICTS) for (const computeOptimizerRead of VERDICTS) for (const denyExtras of VERDICTS) for (const readOnlyAccess of [false, true]) {
      const got = roleContractVersionOf({ readExtras, computeOptimizerRead, denyExtras, readOnlyAccess });
      expect({ readExtras, computeOptimizerRead, denyExtras, readOnlyAccess, got })
        .toEqual({ readExtras, computeOptimizerRead, denyExtras, readOnlyAccess, got: expected(readExtras, computeOptimizerRead, denyExtras, readOnlyAccess) });
      n++;
    }
    expect(n).toBe(128);
  });

  it('2 only when all three match; v1 only with both v2 policies missing; a partial v2 is none, never 1 or 2', () => {
    const v = (readExtras: ReadExtrasVerdict, computeOptimizerRead: ReadExtrasVerdict, denyExtras: ReadExtrasVerdict, readOnlyAccess = false) =>
      roleContractVersionOf({ readExtras, computeOptimizerRead, denyExtras, readOnlyAccess });
    expect(v('matches', 'matches', 'matches')).toBe(2);
    expect(v('matches', 'missing', 'missing')).toBe(1);
    expect(v('matches', 'matches', 'missing')).toBe('none');
    expect(v('matches', 'missing', 'matches')).toBe('none');
    expect(v('matches', 'matches', 'differs')).toBe('none');
    expect(v('matches', 'differs', 'missing')).toBe('none');
    expect(v('matches', 'missing', 'differs')).toBe('none');
    expect(v('missing', 'missing', 'missing', true)).toBe('capable');
    expect(v('matches', 'matches', 'matches', true)).toBe(2);
    expect(v('matches', 'matches', 'unreadable')).toBe('unknown');
  });
});

/** The expected standing, written out per the RoleContractStatus definition (B2). */
function expectedStatus(readExtras: ReadExtrasVerdict, co: ComputeOptimizerReadVerdict, de: DenyExtrasVerdict, readOnlyAccess: boolean, offered: 1 | 2): RoleContractStatus {
  const all = [readExtras, co, de];
  if (all.every((v) => v === 'matches')) return offered === 2 ? 'current' : 'supported';
  if (readOnlyAccess) return 'capable';
  if (all.includes('unreadable')) return 'unknown';
  if (readExtras === 'matches' && co === 'missing' && de === 'missing') return offered === 1 ? 'current' : 'supported';
  if (readExtras !== 'matches' || all.includes('differs')) return 'differs';
  return 'partial';
}

describe('contractStatusOf (B2: decided in the backend only)', () => {
  const VERDICTS: ReadExtrasVerdict[] = ['matches', 'differs', 'missing', 'unreadable'];

  it.each([1, 2] as const)('every combination of verdicts (128) against offered %i', (offered) => {
    let n = 0;
    for (const readExtras of VERDICTS) for (const computeOptimizerRead of VERDICTS) for (const denyExtras of VERDICTS) for (const readOnlyAccess of [false, true]) {
      const got = contractStatusOf({ readExtras, computeOptimizerRead, denyExtras, readOnlyAccess }, offered);
      expect({ readExtras, computeOptimizerRead, denyExtras, readOnlyAccess, got })
        .toEqual({ readExtras, computeOptimizerRead, denyExtras, readOnlyAccess, got: expectedStatus(readExtras, computeOptimizerRead, denyExtras, readOnlyAccess, offered) });
      n++;
    }
    expect(n).toBe(128);
  });

  it('defaults to the offered contract (1 today): a v1 role is current, a v2 role supported', () => {
    expect(contractStatusOf({ readExtras: 'matches', computeOptimizerRead: 'missing', denyExtras: 'missing', readOnlyAccess: false })).toBe('current');
    expect(contractStatusOf({ readExtras: 'matches', computeOptimizerRead: 'matches', denyExtras: 'matches', readOnlyAccess: false })).toBe('supported');
  });

  it('under offered 2, a correct v1 role is supported (never differs); v2 is current; partial, edited, capable and unreadable kept apart', () => {
    const s = (readExtras: ReadExtrasVerdict, co: ReadExtrasVerdict, de: ReadExtrasVerdict, readOnlyAccess = false) =>
      contractStatusOf({ readExtras, computeOptimizerRead: co, denyExtras: de, readOnlyAccess }, 2);
    expect(s('matches', 'missing', 'missing')).toBe('supported');
    expect(s('matches', 'matches', 'matches')).toBe('current');
    expect(s('matches', 'matches', 'missing')).toBe('partial');
    expect(s('matches', 'missing', 'matches')).toBe('partial');
    expect(s('matches', 'differs', 'missing')).toBe('differs');
    expect(s('matches', 'matches', 'differs')).toBe('differs');
    expect(s('differs', 'missing', 'missing')).toBe('differs');
    expect(s('missing', 'missing', 'missing')).toBe('differs');
    expect(s('matches', 'missing', 'missing', true)).toBe('capable');
    expect(s('matches', 'unreadable', 'matches')).toBe('unknown');
  });
});

describe('savedRoleContractVersion and savedContractStatus (B3: recomputed, never the stored scalar)', () => {
  const base: PolicyCompareResult = { unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false, otherAwsManaged: [], otherCount: 0, contractVersion: 1 };

  it("is 'unknown' when nothing is saved, the compare was unreadable, or any of the three verdict fields is absent or unknown", () => {
    expect(savedRoleContractVersion(null)).toBe('unknown');
    expect(savedRoleContractVersion(undefined)).toBe('unknown');
    expect(savedRoleContractVersion({ unreadable: true, contractVersion: 1, roleContractVersion: 2 })).toBe('unknown');
    expect(savedRoleContractVersion(base)).toBe('unknown');
    expect(savedRoleContractVersion({ ...base, computeOptimizerRead: 'missing' })).toBe('unknown');
    expect(savedRoleContractVersion({ ...base, computeOptimizerRead: 'missing', denyExtras: 'gone' as never })).toBe('unknown');
    expect(savedContractStatus(null)).toBe('unknown');
    expect(savedContractStatus(base)).toBe('unknown');
    expect(savedContractStatus({ unreadable: true, contractVersion: 1 })).toBe('unknown');
  });

  it('a #416-era stored "2" without a DevControlDenyExtras verdict reads unknown, not 2', () => {
    const era416 = { ...base, computeOptimizerRead: 'matches' as const, roleContractVersion: 2 as const };
    expect(savedRoleContractVersion(era416)).toBe('unknown');
    expect(savedContractStatus(era416)).toBe('unknown');
    expect(savedContractStatus(era416, 2)).toBe('unknown');
  });

  it.each([
    ['a stored 2 over a v1 role\'s verdicts', { computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 2 }, 1],
    ['a stored 1 over a v2 role\'s verdicts', { computeOptimizerRead: 'matches', denyExtras: 'matches', roleContractVersion: 1 }, 2],
    ['a stored "none" over a v1 role', { computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 'none' }, 1],
    ['a stored 2 over a partial role', { computeOptimizerRead: 'matches', denyExtras: 'missing', roleContractVersion: 2 }, 'none'],
    ['a stored 1 with ReadOnlyAccess', { readOnlyAccess: true, computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 1 }, 'capable'],
  ] as const)('%s is recomputed from the verdicts', (_label, over, contract) => {
    expect(savedRoleContractVersion({ ...base, ...over } as PolicyCompareResult)).toBe(contract);
  });

  it('the status is recomputed against the offered contract at read time, not the one saved', () => {
    const v1Saved = { ...base, contractVersion: 1, computeOptimizerRead: 'missing' as const, denyExtras: 'missing' as const, roleContractVersion: 1 as const };
    expect(savedContractStatus(v1Saved)).toBe('current');
    expect(savedContractStatus(v1Saved, 2)).toBe('supported');
    const v2Saved = { ...v1Saved, computeOptimizerRead: 'matches' as const, denyExtras: 'matches' as const, roleContractVersion: 2 as const };
    expect(savedContractStatus(v2Saved)).toBe('supported');
    expect(savedContractStatus(v2Saved, 2)).toBe('current');
  });
});

describe('savedUnreadableCause (B5)', () => {
  const base: PolicyCompareResult = { unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'unreadable', readOnlyAccess: false, otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'unreadable', denyExtras: 'matches' };

  it('keeps known causes, only for verdicts that are unreadable', () => {
    expect(savedUnreadableCause({ ...base, unreadableCause: { readExtras: 'denied', computeOptimizerRead: 'failed', denyExtras: 'denied' } }))
      .toEqual({ readExtras: 'denied', computeOptimizerRead: 'failed' });
    expect(savedUnreadableCause({ ...base, unreadableCause: { readExtras: 'timeout' as never } })).toEqual({});
    expect(savedUnreadableCause(base)).toEqual({});
    expect(savedUnreadableCause({ unreadable: true, contractVersion: 1 })).toEqual({});
    expect(savedUnreadableCause(null)).toEqual({});
  });
});

describe('readExtrasVerdict', () => {
  it('the policy as shown on the Connect page matches', () => {
    expect(readExtrasVerdict(encode(contract()), ACCOUNT)).toBe('matches');
  });

  it('equivalent forms match: statement and action order, string vs one-element list, Sid, action case', () => {
    const doc = contract();
    doc.Statement.reverse();
    for (const s of doc.Statement) {
      delete s.Sid;
      s.Action = Array.isArray(s.Action) ? [...s.Action].reverse().map((a: string, i: number) => (i % 2 ? a.toUpperCase() : a)) : s.Action;
      if (Array.isArray(s.Action) && s.Action.length === 1) s.Action = s.Action[0];
    }
    expect(readExtrasVerdict(encode(doc), ACCOUNT)).toBe('matches');
    // not URL-encoded is accepted too
    expect(readExtrasVerdict(JSON.stringify(contract()), ACCOUNT)).toBe('matches');
  });

  it.each([
    ['a Deny action removed', (d: any) => { d.Statement[2].Action.pop(); }],
    ['an Allow action added', (d: any) => { d.Statement[0].Action = [d.Statement[0].Action].flat().concat('s3:GetObject'); }],
    ['a Resource changed', (d: any) => { d.Statement[1].Resource = '*'; }],
    ['an extra statement', (d: any) => { d.Statement.push({ Effect: 'Allow', Action: 'ec2:StopInstances', Resource: '*' }); }],
    ['a Condition added', (d: any) => { d.Statement[0].Condition = { Bool: { 'aws:SecureTransport': 'true' } }; }],
    ['Effect changed', (d: any) => { d.Statement[2].Effect = 'Allow'; }],
  ])('%s differs', (_label, mutate) => {
    const doc = contract();
    mutate(doc);
    expect(readExtrasVerdict(encode(doc), ACCOUNT)).toBe('differs');
  });

  it('another account in the Resource differs; garbage differs', () => {
    expect(readExtrasVerdict(encode(contract()), '111122223333')).toBe('differs');
    expect(readExtrasVerdict('%7Bnot json', ACCOUNT)).toBe('differs');
    expect(readExtrasVerdict(undefined, ACCOUNT)).toBe('differs');
    expect(canonicalPolicy({ Version: '2012-10-17' })).toBeNull();
  });
});

describe('roleNameOf', () => {
  it('the last segment of the ARN, path or not', () => {
    expect(roleNameOf(ROLE_ARN)).toBe('DevControlRole');
    expect(roleNameOf(`arn:aws:iam::${ACCOUNT}:role/legacy/path/DevControlRole-Old`)).toBe('DevControlRole-Old');
    expect(roleNameOf('not an arn')).toBeNull();
  });
});

/** A fake IAM client answering by command type. */
function fakeIam(answer: {
  attached?: string[] | Error;
  inline?: string[] | Error;
  document?: unknown | Error;
  /** DevControlComputeOptimizerRead's document; when absent the fake answers with `document`. */
  coDocument?: unknown | Error;
  /** DevControlDenyExtras's document; when absent the fake answers with `document`. */
  denyDocument?: unknown | Error;
  truncateForever?: boolean;
}): IamSender & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    send: jest.fn(async (command: unknown) => {
      if (command instanceof ListAttachedRolePoliciesCommand) {
        calls.push('ListAttachedRolePolicies');
        if (answer.attached instanceof Error) throw answer.attached;
        return { AttachedPolicies: (answer.attached ?? []).map((PolicyArn) => ({ PolicyArn, PolicyName: PolicyArn.split('/').pop() })), IsTruncated: !!answer.truncateForever, Marker: answer.truncateForever ? 'next' : undefined };
      }
      if (command instanceof ListRolePoliciesCommand) {
        calls.push('ListRolePolicies');
        if (answer.inline instanceof Error) throw answer.inline;
        return { PolicyNames: answer.inline ?? [], IsTruncated: false };
      }
      if (command instanceof GetRolePolicyCommand) {
        const name = (command as GetRolePolicyCommand).input.PolicyName;
        calls.push(name === 'DevControlReadExtras' ? 'GetRolePolicy' : `GetRolePolicy ${name}`);
        const document = name === COMPUTE_OPTIMIZER_POLICY_NAME && 'coDocument' in answer ? answer.coDocument
          : name === DENY_EXTRAS_POLICY_NAME && 'denyDocument' in answer ? answer.denyDocument
            : answer.document;
        if (document instanceof Error) throw document;
        return { RoleName: 'DevControlRole', PolicyName: name, PolicyDocument: document };
      }
      throw new Error('unexpected command');
    }),
  };
}

const denied = () => Object.assign(new Error('User is not authorized'), { name: 'AccessDenied' });
const V2_INLINE_NAMES = ['DevControlReadExtras', 'DevControlComputeOptimizerRead', 'DevControlDenyExtras'] as const;
const UNREADABLE = { unreadable: true, contractVersion: 1, roleContractVersion: 'unknown' };
const compare = (iam: IamSender) => compareRolePolicies({ iam, roleArn: ROLE_ARN, accountId: ACCOUNT, context: 'test' });

describe('compareRolePolicies', () => {
  it('the recommended set: all attached, DevControlReadExtras matches', async () => {
    const iam = fakeIam({ attached: [SECURITY_AUDIT_ARN, VIEW_ONLY_ACCESS_ARN], inline: ['DevControlReadExtras'], document: encode(contract()) });
    expect(await compare(iam)).toEqual({
      unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches',
      readOnlyAccess: false, otherAwsManaged: [], otherCount: 0, contractVersion: 1,
      computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 1,
    });
    expect(iam.calls).toEqual(['ListAttachedRolePolicies', 'ListRolePolicies', 'GetRolePolicy']);
  });

  it('missing managed policies and a missing inline policy', async () => {
    expect(await compare(fakeIam({ attached: [], inline: [] }))).toMatchObject({ securityAudit: 'missing', viewOnlyAccess: 'missing', readExtras: 'missing' });
  });

  it('a legacy ReadOnlyAccess role, other AWS-managed policies named, customer-managed and other inline counted', async () => {
    const result = await compare(fakeIam({
      attached: [READ_ONLY_ACCESS_ARN, 'arn:aws:iam::aws:policy/AdministratorAccess', `arn:aws:iam::${ACCOUNT}:policy/customer-secret-name`],
      inline: ['customer-inline-name', 'DevControlReadExtras'],
      document: encode(contract()),
    }));
    expect(result).toMatchObject({ readOnlyAccess: true, otherAwsManaged: ['AdministratorAccess'], otherCount: 2, securityAudit: 'missing' });
    expect(JSON.stringify(result)).not.toMatch(/customer-secret-name|customer-inline-name/);
  });

  it('GetRolePolicy refused: DevControlReadExtras unreadable, the rest still reported', async () => {
    const result = await compare(fakeIam({ attached: [VIEW_ONLY_ACCESS_ARN], inline: ['DevControlReadExtras'], document: denied() }));
    expect(result).toMatchObject({ unreadable: false, securityAudit: 'missing', viewOnlyAccess: 'attached', readExtras: 'unreadable', unreadableCause: { readExtras: 'denied' } });
  });

  it('B5: each unreadable policy keeps its cause: refused is denied; an error or a timeout is failed', async () => {
    const throttled = Object.assign(new Error('Rate exceeded'), { name: 'Throttling' });
    const mixed = await compare(fakeIam({ attached: [SECURITY_AUDIT_ARN, VIEW_ONLY_ACCESS_ARN], inline: [...V2_INLINE_NAMES], document: denied(), coDocument: throttled, denyDocument: encode(denyPolicy()) }));
    expect(mixed).toMatchObject({ readExtras: 'unreadable', computeOptimizerRead: 'unreadable', denyExtras: 'matches', unreadableCause: { readExtras: 'denied', computeOptimizerRead: 'failed' } });
    expect((mixed as { unreadableCause: object }).unreadableCause).toEqual({ readExtras: 'denied', computeOptimizerRead: 'failed' });
    const deniedCode = Object.assign(new Error('x'), { name: 'Other', Code: 'AccessDeniedException' });
    expect(await compare(fakeIam({ attached: [], inline: [...V2_INLINE_NAMES], document: encode(contract()), coDocument: deniedCode, denyDocument: new Error('socket hang up') })))
      .toMatchObject({ unreadableCause: { computeOptimizerRead: 'denied', denyExtras: 'failed' } });
    // A GetRolePolicy that never answers is cancelled after timeoutMs: failed, never denied.
    const slow: IamSender = {
      send: async (command: unknown) => {
        if (command instanceof ListAttachedRolePoliciesCommand) return { AttachedPolicies: [], IsTruncated: false };
        if (command instanceof ListRolePoliciesCommand) return { PolicyNames: ['DevControlReadExtras'], IsTruncated: false };
        return new Promise(() => {});
      },
    };
    expect(await compareRolePolicies({ iam: slow, roleArn: ROLE_ARN, accountId: ACCOUNT, context: 'test', timeoutMs: 10 }))
      .toMatchObject({ readExtras: 'unreadable', unreadableCause: { readExtras: 'failed' } });
  });

  it('B5: no unreadableCause when nothing was unreadable', async () => {
    const result = await compare(fakeIam({ attached: [SECURITY_AUDIT_ARN], inline: ['DevControlReadExtras'], document: encode(contract()) }));
    expect(result).not.toHaveProperty('unreadableCause');
  });

  it('listing refused: unreadable as a whole', async () => {
    expect(await compare(fakeIam({ attached: denied() }))).toEqual(UNREADABLE);
    expect(await compare(fakeIam({ attached: [], inline: denied() }))).toEqual(UNREADABLE);
  });

  it(`a listing past ${MAX_PAGES} pages is unreadable`, async () => {
    const iam = fakeIam({ attached: [SECURITY_AUDIT_ARN], truncateForever: true });
    expect(await compare(iam)).toEqual(UNREADABLE);
    expect(iam.calls.filter((c) => c === 'ListAttachedRolePolicies')).toHaveLength(MAX_PAGES);
  });

  it('a call that never answers times out as unreadable', async () => {
    const iam: IamSender = { send: () => new Promise(() => {}) };
    expect(await compareRolePolicies({ iam, roleArn: ROLE_ARN, accountId: ACCOUNT, context: 'test', timeoutMs: 10 })).toEqual(UNREADABLE);
  });

  it('no call without a role name or a 12-digit account', async () => {
    const iam = fakeIam({});
    expect(await compareRolePolicies({ iam, roleArn: 'garbage', accountId: ACCOUNT, context: 't' })).toEqual(UNREADABLE);
    expect(await compareRolePolicies({ iam, roleArn: ROLE_ARN, accountId: '', context: 't' })).toEqual(UNREADABLE);
    expect(iam.calls).toEqual([]);
  });

  it('the policy document is never in the result or the logs (every console method)', async () => {
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    const doc = contract();
    doc.Statement.push({ Sid: 'MarkerStatementXyz', Effect: 'Allow', Action: 'sts:GetCallerIdentity', Resource: '*' });
    const result = await compare(fakeIam({ attached: [SECURITY_AUDIT_ARN], inline: ['DevControlReadExtras'], document: encode(doc) }));
    expect(result).toMatchObject({ readExtras: 'differs' });
    expect(JSON.stringify(result)).not.toMatch(/MarkerStatementXyz|Statement|ce:GetCostAndUsage/);
    const logged = JSON.stringify(consoles.map((spy) => spy.mock.calls));
    expect(logged).not.toMatch(/MarkerStatementXyz|DevControlDenyContentAdjacentReads|ce:GetCostAndUsage|Statement/);
  });
});

describe('compareRolePolicies, version-aware (role contract v2)', () => {
  const RECOMMENDED = [SECURITY_AUDIT_ARN, VIEW_ONLY_ACCESS_ARN];

  const V2_INLINE = ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME, DENY_EXTRAS_POLICY_NAME];
  const v2Answer = { attached: RECOMMENDED, inline: V2_INLINE, document: encode(contract()), coDocument: encode(coPolicy()), denyDocument: encode(denyPolicy()) };

  it('a v1 role: contract 1, both v2 policies missing, DevControlReadExtras matches; no extra IAM call', async () => {
    const iam = fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras'], document: encode(contract()) });
    const result = await compare(iam);
    expect(result).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 1, otherCount: 0, contractVersion: 1 });
    expect(JSON.stringify(result)).not.toMatch(/differs/);
    expect(iam.calls).toEqual(['ListAttachedRolePolicies', 'ListRolePolicies', 'GetRolePolicy']);
  });

  it('a v2 role: all three inline policies match, contract 2, otherCount 0', async () => {
    const iam = fakeIam(v2Answer);
    expect(await compare(iam)).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'matches', denyExtras: 'matches', roleContractVersion: 2, otherCount: 0 });
    expect(iam.calls).toEqual(['ListAttachedRolePolicies', 'ListRolePolicies', 'GetRolePolicy', `GetRolePolicy ${COMPUTE_OPTIMIZER_POLICY_NAME}`, `GetRolePolicy ${DENY_EXTRAS_POLICY_NAME}`]);
  });

  it('an edited Compute Optimizer policy differs on its own verdict only: DevControlReadExtras still matches, contract none', async () => {
    const edited = coPolicy();
    edited.Statement[0].Action.push('compute-optimizer:GetRDSDatabaseRecommendationProjectedMetrics');
    const result = await compare(fakeIam({ ...v2Answer, coDocument: encode(edited) }));
    expect(result).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'differs', denyExtras: 'matches', roleContractVersion: 'none' });
  });

  it('the Compute Optimizer policy refused: its verdict unreadable, contract unknown, the rest still reported', async () => {
    const result = await compare(fakeIam({ ...v2Answer, coDocument: denied() }));
    expect(result).toMatchObject({ unreadable: false, readExtras: 'matches', computeOptimizerRead: 'unreadable', denyExtras: 'matches', roleContractVersion: 'unknown', securityAudit: 'attached', unreadableCause: { computeOptimizerRead: 'denied' } });
  });

  it.each([
    ['one Deny name dropped', (d: any) => { d.Statement[0].Action.pop(); }],
    ['one Deny name misspelled', (d: any) => { d.Statement[0].Action[0] = 'airflow-serverless:GetWorkflows'; }],
    ['a wildcard added', (d: any) => { d.Statement[0].Action.push('bedrock:Get*'); }],
  ])('DevControlDenyExtras edited (%s): its own verdict differs, the others match, contract none', async (_label, mutate) => {
    const edited = denyPolicy();
    mutate(edited);
    const result = await compare(fakeIam({ ...v2Answer, denyDocument: encode(edited) }));
    expect(result).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'matches', denyExtras: 'differs', roleContractVersion: 'none' });
  });

  it('DevControlDenyExtras refused: its verdict unreadable, contract unknown, the rest still reported', async () => {
    const result = await compare(fakeIam({ ...v2Answer, denyDocument: denied() }));
    expect(result).toMatchObject({ unreadable: false, readExtras: 'matches', computeOptimizerRead: 'matches', denyExtras: 'unreadable', roleContractVersion: 'unknown', unreadableCause: { denyExtras: 'denied' } });
  });

  it('a partial update reports each policy and is neither 1 nor 2', async () => {
    const coOnly = await compare(fakeIam({ ...v2Answer, inline: ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME] }));
    expect(coOnly).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'matches', denyExtras: 'missing', roleContractVersion: 'none', otherCount: 0 });
    const denyOnly = await compare(fakeIam({ ...v2Answer, inline: ['DevControlReadExtras', DENY_EXTRAS_POLICY_NAME] }));
    expect(denyOnly).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'missing', denyExtras: 'matches', roleContractVersion: 'none', otherCount: 0 });
  });

  it('the version comes from the manifest, never from how many inline policies there are', async () => {
    // Three inline policies, but two are the customer's own: v1, with two others.
    expect(await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras', 'customer-a', 'customer-b'], document: encode(contract()) })))
      .toMatchObject({ roleContractVersion: 1, computeOptimizerRead: 'missing', denyExtras: 'missing', otherCount: 2 });
    // Three inline policies, one of v2's replaced by the customer's own: not 2.
    expect(await compare(fakeIam({ ...v2Answer, inline: ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME, 'customer-a'] })))
      .toMatchObject({ roleContractVersion: 'none', denyExtras: 'missing', otherCount: 1 });
    // All three plus customer policies: still 2.
    expect(await compare(fakeIam({ ...v2Answer, inline: [...V2_INLINE, 'customer-a', 'customer-b'] })))
      .toMatchObject({ roleContractVersion: 2, otherCount: 2 });
    // ReadExtras alone matching, under any count: never 2.
    expect(await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras'], document: encode(contract()) }))).not.toMatchObject({ roleContractVersion: 2 });
  });

  it('DevControlReadExtras refused: contract unknown', async () => {
    const result = await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras'], document: denied() }));
    expect(result).toMatchObject({ readExtras: 'unreadable', computeOptimizerRead: 'missing', roleContractVersion: 'unknown' });
  });

  it('ReadOnlyAccess: capable, never 2 (with or without v1\'s inline policy); with all three v2 policies it is 2', async () => {
    expect(await compare(fakeIam({ attached: [READ_ONLY_ACCESS_ARN], inline: [] }))).toMatchObject({ readOnlyAccess: true, roleContractVersion: 'capable' });
    expect(await compare(fakeIam({ attached: [READ_ONLY_ACCESS_ARN], inline: ['DevControlReadExtras'], document: encode(contract()) })))
      .toMatchObject({ readOnlyAccess: true, computeOptimizerRead: 'missing', roleContractVersion: 'capable' });
    expect(await compare(fakeIam({ ...v2Answer, attached: [READ_ONLY_ACCESS_ARN], inline: ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME] })))
      .toMatchObject({ roleContractVersion: 'capable' });
    expect(await compare(fakeIam({ ...v2Answer, attached: [READ_ONLY_ACCESS_ARN] }))).toMatchObject({ roleContractVersion: 2 });
  });

  it('no recognised contract: DevControlReadExtras differs or is missing', async () => {
    const edited = contract();
    edited.Statement[2].Action.pop();
    expect(await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras'], document: encode(edited) }))).toMatchObject({ readExtras: 'differs', roleContractVersion: 'none' });
    expect(await compare(fakeIam({ attached: RECOMMENDED, inline: [COMPUTE_OPTIMIZER_POLICY_NAME], coDocument: encode(coPolicy()) })))
      .toMatchObject({ readExtras: 'missing', computeOptimizerRead: 'matches', roleContractVersion: 'none' });
  });

  it('otherCount excludes the three contract policies, matching or not, and still counts the customer\'s own (PR-1 Q3 AC, Q5 ruling)', async () => {
    expect(await compare(fakeIam(v2Answer))).toMatchObject({ otherCount: 0 });
    expect(await compare(fakeIam({ ...v2Answer, inline: [DENY_EXTRAS_POLICY_NAME, 'DevControlReadExtras'] }))).toMatchObject({ otherCount: 0 });
    const edited = denyPolicy();
    edited.Statement.pop();
    expect(await compare(fakeIam({ ...v2Answer, denyDocument: encode(edited) }))).toMatchObject({ denyExtras: 'differs', otherCount: 0 });
    expect(await compare(fakeIam({ ...v2Answer, inline: [...V2_INLINE, 'customer-inline'], attached: [...RECOMMENDED, `arn:aws:iam::${ACCOUNT}:policy/customer`] })))
      .toMatchObject({ otherCount: 2 });
    // A v1 role: unchanged.
    expect(await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras', 'customer-inline'], document: encode(contract()) }))).toMatchObject({ otherCount: 1 });
  });

  it('the DevControlDenyExtras document is never in the result or the logs', async () => {
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    const doc = denyPolicy();
    doc.Statement.push({ Sid: 'MarkerStatementDeny', Effect: 'Deny', Action: 'sts:GetCallerIdentity', Resource: '*' });
    const result = await compare(fakeIam({ ...v2Answer, denyDocument: encode(doc) }));
    expect(result).toMatchObject({ denyExtras: 'differs' });
    expect(JSON.stringify(result)).not.toMatch(/MarkerStatementDeny|Statement|airflow-serverless|aidevops/);
    expect(JSON.stringify(consoles.map((spy) => spy.mock.calls))).not.toMatch(/MarkerStatementDeny|airflow-serverless|aidevops|Statement/);
  });

  it('the Compute Optimizer policy document is never in the result or the logs', async () => {
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
    const doc = coPolicy();
    doc.Statement.push({ Sid: 'MarkerStatementCo', Effect: 'Allow', Action: 'sts:GetCallerIdentity', Resource: '*' });
    const result = await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME], document: encode(contract()), coDocument: encode(doc) }));
    expect(result).toMatchObject({ computeOptimizerRead: 'differs' });
    expect(JSON.stringify(result)).not.toMatch(/MarkerStatementCo|Statement|compute-optimizer:/);
    expect(JSON.stringify(consoles.map((spy) => spy.mock.calls))).not.toMatch(/MarkerStatementCo|compute-optimizer:|Statement/);
  });
});

describe('the IAM commands of the compare are constructed in connect-policy-compare.ts and the remediation role check only', () => {
  /**
   * The one other file (founder ruling K-2, 2026-12-30), for these three reads. Reason:
   * before a stop, DevControl must know that the customer's remediation role holds the
   * template's one policy and nothing more (Q7), and only these reads can tell.
   */
  const ROLE_CHECK = path.join('services', 'remediation-access', 'role-check.ts');
  const CONSTRUCTS = /new\s+(ListAttachedRolePoliciesCommand|ListRolePoliciesCommand|GetRolePolicyCommand)\s*\(/g;

  it('no other non-test backend file constructs them', () => {
    const root = path.join(__dirname, '../..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(full); continue; }
        if (!entry.name.endsWith('.ts') || full.endsWith(path.join('services', 'connect-policy-compare.ts'))) continue;
        if (fs.readFileSync(full, 'utf8').match(CONSTRUCTS)) offenders.push(path.relative(root, full));
      }
    };
    walk(root);
    expect(offenders).toEqual([ROLE_CHECK]);
  });

  it('the remediation role check sends each of the three once, and beside them only GetRole', () => {
    const text = fs.readFileSync(path.join(__dirname, '../..', ROLE_CHECK), 'utf8');
    expect((text.match(/new\s+\w+Command\s*\(/g) ?? []).map((c) => c.replace(/new\s+|\s*\(/g, '')).sort())
      .toEqual(['GetRoleCommand', 'GetRolePolicyCommand', 'ListAttachedRolePoliciesCommand', 'ListRolePoliciesCommand']);
  });
});

describe('both offered modes: offered 1 (today) and offered 2 (simulated here only)', () => {
  /** The compare module with the template service's current version simulated as `version`. */
  function compareModuleOffering(version: '1' | '2'): typeof import('../connect-policy-compare') {
    let mod: typeof import('../connect-policy-compare') | undefined;
    jest.isolateModules(() => {
      jest.doMock('../customer-role-template', () => {
        const actual = jest.requireActual('../customer-role-template');
        return { ...actual, CURRENT_TEMPLATE_VERSION: version, OFFERED_ROLE_CONTRACT: actual.CUSTOMER_ROLE_TEMPLATES[version].contractVersion };
      });
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      mod = require('../connect-policy-compare');
    });
    jest.dontMock('../customer-role-template');
    return mod!;
  }
  /** A v1 role. Matched by command name: the isolated module loads its own copy of the IAM client classes. */
  const v1Iam = (): IamSender => ({
    send: async (command: unknown) => {
      const name = (command as object).constructor.name;
      if (name === 'ListAttachedRolePoliciesCommand') return { AttachedPolicies: [SECURITY_AUDIT_ARN, VIEW_ONLY_ACCESS_ARN].map((PolicyArn) => ({ PolicyArn })), IsTruncated: false };
      if (name === 'ListRolePoliciesCommand') return { PolicyNames: ['DevControlReadExtras'], IsTruncated: false };
      if (name === 'GetRolePolicyCommand') return { PolicyDocument: encode(contract()) };
      throw new Error(`unexpected ${name}`);
    },
  });

  it.each([
    ['1', 1, 'current'],
    ['2', 2, 'supported'],
  ] as const)('offered %s: a correct v1 role is saved with contractVersion %i and stands %s; no field says differs or outdated', async (version, offered, status) => {
    const mod = compareModuleOffering(version);
    const result = await mod.compareRolePolicies({ iam: v1Iam(), roleArn: ROLE_ARN, accountId: ACCOUNT, context: 'test' });
    expect(result).toEqual({
      unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches',
      readOnlyAccess: false, otherAwsManaged: [], otherCount: 0, contractVersion: offered,
      computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 1,
    });
    expect(mod.savedContractStatus(result)).toBe(status);
    expect(mod.savedRoleContractVersion(result)).toBe(1);
    expect(JSON.stringify(result)).not.toMatch(/differs|outdated/);
  });
});
