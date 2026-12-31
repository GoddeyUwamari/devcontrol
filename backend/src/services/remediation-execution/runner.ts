/**
 * Carries one run from Apply to its ending: checks, snapshot, wait, checks again,
 * stop, confirmation (plan section 2; founder decisions D-3 to D-13).
 *
 * How it stays safe:
 *   - one worker holds a run at a time (a lease); each of its writes names it;
 *   - an AWS write is claimed in the database, and the claim committed, before it
 *     is sent; one claim per step per run, ever, so it is sent at most once;
 *   - a claim found without an outcome is an UNKNOWN outcome (a crash, a deploy,
 *     a lost reply). A snapshot is then looked for by its tags; a stop is only
 *     watched, once its answer can no longer arrive. Neither is sent again;
 *   - an answer AWS gave is saved before anything else, whoever holds the run by then;
 *   - every flag, the plan, the allowlist, the role, the finding and the instance
 *     are read again before each of the two writes, never carried over;
 *   - AWS is never called inside a database transaction.
 */
import { DescribeInstancesCommand, DescribeSnapshotsCommand } from '@aws-sdk/client-ec2';
import {
  CHECKS_MAX_MS, ERROR_RETRY_MS, LOOKUP_POLL_MS, LOST_SNAPSHOT_SEARCH_MS, SNAPSHOT_MAX_WAIT_MS, SNAPSHOT_POLL_MS, STOP_ANSWER_MS, STOP_CONFIRM_MS, STOP_WATCH_GAP_MS, VERIFY_POLL_MS,
} from '../../config/remediation-execution';
import type { AwsAccountRow } from '../../repositories/aws-accounts.repository';
import * as repo from '../../repositories/remediation-approvals.repository';
import * as runs from '../../repositories/remediation-execution.repository';
import { awsErrorForLog } from '../../utils/aws-error-log';
import { withOrgClient, withOrgTransaction } from '../github-app/db';
import type { RemediationSession } from '../platform-sts';
import { CREATED_BY, snapshotSessionPolicy, stopSessionPolicy, TAG_APPROVAL_ID, TAG_CREATED_BY } from '../remediation-access/contract';
import { assumeFailure, roleArnOf, type RoleCheck, type RoleTarget } from '../remediation-access/role-check';
import { checkAccess, defaultAccessDeps, type RemediationAccessDeps } from '../remediation-access/service';
import type { PrecheckPhase, RefusalCode } from '../remediation-approvals/prechecks';
import { accountOfRun, claimStep, defaultDeps, readClientsOf, RemediationRefusal, runChecks, type RemediationApprovalDeps } from '../remediation-approvals/service';
import { createSnapshot, stopInstance, writeClient, type WriteClientFactory } from './aws-writes';

export interface ExecutionDeps extends RemediationApprovalDeps, RemediationAccessDeps {
  writeClient: WriteClientFactory;
  /** False while the server is shutting down: no new step is started. */
  keepGoing: () => boolean;
}

export const defaultExecutionDeps: ExecutionDeps = {
  ...defaultDeps, ...defaultAccessDeps(defaultDeps.source), writeClient, keepGoing: () => true,
};

type Ending = Exclude<runs.RunState, 'running' | 'cancelled'>;
/** 'again': go on at once. A number: look again after that many milliseconds. 'ended': nothing left to do. */
type Next = 'again' | 'ended' | number;

interface Context { deps: ExecutionDeps; organizationId: string; executionId: string; lease: string }
/** `account`: the one the approval was given for, or null once that connection is retired. `connected`: it is there and the workspace is open. */
interface Loaded { run: runs.RunRow; approval: repo.ApprovalRow; account: AwsAccountRow | null; connected: boolean }

/** Takes the run, moves it on as far as it can go now, and gives it back. False when another worker holds it. */
export async function advance(deps: ExecutionDeps, organizationId: string, executionId: string): Promise<boolean> {
  const lease = await withOrgClient(deps.source, organizationId, (db) => runs.acquireLease(db, organizationId, executionId));
  if (!lease) return false;
  const c: Context = { deps, organizationId, executionId, lease };
  let next: Next = ERROR_RETRY_MS;
  try {
    do next = await step(c); while (next === 'again' && deps.keepGoing());
  } catch (error) {
    // The run ended or changed hands: whoever did that carries it from here.
    if (!(error instanceof runs.LeaseLostError)) throw error;
    next = 0;
  } finally {
    const wait = typeof next === 'number' ? next : 0;
    await withOrgClient(deps.source, organizationId, (db) => runs.releaseLease(db, organizationId, executionId, lease, wait));
  }
  return true;
}

async function load(c: Context): Promise<Loaded> {
  return withOrgClient(c.deps.source, c.organizationId, async (db) => {
    const run = await runs.readRun(db, c.organizationId, c.executionId);
    const approval = run && await repo.getApproval(db, c.organizationId, run.approvalId);
    if (!run || !approval) throw new runs.LeaseLostError();
    const account = await accountOfRun(db, c.organizationId, approval);
    return { run, approval, account, connected: account !== null && await repo.workspaceIsOpen(db, c.organizationId) };
  });
}

async function step(c: Context): Promise<Next> {
  const now = await load(c);
  const { run } = now;
  if (run.state !== 'running') return accountForSnapshot(c, now);
  // D-9: nothing more is written, and closing the workspace never waited for this.
  if (!now.connected) return endDisconnected(c, now);
  if (run.stopClaim?.state === 'claimed') {
    // The worker that sent it may still be waiting for AWS's answer, though its lease has ended: it is given the time to save it.
    const left = STOP_ANSWER_MS - run.stopClaim.claimedAgeMs;
    return left > 0 ? left : stopReplyLost(c, run.stopClaim);
  }
  if (run.stopClaim) return run.verification ? verify(c, now) : afterStopAnswer(c, run.approvalId, run.stopClaim);
  if (run.snapshotClaim === null) return firstChecksAndSnapshot(c, now);
  if (run.snapshotClaim.state !== 'succeeded') return accountForSnapshot(c, now);
  return run.snapshots.some((s) => s.state === 'completed') ? repeatChecksAndStop(c, now) : waitForSnapshot(c, now);
}

// ---------------------------------------------------------------- endings

const tx = <T>(c: Context, fn: (db: repo.Queryable) => Promise<T>) => withOrgTransaction(c.deps.source, c.organizationId, fn);

/**
 * D-13 (founder ruling 2026-12-30): a started run alerts when it was refused by a
 * check, failed, or ended not confirmed or unknown. Not when the instance is
 * stopped, nor when the customer paused applying, or closed the workspace or the
 * connection. Anything not listed alerts. Decided here, for every ending.
 */
const NO_ALERT = new Set(['stopped_by_devcontrol', 'already_stopped', 'paused', 'disconnected_before_stop', 'disconnected_after_stop']);
const needsAlert = (outcomeCode: string) => !NO_ALERT.has(outcomeCode);
const alert = (c: Context, outcome: string) => c.deps.alert({ organizationId: c.organizationId, executionId: c.executionId, outcome });

/** Ends the run and closes its approval; `also` is saved with it, in the same transaction. */
async function end(
  c: Context, approvalId: string, state: Ending, outcomeCode: string, options: { event?: string; also?: (db: repo.Queryable) => Promise<void> } = {},
): Promise<Next> {
  const details = needsAlert(outcomeCode) ? { alert: true } : undefined;
  await tx(c, async (db) => {
    await options.also?.(db);
    await runs.updateRun(db, c.organizationId, c.executionId, c.lease, { end: { state, outcomeCode } });
    await repo.closeApproval(db, c.organizationId, approvalId, state === 'completed' ? 'executed' : 'failed', outcomeCode);
    if (options.event) await repo.insertEvent(db, c.organizationId, { event: options.event, approvalId, executionId: c.executionId, reason: outcomeCode, details });
    await repo.insertEvent(db, c.organizationId, { event: 'execution.closed', approvalId, executionId: c.executionId, reason: outcomeCode, details: options.event ? undefined : details });
  });
  if (needsAlert(outcomeCode)) alert(c, outcomeCode);
  return 'ended';
}

function endDisconnected(c: Context, { run }: Loaded): Promise<Next> {
  const stopMaybeSent = run.stopClaim !== null && run.stopClaim.state !== 'failed';
  return end(c, run.approvalId, 'stopped_by_disconnect', stopMaybeSent ? 'disconnected_after_stop' : 'disconnected_before_stop', {
    also: async (db) => {
      for (const claim of [run.snapshotClaim, run.stopClaim]) {
        if (claim?.state === 'claimed') await runs.recordOutcome(db, c.organizationId, claim.fencingToken, 'claimed', 'outcome_unknown', 'disconnected');
      }
      if (run.verification?.outcome === 'verifying') await runs.recordPoll(db, c.organizationId, c.executionId, 'unreadable', 'not_confirmed');
    },
  });
}

// ---------------------------------------------------------------- checks

/** The live role check and one full pass of the checks, saved with the time they began (D-13). */
async function check(c: Context, approval: repo.ApprovalRow, phase: PrecheckPhase): Promise<{ codes: RefusalCode[]; target: RoleTarget | null }> {
  const evidenceFrom = await withOrgClient(c.deps.source, c.organizationId, (db) => runs.databaseNow(db));
  const role = await checkAccess(c.deps, c.organizationId, { approval });
  const { codes } = await runChecks(c.deps, c.organizationId, approval, phase, { inRun: true, roleReady: role?.check.status === 'ready' });
  if (role?.check.status === 'platform_unavailable') codes[codes.indexOf('role_not_ready')] = 'platform_unavailable';
  const passed = codes.length === 0;
  const result = { passed, refusals: codes, evidence_from: evidenceFrom };
  await tx(c, async (db) => {
    await runs.updateRun(db, c.organizationId, c.executionId, c.lease, phase === 'before_stop' ? { phase: 'repeat_prechecks', repeat_precheck: result } : { precheck: result });
    await repo.insertEvent(db, c.organizationId, {
      event: passed ? 'precheck.passed' : 'precheck.refused', approvalId: approval.id, executionId: c.executionId, reason: codes[0], details: { phase },
    });
  });
  return { codes, target: role?.target ?? null };
}

/**
 * Ends the run with the reason a check or the claim gave. Read again first: when the
 * workspace was closed or its connection retired meanwhile, that is the real reason
 * (D-9), whatever a check of a closed workspace found wrong.
 */
async function endRefused(c: Context, approval: repo.ApprovalRow, code: string): Promise<Next> {
  const now = await load(c);
  if (!now.connected) return endDisconnected(c, now);
  return end(c, approval.id, 'failed', code);
}

/** A session for one call, with the approval's ID as SourceIdentity (Q4), or the refusal to end with. */
async function sessionFor(c: Context, approval: repo.ApprovalRow, target: RoleTarget, sessionPolicy: string): Promise<{ session: RemediationSession } | { refusal: RefusalCode }> {
  try {
    return {
      session: await c.deps.assume({
        platformRoleArn: target.platformRoleArn, roleArn: roleArnOf(target), externalId: target.externalId, sourceIdentity: approval.id, sessionPolicy, accountId: approval.awsAccountId,
      }, c.organizationId),
    };
  } catch (error) {
    const failure: RoleCheck = assumeFailure(error);
    return { refusal: failure.status === 'platform_unavailable' ? 'platform_unavailable' : 'role_not_ready' };
  }
}

/** Claims the step, or ends the run with the reason it may not be taken. */
async function claimOrEnd(c: Context, approval: repo.ApprovalRow, stepName: runs.Step): Promise<string | null> {
  if (!c.deps.keepGoing()) return null;
  try {
    return (await claimStep(c.deps, c.organizationId, c.executionId, stepName, c.lease)).fencingToken;
  } catch (error) {
    if (!(error instanceof RemediationRefusal)) throw error;
    const code = error.code.toLowerCase();
    // A closed workspace or a changed connection ends as stopped_by_disconnect on the next pass.
    if (code !== 'workspace_closed' && code !== 'connection_changed') await endRefused(c, approval, code);
    return null;
  }
}

const rootVolumeOf = (approval: repo.ApprovalRow): { id: string; size_gb: number | null } => approval.evidence.instance.root_volume;

// ---------------------------------------------------------------- snapshot

async function firstChecksAndSnapshot(c: Context, { run, approval }: Loaded): Promise<Next> {
  if (run.startedAgeMs > CHECKS_MAX_MS) return end(c, approval.id, 'failed', 'checks_not_completed');
  const { codes, target } = await check(c, approval, 'before_snapshot');
  if (codes.length > 0 || !target) return endRefused(c, approval, codes[0] ?? 'role_not_ready');

  const volume = rootVolumeOf(approval);
  const { region, resourceId: instanceId } = approval;
  const got = await sessionFor(c, approval, target, snapshotSessionPolicy({ region, accountId: approval.awsAccountId, volumeId: volume.id }));
  if ('refusal' in got) return endRefused(c, approval, got.refusal);
  const token = await claimOrEnd(c, approval, 'create_snapshot');
  if (!token) return 'again';

  const result = await createSnapshot(c.deps.writeClient(got.session, region), { region, approvalId: approval.id, instanceId, volumeId: volume.id });
  const link = { approvalId: approval.id, executionId: c.executionId };
  // Saved on its own, before anything about the run: a pause may have ended the run during the call.
  await tx(c, async (db) => {
    if (result.kind === 'accepted') {
      await runs.insertSnapshot(db, c.organizationId, c.executionId, { region, snapshotId: result.value.snapshotId, volumeId: volume.id, volumeSizeGb: volume.size_gb });
      if (await runs.recordOutcome(db, c.organizationId, token, 'claimed', 'succeeded', 'accepted', result.requestId)) {
        await repo.insertEvent(db, c.organizationId, { event: 'step.succeeded', ...link, reason: 'create_snapshot' });
      }
    } else if (result.kind === 'rejected') {
      await runs.recordOutcome(db, c.organizationId, token, 'claimed', 'failed', result.code, result.requestId);
      await repo.insertEvent(db, c.organizationId, { event: 'step.failed', ...link, reason: result.code });
    } else {
      await runs.recordOutcome(db, c.organizationId, token, 'claimed', 'outcome_unknown', 'no_answer');
      await repo.insertEvent(db, c.organizationId, { event: 'step.outcome_unknown', ...link, reason: 'create_snapshot' });
    }
  });
  if (result.kind === 'rejected') return end(c, approval.id, 'failed', `snapshot_refused_${result.code}`);
  if (result.kind === 'unknown') return LOOKUP_POLL_MS;
  await tx(c, (db) => runs.updateRun(db, c.organizationId, c.executionId, c.lease, { phase: 'waiting_for_snapshot' }));
  return SNAPSHOT_POLL_MS;
}

type Found = { kind: 'found'; snapshotId: string } | { kind: 'none' | 'several' | 'unreadable' };

/** The snapshot this approval asked for, by the tags DevControl put on it, on its own volume. */
async function findSnapshot(c: Context, { approval, account }: Loaded): Promise<Found> {
  const clients = account && await readClientsOf(c.deps, c.organizationId, account, { inRun: true });
  if (!clients) return { kind: 'unreadable' };
  try {
    const answer = await clients.ec2.send(new DescribeSnapshotsCommand({
      OwnerIds: ['self'],
      Filters: [
        { Name: `tag:${TAG_APPROVAL_ID}`, Values: [approval.id] }, { Name: `tag:${TAG_CREATED_BY}`, Values: [CREATED_BY] },
        { Name: 'volume-id', Values: [rootVolumeOf(approval).id] },
      ],
    }));
    const ids = (answer.Snapshots ?? []).map((s) => s.SnapshotId).filter((id): id is string => !!id);
    if (ids.length > 1 || (answer.NextToken && ids.length > 0)) return { kind: 'several' };
    return ids.length === 1 ? { kind: 'found', snapshotId: ids[0] } : { kind: 'none' };
  } catch (error) {
    console.error(`[Remediation] snapshot search failed: ${awsErrorForLog(error)}`);
    return { kind: 'unreadable' };
  }
}

/**
 * The snapshot was claimed and its answer is missing. Never asked for again: it
 * is looked for, for ten minutes (D-13). Also for a run a pause has ended, so the
 * customer learns of a snapshot they pay for; that run then writes nothing more.
 */
async function accountForSnapshot(c: Context, now: Loaded): Promise<Next> {
  const { run, approval } = now;
  const claim = run.snapshotClaim;
  // AWS had refused it and the worker stopped before ending the run: say that, not "couldn't confirm".
  if (run.state === 'running' && claim?.state === 'failed') return end(c, approval.id, 'failed', `snapshot_refused_${claim.outcomeCode ?? 'rejected'}`);
  if (!claim || !['claimed', 'outcome_unknown'].includes(claim.state) || !now.connected) return run.state === 'running' ? end(c, approval.id, 'failed', 'snapshot_not_confirmed') : ERROR_RETRY_MS;
  const link = { approvalId: approval.id, executionId: c.executionId };
  if (claim.state === 'claimed') {
    // The worker that claimed it is gone: its lease ended without an outcome.
    await tx(c, async (db) => {
      if (await runs.recordOutcome(db, c.organizationId, claim.fencingToken, 'claimed', 'outcome_unknown', 'no_answer')) {
        await repo.insertEvent(db, c.organizationId, { event: 'step.outcome_unknown', ...link, reason: 'create_snapshot' });
      }
    });
  }
  const found = await findSnapshot(c, now);
  if (found.kind === 'found') {
    const volume = rootVolumeOf(approval);
    await tx(c, async (db) => {
      await runs.insertSnapshot(db, c.organizationId, c.executionId, { region: approval.region, snapshotId: found.snapshotId, volumeId: volume.id, volumeSizeGb: volume.size_gb });
      await runs.recordOutcome(db, c.organizationId, claim.fencingToken, 'outcome_unknown', 'succeeded', 'found_by_tag');
      await repo.insertEvent(db, c.organizationId, { event: 'step.succeeded', ...link, reason: 'found_by_tag' });
      if (run.state === 'running') await runs.updateRun(db, c.organizationId, c.executionId, c.lease, { phase: 'waiting_for_snapshot' });
    });
    return run.state === 'running' ? 'again' : 'ended';
  }
  if (run.state !== 'running') return LOOKUP_POLL_MS;
  if (found.kind === 'several' || claim.claimedAgeMs > LOST_SNAPSHOT_SEARCH_MS) return end(c, approval.id, 'outcome_unknown', 'snapshot_not_confirmed');
  return LOOKUP_POLL_MS;
}

async function waitForSnapshot(c: Context, { run, approval, account }: Loaded): Promise<Next> {
  const snapshot = run.snapshots[0];
  if (!snapshot || !run.snapshotClaim) return end(c, approval.id, 'failed', 'snapshot_not_confirmed');
  // D-4: decided before looking, so a snapshot that completes late never leads to a stop.
  if (run.snapshotClaim.claimedAgeMs > SNAPSHOT_MAX_WAIT_MS) return end(c, approval.id, 'failed', 'snapshot_timeout');
  const clients = account && await readClientsOf(c.deps, c.organizationId, account, { inRun: true });
  if (!clients) return SNAPSHOT_POLL_MS;
  let state: runs.SnapshotState = 'pending';
  try {
    const answer = await clients.ec2.send(new DescribeSnapshotsCommand({ SnapshotIds: [snapshot.snapshotId] }));
    const reported = answer.Snapshots?.find((s) => s.SnapshotId === snapshot.snapshotId)?.State;
    if (reported === 'completed' || reported === 'error') state = reported;
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name !== 'InvalidSnapshot.NotFound') {
      console.error(`[Remediation] snapshot read failed: ${awsErrorForLog(error)}`);
      return SNAPSHOT_POLL_MS;
    }
    // AWS can take a moment to list a new snapshot.
    if (run.snapshotClaim.claimedAgeMs < LOST_SNAPSHOT_SEARCH_MS) return SNAPSHOT_POLL_MS;
    state = 'not_found';
  }
  await tx(c, async (db) => {
    await runs.setSnapshotState(db, c.organizationId, c.executionId, snapshot.snapshotId, state);
    if (state === 'pending') return;
    await repo.insertEvent(db, c.organizationId, { event: 'snapshot.state_changed', approvalId: approval.id, executionId: c.executionId, reason: state });
    if (state === 'completed') await runs.updateRun(db, c.organizationId, c.executionId, c.lease, { phase: 'repeat_prechecks' });
  });
  if (state === 'pending') return SNAPSHOT_POLL_MS;
  if (state === 'completed') return 'again';
  return end(c, approval.id, 'failed', state === 'error' ? 'snapshot_error' : 'snapshot_gone');
}

// ---------------------------------------------------------------- stop

async function repeatChecksAndStop(c: Context, { run, approval }: Loaded): Promise<Next> {
  if ((run.snapshots.find((s) => s.state === 'completed')?.checkedAgeMs ?? Infinity) > CHECKS_MAX_MS) return end(c, approval.id, 'failed', 'checks_not_completed');
  const { codes, target } = await check(c, approval, 'before_stop');
  if (codes.length > 0 || !target) return endRefused(c, approval, codes[0] ?? 'role_not_ready');

  const { region, resourceId: instanceId } = approval;
  // The session comes before the claim, so a role that fails sends nothing and claims nothing.
  const got = await sessionFor(c, approval, target, stopSessionPolicy({ region, accountId: approval.awsAccountId, instanceId }));
  if ('refusal' in got) return endRefused(c, approval, got.refusal);
  const token = await claimOrEnd(c, approval, 'stop_instances');
  if (!token) return 'again';

  const result = await stopInstance(c.deps.writeClient(got.session, region), { region, approvalId: approval.id, instanceId });
  if (result.kind !== 'accepted' && result.kind !== 'rejected') return stopReplyLost(c, { fencingToken: token });
  if (result.kind === 'accepted' && !['running', 'stopped', 'stopping'].includes(result.value.previous)) return stopReplyLost(c, { fencingToken: token });
  // AWS accepted it, but someone else had stopped it: never credited to DevControl (D-7).
  const answer: StopAnswer = result.kind === 'rejected' ? { state: 'failed', outcomeCode: result.code }
    : { state: 'succeeded', outcomeCode: result.value.previous === 'running' ? 'accepted' : 'already_stopped' };
  // Saved on its own, before anything about the run: the lease may have ended during the call, and AWS's answer is known all the same.
  await tx(c, async (db) => {
    if (!(await runs.recordOutcome(db, c.organizationId, token, 'claimed', answer.state, answer.outcomeCode, result.requestId))) throw new runs.LeaseLostError();
    await repo.insertEvent(db, c.organizationId, {
      event: answer.state === 'failed' ? 'step.failed' : 'step.succeeded', approvalId: approval.id, executionId: c.executionId,
      reason: answer.outcomeCode === 'accepted' ? 'stop_instances' : answer.outcomeCode,
    });
  });
  return afterStopAnswer(c, approval.id, answer);
}

interface StopAnswer { state: 'succeeded' | 'failed'; outcomeCode: string }

/** Moves the run on from AWS's saved answer to the stop: right after the call or, when the lease ended during it, by the next worker. */
async function afterStopAnswer(c: Context, approvalId: string, answer: Pick<runs.ClaimRow, 'state' | 'outcomeCode'>): Promise<Next> {
  if (answer.state === 'failed') return end(c, approvalId, 'failed', `stop_refused_${answer.outcomeCode ?? 'rejected'}`);
  if (answer.outcomeCode === 'already_stopped') return end(c, approvalId, 'completed', 'already_stopped');
  await tx(c, async (db) => {
    await runs.lockHeldRun(db, c.organizationId, c.executionId, c.lease);
    await runs.startVerification(db, c.organizationId, c.executionId);
    await runs.updateRun(db, c.organizationId, c.executionId, c.lease, { phase: 'verification' });
  });
  return VERIFY_POLL_MS;
}

/** A stop was claimed and its answer is missing: it may have been sent. It is never sent again, only watched. */
async function stopReplyLost(c: Context, claim: { fencingToken: string }): Promise<Next> {
  await tx(c, async (db) => {
    const approvalId = await runs.lockHeldRun(db, c.organizationId, c.executionId, c.lease);
    if (!(await runs.recordOutcome(db, c.organizationId, claim.fencingToken, 'claimed', 'outcome_unknown', 'no_answer'))) throw new runs.LeaseLostError();
    await runs.startVerification(db, c.organizationId, c.executionId);
    await runs.updateRun(db, c.organizationId, c.executionId, c.lease, { phase: 'verification' });
    await repo.insertEvent(db, c.organizationId, { event: 'step.outcome_unknown', approvalId, executionId: c.executionId, reason: 'stop_instances', details: { alert: true } });
  });
  alert(c, 'stop_outcome_unknown');
  return VERIFY_POLL_MS;
}

const OBSERVABLE = ['pending', 'running', 'stopping', 'stopped', 'shutting-down', 'terminated'];

/** The instance's state, and whether it was started again since the approval. */
async function observe(c: Context, { approval, account }: Loaded): Promise<{ state: string; restarted: boolean }> {
  const answered = (state: string, restarted = false) => ({ state, restarted });
  const clients = account && await readClientsOf(c.deps, c.organizationId, account, { inRun: true });
  if (!clients) return answered('unreadable');
  try {
    const answer = await clients.ec2.send(new DescribeInstancesCommand({ InstanceIds: [approval.resourceId] }));
    const instance = answer.Reservations?.flatMap((r) => r.Instances ?? []).find((i) => i.InstanceId === approval.resourceId);
    if (!instance) return answered('not_found');
    const state = instance.State?.Name ?? '';
    return answered(OBSERVABLE.includes(state) ? state : 'unreadable', instance.LaunchTime?.toISOString() !== approval.evidence.instance.launch_time);
  } catch (error) {
    if ((error as { name?: unknown } | null)?.name === 'InvalidInstanceID.NotFound') return answered('not_found');
    console.error(`[Remediation] confirmation read failed: ${awsErrorForLog(error)}`);
    return answered('unreadable');
  }
}

/** Reads only, with the read role, whatever the flags or a pause now say: the stop can't be recalled. */
async function verify(c: Context, now: Loaded): Promise<Next> {
  const { run, approval } = now;
  const claim = run.stopClaim as runs.ClaimRow;
  const accepted = claim.state === 'succeeded' && claim.outcomeCode === 'accepted';
  const { state: observed, restarted } = await observe(c, now);
  const finish = (outcome: 'verified' | 'not_confirmed' | 'failed', state: Ending, code: string): Promise<Next> => end(c, approval.id, state, code, {
    event: `verification.${outcome}`,
    also: async (db) => {
      await runs.lockHeldRun(db, c.organizationId, c.executionId, c.lease);
      await runs.recordPoll(db, c.organizationId, c.executionId, observed, outcome);
    },
  });
  if (claim.claimedAgeMs > STOP_CONFIRM_MS) {
    const last = run.verification;
    const watched = last?.observedState != null && last.observedState !== 'unreadable' && last.polledAgeMs !== null && last.polledAgeMs <= STOP_WATCH_GAP_MS;
    // D-5: AWS was asked to the end of its 30 minutes and did not report it. That is "not confirmed", for good.
    if (watched) return finish('not_confirmed', 'outcome_unknown', accepted ? 'not_confirmed' : 'reply_lost_not_confirmed');
    // Nobody was asking (review L-5). What AWS says now decides, when it can be put down to this stop; otherwise only that it couldn't be confirmed.
    const conclusive = ['terminated', 'shutting-down', 'not_found'].includes(observed) || (observed === 'stopped' && !restarted);
    if (!conclusive) return finish('not_confirmed', 'outcome_unknown', accepted ? 'could_not_confirm' : 'reply_lost_could_not_confirm');
  }
  if (observed === 'stopped') {
    return accepted
      ? finish('verified', 'completed', 'stopped_by_devcontrol')
      : finish('verified', 'outcome_unknown', 'reply_lost_stopped');
  }
  if (['terminated', 'shutting-down', 'not_found'].includes(observed)) return finish('failed', 'failed', 'instance_gone');
  await tx(c, (db) => runs.recordPoll(db, c.organizationId, c.executionId, observed, 'verifying'));
  return VERIFY_POLL_MS;
}
