/**
 * The one way to put an error that can come from an AWS SDK call into the server log
 * (S-1, review-logs/connect/ce-not-ready-stage-a.md §5).
 *
 * An AWS error's message is AWS's text: an IAM or SCP refusal names the assumed-role ARN
 * and the account ID, and other services quote bucket names, resource ARNs or emails. So
 * the log line carries only what identifies the failure, never what AWS wrote:
 *
 *   - the error's name (sanitisedErrorName, the region-access rule: letters and digits,
 *     at most 64, no run of four digits; anything else is 'Error');
 *   - its code, when it differs from the name (SDK `Code`, or a Node / pg `code`);
 *   - DevControl's own leading code, when the message starts with one (`AWS_NOT_CONNECTED:
 *     …` logs as tag=AWS_NOT_CONNECTED): the upper-case token before the first colon,
 *     and nothing after it. AWS's mixed-case text (`AccessDenied: User arn:…`) never matches;
 *   - the HTTP status, the fault (client or server), the retry count and AWS's request ID,
 *     all read from the SDK's `$metadata` / `$fault`.
 *
 * Never the rest of the message, the stack, the cause, `$response` or any body. A thrown
 * non-error value (a string, a number) is logged as its type only, never its content.
 *
 * Logging only: nothing here changes what a caller throws, returns or retries.
 */
import { sanitisedErrorName } from '../services/region-log-context';

/** A code: a short token with no account-ID-like digit run (a pg SQLSTATE such as 23505 is fine). */
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
/** An AWS request ID: letters, digits and dashes (a UUID, or S3's hex form). */
const SAFE_REQUEST_ID = /^[A-Za-z0-9-]{1,128}$/;
/** Six or more digits in a row: never in a code, never in the line. Account IDs are twelve. */
const LONG_DIGIT_RUN = /[0-9]{6,}/;
/**
 * DevControl's own error code at the start of a message: upper case, digits and
 * underscores, then a colon (only the token is kept, never what follows the colon).
 */
const MESSAGE_CODE = /^[A-Z][A-Z0-9_]{2,}(?=:)/;
/** Twelve digits in a row: a request ID that happens to hold one is left out. */
const ACCOUNT_ID_LIKE = /[0-9]{12}/;

export interface AwsErrorLogFields {
  name: string;
  /** The message's leading DevControl code (MESSAGE_CODE), e.g. AWS_NOT_CONNECTED. */
  tag?: string;
  code?: string;
  httpStatus?: number;
  fault?: 'client' | 'server';
  retries?: number;
  requestId?: string;
}

function safeCode(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_CODE.test(value) && !LONG_DIGIT_RUN.test(value) ? value : undefined;
}

/** The fields of `error` that may be logged (see the module comment). */
export function awsErrorLogFields(error: unknown): AwsErrorLogFields {
  if (error === null || error === undefined) return { name: 'unknown error' };
  if (typeof error !== 'object' && typeof error !== 'function') return { name: `non-error value (${typeof error})` };

  const e = error as {
    message?: unknown;
    Code?: unknown;
    code?: unknown;
    $fault?: unknown;
    $metadata?: { httpStatusCode?: unknown; attempts?: unknown; requestId?: unknown } | null;
  };
  const fields: AwsErrorLogFields = { name: sanitisedErrorName(error) };

  const tag = typeof e.message === 'string' ? MESSAGE_CODE.exec(e.message)?.[0] : undefined;
  if (tag !== undefined && tag.length <= 64 && !LONG_DIGIT_RUN.test(tag)) fields.tag = tag;

  const code = safeCode(e.Code) ?? safeCode(e.code);
  if (code !== undefined && code !== fields.name) fields.code = code;

  const metadata = e.$metadata !== null && typeof e.$metadata === 'object' ? e.$metadata : undefined;
  const status = metadata?.httpStatusCode;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) fields.httpStatus = status;

  if (e.$fault === 'client' || e.$fault === 'server') fields.fault = e.$fault;

  const attempts = metadata?.attempts;
  if (typeof attempts === 'number' && Number.isInteger(attempts) && attempts >= 1 && attempts <= 100) fields.retries = attempts - 1;

  const requestId = metadata?.requestId;
  if (typeof requestId === 'string' && SAFE_REQUEST_ID.test(requestId) && !ACCOUNT_ID_LIKE.test(requestId)) fields.requestId = requestId;

  return fields;
}

/**
 * `error` as one log-safe string: its name, then whichever of tag, code, HTTP status,
 * fault, retry count and request ID it has, e.g. `Error (tag=AWS_NOT_CONNECTED)` or
 * `AccessDeniedException (http=403, fault=client, retries=0, requestId=…)`.
 */
export function awsErrorForLog(error: unknown): string {
  const { name, tag, code, httpStatus, fault, retries, requestId } = awsErrorLogFields(error);
  const details = [
    tag !== undefined ? `tag=${tag}` : null,
    code !== undefined ? `code=${code}` : null,
    httpStatus !== undefined ? `http=${httpStatus}` : null,
    fault !== undefined ? `fault=${fault}` : null,
    retries !== undefined ? `retries=${retries}` : null,
    requestId !== undefined ? `requestId=${requestId}` : null,
  ].filter((part): part is string => part !== null);
  return details.length > 0 ? `${name} (${details.join(', ')})` : name;
}

/** A resource ARN for a log line: every 12-digit run (its account field, and an ID inside a name) keeps its last four digits only. */
export function arnForLog(arn: string): string {
  return arn.replace(/\d{12}/g, (id) => `…${id.slice(-4)}`);
}

/**
 * The `at …` frames of `error`'s stack, without its first line: that line repeats the
 * message. Nothing else of the stack is kept (no message, no `cause`, no `Caused by`).
 */
export function errorStackFrames(error: unknown): string {
  const stack = (error as { stack?: unknown } | null | undefined)?.stack;
  if (typeof stack !== 'string') return '(no stack)';
  const frames = stack.split('\n').filter((line) => /^\s+at\s/.test(line));
  return frames.length > 0 ? frames.join('\n') : '(no stack)';
}
