/**
 * Remediation approvals: approve, revoke, pause, resume, check, apply, and the
 * claim that stands before each AWS write (Auto-Remediation PR-1 and PR-2).
 * Nothing here changes anything in AWS: a run does
 * (services/remediation-execution/), and only after claimStep.
 *
 * Every role is read from the database inside the transaction that relies on
 * it. AWS is read outside any transaction; what can change meanwhile (pause,
 * expiry, single use) is decided again by the database at the write.
 */
import {
  HIGH_RISK_CONFIRM_CHARACTERS, RISK_RULES_PROVISIONAL, RISK_RULES_VERSION, remediationApprovalsEnabled, selfProtection,
} from '../../config/remediation-approvals';
import { isAutomatedRemediationEnabled, READ_TIMEOUT_MS, REMEDIATION_EXECUTION_FLAG } from '../../config/remediation-execution';
import { stampAwsAccount } from '../../config/aws-account-scope';
import { getOrganizationTier } from '../../middleware/subscription.middleware';
import { lockActiveWorkspace } from '../../organizations/active-workspace';
import { AwsAccountRow, findEligibleAwsAccount, findEligibleAwsConnection, homeRegionOf, isAwsAccountAmbiguous } from '../../repositories/aws-accounts.repository';
import { isOrganizationFeatureEnabled } from '../../repositories/multi-region-foundation.repository';
import * as repo from '../../repositories/remediation-approvals.repository';
import * as runs from '../../repositories/remediation-execution.repository';
import { awsErrorForLog } from '../../utils/aws-error-log';
import { callWithPolicy, DEFAULT_AWS_CALL_POLICY, withCallPolicyOnClients, type AwsCallPolicy } from '../../utils/awsCallPolicy';
import { AWSClientFactory, type AWSClients } from '../aws-client-factory.service';
import { lockConnectionShared } from '../aws-connection-fence';
import { ConnectionSource, defaultSource, withOrgClient, withOrgTransaction } from '../github-app/db';
import { getCurrentMembership, type OrganizationRole } from '../organization-authorization';
import { judgeStopEligibility, STOP_NOT_ELIGIBLE_PUBLIC_MESSAGE } from '../stop-instance-eligibility';
import { buildEvidence, evidenceHash } from './evidence';
import { InstanceFacts, readInstance, tagValue, type InstanceRead, type ReadClients } from './instance-read';
import { judgeAgainstApproval, judgeInstance, judgeWorkspace, refusalSentence, type PrecheckPhase, type RefusalCode, type WorkspaceFacts } from './prechecks';
import { assessRisk, type Risk } from './risk';

export interface RemediationAlert { organizationId: string; executionId: string; outcome: string }

/**
 * Alert delivery is NOT configured: its target is founder gate G-7. Until then an
 * alert is this log line, plus `alert: true` on the event in the run's history.
 */
export function logAlert(a: RemediationAlert): void {
  console.error(`[Remediation] ALERT outcome=${a.outcome} org=${a.organizationId} execution=${a.executionId} (delivery not configured)`);
}

export interface RemediationApprovalDeps {
  source: ConnectionSource;
  enabled: () => boolean;
  /** ENABLE_AUTOMATED_REMEDIATION, read at each use. */
  executionEnabled: () => boolean;
  /** The workspace's one read connection or, for a run, the connection `connectionId` names. `abortSignal` cancels the sign-in with its role. */
  clients: (organizationId: string, abortSignal?: AbortSignal, connectionId?: string) => Promise<ReadClients & Pick<AWSClients, 'accountId' | 'region' | 'iam'>>;
  now: () => Date;
  /** A started run that was refused, failed, or ended not confirmed or unknown (D-13). Never a refusal to start one, a pause or a closure. */
  alert: (alert: RemediationAlert) => void;
}

export const defaultDeps: RemediationApprovalDeps = {
  source: defaultSource,
  enabled: () => remediationApprovalsEnabled(),
  executionEnabled: () => isAutomatedRemediationEnabled(),
  clients: (organizationId, abortSignal, connectionId) => connectionId === undefined
    ? AWSClientFactory.createClients(organizationId, { abortSignal })
    : AWSClientFactory.createClientsForConnection(organizationId, connectionId, { abortSignal }),
  now: () => new Date(),
  alert: logAlert,
};

/** A refusal with a fixed, safe message. */
export class RemediationRefusal extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'RemediationRefusal';
  }
}

const refuse = (code: RefusalCode, statusCode = 409) => new RemediationRefusal(statusCode, code.toUpperCase(), refusalSentence(code));
/** A refusal whose details give that one reason, in the shape of a refusal with several. */
const refuseOnlyFor = (code: RefusalCode) => new RemediationRefusal(409, code.toUpperCase(), refusalSentence(code), { refusals: [{ code, message: refusalSentence(code) }] });
const notFound = () => new RemediationRefusal(404, 'NOT_FOUND', 'Not found.');
const forbidden = (message: string) => new RemediationRefusal(403, 'FORBIDDEN', message);

function sqlState(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

/** An answer code of its own, decided from the account row; never read back from an error. */
export const notConnected = () => new RemediationRefusal(409, 'AWS_NOT_CONNECTED', 'Connect one AWS account to use this. No change was made in AWS.');

/** The database's own refusals (migrations 202612251200, 202612301200), as the refusals callers see. */
function asRefusal(error: unknown): unknown {
  switch (sqlState(error)) {
    case 'RM001': return refuse('paused');
    case 'RM002': return refuse('approval_expired');
    case 'RM006': return refuse('evidence_too_old');
    default: return error;
  }
}

const CAN_APPROVE: readonly OrganizationRole[] = ['owner', 'admin'];

export async function requireLiveRole(db: repo.Queryable, organizationId: string, userId: string, allowed: readonly OrganizationRole[], message: string): Promise<repo.Actor> {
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

export async function eligibleAccount(db: repo.Queryable, organizationId: string): Promise<AwsAccountRow | null> {
  try {
    const account = await findEligibleAwsAccount(db, organizationId);
    return account && hasAccountId(account) ? account : null;
  } catch (error) {
    if (isAwsAccountAmbiguous(error)) return null;
    throw error;
  }
}

/** K-3: before a run, a second eligible account is said as it is, never as a changed or missing connection. */
export async function refuseMoreThanOneAccount(db: repo.Queryable, organizationId: string): Promise<void> {
  try {
    await findEligibleAwsAccount(db, organizationId);
  } catch (error) {
    throw isAwsAccountAmbiguous(error) ? moreThanOneAccount() : error;
  }
}

/**
 * The account a run works in: the connection AND the AWS account its approval was
 * given for, while that connection is active; null once it is retired or replaced.
 * Another account of the workspace neither ends a run nor is ever used by it, so
 * this never asks for "the workspace's one eligible account".
 */
export async function accountOfRun(db: repo.Queryable, organizationId: string, approval: Pick<repo.ApprovalRow, 'connectionId' | 'awsAccountId'>): Promise<AwsAccountRow | null> {
  const account = await findEligibleAwsConnection(db, organizationId, approval.connectionId);
  return account && hasAccountId(account) && account.account_id === approval.awsAccountId ? account : null;
}

const moreThanOneAccount = () => new RemediationRefusal(409, 'MORE_THAN_ONE_ACCOUNT', 'Auto-Remediation works with one AWS account for now. No change was made in AWS.');

/** The one AWS account an approval can be given for, or the refusal that says why there is none. */
async function accountToApprove(db: repo.Queryable, organizationId: string): Promise<AwsAccountRow> {
  let account: AwsAccountRow | null;
  try {
    account = await findEligibleAwsAccount(db, organizationId);
  } catch (error) {
    if (isAwsAccountAmbiguous(error)) {
      throw moreThanOneAccount();
    }
    throw error;
  }
  if (!account) throw new RemediationRefusal(409, 'AWS_NOT_CONNECTED', 'Connect one AWS account to use this. No change was made in AWS.');
  // Connected, but its stored account ID is unusable: DevControl's fault, not a missing connection.
  if (!hasAccountId(account)) throw new RemediationRefusal(503, 'REMEDIATION_NOT_AVAILABLE', "Remediation approvals aren't available right now.");
  return account;
}

/** Every read here, and the sign-in before it, ends within READ_TIMEOUT_MS. Not sent again: a run looks again at its next visit. */
const READS: AwsCallPolicy = { ...DEFAULT_AWS_CALL_POLICY, timeoutMs: READ_TIMEOUT_MS, maxAttempts: 1 };

/**
 * The read clients of the connection `account` names, or null: a failure, no answer
 * in time, or another account's or region's clients. The one way a run gets them, so
 * none of its reads is without a time limit. `inRun`: that very connection, however
 * many the workspace has; otherwise the workspace must have only one.
 */
export async function readClientsOf(deps: Pick<RemediationApprovalDeps, 'clients'>, organizationId: string, account: AwsAccountRow, { inRun = false }: { inRun?: boolean } = {}) {
  try {
    const clients = await callWithPolicy((abortSignal) => deps.clients(organizationId, abortSignal, inRun ? account.id : undefined), READS);
    return clients.accountId === account.account_id && clients.region === homeRegionOf(account) ? withCallPolicyOnClients(clients, READS) : null;
  } catch (error) {
    console.error(`[Remediation] connection failed: ${awsErrorForLog(error)}`);
    return null;
  }
}

/** Reads the instance with the connection `account` names; any failure is unreadable. */
async function readWith(deps: RemediationApprovalDeps, organizationId: string, account: AwsAccountRow, instanceId: string, windowEnd: unknown, scope: { inRun?: boolean } = {}): Promise<InstanceRead> {
  const clients = await readClientsOf(deps, organizationId, account, scope);
  return clients ? readInstance(clients, instanceId, new Date(typeof windowEnd === 'string' ? windowEnd : NaN), deps.now()) : { kind: 'unreadable' };
}

const APPROVERS_ONLY = 'Only an owner or admin can approve.';
const alreadyApproved = () => new RemediationRefusal(409, 'ALREADY_APPROVED', 'This instance already has an approval that has not been used.');

/** What approving a finding is decided on, read now, or the refusal. The one way for approving and for its preview, so they cannot disagree. Writes nothing. */
async function readToApprove(deps: RemediationApprovalDeps, organizationId: string, userId: string, findingId: string) {
  const before = await withOrgClient(deps.source, organizationId, async (db) => {
    await requireLiveRole(db, organizationId, userId, CAN_APPROVE, APPROVERS_ONLY);
    if ((await repo.readPause(db, organizationId)).paused) throw refuse('paused');
    const finding = await repo.readFinding(db, organizationId, findingId);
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
  return { finding, account, evidenceOfFinding, facts: read.facts, risk: riskOf(read.facts) };
}

/** What a person sees before approving (B-4): read now, with the read connection only. Stores nothing and leaves no history. */
export async function previewFinding(deps: RemediationApprovalDeps, organizationId: string, userId: string, findingId: string) {
  const { finding, account, facts, risk } = await readToApprove(deps, organizationId, userId, findingId);
  if (await withOrgClient(deps.source, organizationId, (db) => repo.hasLiveApproval(db, organizationId, account.id, finding.resource_id))) throw alreadyApproved();
  const root = facts.rootVolume === 'unreadable' ? null : facts.rootVolume;
  return {
    findingId: finding.id, resourceId: finding.resource_id, region: homeRegionOf(account),
    risk: { level: risk.level, reasons: risk.reasons, rulesVersion: RISK_RULES_VERSION, provisional: RISK_RULES_PROVISIONAL },
    autoAssignedPublicIp: facts.autoAssignedPublicIp,
    elasticIp: facts.elasticIp,
    // An instance that has some, or whose disks can't be read, is refused above, as approving refuses it.
    instanceStore: facts.instanceStore === true,
    rootDisk: root && { sizeGb: root.sizeGb, type: root.type },
    tags: { environment: tagValue(facts.tags, 'environment'), owner: tagValue(facts.tags, 'owner') },
  };
}

/** "Approve only". The request names a finding; everything stored is read by the server. */
export async function approve(deps: RemediationApprovalDeps, organizationId: string, userId: string, input: { findingId: string; confirm?: string }): Promise<string> {
  const { finding, account, evidenceOfFinding, facts, risk } = await readToApprove(deps, organizationId, userId, input.findingId);
  if (risk.level === 'high' && input.confirm !== finding.resource_id.slice(-HIGH_RISK_CONFIRM_CHARACTERS)) {
    throw new RemediationRefusal(409, 'CONFIRMATION_REQUIRED',
      `This is a production instance. Type the last ${HIGH_RISK_CONFIRM_CHARACTERS} characters of its instance ID to approve.`,
      { risk: { ...risk, provisional: RISK_RULES_PROVISIONAL }, characters: HIGH_RISK_CONFIRM_CHARACTERS });
  }
  const evidence = buildEvidence({
    region: homeRegionOf(account), instanceId: finding.resource_id, accountNickname: account.nickname, facts,
    finding: { id: finding.id, ...evidenceOfFinding, windowStart: evidenceOfFinding.windowStart, windowEnd: evidenceOfFinding.windowEnd, worst: evidenceOfFinding.worst },
    risk,
  });

  try {
    return await withOrgTransaction(deps.source, organizationId, async (db) => {
      // The AWS reads took time: the role and the connection are read again.
      const actor = await requireLiveRole(db, organizationId, userId, CAN_APPROVE, APPROVERS_ONLY);
      if ((await repo.lockPause(db, organizationId, 'SHARE')).paused) throw refuse('paused');
      await refuseMoreThanOneAccount(db, organizationId);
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
    if (sqlState(error) === '23505') throw alreadyApproved();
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

/** Newest first, each with its run, if it was applied. Two queries, however many there are. */
export function list(deps: RemediationApprovalDeps, organizationId: string, limit: number): Promise<Array<{ approval: repo.ApprovalRow; run: runs.RunRow | null }>> {
  return withOrgClient(deps.source, organizationId, async (db) => {
    const approvals = await repo.listApprovals(db, organizationId, limit);
    const byApproval = await runs.readRunsOfApprovals(db, organizationId, approvals.map((a) => a.id));
    return approvals.map((approval) => ({ approval, run: byApproval.get(approval.id) ?? null }));
  });
}

/** The workspace's allowlist entry (D-6). The one reader, for the checks and for what the page is told. */
const isAllowlisted = (db: repo.Queryable, organizationId: string): Promise<boolean> => isOrganizationFeatureEnabled(db, organizationId, REMEDIATION_EXECUTION_FLAG);

/** Whether applying is switched on for this workspace now, everywhere it must be (B-3). Yes or no only: never which switch is off. */
export async function applyingEnabled(deps: Pick<RemediationApprovalDeps, 'source' | 'enabled' | 'executionEnabled'>, organizationId: string): Promise<boolean> {
  return deps.enabled() && deps.executionEnabled()
    && withOrgClient(deps.source, organizationId, (db) => isAllowlisted(db, organizationId));
}

export function detail(deps: Pick<RemediationApprovalDeps, 'source'>, organizationId: string, id: string): Promise<{ approval: repo.ApprovalRow; events: repo.EventRow[]; run: runs.RunRow | null }> {
  return withOrgClient(deps.source, organizationId, async (db) => {
    const approval = await repo.getApproval(db, organizationId, id);
    if (!approval) throw notFound();
    return { approval, events: await repo.listEvents(db, organizationId, id), run: await runs.readRunOfApproval(db, organizationId, id) };
  });
}

// ---------------------------------------------------------------- the checks

/** The current open finding an approval still stands on (D-3): the same instance, region and rule, and fresh. */
function currentFinding(rows: repo.FindingRow[], approval: repo.ApprovalRow, now: Date): { finding: repo.FindingRow | null; unchanged: boolean } {
  const eligible = rows.filter((finding) => finding.aws_region === approval.region
    && judgeStopEligibility({ resourceId: approval.resourceId, recommendationId: finding.id, finding, now }).eligible);
  const same = eligible.find((finding) => findingEvidence(finding).ruleVersion === approval.findingRuleVersion);
  return { finding: same ?? eligible[0] ?? null, unchanged: same !== undefined };
}

export interface Judged { codes: RefusalCode[]; finding: repo.FindingRow | null; account: AwsAccountRow | null }

/**
 * Everything that needs no AWS call, read now on `db` and judged. `db` is in a
 * transaction: in a run, the rest of it is about the approval's AWS account only.
 * Without that the database refuses to read findings while the workspace has a
 * second account (202701031200), and the run would never go on.
 */
export async function judgeStored(
  deps: RemediationApprovalDeps, db: repo.Queryable, organizationId: string, approval: repo.ApprovalRow, phase: PrecheckPhase,
  over: Pick<WorkspaceFacts, 'inRun'> & { roleReady?: boolean } = {},
): Promise<Judged> {
  if (over.inRun) await stampAwsAccount(db, approval.awsAccountId);
  const pauseState = await repo.readPause(db, organizationId);
  const account = over.inRun ? await accountOfRun(db, organizationId, approval) : await eligibleAccount(db, organizationId);
  const { finding, unchanged } = currentFinding(await repo.readOpenFindings(db, organizationId, approval.resourceId, approval.region), approval, deps.now());
  const codes = judgeWorkspace({
    approvalsEnabled: deps.enabled(),
    executionEnabled: deps.executionEnabled(),
    planEligible: (await getOrganizationTier(organizationId, db as Parameters<typeof getOrganizationTier>[1])) === 'enterprise',
    allowlisted: await isAllowlisted(db, organizationId),
    inRun: over.inRun,
    workspaceOpen: await repo.workspaceIsOpen(db, organizationId),
    paused: pauseState.paused,
    epochMatches: pauseState.epoch === approval.pauseEpoch,
    approvalStatus: approval.status === 'expired' ? 'approved' : approval.status,
    approvalExpired: approval.expired,
    approverRole: approval.approvedBy
      ? (await getCurrentMembership(db as Parameters<typeof getCurrentMembership>[0], organizationId, approval.approvedBy))?.role ?? null : null,
    connectionMatches: account?.id === approval.connectionId && account.account_id === approval.awsAccountId,
    roleReady: over.roleReady ?? await repo.roleIsReady(db, organizationId, approval.connectionId),
    selfProtection: selfProtection(organizationId, approval.resourceId),
    findingEligible: finding !== null,
    findingUnchanged: unchanged,
    regionSupported: account !== null && homeRegionOf(account) === approval.region,
  }, phase);
  return { codes, finding, account };
}

/** Refusals that make reading the instance pointless. */
const POINTLESS: readonly RefusalCode[] = [
  'approvals_disabled', 'execution_disabled', 'plan_not_eligible', 'not_allowlisted', 'workspace_closed', 'paused', 'approval_not_usable',
  'approval_expired', 'connection_changed', 'region_not_supported', 'finding_not_eligible',
];

/** One full pass of the checks (Q6b): the stored facts, then the instance as AWS reports it now. */
export async function runChecks(
  deps: RemediationApprovalDeps, organizationId: string, approval: repo.ApprovalRow, phase: PrecheckPhase, over: Parameters<typeof judgeStored>[5] = {},
): Promise<{ codes: RefusalCode[]; instanceChecked: boolean }> {
  const { codes, finding, account } = await withOrgTransaction(deps.source, organizationId, (db) => judgeStored(deps, db, organizationId, approval, phase, over));
  const instanceChecked = account !== null && finding !== null && !codes.some((c) => POINTLESS.includes(c));
  if (instanceChecked) {
    const read = await readWith(deps, organizationId, account, approval.resourceId, findingEvidence(finding).windowEnd, { inRun: over.inRun });
    codes.push(...judgeInstance(read));
    if (read.kind === 'found') {
      const approved = approval.evidence.instance;
      codes.push(...judgeAgainstApproval({
        instanceType: approved?.type ?? null, launchTime: approved?.launch_time ?? null, rootVolumeId: approved?.root_volume?.id ?? null, riskLevel: approval.riskLevel,
      }, read.facts, riskOf(read.facts).level));
    }
  }
  return { codes, instanceChecked };
}

export interface PrecheckResult {
  passed: boolean;
  /** Whether the instance was read. It is not when the workspace's own checks already make that pointless. */
  instanceChecked: boolean;
  refusals: Array<{ code: RefusalCode; message: string }>;
}

/** Runs the first pass of the checks and reports it. It stores nothing and uses nothing up. */
export async function previewPrecheck(deps: RemediationApprovalDeps, organizationId: string, id: string): Promise<PrecheckResult> {
  const { approval } = await detail(deps, organizationId, id);
  // Used, revoked, voided or expired: that is the reason, and nothing else about the workspace or the instance matters.
  if (approval.status !== 'approved') {
    const code = approval.status === 'expired' ? 'approval_expired' : 'approval_not_usable';
    return { passed: false, instanceChecked: false, refusals: [{ code, message: refusalSentence(code) }] };
  }
  // Refused as Apply refuses it.
  await withOrgClient(deps.source, organizationId, (db) => refuseMoreThanOneAccount(db, organizationId));
  const { codes, instanceChecked } = await runChecks(deps, organizationId, approval, 'before_snapshot');
  return { passed: codes.length === 0, instanceChecked, refusals: codes.map((code) => ({ code, message: refusalSentence(code) })) };
}

// ---------------------------------------------------------------- apply

/**
 * Apply. Uses the approval, whatever happens next (Q10), and only for the person
 * who gave it, while still an owner or admin (Q23). A refusal here uses nothing
 * up: it comes before the approval is taken, and before any AWS call. The run it
 * starts is carried by the background worker.
 *
 * Lock order, as every remediation writer: connection, workspace, pause, approval.
 */
export async function claimApproval(deps: RemediationApprovalDeps, organizationId: string, userId: string, id: string): Promise<{ executionId: string }> {
  if (!deps.enabled()) throw refuse('approvals_disabled', 503);
  if (!deps.executionEnabled()) throw refuse('execution_disabled', 503);
  try {
    const result = await withOrgTransaction(deps.source, organizationId, async (db) => {
      await lockConnectionShared(db, organizationId);
      if (!(await lockActiveWorkspace(db, organizationId))) throw refuse('workspace_closed');
      const { paused } = await repo.lockPause(db, organizationId, 'SHARE');
      const approval = await repo.lockApproval(db, organizationId, id);
      if (!approval) throw notFound();
      if (approval.approvedBy !== userId) throw forbidden('Only the person who approved this can apply it.');
      const actor = await requireLiveRole(db, organizationId, userId, CAN_APPROVE, 'Only an owner or admin can apply.');
      if (approval.status === 'expired') {
        // Closed here, so the refusal is returned (and committed), not thrown.
        if (approval.closedAt === null) {
          await repo.closeApproval(db, organizationId, id, 'expired', 'expired');
          await repo.insertEvent(db, organizationId, { event: 'approval.expired', approvalId: id, reason: 'expired' });
        }
        return refuseOnlyFor('approval_expired');
      }
      // Used, revoked or voided: that is the reason, as in the pre-check. One voided by a pause says so while applying is still paused (N-6).
      if (approval.status !== 'approved') {
        const byPause = paused && approval.status === 'voided' && (approval.closedReason === null || approval.closedReason === 'paused');
        throw refuseOnlyFor(byPause ? 'paused' : 'approval_not_usable');
      }
      await refuseMoreThanOneAccount(db, organizationId);
      const { codes } = await judgeStored(deps, db, organizationId, approval, 'before_snapshot');
      if (codes.length > 0) {
        throw new RemediationRefusal(409, codes[0].toUpperCase(), refusalSentence(codes[0]), {
          refusals: codes.map((code) => ({ code, message: refusalSentence(code) })),
        });
      }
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

/**
 * The claim that must be committed before an AWS write is sent. One per step per
 * run, ever, so a write is sent at most once. Everything stored is judged again
 * here, under the locks a pause, a closure and a connection change take: whoever
 * commits first decides. The database adds its own rules: checks passed on
 * evidence at most 60 seconds old and, for a stop, a completed snapshot.
 */
export async function claimStep(deps: RemediationApprovalDeps, organizationId: string, executionId: string, step: runs.Step, leaseToken: string): Promise<{ fencingToken: string }> {
  try {
    return await withOrgTransaction(deps.source, organizationId, async (db) => {
      await lockConnectionShared(db, organizationId);
      if (!(await lockActiveWorkspace(db, organizationId))) throw refuse('workspace_closed');
      await repo.lockPause(db, organizationId, 'SHARE');
      const approvalId = await runs.lockHeldRun(db, organizationId, executionId, leaseToken);
      const approval = await repo.lockApproval(db, organizationId, approvalId);
      if (!approval) throw notFound();
      const { codes } = await judgeStored(deps, db, organizationId, approval, step === 'stop_instances' ? 'before_stop' : 'before_snapshot', { inRun: true });
      if (codes.length > 0) throw refuse(codes[0]);
      const { fencingToken } = await runs.insertStepClaim(db, organizationId, executionId, step);
      await runs.updateRun(db, organizationId, executionId, leaseToken, { phase: step === 'stop_instances' ? 'stop' : 'snapshot' });
      await repo.insertEvent(db, organizationId, { event: 'step.claimed', approvalId, executionId, reason: step });
      return { fencingToken };
    });
  } catch (error) {
    throw asRefusal(error);
  }
}
