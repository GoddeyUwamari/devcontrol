/**
 * What the customer's remediation role must be, exactly: the role in
 * lib/aws/cloudformation/devcontrol-remediation.v1.template.json (D-10,
 * approved subject to sandbox checks; not published). Everything here is read
 * from that one file, so the check and the template cannot drift apart.
 *
 * Also the narrower policy sent with every session: one snapshot of one volume,
 * or one stop of one instance. The session can do only what both allow.
 */
// A copy of the template (the backend builds from src/ only); the template test fails unless identical.
import TEMPLATE from '../../config/devcontrol-remediation.v1.template.json';

export const REMEDIATION_TEMPLATE_VERSION = 1;
export const REMEDIATION_ROLE_NAME = 'DevControlRemediation';
export const REMEDIATION_POLICY_NAME = TEMPLATE.Resources.DevControlRemediationRole.Properties.Policies[0].PolicyName;
/** The template is not published until the sandbox checks pass (D-10, D-14). */
export const REMEDIATION_TEMPLATE_STATUS = 'pending_sandbox_checks';

export const TAG_CREATED_BY = 'devcontrol:created-by';
export const TAG_APPROVAL_ID = 'devcontrol:approval-id';
export const TAG_INSTANCE_ID = 'devcontrol:instance-id';
export const CREATED_BY = 'devcontrol-remediation';

const PRINCIPAL_PLACEHOLDER = '{{PLATFORM_REMEDIATION_PRINCIPAL_ARN}}';

/** A template value as CloudFormation renders it for one account. Only what this template uses. */
function render(value: unknown, refs: Record<string, string>): unknown {
  if (Array.isArray(value)) return value.map((v) => render(v, refs));
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    if (typeof o.Ref === 'string') return refs[o.Ref];
    if (typeof o['Fn::Sub'] === 'string') return o['Fn::Sub'].replace(/\$\{([^}]+)\}/g, (_, name: string) => refs[name]);
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, render(v, refs)]));
  }
  return value === PRINCIPAL_PLACEHOLDER ? refs[PRINCIPAL_PLACEHOLDER] : value;
}

const PROPERTIES = TEMPLATE.Resources.DevControlRemediationRole.Properties;

export function expectedPolicy(accountId: string): unknown {
  return render(PROPERTIES.Policies[0].PolicyDocument, { 'AWS::Partition': 'aws', 'AWS::AccountId': accountId });
}

export function expectedTrust(platformRoleArn: string, externalId: string): unknown {
  return render(PROPERTIES.AssumeRolePolicyDocument, { [PRINCIPAL_PLACEHOLDER]: platformRoleArn, RemediationExternalId: externalId });
}

/** A value with keys sorted, and a one-element list equal to its element: the only differences AWS may introduce. */
function normal(value: unknown, lowerCase = false): unknown {
  if (Array.isArray(value)) {
    const items = value.map((v) => normal(v, lowerCase)).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    return items.length === 1 ? items[0] : items;
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, normal(v)]));
  }
  return lowerCase && typeof value === 'string' ? value.toLowerCase() : value;
}

/**
 * A policy document in one fixed form, or null when it is not one. Unlike
 * connect-policy-compare's, it keeps the version, the principal and any key it
 * does not know: whatever is not in the template makes the documents differ.
 */
export function canonicalDocument(document: unknown): string | null {
  if (document === null || typeof document !== 'object') return null;
  const { Statement, ...rest } = document as Record<string, unknown>;
  const statements = Array.isArray(Statement) ? Statement : Statement ? [Statement] : [];
  if (statements.length === 0 || statements.some((s) => s === null || typeof s !== 'object')) return null;
  const canon = statements.map((s) => {
    const { Sid: _sid, ...fields } = s as Record<string, unknown>;
    return JSON.stringify(normal(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, normal(v, k === 'Action' || k === 'NotAction')]))));
  });
  return JSON.stringify([normal(rest), canon.sort()]);
}

const statement = (Action: string | string[], Resource: string | string[]) => ({ Effect: 'Allow', Action, Resource });
const policy = (...Statement: unknown[]) => JSON.stringify({ Version: '2012-10-17', Statement });

/** Snapshot session: this volume, and new snapshots with their tags. */
export function snapshotSessionPolicy(t: { region: string; accountId: string; volumeId: string }): string {
  const snapshots = `arn:aws:ec2:${t.region}::snapshot/*`;
  return policy(
    statement('ec2:CreateSnapshot', [`arn:aws:ec2:${t.region}:${t.accountId}:volume/${t.volumeId}`, snapshots]),
    statement('ec2:CreateTags', snapshots));
}

/** Stop session: this instance only. */
export function stopSessionPolicy(t: { region: string; accountId: string; instanceId: string }): string {
  return policy(statement('ec2:StopInstances', `arn:aws:ec2:${t.region}:${t.accountId}:instance/${t.instanceId}`));
}

/** Setup check: a session that can do nothing. */
export const CHECK_SESSION_POLICY = policy({ Effect: 'Deny', Action: '*', Resource: '*' });
