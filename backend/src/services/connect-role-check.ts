/**
 * The connect flow's role check: sts:AssumeRole into the role an owner pasted,
 * with the organization's External ID, retried only where waiting can help.
 *
 * Every failure is classified by classifyAwsFailure (aws-connection-failure.ts, the one
 * rule) before anything is retried:
 *
 *   connection_broken   AccessDenied from the role's side is retried: AWS answers it one
 *                       way for four different causes: a role that IAM is still
 *                       propagating, an ExternalId that does not match, a trust policy
 *                       that does not name DevControl's account, and a role that does
 *                       not exist. The error carries nothing that separates them, so it
 *                       is retried for a bounded window (founder decision, 2026-11-03).
 *                       A real mismatch therefore fails after that window, with the same
 *                       safe message. NoSuchEntity, and an ARN or External ID AWS rejects
 *                       as invalid, are never retried.
 *   temporary           throttling, an AWS 5xx, a network error or an attempt that hit
 *                       its time limit. Retried in the same window.
 *   devcontrol_side     DevControl's own identity, clock, request or code. Never
 *                       retried, and never the customer's problem.
 *   unconfirmed         anything else. Never retried, and never "the role is broken".
 *
 * An ARN that is malformed or does not name a DevControlRole is refused before
 * this module runs (aws.routes.ts, devcontrolRoleArn.ts), so it is never retried.
 *
 * Backoff: baseDelayMs * 2^(n-1), capped at maxDelayMs, with jitter (50-100 % of
 * that value). A retry is made only if it can START within maxElapsedMs of the
 * first attempt; each attempt is cancelled after attemptTimeoutMs. Worst case
 * the check therefore takes maxElapsedMs + attemptTimeoutMs. The caller's
 * AbortSignal (the HTTP client went away) stops it between and during attempts.
 *
 * Logs carry the error's name, code, HTTP status, request ID and the attempt
 * number, and, for the attempt the check gives up on only, AWS's message (server
 * log only, as before). Never the ExternalId or credentials.
 */
import { isWorkspaceGuardRefusal } from '../organizations/active-workspace';
import { assumeRoleAsPlatform, isPlatformAwsCredentialsUnavailable } from './platform-sts';
import { classifyAwsFailure, type AwsFailure } from './aws-connection-failure';
import { reportError } from './error-reference';
import { roleUniqueIdOf } from './connection-health';
import { awsErrorForLog } from '../utils/aws-error-log';

/** The AssumeRole request and response, as platform-sts.ts (the one STS module) types them. */
type AssumeRoleCommandInput = Parameters<typeof assumeRoleAsPlatform>[1];
type AssumeRoleCommandOutput = Awaited<ReturnType<typeof assumeRoleAsPlatform>>;

export type RoleCheckFailure =
  /** The platform's own AWS identity is unavailable. */
  | 'platform_unavailable'
  /** AccessDenied on every attempt in the window. */
  | 'role_not_assumable'
  /** AWS was throttling, failing or unreachable for the whole window. */
  | 'aws_unavailable'
  /** NoSuchEntity. */
  | 'role_not_found'
  /** AWS rejected the role ARN or the External ID itself. */
  | 'role_check_failed'
  /** DevControl's own clock, request or code: says nothing about the role. */
  | 'devcontrol_side'
  /** An answer DevControl doesn't recognize: says nothing about the role. */
  | 'unconfirmed'
  /** The caller cancelled (the HTTP client disconnected). */
  | 'cancelled';

export interface TemporaryRoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

export type RoleCheckResult =
  | {
      ok: true;
      attempts: number;
      credentials: TemporaryRoleCredentials | null;
      /** The role's unique ID from AssumedRoleUser.AssumedRoleId, or null (AWS connect PR D1, CP-D15). */
      roleUniqueId: string | null;
    }
  | {
      ok: false;
      failure: RoleCheckFailure;
      /** What classifyAwsFailure said of the last attempt; null when the caller cancelled. Health records this and nothing else. */
      classified: AwsFailure | null;
      attempts: number;
      /** The logged error's reference: only for 'devcontrol_side' and 'unconfirmed'. */
      reference?: string;
    };

export interface RoleCheckPolicy {
  /** A retry is started only if it can start within this many ms of the first attempt. */
  maxElapsedMs: number;
  /** Each attempt is aborted after this many ms. */
  attemptTimeoutMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** In [0, 1). */
  random: () => number;
  now: () => number;
  /** Resolves after `ms`, or early when `signal` aborts. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export const DEFAULT_ROLE_CHECK_POLICY: RoleCheckPolicy = {
  maxElapsedMs: 20_000,
  attemptTimeoutMs: 5_000,
  baseDelayMs: 1_000,
  maxDelayMs: 8_000,
  random: Math.random,
  now: Date.now,
  sleep: abortableSleep,
};

/** The wait before retry `retry` (1-based): exponential, capped, jittered to 50-100 % of the value. */
export function roleCheckBackoffMs(retry: number, policy: Pick<RoleCheckPolicy, 'baseDelayMs' | 'maxDelayMs' | 'random'>): number {
  const capped = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (retry - 1));
  return Math.round(capped * (0.5 + policy.random() * 0.5));
}

type AssumeFn = (input: AssumeRoleCommandInput, abortSignal: AbortSignal) => Promise<AssumeRoleCommandOutput>;

/** One AssumeRole attempt, aborted after `timeoutMs` or when `outer` aborts. */
async function attemptWithTimeout(assume: AssumeFn, input: AssumeRoleCommandInput, timeoutMs: number, outer?: AbortSignal): Promise<AssumeRoleCommandOutput> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  outer?.addEventListener('abort', onOuterAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      assume(input, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          const timeout = new Error(`AssumeRole attempt exceeded ${timeoutMs} ms`);
          timeout.name = 'TimeoutError';
          reject(timeout);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    outer?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Every attempt is logged through awsErrorForLog: the error's name, code, HTTP status,
 * fault and request ID, never AWS's message (S-1). That message names the platform
 * principal, the role ARN and the account ID.
 */
function logAttempt(context: string, attempt: number, kind: RoleCheckFailure, error: unknown, final: boolean): void {
  if (final) {
    console.error('[Connect AWS] STS validation failed:', { error: awsErrorForLog(error), kind, attempts: attempt, context });
  } else {
    console.error(`[Connect AWS] Role check attempt ${attempt} failed (${kind}), retrying, for ${context}:`, awsErrorForLog(error));
  }
}

/** The check's failure for one classified attempt. */
function roleCheckFailure(error: unknown, failure: AwsFailure): Exclude<RoleCheckFailure, 'cancelled'> {
  if (isPlatformAwsCredentialsUnavailable(error)) return 'platform_unavailable';
  switch (failure.health) {
    case 'role_refused':
      return 'role_not_assumable';
    case 'role_not_found':
      return 'role_not_found';
    case 'role_error':
      return 'role_check_failed';
    case 'aws_unavailable':
      return 'aws_unavailable';
    default:
      return failure.class === 'unconfirmed' ? 'unconfirmed' : 'devcontrol_side';
  }
}

const RETRIED: ReadonlySet<RoleCheckFailure> = new Set(['role_not_assumable', 'aws_unavailable']);
/** Their fixed texts ask for the reference. */
const REFERENCED: ReadonlySet<RoleCheckFailure> = new Set(['devcontrol_side', 'unconfirmed']);

/**
 * Checks that DevControl can assume `roleArn` with `externalId`. Never throws for
 * an AWS failure; returns the classified outcome. `context` names the caller in
 * logs and must carry no secret. `assertWorkspaceActive` runs before every attempt
 * (platform-sts.ts); when it refuses, its error is thrown: AWS was not asked.
 */
export async function checkConnectRole(params: {
  region: string;
  roleArn: string;
  externalId: string;
  context: string;
  assertWorkspaceActive: () => Promise<void>;
  signal?: AbortSignal;
  policy?: RoleCheckPolicy;
  assume?: AssumeFn;
  /** The STS session name; the connect check's 'devcontrol-validation' unless given (Check again: 'devcontrol-check'). */
  sessionName?: string;
}): Promise<RoleCheckResult> {
  const policy = params.policy ?? DEFAULT_ROLE_CHECK_POLICY;
  const assume: AssumeFn = params.assume
    ?? ((input, abortSignal) => assumeRoleAsPlatform(params.region, input, params.context, { assertWorkspaceActive: params.assertWorkspaceActive, abortSignal }));
  const input: AssumeRoleCommandInput = {
    RoleArn: params.roleArn,
    RoleSessionName: params.sessionName ?? 'devcontrol-validation',
    ExternalId: params.externalId,
    DurationSeconds: 900,
  };
  const startedAt = policy.now();

  for (let attempt = 1; ; attempt++) {
    if (params.signal?.aborted) return { ok: false, failure: 'cancelled', classified: null, attempts: attempt - 1 };
    try {
      const output = await attemptWithTimeout(assume, input, policy.attemptTimeoutMs, params.signal);
      const c = output?.Credentials;
      const credentials = c?.AccessKeyId && c.SecretAccessKey && c.SessionToken
        ? { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken }
        : null;
      return { ok: true, attempts: attempt, credentials, roleUniqueId: roleUniqueIdOf(output?.AssumedRoleUser?.AssumedRoleId) };
    } catch (error: unknown) {
      if (isWorkspaceGuardRefusal(error)) throw error;
      if (params.signal?.aborted) return { ok: false, failure: 'cancelled', classified: null, attempts: attempt };
      // The time limit above fires outside platform-sts.ts, so the phase is said here.
      const classified = classifyAwsFailure(error, { phase: 'assume_role' });
      const kind = roleCheckFailure(error, classified);
      const delay = roleCheckBackoffMs(attempt, policy);
      const canRetry = RETRIED.has(kind) && policy.now() - startedAt + delay <= policy.maxElapsedMs;
      if (kind !== 'platform_unavailable') logAttempt(params.context, attempt, kind, error, !canRetry);
      if (!canRetry) {
        return {
          ok: false,
          failure: kind,
          classified,
          attempts: attempt,
          ...(REFERENCED.has(kind) ? { reference: reportError('connect.role_check', error, { code: classified.code, context: { caller: params.context.replace(/ /g, '_') } }).reference } : {}),
        };
      }
      await policy.sleep(delay, params.signal);
    }
  }
}
