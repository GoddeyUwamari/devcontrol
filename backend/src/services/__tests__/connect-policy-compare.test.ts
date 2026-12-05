/**
 * The policy-set compare (AWS connect PR D1, CP-D4, CP-D8, D1-D8): canonical
 * comparison of DevControlReadExtras, the verdicts for every role shape, the
 * pagination cap, and that the policy document never leaves the module.
 * Version-aware (Compute Optimizer PR-1): DevControlComputeOptimizerRead's own
 * verdict and the role's contract (a v1 role is contract 1, never "differs").
 * A fake IAM client; no AWS. Placeholders only.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GetRolePolicyCommand, ListAttachedRolePoliciesCommand, ListRolePoliciesCommand } from '@aws-sdk/client-iam';
import {
  COMPUTE_OPTIMIZER_POLICY_NAME,
  CUSTOMER_ROLE_CONTRACT_VERSION,
  MAX_PAGES,
  READ_ONLY_ACCESS_ARN,
  SECURITY_AUDIT_ARN,
  VIEW_ONLY_ACCESS_ARN,
  canonicalPolicy,
  compareRolePolicies,
  computeOptimizerPolicyFingerprint,
  computeOptimizerReadVerdict,
  contractFingerprint,
  readExtrasVerdict,
  roleContractVersionOf,
  roleNameOf,
  savedRoleContractVersion,
  type ComputeOptimizerReadVerdict,
  type IamSender,
  type PolicyCompareResult,
  type ReadExtrasVerdict,
  type RoleContractVersion,
} from '../connect-policy-compare';

const ACCOUNT = '123456789012';
const ROLE_ARN = `arn:aws:iam::${ACCOUNT}:role/DevControlRole`;
const ROOT_POLICY = path.join(__dirname, '../../../../lib/aws/customer-role-inline-policy.json');
const BACKEND_COPY = path.join(__dirname, '../../config/customer-role-inline-policy.json');
const ROOT_CO_POLICY = path.join(__dirname, '../../../../lib/aws/customer-role-co-policy.json');
const BACKEND_CO_COPY = path.join(__dirname, '../../config/customer-role-co-policy.json');
const coPolicy = () => JSON.parse(fs.readFileSync(ROOT_CO_POLICY, 'utf8'));
/** SHA-256 of the canonical DevControlComputeOptimizerRead (role contract v2). */
const CO_POLICY_FINGERPRINT = '51fe499baad6359ae27390e5ae73421a6a0cb9162d2a68e3a83674a9e23b5402';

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

  it('version 1 is this exact policy (a change to the JSON must bump CUSTOMER_ROLE_CONTRACT_VERSION and this pin)', () => {
    expect(CUSTOMER_ROLE_CONTRACT_VERSION).toBe(1);
    expect(contractFingerprint()).toBe('691e9547453579c05af11cfcbd975eb08035990755007ae46754df09ca1dd6cf');
  });

  it('the backend copy of DevControlComputeOptimizerRead is byte-identical to lib/aws/customer-role-co-policy.json', () => {
    expect(fs.readFileSync(BACKEND_CO_COPY, 'utf8')).toBe(fs.readFileSync(ROOT_CO_POLICY, 'utf8'));
  });

  it('role contract v2\'s DevControlComputeOptimizerRead is this exact policy (a change needs a new contract version and this pin)', () => {
    expect(computeOptimizerPolicyFingerprint()).toBe(CO_POLICY_FINGERPRINT);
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
    ['GetRDSDatabaseRecommendations added back', (d: any) => { d.Statement[0].Action.push('compute-optimizer:GetRDSDatabaseRecommendations'); }],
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
  /** The rule, written out independently for every combination. */
  function expected(readExtras: ReadExtrasVerdict, co: ComputeOptimizerReadVerdict, readOnlyAccess: boolean): RoleContractVersion {
    if (readExtras === 'matches' && co === 'matches') return 2;
    if (readOnlyAccess) return 'capable';
    if (readExtras === 'unreadable' || co === 'unreadable') return 'unknown';
    if (readExtras === 'matches' && co === 'missing') return 1;
    return 'none';
  }

  it('every combination of verdicts', () => {
    for (const readExtras of VERDICTS) for (const computeOptimizerRead of VERDICTS) for (const readOnlyAccess of [false, true]) {
      const got = roleContractVersionOf({ readExtras, computeOptimizerRead, readOnlyAccess });
      expect({ readExtras, computeOptimizerRead, readOnlyAccess, got }).toEqual({ readExtras, computeOptimizerRead, readOnlyAccess, got: expected(readExtras, computeOptimizerRead, readOnlyAccess) });
    }
  });

  it('2 only when both inline policies match; ReadOnlyAccess alone is capable, never 2; v1 is 1, never differs or none', () => {
    expect(roleContractVersionOf({ readExtras: 'matches', computeOptimizerRead: 'matches', readOnlyAccess: false })).toBe(2);
    expect(roleContractVersionOf({ readExtras: 'missing', computeOptimizerRead: 'missing', readOnlyAccess: true })).toBe('capable');
    expect(roleContractVersionOf({ readExtras: 'matches', computeOptimizerRead: 'missing', readOnlyAccess: false })).toBe(1);
    expect(roleContractVersionOf({ readExtras: 'matches', computeOptimizerRead: 'differs', readOnlyAccess: false })).toBe('none');
  });
});

describe('savedRoleContractVersion', () => {
  it("is 'unknown' when nothing is saved or the saved compare predates role contract v2", () => {
    expect(savedRoleContractVersion(null)).toBe('unknown');
    expect(savedRoleContractVersion(undefined)).toBe('unknown');
    expect(savedRoleContractVersion({ unreadable: true, contractVersion: 1 })).toBe('unknown');
    const old: PolicyCompareResult = { unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false, otherAwsManaged: [], otherCount: 0, contractVersion: 1 };
    expect(savedRoleContractVersion(old)).toBe('unknown');
    expect(savedRoleContractVersion({ ...old, roleContractVersion: 'v9' as never })).toBe('unknown');
  });

  it.each([1, 2, 'capable', 'none', 'unknown'] as RoleContractVersion[])('reads back %s', (version) => {
    expect(savedRoleContractVersion({ unreadable: true, contractVersion: 1, roleContractVersion: version })).toBe(version);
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
        const document = name === COMPUTE_OPTIMIZER_POLICY_NAME && 'coDocument' in answer ? answer.coDocument : answer.document;
        if (document instanceof Error) throw document;
        return { RoleName: 'DevControlRole', PolicyName: name, PolicyDocument: document };
      }
      throw new Error('unexpected command');
    }),
  };
}

const denied = () => Object.assign(new Error('User is not authorized'), { name: 'AccessDenied' });
const UNREADABLE = { unreadable: true, contractVersion: 1, roleContractVersion: 'unknown' };
const compare = (iam: IamSender) => compareRolePolicies({ iam, roleArn: ROLE_ARN, accountId: ACCOUNT, context: 'test' });

describe('compareRolePolicies', () => {
  it('the recommended set: all attached, DevControlReadExtras matches', async () => {
    const iam = fakeIam({ attached: [SECURITY_AUDIT_ARN, VIEW_ONLY_ACCESS_ARN], inline: ['DevControlReadExtras'], document: encode(contract()) });
    expect(await compare(iam)).toEqual({
      unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches',
      readOnlyAccess: false, otherAwsManaged: [], otherCount: 0, contractVersion: 1,
      computeOptimizerRead: 'missing', roleContractVersion: 1,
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
    expect(result).toMatchObject({ unreadable: false, securityAudit: 'missing', viewOnlyAccess: 'attached', readExtras: 'unreadable' });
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

  it('a v1 role: contract 1, Compute Optimizer policy missing, DevControlReadExtras matches; no extra IAM call', async () => {
    const iam = fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras'], document: encode(contract()) });
    const result = await compare(iam);
    expect(result).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'missing', roleContractVersion: 1, otherCount: 0, contractVersion: 1 });
    expect(JSON.stringify(result)).not.toMatch(/differs/);
    expect(iam.calls).toEqual(['ListAttachedRolePolicies', 'ListRolePolicies', 'GetRolePolicy']);
  });

  it('a v2 role: both inline policies match, contract 2', async () => {
    const iam = fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME], document: encode(contract()), coDocument: encode(coPolicy()) });
    expect(await compare(iam)).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'matches', roleContractVersion: 2 });
    expect(iam.calls).toEqual(['ListAttachedRolePolicies', 'ListRolePolicies', 'GetRolePolicy', `GetRolePolicy ${COMPUTE_OPTIMIZER_POLICY_NAME}`]);
  });

  it('an edited Compute Optimizer policy differs on its own verdict only: DevControlReadExtras still matches, contract none', async () => {
    const edited = coPolicy();
    edited.Statement[0].Action.push('compute-optimizer:GetRDSDatabaseRecommendations');
    const result = await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME], document: encode(contract()), coDocument: encode(edited) }));
    expect(result).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'differs', roleContractVersion: 'none' });
  });

  it('the Compute Optimizer policy refused: its verdict unreadable, contract unknown, the rest still reported', async () => {
    const result = await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME], document: encode(contract()), coDocument: denied() }));
    expect(result).toMatchObject({ unreadable: false, readExtras: 'matches', computeOptimizerRead: 'unreadable', roleContractVersion: 'unknown', securityAudit: 'attached' });
  });

  it('DevControlReadExtras refused: contract unknown', async () => {
    const result = await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras'], document: denied() }));
    expect(result).toMatchObject({ readExtras: 'unreadable', computeOptimizerRead: 'missing', roleContractVersion: 'unknown' });
  });

  it('ReadOnlyAccess: capable, never 2 (with or without v1\'s inline policy); with both v2 policies it is 2', async () => {
    expect(await compare(fakeIam({ attached: [READ_ONLY_ACCESS_ARN], inline: [] }))).toMatchObject({ readOnlyAccess: true, roleContractVersion: 'capable' });
    expect(await compare(fakeIam({ attached: [READ_ONLY_ACCESS_ARN], inline: ['DevControlReadExtras'], document: encode(contract()) })))
      .toMatchObject({ readOnlyAccess: true, computeOptimizerRead: 'missing', roleContractVersion: 'capable' });
    expect(await compare(fakeIam({ attached: [READ_ONLY_ACCESS_ARN], inline: ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME], document: encode(contract()), coDocument: encode(coPolicy()) })))
      .toMatchObject({ roleContractVersion: 2 });
  });

  it('no recognised contract: DevControlReadExtras differs or is missing', async () => {
    const edited = contract();
    edited.Statement[2].Action.pop();
    expect(await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras'], document: encode(edited) }))).toMatchObject({ readExtras: 'differs', roleContractVersion: 'none' });
    expect(await compare(fakeIam({ attached: RECOMMENDED, inline: [COMPUTE_OPTIMIZER_POLICY_NAME], coDocument: encode(coPolicy()) })))
      .toMatchObject({ readExtras: 'missing', computeOptimizerRead: 'matches', roleContractVersion: 'none' });
  });

  it('DevControlComputeOptimizerRead is still counted in otherCount (the served count is unchanged until v2 is published)', async () => {
    const result = await compare(fakeIam({ attached: RECOMMENDED, inline: ['DevControlReadExtras', COMPUTE_OPTIMIZER_POLICY_NAME], document: encode(contract()), coDocument: encode(coPolicy()) }));
    expect(result).toMatchObject({ otherCount: 1 });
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

describe('the IAM commands of the compare are constructed in connect-policy-compare.ts only', () => {
  it('no other non-test backend file constructs them', () => {
    const root = path.join(__dirname, '../..');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(full); continue; }
        if (!entry.name.endsWith('.ts') || full.endsWith(path.join('services', 'connect-policy-compare.ts'))) continue;
        if (/new\s+(ListAttachedRolePoliciesCommand|ListRolePoliciesCommand|GetRolePolicyCommand)\s*\(/.test(fs.readFileSync(full, 'utf8'))) offenders.push(full);
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
