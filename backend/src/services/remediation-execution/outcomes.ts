/**
 * What a run's record says, in one status and one fixed sentence (plan section
 * 6). The rule: "stopped" is said only when AWS reported it, "Stopped by
 * DevControl" only when AWS also accepted DevControl's request while the
 * instance was running (D-7). Every other ending says what happened to the
 * instance and to the snapshot.
 */
import type { RunRow } from '../../repositories/remediation-execution.repository';
import { refusalSentence, SENTENCES, type RefusalCode, type RefusalEnding } from '../remediation-approvals/prechecks';

export type RunStatus =
  | 'in_progress' | 'stop_accepted' | 'stopped_by_devcontrol' | 'already_stopped' | 'refused' | 'failed'
  | 'not_confirmed' | 'unknown' | 'stopped_by_disconnect' | 'cancelled';

const SNAPSHOT_KEPT = 'A snapshot of the root disk was made and is kept (billed until you delete it).';
const NO_CHANGE = 'No change was made in AWS.';

/** What is known about the snapshot, as the ending of a refusal. */
export function endingOf(run: Pick<RunRow, 'snapshotClaim' | 'snapshots'>): RefusalEnding {
  if (run.snapshots.some((s) => s.state !== 'not_found')) return 'before_stop';
  const claim = run.snapshotClaim?.state;
  return claim === undefined || claim === 'failed' || claim === 'not_dispatched' ? 'before_snapshot' : 'snapshot_unknown';
}

const REJECTED: Record<string, string> = {
  throttled: 'AWS was limiting requests.',
  access_denied: "AWS didn't allow it.",
  kms_refused: "The root disk's encryption key doesn't allow it.",
  stop_protected: 'Stop protection is on for this instance.',
  wrong_state: 'The state of the resource in AWS didn\'t allow it.',
  limit_reached: 'An AWS limit was reached.',
  not_found: "AWS couldn't find the resource.",
  rejected: 'AWS refused the request.',
};

const PHASE_SENTENCES: Record<string, string> = {
  prechecks: "Started. DevControl is checking the instance. It hasn't been stopped.",
  snapshot: 'Making a snapshot of the root disk. The instance hasn\'t been stopped.',
  waiting_for_snapshot: 'Making a snapshot of the root disk. This can take hours. The instance hasn\'t been stopped.',
  repeat_prechecks: 'The snapshot is complete. DevControl is checking the instance again before stopping it.',
  stop: 'Sending the stop request.',
};

export interface RunOutcome { status: RunStatus; message: string }

export function outcomeOf(run: RunRow): RunOutcome {
  const code = run.outcomeCode ?? '';
  const ending = endingOf(run);
  const afterwards = ending === 'before_stop' ? `${SNAPSHOT_KEPT} The instance was not stopped.` : refusalEndingText(ending);

  if (run.state === 'running') {
    if (run.phase === 'verification') {
      return run.stopClaim?.state === 'succeeded'
        ? { status: 'stop_accepted', message: 'Stop request sent. Waiting for AWS to confirm.' }
        : { status: 'in_progress', message: "DevControl sent a stop request but didn't receive AWS's answer. It is checking the instance and won't send the request again." };
    }
    return { status: 'in_progress', message: PHASE_SENTENCES[run.phase] ?? PHASE_SENTENCES.prechecks };
  }
  if (run.state === 'cancelled') {
    return { status: 'cancelled', message: `Applying was paused before the instance was stopped. ${afterwards}` };
  }
  if (run.state === 'stopped_by_disconnect') {
    return {
      status: 'stopped_by_disconnect',
      message: run.stopClaim && run.stopClaim.state !== 'failed'
        ? "The AWS connection or the workspace was closed after DevControl sent a stop request. DevControl can't confirm the result. Check the instance in AWS."
        : `The AWS connection or the workspace was closed before the instance was stopped. ${afterwards}`,
    };
  }
  switch (code) {
    case 'stopped_by_devcontrol':
      return {
        status: 'stopped_by_devcontrol',
        message: `Stopped by DevControl. AWS reported it as stopped. ${SNAPSHOT_KEPT} DevControl can't start the instance again; you can, in AWS.`,
      };
    case 'already_stopped':
      return { status: 'already_stopped', message: `This instance was already stopped. DevControl didn't stop it.${run.snapshots.length > 0 ? ` ${SNAPSHOT_KEPT}` : ` ${NO_CHANGE}`}` };
    case 'reply_lost_stopped':
      return {
        status: 'unknown',
        message: "AWS reports this instance as stopped. DevControl sent a stop request but didn't receive AWS's answer, so it can't confirm that its request stopped it.",
      };
    case 'reply_lost_not_confirmed':
      return {
        status: 'unknown',
        message: "DevControl sent a stop request but didn't receive AWS's answer, and AWS didn't report the instance as stopped within 30 minutes. Check it in AWS.",
      };
    case 'not_confirmed':
      return { status: 'not_confirmed', message: "Not confirmed. DevControl sent a stop request, but AWS didn't report the instance as stopped within 30 minutes. Check it in AWS." };
    case 'could_not_confirm':
      return { status: 'not_confirmed', message: "DevControl sent a stop request and AWS accepted it, but DevControl couldn't confirm that the instance stopped. Check it in AWS." };
    case 'reply_lost_could_not_confirm':
      return { status: 'unknown', message: "DevControl sent a stop request but didn't receive AWS's answer, and it couldn't confirm whether the instance stopped. Check it in AWS." };
    case 'instance_gone':
      return { status: 'failed', message: `After the stop request, AWS reported the instance as terminated or no longer there. DevControl never terminates instances. Check it in AWS. ${SNAPSHOT_KEPT}` };
    case 'snapshot_timeout':
      return { status: 'failed', message: "The snapshot didn't finish in time, so the instance was not stopped. The snapshot may still complete and be billed." };
    case 'snapshot_error':
      return { status: 'failed', message: 'AWS reported an error for the snapshot, so the instance was not stopped. Check the snapshot in AWS.' };
    case 'snapshot_gone':
      return { status: 'failed', message: 'The snapshot is no longer in AWS, so the instance was not stopped.' };
    case 'snapshot_not_confirmed':
      return { status: 'unknown', message: refusalEndingText('snapshot_unknown') };
    case 'checks_not_completed':
      return { status: 'failed', message: `DevControl couldn't finish its checks. ${afterwards}` };
  }
  const rejected = /^(snapshot|stop)_refused_([a-z_]+)$/.exec(code);
  if (rejected) {
    return { status: 'failed', message: `${rejected[1] === 'snapshot' ? "AWS didn't make the snapshot" : "AWS didn't stop the instance"}. ${REJECTED[rejected[2]] ?? REJECTED.rejected} ${afterwards}` };
  }
  if (code in SENTENCES) return { status: 'refused', message: refusalSentence(code as RefusalCode, ending) };
  return { status: 'failed', message: afterwards };
}

function refusalEndingText(ending: RefusalEnding): string {
  const full = refusalSentence('paused', ending);
  return full.slice(SENTENCES.paused.length + 1);
}

/** The run as the API shows it: no fencing token, lease, request ID or AWS text. */
export function runView(run: RunRow) {
  const outcome = outcomeOf(run);
  return {
    id: run.id, status: outcome.status, message: outcome.message, phase: run.phase, code: run.outcomeCode, startedAt: run.startedAt, finishedAt: run.finishedAt,
    snapshot: run.snapshots[0] ? { id: run.snapshots[0].snapshotId, state: run.snapshots[0].state, sizeGb: run.snapshots[0].volumeSizeGb } : null,
    confirmedStoppedAt: run.verification?.verifiedAt ?? null,
  };
}

/**
 * The run in short, for the list. `state` is the run's own, `code` the recorded
 * outcome (null while it runs), and `status` and `message` what they say together, as
 * runView has them. `snapshotId`: null when none is known, or AWS said it no longer has it.
 */
export function runSummary(run: RunRow) {
  const { status, message } = outcomeOf(run);
  return {
    state: run.state, status, message, code: run.outcomeCode,
    snapshotId: run.snapshots.find((s) => s.state !== 'not_found')?.snapshotId ?? null,
    startedAt: run.startedAt, finishedAt: run.finishedAt,
    cancelledByPause: run.state === 'cancelled' && run.outcomeCode === 'paused',
  };
}
