/**
 * The customer's remediation role in DevControl: set up, checked, removed (Q1,
 * Q2, D-8). Owners set up and remove; owners and admins check. Nothing here
 * writes to AWS: removing only makes DevControl stop using the role.
 *
 * The External ID is shown to owners and admins only, and is never logged.
 */
import { randomBytes } from 'crypto';
import { platformRemediationRoleArn } from '../../config/remediation-execution';
import type { AwsAccountRow } from '../../repositories/aws-accounts.repository';
import * as repo from '../../repositories/remediation-approvals.repository';
import * as runs from '../../repositories/remediation-execution.repository';
import { activeWorkspaceGuard } from '../../organizations/active-workspace';
import { withOrgClient, withOrgTransaction } from '../github-app/db';
import { assumeRemediationRole, type RemediationRoleRequest, type RemediationSession, type StoredRemediationRole } from '../platform-sts';
import { accountOfRun, eligibleAccount, notConnected, readClientsOf, refuseMoreThanOneAccount, RemediationRefusal, requireLiveRole, type RemediationApprovalDeps } from '../remediation-approvals/service';
import { REMEDIATION_ROLE_NAME, REMEDIATION_TEMPLATE_STATUS, REMEDIATION_TEMPLATE_VERSION } from './contract';
import { checkRole, roleArnOf, type RoleCheck, type RoleTarget } from './role-check';

export interface RemediationAccessDeps extends Pick<RemediationApprovalDeps, 'source' | 'clients'> {
  platformRoleArn: () => string | null;
  assume: (request: RemediationRoleRequest, organizationId: string) => Promise<RemediationSession>;
}

/**
 * The one role DevControl may assume for `sourceIdentity` (K-1): an approval of this
 * workspace, or for a setup check one of its role records. It is the role stored for
 * that approval's or record's own connection, while the connection is active and still
 * the same AWS account. Null, so refused, for anything else.
 */
async function storedRoleOf(db: repo.Queryable, organizationId: string, sourceIdentity: string): Promise<StoredRemediationRole | null> {
  const approval = await repo.getApproval(db, organizationId, sourceIdentity);
  const role = approval ? await runs.readAccessRole(db, organizationId, approval.connectionId) : await runs.readAccessRoleById(db, organizationId, sourceIdentity);
  const account = role && await accountOfRun(db, organizationId, approval ?? { connectionId: role.connectionId, awsAccountId: role.accountId });
  const externalId = await runs.readExternalId(db, organizationId);
  const platformRoleArn = platformRemediationRoleArn();
  if (!role || !account || role.accountId !== account.account_id || !externalId || !platformRoleArn) return null;
  return { platformRoleArn, roleArn: roleArnOf(role), externalId, accountId: role.accountId };
}

/** Each AssumeRole asks the database again whether the workspace is open, and which role is stored. */
export function defaultAccessDeps(source: RemediationApprovalDeps['source']): Pick<RemediationAccessDeps, 'platformRoleArn' | 'assume'> {
  return {
    platformRoleArn: () => platformRemediationRoleArn(),
    assume: (request, organizationId) => assumeRemediationRole(request, {
      assertWorkspaceActive: () => withOrgClient(source, organizationId, (db) => activeWorkspaceGuard(db, organizationId)()),
      storedRole: (sourceIdentity) => withOrgClient(source, organizationId, (db) => storedRoleOf(db, organizationId, sourceIdentity)),
    }),
  };
}

export interface AccessView {
  status: string;
  statusCode: string | null;
  roleName: string;
  templateVersion: number;
  lastCheckedAt: Date | null;
  lastReadyAt: Date | null;
  /** The template can't be installed yet: it waits for its sandbox checks. */
  templateStatus: string;
  externalId?: string | null;
}

async function view(db: repo.Queryable, organizationId: string, account: AwsAccountRow | null, showExternalId: boolean): Promise<AccessView> {
  const role = account && await runs.readAccessRole(db, organizationId, account.id);
  return {
    status: role?.status ?? 'not_set_up', statusCode: role?.statusCode ?? null, roleName: role?.roleName ?? REMEDIATION_ROLE_NAME,
    templateVersion: role?.templateVersion ?? REMEDIATION_TEMPLATE_VERSION, lastCheckedAt: role?.lastCheckedAt ?? null, lastReadyAt: role?.lastReadyAt ?? null,
    templateStatus: REMEDIATION_TEMPLATE_STATUS,
    ...(showExternalId ? { externalId: await runs.readExternalId(db, organizationId) } : {}),
  };
}

export function readAccess(deps: RemediationAccessDeps, organizationId: string, viewerRole: string): Promise<AccessView> {
  return withOrgClient(deps.source, organizationId, async (db) => {
    // Otherwise a role that is ready would read "not set up".
    await refuseMoreThanOneAccount(db, organizationId);
    return view(db, organizationId, await eligibleAccount(db, organizationId), viewerRole === 'owner' || viewerRole === 'admin');
  });
}

export function setUpAccess(deps: RemediationAccessDeps, organizationId: string, userId: string): Promise<AccessView> {
  return withOrgTransaction(deps.source, organizationId, async (db) => {
    const actor = await requireLiveRole(db, organizationId, userId, ['owner'], 'Only an owner can set up the remediation role.');
    await refuseMoreThanOneAccount(db, organizationId);
    const account = await eligibleAccount(db, organizationId);
    if (!account) throw notConnected();
    await runs.ensureExternalId(db, organizationId, randomBytes(24).toString('base64url'));
    if (!(await runs.readAccessRole(db, organizationId, account.id))) {
      await runs.insertAccessRole(db, organizationId, {
        connectionId: account.id, accountId: account.account_id as string, roleName: REMEDIATION_ROLE_NAME, templateVersion: REMEDIATION_TEMPLATE_VERSION,
      });
      await repo.insertEvent(db, organizationId, { event: 'role.checked', connectionId: account.id, actor, reason: 'set_up' });
    }
    return view(db, organizationId, account, true);
  });
}

/** Unused approvals are voided. A run already going is refused at its next check. */
export function removeAccess(deps: RemediationAccessDeps, organizationId: string, userId: string): Promise<{ approvalsVoided: number }> {
  return withOrgTransaction(deps.source, organizationId, async (db) => {
    const actor = await requireLiveRole(db, organizationId, userId, ['owner'], 'Only an owner can remove the remediation role.');
    await repo.lockPause(db, organizationId, 'SHARE');
    const removed = await runs.removeAccessRoles(db, organizationId);
    if (removed.length === 0) return { approvalsVoided: 0 };
    for (const connectionId of removed) await repo.insertEvent(db, organizationId, { event: 'role.checked', connectionId, actor, reason: 'removed' });
    const voided = await repo.voidUnused(db, organizationId, 'role_removed');
    for (const approvalId of voided) await repo.insertEvent(db, organizationId, { event: 'approval.voided', approvalId, actor, reason: 'role_removed' });
    return { approvalsVoided: voided.length };
  });
}

export interface ReadyRole { target: RoleTarget; check: RoleCheck }

/**
 * The live check (Q7), its result saved. Null when the role was never set up. DevControl's
 * own failure is not saved as the customer's. `approval`: checked for its run, in the
 * account it was given for; otherwise in the workspace's one account.
 */
export async function checkAccess(deps: RemediationAccessDeps, organizationId: string, { actor, approval }: { actor?: repo.Actor; approval?: repo.ApprovalRow } = {}): Promise<ReadyRole | null> {
  const stored = await withOrgClient(deps.source, organizationId, async (db) => {
    const account = approval ? await accountOfRun(db, organizationId, approval) : await eligibleAccount(db, organizationId);
    const role = account && await runs.readAccessRole(db, organizationId, account.id);
    return { account, role, externalId: await runs.readExternalId(db, organizationId) };
  });
  if (!stored.account || !stored.role || !stored.externalId) return null;
  const { account, role, externalId } = stored;
  const platformRoleArn = deps.platformRoleArn();
  const target: RoleTarget = { recordId: role.id, accountId: role.accountId, roleName: role.roleName, externalId, platformRoleArn: platformRoleArn ?? '' };
  if (!platformRoleArn) return { target, check: { status: 'platform_unavailable', code: 'platform_role_not_configured' } };

  const clients = account.account_id === role.accountId ? await readClientsOf(deps, organizationId, account, { inRun: approval !== undefined }) : null;
  const check: RoleCheck = clients
    ? await checkRole(clients.iam, (request) => deps.assume(request, organizationId), target)
    : { status: 'policy_unreadable', code: 'connection_unreadable' };
  if (check.status !== 'platform_unavailable') {
    await withOrgTransaction(deps.source, organizationId, async (db) => {
      await runs.saveRoleCheck(db, organizationId, role.id, check.status, check.code);
      if (actor || check.status !== 'ready') await repo.insertEvent(db, organizationId, { event: 'role.checked', connectionId: role.connectionId, actor, reason: check.status });
    });
  }
  return { target, check };
}

/** "Check setup": owner or admin (D-8). */
export async function recheckAccess(deps: RemediationAccessDeps, organizationId: string, userId: string): Promise<AccessView> {
  const actor = await withOrgClient(deps.source, organizationId, async (db) => {
    const who = await requireLiveRole(db, organizationId, userId, ['owner', 'admin'], 'Only an owner or admin can check the remediation role.');
    // Otherwise it would say "not set up" of a role that may be.
    await refuseMoreThanOneAccount(db, organizationId);
    return who;
  });
  const result = await checkAccess(deps, organizationId, { actor });
  if (!result) {
    // Also the answer when a second account was connected since the look above.
    await withOrgClient(deps.source, organizationId, (db) => refuseMoreThanOneAccount(db, organizationId));
    throw new RemediationRefusal(409, 'ROLE_NOT_SET_UP', "The remediation role isn't set up. An owner can set it up.");
  }
  if (result.check.status === 'platform_unavailable') {
    throw new RemediationRefusal(503, 'PLATFORM_UNAVAILABLE', "DevControl can't check the role right now. This isn't a problem with your AWS account or role.");
  }
  return readAccess(deps, organizationId, 'admin');
}
