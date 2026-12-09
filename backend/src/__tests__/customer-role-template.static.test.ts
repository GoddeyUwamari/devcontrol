/**
 * The DevControl CloudFormation template (AWS connect PR D2, D2-D1): the
 * current version creates exactly the role the manual setup describes, and a
 * published version never changes.
 *
 * PR-1b part 2 (B4, B7): v2 is in the manifest, prepared but not offered. Every
 * published version is held to TT1-TT10 (its own inline policies per its contract's
 * manifest, each statement-equal to its lib file and "matches" in the compare), and
 * the offered version stays '1'.
 *
 * Compared against the sources the Connect page and the policy compare use:
 * the trust-policy builder, lib/aws/customer-role-inline-policy.json, the
 * managed-policy constants and the permission contract. Placeholders only; no
 * AWS. The template's intrinsic functions are resolved symbolically.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { buildTrustPolicy } from '../services/customer-role-trust-policy';
import {
  COMPUTE_OPTIMIZER_POLICY_NAME,
  DENY_EXTRAS_POLICY_NAME,
  READ_EXTRAS_POLICY_NAME,
  ROLE_CONTRACT_MANIFEST,
  SECURITY_AUDIT_ARN,
  VIEW_ONLY_ACCESS_ARN,
  compareRolePolicies,
  computeOptimizerReadVerdict,
  contractStatusOf,
  denyExtrasVerdict,
  readExtrasVerdict,
  type IamSender,
  type RoleContractPolicyName,
} from '../services/connect-policy-compare';
import { CURRENT_TEMPLATE_VERSION, CUSTOMER_ROLE_TEMPLATES, OFFERED_ROLE_CONTRACT, isOfferableTemplateVersion } from '../services/customer-role-template';
import { WELL_FORMED_EXTERNAL_ID, generateExternalId, isWellFormedExternalId } from '../repositories/aws-external-id.repository';
import { checkNewConnectionRoleArn } from '../utils/devcontrolRoleArn';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const TEMPLATE_DIR = path.join(REPO_ROOT, 'lib', 'aws', 'cloudformation');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(TEMPLATE_DIR, 'published-templates.json'), 'utf8')) as Record<string, { file: string; sourceSha256: string; contractVersion: 1 | 2 }>;
/** Every published version, each held to TT1-TT10. */
const VERSIONS = Object.keys(MANIFEST);
/** Each contract policy's lib file: the JSON the Connect page's manual setup shows and copies. */
const LIB_POLICY_FILE: Record<RoleContractPolicyName, string> = {
  [READ_EXTRAS_POLICY_NAME]: 'customer-role-inline-policy.json',
  [COMPUTE_OPTIMIZER_POLICY_NAME]: 'customer-role-co-policy.json',
  [DENY_EXTRAS_POLICY_NAME]: 'customer-role-deny-extras-policy.json',
};
const VERDICT_OF: Record<RoleContractPolicyName, (encoded: string) => string> = {
  [READ_EXTRAS_POLICY_NAME]: (encoded) => readExtrasVerdict(encoded, ACCOUNT),
  [COMPUTE_OPTIMIZER_POLICY_NAME]: computeOptimizerReadVerdict,
  [DENY_EXTRAS_POLICY_NAME]: denyExtrasVerdict,
};

const ACCOUNT = '123456789012';
const EXTERNAL = 'X-EXTERNAL';
const PLACEHOLDER = '{{PLATFORM_ACCOUNT_ID}}';

const readTemplate = (version: string) => fs.readFileSync(path.join(TEMPLATE_DIR, MANIFEST[version].file), 'utf8');
const templateOf = (version: string) => JSON.parse(readTemplate(version));
const roleOf = (version: string) => templateOf(version).Resources.DevControlRole;

/** Resolves Ref ExternalId, the platform placeholder and Fn::Sub ${AWS::AccountId}; any other intrinsic fails. */
function resolve(value: unknown): unknown {
  if (typeof value === 'string') return value.split(PLACEHOLDER).join(ACCOUNT);
  if (Array.isArray(value)) return value.map(resolve);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === 'Ref') {
      if ((value as { Ref: string }).Ref !== 'ExternalId') throw new Error(`unexpected Ref ${(value as { Ref: string }).Ref}`);
      return EXTERNAL;
    }
    if (keys.length === 1 && keys[0] === 'Fn::Sub') {
      const text = (value as Record<string, unknown>)['Fn::Sub'];
      if (typeof text !== 'string') throw new Error('Fn::Sub with variables');
      const resolved = text.split('${AWS::AccountId}').join(ACCOUNT);
      if (resolved.includes('${')) throw new Error(`unresolved Fn::Sub variable in ${text}`);
      return resolved;
    }
    if (keys.some((k) => k.startsWith('Fn::'))) throw new Error(`unexpected intrinsic ${keys.join(',')}`);
    return Object.fromEntries(keys.map((k) => [k, resolve((value as Record<string, unknown>)[k])]));
  }
  return value;
}

/** A lib policy file as the manual setup's reader fills it in: <ACCOUNT_ID> replaced. */
const libPolicy = (name: RoleContractPolicyName) =>
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'lib', 'aws', LIB_POLICY_FILE[name]), 'utf8').split('<ACCOUNT_ID>').join(ACCOUNT));
const sha256 = (text: string) => crypto.createHash('sha256').update(text).digest('hex');

const EXTERNAL_ID_CORPUS = [
  ...Array.from({ length: 20 }, () => generateExternalId()),
  'ab', 'a'.repeat(64), 'legacy+value', 'legacy=value', 'a,b', 'a.b', 'name@example', 'urn:x', 'a/b', 'a_b', 'a-b',
  'a', 'a'.repeat(65), 'has space', 'café-id', '', 'line\nbreak', 'tab\there', 'quote"id', 'semi;colon',
];

const ROLE_NAME_CORPUS = [
  'DevControlRole', 'DevControlRole-prod', 'DevControlRole_2', 'DevControlRole+x=y,z.w@v', `DevControlRole${'a'.repeat(50)}`,
  'devcontrolrole', 'DevControl', 'XDevControlRole', 'path/DevControlRole', 'DevControlRole/x', 'DevControlRole x',
  `DevControlRole${'a'.repeat(51)}`, 'DevControlRoleé', '',
];

describe.each(VERSIONS)('template v%s', (version) => {
  const template = () => templateOf(version);
  const role = () => roleOf(version);

  describe('TT1 one IAM role, nothing else', () => {
    it('has exactly one resource, an AWS::IAM::Role with exactly the expected properties', () => {
      const doc = template();
      expect(Object.keys(doc).sort()).toEqual(['AWSTemplateFormatVersion', 'Description', 'Outputs', 'Parameters', 'Resources']);
      expect(Object.keys(doc.Resources)).toEqual(['DevControlRole']);
      const resource = role();
      expect(Object.keys(resource).sort()).toEqual(['Properties', 'Type']);
      expect(resource.Type).toBe('AWS::IAM::Role');
      expect(Object.keys(resource.Properties).sort()).toEqual(
        ['AssumeRolePolicyDocument', 'Description', 'ManagedPolicyArns', 'MaxSessionDuration', 'Path', 'Policies', 'RoleName'].sort()
      );
      expect(resource.Properties.Path).toBe('/');
      expect(resource.Properties.MaxSessionDuration).toBe(3600);
      expect(resource.Properties.RoleName).toEqual({ Ref: 'RoleName' });
    });
  });

  describe('TT2 trust policy parity', () => {
    it('equals the trust policy the Connect page shows, for the same External ID and platform account', () => {
      expect(resolve(role().Properties.AssumeRolePolicyDocument)).toStrictEqual(buildTrustPolicy(EXTERNAL, ACCOUNT));
    });
  });

  describe('TT3 inline policy parity', () => {
    const names = () => ROLE_CONTRACT_MANIFEST[MANIFEST[version].contractVersion];

    it('has exactly its contract\'s inline policies, in manifest order, each equal statement for statement to the JSON the page shows', () => {
      const policies = role().Properties.Policies as Array<Record<string, unknown>>;
      expect(policies.map((p) => p.PolicyName)).toEqual([...names()]);
      for (const policy of policies) {
        expect(Object.keys(policy).sort()).toEqual(['PolicyDocument', 'PolicyName']);
        const name = policy.PolicyName as RoleContractPolicyName;
        expect({ name, document: resolve(policy.PolicyDocument) }).toStrictEqual({ name, document: libPolicy(name) });
      }
    });

    it("each is what the policy compare calls 'matches' for a stack-made role", () => {
      for (const policy of role().Properties.Policies as Array<{ PolicyName: RoleContractPolicyName; PolicyDocument: unknown }>) {
        const encoded = encodeURIComponent(JSON.stringify(resolve(policy.PolicyDocument)));
        expect({ name: policy.PolicyName, verdict: VERDICT_OF[policy.PolicyName](encoded) }).toEqual({ name: policy.PolicyName, verdict: 'matches' });
      }
    });
  });

  describe('TT4 managed policies', () => {
    it('are exactly SecurityAudit and job-function/ViewOnlyAccess', () => {
      expect(role().Properties.ManagedPolicyArns).toStrictEqual([SECURITY_AUDIT_ARN, VIEW_ONLY_ACCESS_ARN]);
    });
  });

  describe('TT5 the platform account is a placeholder', () => {
    it('appears exactly once, only in the trust principal, and no 12-digit literal is present', () => {
      const text = readTemplate(version);
      expect(text.split(PLACEHOLDER)).toHaveLength(2);
      expect(role().Properties.AssumeRolePolicyDocument.Statement[0].Principal.AWS).toBe(`arn:aws:iam::${PLACEHOLDER}:root`);
      expect(text).not.toMatch(/\d{12}/);
    });
  });

  describe('TT6 ExternalId parameter', () => {
    it('uses the repository alphabet, 2 to 64 characters, with no default and no NoEcho', () => {
      const parameter = template().Parameters.ExternalId;
      expect(parameter.Type).toBe('String');
      expect(parameter.AllowedPattern).toBe(WELL_FORMED_EXTERNAL_ID.source);
      expect(parameter.MinLength).toBe(2);
      expect(parameter.MaxLength).toBe(64);
      expect(parameter).not.toHaveProperty('Default');
      expect(parameter).not.toHaveProperty('NoEcho');
    });

    it.each(EXTERNAL_ID_CORPUS.map((value) => [JSON.stringify(value), value]))('accepts %s exactly when the repository does', (_label, value) => {
      const parameter = template().Parameters.ExternalId;
      const templateAccepts = new RegExp(parameter.AllowedPattern).test(value) && value.length >= parameter.MinLength && value.length <= parameter.MaxLength;
      expect(templateAccepts).toBe(isWellFormedExternalId(value));
    });
  });

  describe('TT7 RoleName parameter', () => {
    it('defaults to DevControlRole, at most 64 characters, prefix pattern anchored at both ends', () => {
      const parameter = template().Parameters.RoleName;
      expect(parameter.Type).toBe('String');
      expect(parameter.Default).toBe('DevControlRole');
      expect(parameter.MaxLength).toBe(64);
      expect(parameter.AllowedPattern).toBe('^DevControlRole[\\w+=,.@-]*$');
    });

    it.each(ROLE_NAME_CORPUS.map((value) => [JSON.stringify(value), value]))('accepts %s exactly when the connect rule accepts its ARN', (_label, name) => {
      const parameter = template().Parameters.RoleName;
      const templateAccepts = new RegExp(parameter.AllowedPattern).test(name) && name.length <= parameter.MaxLength;
      const connectAccepts = checkNewConnectionRoleArn(`arn:aws:iam::${ACCOUNT}:role/${name}`).ok && name.length <= 64;
      expect(templateAccepts).toBe(connectAccepts);
    });
  });

  describe('TT8 outputs', () => {
    it('are the role ARN and the template version', () => {
      const outputs = template().Outputs;
      expect(Object.keys(outputs).sort()).toEqual(['RoleArn', 'TemplateVersion']);
      expect(outputs.RoleArn.Value).toStrictEqual({ 'Fn::GetAtt': ['DevControlRole', 'Arn'] });
      expect(outputs.TemplateVersion.Value).toBe(version);
    });
  });

  describe('TT10 patterns use only syntax JavaScript and CloudFormation share', () => {
    it('anchors, character classes, \\w and {m,n} only: no lookaround, backreference, named group or flag', () => {
      for (const parameter of Object.values(template().Parameters) as Array<{ AllowedPattern?: string }>) {
        const pattern = parameter.AllowedPattern as string;
        expect(pattern.startsWith('^') && pattern.endsWith('$')).toBe(true);
        expect(pattern).not.toMatch(/\(\?|\\[1-9]|\\k<|\\p\{/);
      }
    });
  });
});

describe('TT9 published versions are frozen and linked to the contract', () => {
  it('every published file matches its pinned SHA-256', () => {
    expect(Object.keys(MANIFEST).length).toBeGreaterThan(0);
    for (const [version, entry] of Object.entries(MANIFEST)) {
      expect({ version, sha256: sha256(readTemplate(version)) }).toEqual({ version, sha256: entry.sourceSha256 });
    }
  });

  it('v1 is this exact file', () => {
    expect(MANIFEST['1']).toEqual({ file: 'devcontrol-role.v1.template.json', sourceSha256: 'be50a2ead56e1052db83832692b388c0f42d0fafe8b3308e015b5888a974b0fe', contractVersion: 1 });
  });

  it('v2 is this exact file (prepared, not offered: PR-1b part 2, B4)', () => {
    expect(MANIFEST['2']).toEqual({ file: 'devcontrol-role.v2.template.json', sourceSha256: '347d253a13b1c28c1b306970f3f01def57a93e3deb69bcebf69c734a45d040b0', contractVersion: 2 });
    expect(Object.keys(MANIFEST)).toEqual(['1', '2']);
  });

  it("the backend's version map equals the manifest, and the offered contract is the current version's", () => {
    expect(Object.fromEntries(Object.entries(MANIFEST).map(([v, e]) => [v, { contractVersion: e.contractVersion }]))).toStrictEqual(CUSTOMER_ROLE_TEMPLATES);
    expect(OFFERED_ROLE_CONTRACT).toBe(CUSTOMER_ROLE_TEMPLATES[CURRENT_TEMPLATE_VERSION].contractVersion);
  });

  it("v2 is prepared, not offered: the current version is still '1', and only v1 may be offered", () => {
    expect(CURRENT_TEMPLATE_VERSION).toBe('1');
    expect(OFFERED_ROLE_CONTRACT).toBe(1);
    expect(isOfferableTemplateVersion('1')).toBe(true);
    expect(isOfferableTemplateVersion('2')).toBe(false);
  });

  it("the Connect page's OFFERED_TEMPLATE_VERSION mirror equals CURRENT_TEMPLATE_VERSION", () => {
    const mirror = fs.readFileSync(path.join(REPO_ROOT, 'app', '(app)', 'connect-aws', 'offeredTemplate.ts'), 'utf8');
    const declared = [...mirror.matchAll(/^export const OFFERED_TEMPLATE_VERSION\b[^=]*= '([^']*)';?[ \t]*$/gm)].map((m) => m[1]);
    expect(declared).toEqual([CURRENT_TEMPLATE_VERSION]);
    expect(mirror).not.toMatch(/process\.env|import\.meta\.env/);
  });

  // Review L-3: the offered version changes only in a reviewed switch PR, never through a deploy variable.
  it('CURRENT_TEMPLATE_VERSION is a plain string literal in customer-role-template.ts, never derived from the environment', () => {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'backend', 'src', 'services', 'customer-role-template.ts'), 'utf8');
    const declared = [...source.matchAll(/^export const CURRENT_TEMPLATE_VERSION\b[^=]*= '([^']*)';?[ \t]*$/gm)].map((m) => m[1]);
    expect(declared).toEqual([CURRENT_TEMPLATE_VERSION]);
    expect(source).not.toMatch(/process\.env|import\.meta\.env/);
  });

  it('the offered version and contract ignore the environment, the configured CONNECT_TEMPLATE_VERSION included', () => {
    const saved = { ...process.env };
    try {
      for (const name of ['CONNECT_TEMPLATE_VERSION', 'CONNECT_OFFERED_TEMPLATE_VERSION', 'OFFERED_TEMPLATE_VERSION', 'CURRENT_TEMPLATE_VERSION', 'NEXT_PUBLIC_OFFERED_TEMPLATE_VERSION']) process.env[name] = '2';
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const fresh = require('../services/customer-role-template') as typeof import('../services/customer-role-template');
        expect(fresh.CURRENT_TEMPLATE_VERSION).toBe(CURRENT_TEMPLATE_VERSION);
        expect(fresh.OFFERED_ROLE_CONTRACT).toBe(OFFERED_ROLE_CONTRACT);
        expect(fresh.isOfferableTemplateVersion('2')).toBe(isOfferableTemplateVersion('2'));
      });
    } finally {
      process.env = saved;
    }
  });

  it.each(VERSIONS)('v%s: the file name and the template description name the version', (version) => {
    expect(MANIFEST[version].file).toBe(`devcontrol-role.v${version}.template.json`);
    expect(templateOf(version).Description).toContain(`template v${version}`);
  });

  it("v1's role description names its version (hosted and locked: its \"read-only access\" wording stays, a known limitation)", () => {
    expect(roleOf('1').Properties.Description).toBe('DevControl read-only access (template v1)');
  });

  it('v2: the two descriptions are the founder\'s wording (PR-1b part 2 review M-1, Dec 9), and neither claims read-only access', () => {
    expect(templateOf('2').Description).toBe('DevControl connection role (template v2)');
    expect(roleOf('2').Properties.Description).toBe(
      'Role DevControl assumes to read AWS configuration and metadata. Its inline policies deny content reads and Compute Optimizer changes.'
    );
    expect(`${templateOf('2').Description} ${roleOf('2').Properties.Description}`).not.toMatch(/read-only|read only|no write/i);
  });
});

describe('B7 a stack-made role reads its own contract in the compare', () => {
  /** A role made from `version`'s template: its managed policies and its resolved inline documents. */
  function stackRole(version: string): IamSender {
    const properties = roleOf(version).Properties;
    const documents = new Map<string, unknown>((properties.Policies as Array<{ PolicyName: string; PolicyDocument: unknown }>).map((p) => [p.PolicyName, resolve(p.PolicyDocument)]));
    return {
      send: async (command: unknown) => {
        const name = (command as object).constructor.name;
        if (name === 'ListAttachedRolePoliciesCommand') return { AttachedPolicies: (properties.ManagedPolicyArns as string[]).map((PolicyArn) => ({ PolicyArn })), IsTruncated: false };
        if (name === 'ListRolePoliciesCommand') return { PolicyNames: [...documents.keys()], IsTruncated: false };
        if (name === 'GetRolePolicyCommand') {
          const policyName = (command as { input: { PolicyName: string } }).input.PolicyName;
          return { PolicyName: policyName, PolicyDocument: encodeURIComponent(JSON.stringify(documents.get(policyName))) };
        }
        throw new Error(`unexpected ${name}`);
      },
    };
  }

  it.each(VERSIONS)('template v%s: every policy matches and the role is its manifest contract', async (version) => {
    const result = await compareRolePolicies({ iam: stackRole(version), roleArn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, accountId: ACCOUNT, context: 'test' });
    expect(result).toMatchObject({ unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', otherCount: 0, roleContractVersion: MANIFEST[version].contractVersion });
  });

  it("the v2 template's three resolved Policies give contract 2: supported while v1 is offered, current once v2 is", async () => {
    const result = await compareRolePolicies({ iam: stackRole('2'), roleArn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, accountId: ACCOUNT, context: 'test' });
    expect(result).toMatchObject({ readExtras: 'matches', computeOptimizerRead: 'matches', denyExtras: 'matches', roleContractVersion: 2 });
    if (result.unreadable) throw new Error('unreadable');
    const verdicts = { readExtras: result.readExtras, computeOptimizerRead: result.computeOptimizerRead!, denyExtras: result.denyExtras!, readOnlyAccess: result.readOnlyAccess };
    expect(contractStatusOf(verdicts)).toBe('supported');
    expect(contractStatusOf(verdicts, 2)).toBe('current');
  });
});

