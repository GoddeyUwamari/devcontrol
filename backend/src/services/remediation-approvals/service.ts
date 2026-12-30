/**
 * Remediation approvals (Auto-Remediation PR-1): approve, revoke, pause,
 * resume, check, and the claims PR-2's execution path will make. Nothing here
 * changes anything in AWS, and no route reaches the claims.
 *
 * Every role is read from the database inside the transaction that relies on
 * it. AWS is read outside any transaction; what can change meanwhile (pause,
 * expiry, single use) is decided again by the database at the write.
 */
import {
  HIGH_RISK_CONFIRM_CHARACTERS, RISK_RULES_PROVISIONAL, RISK_RULES_VERSION, remediationApprovalsEnabled, selfProtection,
} from '../../config/remediation-approvals';
import { AwsAccountRow, findEligibleAwsAccount, homeRegionOf, isAwsAccountAmbiguous } from '../../repositories/aws-accounts.repository';
import * as repo from '../../repositories/remediation-approvals.repository';
import { awsErrorForLog } from '../../utils/aws-error-log';
import { AWSClientFactory, type AWSClients } from '../aws-client-factory.service';
import { ConnectionSource, defaultSource, withOrgClient, withOrgTransaction } from '../github-app/db';
import { getCurrentMembership, type OrganizationRole } from '../organization-authorization';
import { judgeStopEligibility, STOP_NOT_ELIGIBLE_PUBLIC_MESSAGE } from '../stop-instance-eligibility';
import { buildEvidence, evidenceHash } from './evidence';
import { InstanceFacts, readInstance, tagValue, type InstanceRead, type ReadClients } from './instance-read';
import { judgeAgainstApproval, judgeInstance, judgeWorkspace, refusalSentence, type RefusalCode } from './prechecks';
import { assessRisk, type Risk } from './risk';

export interface RemediationApprovalDeps {
  source: ConnectionSource;
  enabled: () => boolean;
  /** The workspace's read connection. */
  clients: (organizationId: string) => Promise<ReadClients & Pick<AWSClients, 'accountId' | 'region'>>;
  now: () => Date;
}

export const defaultDeps: RemediationApprovalDeps = {
  source: defaultSource,
  enabled: () => remediationApprovalsEnabled(),
  clients: (organizationId) => AWSClientFactory.createClients(organizationId),
  now: () => new Date(),
};

/** A refusal with a fixed, safe message. */
export class RemediationRefusal extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'RemediationRefusal';
  }
}

const refuse = (code: RefusalCode, statusCode = 409) => new RemediationRefusal(statusCode, code.toUpperCase(), refusalSentence(code));
const notFound = () => new RemediationRefusal(404, 'NOT_FOUND', 'Not found.');
const forbidden = (message: string) => new RemediationRefusal(403, 'FORBIDDEN', message);

function sqlState(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

/** The database's own refusals (migration 202612251200), as the refusals callers see. */
function asRefusal(error: unknown): unknown {
  switch (sqlState(error)) {
    case 'RM001': return refuse('paused');
    case 'RM002': return refuse('approval_expired');
    default: return error;
  }
}

const CAN_APPROVE: readonly OrganizationRole[] = ['owner', 'admin'];

async function requireLiveRole(db: repo.Queryable, organizationId: string, userId: string, allowed: readonly OrganizationRole[], message: string): Promise<repo.Actor> {
  const membership = await getCurrentMembership(db as Parameters<typeof getCurrentMembership>[0], organizationId, userId);
  if (!membership || !allowed.includes(membership.role)) throw forbidden(message);
  return { userId, name: await repo.displayName(db, userId) };
}

// ---------------------------------------------------------------- pause

export function readPause(deps: RemediationApprovalDeps, organizationId: string): Promise<repo.PauseState> {
  return withOrgClient(deps.source, organizationId, (db) => repo.readPause(db, organizationId));
}

export interface PauseResult {
  state: repo.PauseState;
  approvalsVoided: number;
  runsCancelled: number;
  /** Stops already claimed when the pause took effect: they cannot be recalled. */
  stopsAlreadySent: number;
}

/** Owner or admin, whatever the plan or the flags. One transaction. Pausing twice changes nothing. */
export function pause(deps: RemediationApprovalDeps, organizationId: string, userId: string): Promise<PauseResult> {
  return withOrgTransaction(deps.source, organizationId, async (db) => {
    const actor = await requireLiveRole(db, organizationId, userId, CAN_APPROVE, 'Only an owner or admin can pause applying.');
    const before = await repo.lockPause(db, organizationId, 'UPDATE');
    if (before.paused) return { state: before, approvalsVoided: 0, runsCancelled: 0, stopsAlreadySent: await repo.countStopsClaimed(db, organizationId) };
    const state = await repo.setPaused(db, organizationId, actor);
    const voided = await repo.voidUnused(db, organizationId);
    const cancelled = await repo.cancelBeforeStop(db, organizationId);
    const stopsAlreadySent = await repo.countStopsClaimed(db, organizationId);
    await repo.insertEvent(db, organizationId, {
      event: 'pause.paused', actor, details: { approvals_voided: voided.length, runs_cancelled: cancelled.length, stops_already_sent: stopsAlreadySent },
    });
    for (const approvalId of voided) await repo.insertEvent(db, organizationId, { event: 'approval.voided', approvalId, actor, reason: 'paused' });
    for (const run of cancelled) await repo.insertEvent(db, organizationId, { event: 'execution.cancelled', approvalId: run.approvalId, executionId: run.id, actor, reason: 'paused' });
    return { state, approvalsVoided: voided.length, runsCancelled: cancelled.length, stopsAlreadySent };
  });
}

/** Owner only. What the pause voided stays void: each approval is given again. */
export function resume(deps: RemediationApprovalDeps, organizationId: string, userId: string): Promise<repo.PauseState> {
  return withOrgTransaction(deps.source, organizationId, async (db) => {
    const actor = await requireLiveRole(db, organizationId, userId, ['owner'], 'Only an owner can resume applying.');
    const before = await repo.lockPause(db, organizationId, 'UPDATE');
    if (!before.paused) return before;
    const state = await repo.setResumed(db, organizationId, actor);
    await repo.insertEvent(db, organizationId, { event: 'pause.resumed', actor });
    return state;
  });
}

// ---------------------------------------------------------------- approve

function riskOf(facts: InstanceFacts): Risk {
  return assessRisk({
    environment: tagValue(facts.tags, 'environment'), owner: tagValue(facts.tags, 'owner'), team: tagValue(facts.tags, 'team'),
    autoAssignedPublicIp: facts.autoAssignedPublicIp,
  });
}

interface FindingEvidence { ruleVersion: number; evaluatedAt: string; windowStart?: unknown; windowEnd?: unknown; worst?: unknown }

function findingEvidence(finding: repo.FindingRow): FindingEvidence {
  const metadata = finding.metadata as { rule_version: number; low_activity: Record<string, unknown> };
  const low = metadata.low_activity;
  return { ruleVersion: metadata.rule_version, evaluatedAt: low.evaluated_at as string, windowStart: low.window_start, windowEnd: low.window_end, worst: low.worst };
}

const hasAccountId = (account: AwsAccountRow): boolean => /^\d{12}$/.test(account.account_id ?? '');

async function eligibleAccount(db: repo.Queryable, organizationId: string): Promise<AwsAccountRow | null> {
  try {
    const account = await findEligibleAwsAccount(db, organizationId);
    return account && hasAccountId(account) ? account : null;
  } catch (error) {
    if (isAwsAccountAmbiguous(error)) return null;
    throw error;
  }
}

/** The one AWS account an approval can be given for, or the refusal that says why there is none. */
async function accountToApprove(db: repo.Queryable, organizationId: string): Promise<AwsAccountRow> {
  let account: AwsAccountRow | null;
  try {
    account = await findEligibleAwsAccount(db, organizationId);
  } catch (error) {
    if (isAwsAccountAmbiguous(error)) {
      throw new RemediationRefusal(409, 'MORE_THAN_ONE_ACCOUNT', 'Auto-Remediation works with one AWS account for now. No change was made in AWS.');
    }
    throw error;
  }
  if (!account) throw new RemediationRefusal(409, 'AWS_NOT_CONNECTED', 'Connect one AWS account to use this. No change was made in AWS.');
  // Connected, but its stored account ID is unusable: DevControl's fault, not a missing connection.
  if (!hasAccountId(account)) throw new RemediationRefusal(503, 'REMEDIATION_NOT_AVAILABLE', "Remediation approvals aren't available right now.");
  return account;
}

/** Reads the instance with the connection `account` names; any failure, or another account's clients, is unreadable. */
async function readWith(deps: RemediationApprovalDeps, organizationId: string, account: AwsAccountRow, instanceId: string, windowEnd: unknown): Promise<InstanceRead> {
  try {
    const clients = await deps.clients(organizationId);
    if (clients.accountId !== account.account_id || clients.region !== homeRegionOf(account)) return { kind: 'unreadable' };
    return await readInstance(clients, instanceId, new Date(typeof windowEnd === 'string' ? windowEnd : NaN), deps.now());
  } catch (error) {
    console.error(`[Remediation] connection failed: ${awsErrorForLog(error)}`);
    return { kind: 'unreadable' };
  }
}

/** "Approve only". The request names a finding; everything stored is read by the server. */
export async function approve(deps: RemediationApprovalDeps, organizationId: string, userId: string, input: { findingId: string; confirm?: string }): Promise<string> {
  const allowed = 'Only an owner or admin can approve.';
  const before = await withOrgClient(deps.source, organizationId, async (db) => {
    await requireLiveRole(db, organizationId, userId, CAN_APPROVE, allowed);
    if ((await repo.readPause(db, organizationId)).paused) throw refuse('paused');
    const finding = await repo.readFinding(db, organizationId, input.findingId);
    if (!finding) throw notFound();
    if (!judgeStopEligibility({ resourceId: finding.resource_id, recommendationId: finding.id, finding, now: deps.now() }).eligible) {
      throw new RemediationRefusal(409, 'FINDING_NOT_ELIGIBLE', STOP_NOT_ELIGIBLE_PUBLIC_MESSAGE);
    }
    return { finding, account: await accountToApprove(db, organizationId) };
  });
  const { finding, account } = before;
  if (selfProtection(organizationId, finding.resource_id) !== 'clear') throw refuse('not_allowed');
  if (finding.aws_region !== homeRegionOf(account)) throw refuse('region_not_supported');

  const evidenceOfFinding = findingEvidence(finding);
  const read = await readWith(deps, organizationId, account, finding.resource_id, evidenceOfFinding.windowEnd);
  const refusals = judgeInstance(read);
  if (read.kind !== 'found' || refusals.length > 0) {
    throw new RemediationRefusal(409, refusals[0].toUpperCase(), refusalSentence(refusals[0]), {
      refusals: refusals.map((code) => ({ code, message: refusalSentence(code) })),
    });
  }
  const risk = riskOf(read.facts);
  if (risk.level === 'high' && input.confirm !== finding.resource_id.slice(-HIGH_RISK_CONFIRM_CHARACTERS)) {
    throw new RemediationRefusal(409, 'CONFIRMATION_REQUIRED',
      `This is a production instance. Type the last ${HIGH_RISK_CONFIRM_CHARACTERS} characters of its instance ID to approve.`,
      { risk: { ...risk, provisional: RISK_RULES_PROVISIONAL }, characters: HIGH_RISK_CONFIRM_CHARACTERS });
  }
  const evidence = buildEvidence({
    region: homeRegionOf(account), instanceId: finding.resource_id, accountNickname: account.nickname, facts: read.facts,
    finding: { id: finding.id, ...evidenceOfFinding, windowStart: evidenceOfFinding.windowStart, windowEnd: evidenceOfFinding.windowEnd, worst: evidenceOfFinding.worst },
    risk,
  });

  try {
    return await withOrgTransaction(deps.source, organizationId, async (db) => {
      // The AWS reads took time: the role and the connection are read again.
      const actor = await requireLiveRole(db, organizationId, userId, CAN_APPROVE, allowed);
      if ((await repo.lockPause(db, organizationId, 'SHARE')).paused) throw refuse('paused');
      const current = await eligibleAccount(db, organizationId);
      if (current?.id !== account.id || current.account_id !== account.account_id) throw refuse('connection_changed');
      for (const approvalId of await repo.closeExpired(db, organizationId, account.id, finding.resource_id)) {
        await repo.insertEvent(db, organizationId, { event: 'approval.expired', approvalId, reason: 'expired' });
      }
      const id = await repo.insertApproval(db, organizationId, actor, {
        connectionId: account.id, awsAccountId: account.account_id as string, region: homeRegionOf(account), resourceId: finding.resource_id,
        findingId: finding.id, findingRuleVersion: evidenceOfFinding.ruleVersion, findingEvaluatedAt: evidenceOfFinding.evaluatedAt,
        evidence, evidenceSha256: evidenceHash(evidence),
        riskLevel: risk.level, riskReasons: risk.reasons, riskRulesVersion: RISK_RULES_VERSION, mode: 'approve_only',
      });
      await repo.insertEvent(db, organizationId, { event: 'approval.created', approvalId: id, actor });
      return id;
    });
  } catch (error) {
    if (sqlState(error) === '23505') throw new RemediationRefusal(409, 'ALREADY_APPROVED', 'This instance already has an approval that has not been used.');
    throw asRefusal(error);
  }
}

/** Any owner or admin may withdraw an unused approval. */
export function revoke(deps: RemediationApprovalDeps, organizationId: string, userId: string, id: string): Promise<void> {
  return withOrgTransaction(deps.source, organizationId, async (db) => {
    const actor = await requireLiveRole(db, organizationId, userId, CAN_APPROVE, 'Only an owner or admin can revoke an approval.');
    const approval = await repo.lockApproval(db, organizationId, id);
    if (!approval) throw notFound();
    if (approval.status !== 'approved') throw refuse(approval.status === 'expired' ? 'approval_expired' : 'approval_not_usable');
    await repo.closeApproval(db, organizationId, id, 'revoked', 'revoked');
    await repo.insertEvent(db, organizationId, { event: 'approval.revoked', approvalId: id, actor });
  });
}

export function list(deps: RemediationApprovalDeps, organizationId: string, limit: number): Promise<repo.ApprovalRow[]> {
  return withOrgClient(deps.source, organizationId, (db) => repo.listApprovals(db, organizationId, limit));
}

export function detail(deps: RemediationApprovalDeps, organizationId: string, id: string): Promise<{ approval: repo.ApprovalRow; events: repo.EventRow[] }> {
  return withOrgClient(deps.source, organizationId, async (db) => {
    const approval = await repo.getApproval(db, organizationId, id);
    if (!approval) throw notFound();
    return { approval, events: await repo.listEvents(db, organizationId, id) };
  });
}

// ---------------------------------------------------------------- pre-check preview

export interface PrecheckResult {
  passed: boolean;
  /** Whether the instance was read. It is not when the workspace's own checks already make that pointless. */
  instanceChecked: boolean;
  refusals: Array<{ code: RefusalCode; message: string }>;
}

/** Runs the first pass of the checks and reports it. It stores nothing and uses nothing up. */
export async function previewPrecheck(deps: RemediationApprovalDeps, organizationId: string, id: string): Promise<PrecheckResult> {
  const now = deps.now();
  const { approval, finding, account, codes } = await withOrgClient(deps.source, organizationId, async (db) => {
    const approval = await repo.getApproval(db, organizationId, id);
    if (!approval) throw notFound();
    const pauseState = await repo.readPause(db, organizationId);
    const finding = await repo.readFinding(db, organizationId, approval.findingId);
    const account = await eligibleAccount(db, organizationId);
    const eligible = judgeStopEligibility({ resourceId: approval.resourceId, recommendationId: approval.findingId, finding, now }).eligible;
    const codes = judgeWorkspace({
      approvalsEnabled: deps.enabled(),
      workspaceOpen: await repo.workspaceIsOpen(db, organizationId),
      paused: pauseState.paused,
      epochMatches: pauseState.epoch === approval.pauseEpoch,
      approvalStatus: approval.status === 'expired' ? 'approved' : approval.status,
      approvalExpired: approval.expired,
      approverRole: approval.approvedBy
        ? (await getCurrentMembership(db, organizationId, approval.approvedBy))?.role ?? null : null,
      connectionMatches: account?.id === approval.connectionId && account.account_id === approval.awsAccountId,
      roleReady: await repo.roleIsReady(db, organizationId, approval.connectionId),
      selfProtection: selfProtection(organizationId, approval.resourceId),
      findingEligible: eligible,
      findingUnchanged: eligible && findingEvidence(finding as repo.FindingRow).ruleVersion === approval.findingRuleVersion,
      regionSupported: account !== null && homeRegionOf(account) === approval.region && finding?.aws_region === approval.region,
    }, 'before_snapshot');
    return { approval, finding, account, codes };
  });

  const pointless: RefusalCode[] = ['approvals_disabled', 'workspace_closed', 'paused', 'approval_not_usable', 'approval_expired', 'connection_changed', 'region_not_supported', 'finding_not_eligible'];
  const instanceChecked = account !== null && !codes.some((c) => pointless.includes(c));
  if (instanceChecked) {
    const read = await readWith(deps, organizationId, account, approval.resourceId, findingEvidence(finding as repo.FindingRow).windowEnd);
    codes.push(...judgeInstance(read));
    if (read.kind === 'found') {
      const approved = approval.evidence.instance;
      codes.push(...judgeAgainstApproval({
        instanceType: approved?.type ?? null, launchTime: approved?.launch_time ?? null, rootVolumeId: approved?.root_volume?.id ?? null, riskLevel: approval.riskLevel,
      }, read.facts, riskOf(read.facts).level));
    }
  }
  return { passed: codes.length === 0, instanceChecked, refusals: codes.map((code) => ({ code, message: refusalSentence(code) })) };
}

// ---------------------------------------------------------------- apply

/**
 * PR-1 applies nothing. Someone who may not apply this approval is told that;
 * the approver is told it isn't available. Nothing is used up, and no AWS
 * client is built.
 */
export async function refuseApply(deps: RemediationApprovalDeps, organizationId: string, userId: string, id: string): Promise<never> {
  const { approval } = await detail(deps, organizationId, id);
  if (approval.approvedBy !== userId) throw forbidden('Only the person who approved this can apply it.');
  throw new RemediationRefusal(409, 'REMEDIATION_EXECUTION_NOT_AVAILABLE', "Applying isn't available yet. No change was made in AWS.");
}

/**
 * For PR-2; no route reaches it. Uses the approval, whatever happens next
 * (Q10), and only for the person who gave it, while still an owner or admin
 * (Q23). Anyone else's attempt uses nothing up.
 */
export async function claimApproval(deps: RemediationApprovalDeps, organizationId: string, userId: string, id: string): Promise<{ executionId: string }> {
  if (!deps.enabled()) throw refuse('approvals_disabled', 503);
  try {
    const result = await withOrgTransaction(deps.source, organizationId, async (db) => {
      const paused = await repo.lockPause(db, organizationId, 'SHARE');
      const approval = await repo.lockApproval(db, organizationId, id);
      if (!approval) throw notFound();
      if (approval.approvedBy !== userId) throw forbidden('Only the person who approved this can apply it.');
      const actor = await requireLiveRole(db, organizationId, userId, CAN_APPROVE, 'Only an owner or admin can apply.');
      if (paused.paused || paused.epoch !== approval.pauseEpoch) throw refuse('paused');
      if (approval.status === 'expired') {
        // Closed here, so the refusal is returned (and committed), not thrown.
        if (approval.closedAt === null) {
          await repo.closeApproval(db, organizationId, id, 'expired', 'expired');
          await repo.insertEvent(db, organizationId, { event: 'approval.expired', approvalId: id, reason: 'expired' });
        }
        return refuse('approval_expired');
      }
      if (approval.status !== 'approved') throw refuse('approval_not_usable');
      const executionId = await repo.startExecution(db, organizationId, approval);
      await repo.insertEvent(db, organizationId, { event: 'execution.started', approvalId: id, executionId, actor });
      return { executionId };
    });
    if (result instanceof RemediationRefusal) throw result;
    return result;
  } catch (error) {
    throw asRefusal(error);
  }
}

/** For PR-2; no route reaches it. One claim per step per run, refused once the workspace is paused. */
export async function claimStep(deps: RemediationApprovalDeps, organizationId: string, executionId: string, step: 'create_snapshot' | 'stop_instances'): Promise<{ fencingToken: string }> {
  if (!deps.enabled()) throw refuse('approvals_disabled', 503);
  try {
    return await withOrgTransaction(deps.source, organizationId, async (db) => {
      const { fencingToken, approvalId } = await repo.insertStepClaim(db, organizationId, executionId, step);
      await repo.insertEvent(db, organizationId, { event: 'step.claimed', approvalId, executionId, reason: step });
      return { fencingToken };
    });
  } catch (error) {
    throw asRefusal(error);
  }
}
