/**
 * The only AWS writes of the approval path: one CreateSnapshot and one
 * StopInstances (Q5: nothing here can start, terminate, reboot, modify or
 * delete). Each is sent once: the client makes a single attempt, and no caller
 * sends again. remediation-containment.static.test.ts pins this file's writes.
 *
 * An answer is 'accepted', 'rejected' (AWS said no, so nothing happened) or
 * 'unknown' (a timeout, a lost connection, a 5xx: it may have happened).
 * Unknown is never treated as either of the others.
 */
import { CreateSnapshotCommand, EC2Client, StopInstancesCommand } from '@aws-sdk/client-ec2';
import { WRITE_TIMEOUT_MS } from '../../config/remediation-execution';
import { awsErrorForLog } from '../../utils/aws-error-log';
import type { RemediationSession } from '../platform-sts';
import { CREATED_BY, TAG_APPROVAL_ID, TAG_CREATED_BY, TAG_INSTANCE_ID } from '../remediation-access/contract';

export type WriteResult<T> =
  | { kind: 'accepted'; value: T; requestId: string | null }
  | { kind: 'rejected'; code: RejectionCode; requestId: string | null }
  | { kind: 'unknown' };

export type RejectionCode = 'throttled' | 'access_denied' | 'kms_refused' | 'stop_protected' | 'wrong_state' | 'limit_reached' | 'not_found' | 'rejected';

/** EC2 answers some throttling with HTTP 503: it is a refusal all the same. */
const THROTTLED = new Set(['RequestLimitExceeded', 'Throttling', 'ThrottlingException', 'TooManyRequestsException', 'SnapshotCreationPerVolumeRateExceeded']);
const REJECTIONS: Array<[RegExp, RejectionCode]> = [
  [/kms/i, 'kms_refused'],
  [/^(UnauthorizedOperation|AccessDenied|AccessDeniedException|AuthFailure)$/, 'access_denied'],
  [/^OperationNotPermitted$/, 'stop_protected'],
  [/^(IncorrectInstanceState|IncorrectState|UnsupportedOperation)$/, 'wrong_state'],
  [/LimitExceeded$/, 'limit_reached'],
  [/NotFound$/, 'not_found'],
];

export function classifyWriteError(error: unknown): WriteResult<never> {
  const e = error as { name?: unknown; $metadata?: { httpStatusCode?: number; requestId?: string } } | null;
  const name = String(e?.name ?? '');
  const status = e?.$metadata?.httpStatusCode;
  const requestId = e?.$metadata?.requestId ?? null;
  if (status !== undefined && THROTTLED.has(name)) return { kind: 'rejected', code: 'throttled', requestId };
  if (status === undefined || status < 400 || status >= 500 || status === 408 || /Timeout/i.test(name)) return { kind: 'unknown' };
  return { kind: 'rejected', code: REJECTIONS.find(([pattern]) => pattern.test(name))?.[1] ?? 'rejected', requestId };
}

/** A client that sends each request once. */
export function writeClient(session: RemediationSession, region: string): EC2Client {
  return new EC2Client({ region, credentials: session, maxAttempts: 1 });
}

export type WriteClientFactory = (session: RemediationSession, region: string) => Pick<EC2Client, 'send'>;

function failed(what: string, error: unknown): WriteResult<never> {
  console.error(`[Remediation] ${what} failed: ${awsErrorForLog(error)}`);
  return classifyWriteError(error);
}

export interface WriteTarget { region: string; approvalId: string; instanceId: string }

export async function createSnapshot(ec2: Pick<EC2Client, 'send'>, t: WriteTarget & { volumeId: string }): Promise<WriteResult<{ snapshotId: string }>> {
  try {
    const answer = await ec2.send(new CreateSnapshotCommand({
      VolumeId: t.volumeId,
      Description: 'DevControl: root disk before stopping the instance',
      TagSpecifications: [{
        ResourceType: 'snapshot',
        Tags: [{ Key: TAG_CREATED_BY, Value: CREATED_BY }, { Key: TAG_APPROVAL_ID, Value: t.approvalId }, { Key: TAG_INSTANCE_ID, Value: t.instanceId }],
      }],
    }), { abortSignal: AbortSignal.timeout(WRITE_TIMEOUT_MS) });
    if (!answer.SnapshotId) return { kind: 'unknown' };
    return { kind: 'accepted', value: { snapshotId: answer.SnapshotId }, requestId: answer.$metadata?.requestId ?? null };
  } catch (error) {
    return failed('CreateSnapshot', error);
  }
}

/** `previous`: the state AWS gives for just before this request (D-7). */
export async function stopInstance(ec2: Pick<EC2Client, 'send'>, t: WriteTarget): Promise<WriteResult<{ previous: string }>> {
  try {
    const answer = await ec2.send(new StopInstancesCommand({ InstanceIds: [t.instanceId] }), { abortSignal: AbortSignal.timeout(WRITE_TIMEOUT_MS) });
    const previous = answer.StoppingInstances?.find((i) => i.InstanceId === t.instanceId)?.PreviousState?.Name;
    if (!previous) return { kind: 'unknown' };
    return { kind: 'accepted', value: { previous }, requestId: answer.$metadata?.requestId ?? null };
  } catch (error) {
    return failed('StopInstances', error);
  }
}
