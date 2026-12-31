/**
 * Is the customer's remediation role exactly the template's (Q7)? Read with the
 * workspace's READ role, then proved by assuming it with a session that can do
 * nothing. Anything unreadable, different or extra is not ready: fail closed.
 *
 * Run by "Check setup", before the snapshot, and again before the stop. A
 * document is compared in memory and dropped; only a status and a code leave.
 */
import { GetRoleCommand, GetRolePolicyCommand, ListAttachedRolePoliciesCommand, ListRolePoliciesCommand } from '@aws-sdk/client-iam';
import { awsErrorForLog } from '../../utils/aws-error-log';
import type { AWSClients } from '../aws-client-factory.service';
import { parsePolicyDocument } from '../connect-policy-compare';
import { isPlatformAwsCredentialsUnavailable, RemediationAccountMismatchError, type RemediationRoleRequest, type RemediationSession } from '../platform-sts';
import { canonicalDocument, CHECK_SESSION_POLICY, expectedPolicy, expectedTrust, REMEDIATION_POLICY_NAME } from './contract';

export type RoleStatus = 'ready' | 'trust_mismatch' | 'policy_differs' | 'policy_unreadable' | 'assume_denied' | 'account_mismatch';
/** 'platform_unavailable': DevControl's own identity failed. It says nothing about the customer's role. */
export type RoleCheck = { status: RoleStatus; code: string | null } | { status: 'platform_unavailable'; code: string };

export interface RoleTarget {
  recordId: string;
  accountId: string;
  roleName: string;
  externalId: string;
  platformRoleArn: string;
}

export const roleArnOf = (t: Pick<RoleTarget, 'accountId' | 'roleName'>) => `arn:aws:iam::${t.accountId}:role/${t.roleName}`;

function nameOf(error: unknown): string {
  return String((error as { name?: unknown } | null)?.name ?? '');
}

/** The documents AWS holds for the role, against the template. */
export async function compareRole(iam: AWSClients['iam'], t: RoleTarget): Promise<RoleCheck> {
  try {
    const { Role } = await iam.send(new GetRoleCommand({ RoleName: t.roleName }));
    if (Role?.Arn !== roleArnOf(t)) return { status: 'account_mismatch', code: 'role_arn_differs' };
    const trust = canonicalDocument(parsePolicyDocument(Role.AssumeRolePolicyDocument));
    if (trust === null || trust !== canonicalDocument(expectedTrust(t.platformRoleArn, t.externalId))) return { status: 'trust_mismatch', code: 'trust_policy_differs' };

    const attached = await iam.send(new ListAttachedRolePoliciesCommand({ RoleName: t.roleName }));
    if (!attached.AttachedPolicies) return { status: 'policy_unreadable', code: 'policies_unreadable' };
    if (attached.IsTruncated || attached.AttachedPolicies.length > 0) return { status: 'policy_differs', code: 'other_policies_attached' };
    const inline = await iam.send(new ListRolePoliciesCommand({ RoleName: t.roleName }));
    if (!inline.PolicyNames) return { status: 'policy_unreadable', code: 'policies_unreadable' };
    if (inline.IsTruncated || inline.PolicyNames.length !== 1 || inline.PolicyNames[0] !== REMEDIATION_POLICY_NAME) return { status: 'policy_differs', code: 'inline_policies_differ' };
    const { PolicyDocument } = await iam.send(new GetRolePolicyCommand({ RoleName: t.roleName, PolicyName: REMEDIATION_POLICY_NAME }));
    const document = canonicalDocument(parsePolicyDocument(PolicyDocument));
    if (document === null || document !== canonicalDocument(expectedPolicy(t.accountId))) return { status: 'policy_differs', code: 'policy_document_differs' };
    // A boundary can only narrow the role: reported, not refused.
    return { status: 'ready', code: Role.PermissionsBoundary ? 'permissions_boundary' : null };
  } catch (error) {
    if (nameOf(error) === 'NoSuchEntityException' || nameOf(error) === 'NoSuchEntity') return { status: 'assume_denied', code: 'role_not_found' };
    console.error(`[Remediation] role read failed: ${awsErrorForLog(error)}`);
    return { status: 'policy_unreadable', code: 'role_unreadable' };
  }
}

/** Why a session could not be had, as a role status. */
export function assumeFailure(error: unknown): RoleCheck {
  if (isPlatformAwsCredentialsUnavailable(error)) return { status: 'platform_unavailable', code: 'platform_unavailable' };
  if (error instanceof RemediationAccountMismatchError) return { status: 'account_mismatch', code: 'session_account_differs' };
  console.error(`[Remediation] assuming the remediation role failed: ${awsErrorForLog(error)}`);
  return { status: 'assume_denied', code: /^AccessDenied/.test(nameOf(error)) ? 'access_denied' : 'assume_failed' };
}

export type Assume = (request: RemediationRoleRequest) => Promise<RemediationSession>;

export async function checkRole(iam: AWSClients['iam'], assume: Assume, t: RoleTarget): Promise<RoleCheck> {
  const compared = await compareRole(iam, t);
  if (compared.status !== 'ready') return compared;
  try {
    await assume({ platformRoleArn: t.platformRoleArn, roleArn: roleArnOf(t), externalId: t.externalId, sourceIdentity: t.recordId, sessionPolicy: CHECK_SESSION_POLICY, accountId: t.accountId });
    return compared;
  } catch (error) {
    return assumeFailure(error);
  }
}
