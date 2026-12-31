/**
 * The customer's remediation role template (Auto-Remediation PR-2, founder
 * decision D-10): what it allows, denies and trusts, read from the file. Not
 * published: the sandbox checks (D-14) come first.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { REMEDIATION_TEMPLATE_STATUS } from '../services/remediation-access/contract';

const REPO = path.join(__dirname, '../../..');
const FILE = 'lib/aws/cloudformation/devcontrol-remediation.v1.template.json';
const text = fs.readFileSync(path.join(REPO, FILE), 'utf8');
const template = JSON.parse(text);
const role = template.Resources.DevControlRemediationRole;
const statements: any[] = role.Properties.Policies[0].PolicyDocument.Statement;
const list = (v: unknown) => (Array.isArray(v) ? v : [v]);
const ALLOWED = ['ec2:CreateSnapshot', 'ec2:CreateTags', 'ec2:StopInstances'];

it('is pinned, not hosted, and the backend uses an identical copy', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'lib/aws/cloudformation/published-remediation-templates.json'), 'utf8'));
  expect(manifest).toEqual({ 1: { file: path.basename(FILE), sourceSha256: createHash('sha256').update(text).digest('hex'), contractVersion: 1, hosted: false } });
  expect(fs.readFileSync(path.join(REPO, 'backend/src/config/devcontrol-remediation.v1.template.json'), 'utf8')).toBe(text);
  expect(REMEDIATION_TEMPLATE_STATUS).toBe('pending_sandbox_checks');
});

it('one role, one inline policy, no managed policy, nothing else in the stack', () => {
  expect(Object.keys(template.Resources)).toEqual(['DevControlRemediationRole']);
  expect(role.Type).toBe('AWS::IAM::Role');
  expect(role.Properties.Policies).toHaveLength(1);
  expect(role.Properties).not.toHaveProperty('ManagedPolicyArns');
});

it('allows exactly three actions, with no wildcard, NotAction or NotResource', () => {
  const allows = statements.filter((s) => s.Effect === 'Allow');
  expect([...new Set(allows.flatMap((s) => list(s.Action)))].sort()).toEqual(ALLOWED);
  for (const s of allows) expect(Object.keys(s).sort().filter((k) => /^Not/.test(k))).toEqual([]);
  expect(text).not.toMatch(/ec2:(Start|Terminate|Reboot|Modify|Delete|Run)|"(iam|s3|kms):/);
});

it('denies everything else', () => {
  const rest = statements.filter((s) => s.NotAction);
  expect(rest).toEqual([{ Sid: 'NothingElse', Effect: 'Deny', NotAction: expect.any(Array), Resource: '*' }]);
  expect([...rest[0].NotAction].sort()).toEqual(ALLOWED);
});

it('devcontrol:protect stops a stop in IAM itself, whatever its value', () => {
  expect(statements).toContainEqual({ Sid: 'NeverStopProtected', Effect: 'Deny', Action: 'ec2:StopInstances', Resource: '*', Condition: { Null: { 'aws:ResourceTag/devcontrol:protect': 'false' } } });
  expect(statements.find((s) => s.Effect === 'Allow' && list(s.Action).includes('ec2:StopInstances')).Condition).toEqual({ Null: { 'aws:ResourceTag/devcontrol:protect': 'true' } });
});

it('snapshots only with the three DevControl tags; tags only while creating one', () => {
  const onSnapshot = statements.find((s) => s.Sid === 'CreateOnlyTaggedSnapshots');
  expect(onSnapshot.Condition.StringEquals).toEqual({ 'aws:RequestTag/devcontrol:created-by': 'devcontrol-remediation' });
  expect(onSnapshot.Condition.Null).toEqual({ 'aws:RequestTag/devcontrol:approval-id': 'false', 'aws:RequestTag/devcontrol:instance-id': 'false' });
  expect(statements.find((s) => s.Sid === 'TagSnapshotsAtCreation').Condition).toEqual({ StringEquals: { 'ec2:CreateAction': 'CreateSnapshot' } });
  expect(statements.find((s) => s.Sid === 'NeverTagAnythingElse')).toMatchObject({ Effect: 'Deny', Action: 'ec2:CreateTags', Resource: '*' });
});

it("trusts DevControl's one remediation role only, with the External ID and a SourceIdentity", () => {
  expect(role.Properties.AssumeRolePolicyDocument.Statement).toEqual([{
    Sid: 'DevControlRemediationTrust', Effect: 'Allow', Principal: { AWS: '{{PLATFORM_REMEDIATION_PRINCIPAL_ARN}}' }, Action: ['sts:AssumeRole', 'sts:SetSourceIdentity'],
    Condition: { StringEquals: { 'sts:ExternalId': { Ref: 'RemediationExternalId' } }, Null: { 'sts:SourceIdentity': 'false' } },
  }]);
  expect(text.match(/\{\{PLATFORM_REMEDIATION_PRINCIPAL_ARN\}\}/g)).toHaveLength(1);
  expect(text).not.toMatch(/\d{12}(?!\d)/);
});

it("the read-only role's templates are unchanged and gain no remediation action", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO, 'lib/aws/cloudformation/published-templates.json'), 'utf8'));
  for (const { file, sourceSha256 } of Object.values<{ file: string; sourceSha256: string }>(manifest)) {
    const body = fs.readFileSync(path.join(REPO, 'lib/aws/cloudformation', file), 'utf8');
    expect(createHash('sha256').update(body).digest('hex')).toBe(sourceSha256);
    expect(body).not.toMatch(/ec2:(StopInstances|CreateSnapshot|CreateTags)/);
  }
});
