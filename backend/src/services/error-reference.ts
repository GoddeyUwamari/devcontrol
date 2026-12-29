/**
 * Error codes and reference IDs for customers (PR-P2; founder decision D1,
 * safeguard 1).
 *
 * A failure is answered with a stable code, its fixed text, and a reference ID.
 * The ID is made here, and the same call writes it to the server log with the time,
 * the route, the workspace and the safe detail (awsErrorForLog: error name, code, HTTP
 * status, AWS request ID), and for an AWS error its code and its message, redacted
 * (redactAwsMessage; founder ruling on review item 3):
 *
 *   [ErrorReference] reference=DC-… surface=… code=… time=… route=… org=… detail=… awsCode=… message="…"
 *
 * That message is for this line only: no function here returns it.
 *
 * so searching the server log for the ID finds the line. Nothing outside this
 * module makes one, which is why none can lead nowhere. An ID is letters only:
 * it can't hold an account ID, and it is never built from error text.
 *
 * What a failure stores is "<code> <reference>", never the error's own text. A
 * row stored before that is mapped when read, and never rewritten.
 */
import { createHash, randomInt } from 'crypto';
import { PUBLIC_ERROR_CODES, publicErrorMessage, type PublicErrorCode } from '../config/public-error-messages';
import { AwsCallTimeoutError } from '../utils/awsCallPolicy';
import { awsErrorForLog, awsErrorLogFields, errorStackFrames } from '../utils/aws-error-log';
import { redactAwsMessage } from '../utils/aws-message-redaction';
import { requestLogFields } from '../utils/request-log-context';
import { auditErrorCode } from './audit-privacy';

export interface PublicError {
  code: PublicErrorCode;
  reference: string;
}

/** Consonants only: no digits, and no words. */
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
const REFERENCE_LENGTH = 12;
export const ERROR_REFERENCE_PATTERN = `DC-[${LETTERS}]{${REFERENCE_LENGTH}}`;
const STORED = new RegExp(`^([a-z_]+) (${ERROR_REFERENCE_PATTERN})$`);

function newReference(): string {
  return `DC-${Array.from({ length: REFERENCE_LENGTH }, () => LETTERS[randomInt(LETTERS.length)]).join('')}`;
}

/** One stored row's reference: the same on every read, in every process. `rowKey` is a row's own ID, never its content. */
function rowReference(surface: string, rowKey: string): string {
  const digest = createHash('sha256').update(`${surface}\n${rowKey}`).digest();
  return `DC-${Array.from(digest.subarray(0, REFERENCE_LENGTH), (byte) => LETTERS[byte % LETTERS.length]).join('')}`;
}

/** What AWS answered, beside an error that must not carry it (AwsAssumeRoleFailedError; H-1). Read for its code and the log line only. */
const causes = new WeakMap<object, unknown>();
export function rememberCause<T extends object>(error: T, cause: unknown): T {
  causes.set(error, cause);
  return error;
}
const causeOf = (error: unknown): unknown => (typeof error === 'object' && error !== null ? causes.get(error) : undefined) ?? error;

/** Whether an AWS SDK call threw `error`: the SDK puts $metadata on everything it throws, a refused connection or an abort included. */
function fromAwsCall(error: unknown): error is { message?: unknown; name?: unknown; Code?: unknown } {
  return typeof error === 'object' && error !== null && ('$metadata' in error || '$fault' in error);
}

const messageOf = (error: unknown): string => {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
};

/** AWS refusing a request for its time. A bad signature is one only when AWS says the time is why. */
const EXPIRED_NAME = /^(RequestTimeTooSkewed|RequestExpired)$/;
const EXPIRED_TEXT = /^Signature (expired|not yet current)\b/i;

/** The names AWS gives a refused permission. Its other 403s (a clock that is off, an unknown key, a service not opted into) are not one. */
const DENIAL_NAME = /^(AccessDenied(Exception)?|UnauthorizedOperation|NotAuthorized|AuthorizationError(Exception)?)$/;
/** The sentence every IAM refusal has, whatever the service names it. */
const DENIAL_TEXT = /\bnot authorized to perform\b/i;

/** A role that could not be assumed (AwsAssumeRoleFailedError), by its kind: only a broken connection says to check the connection. */
function assumeRoleCode(kind: string, cause: unknown): PublicErrorCode {
  if (kind === 'trust_denied' || kind === 'not_found') return 'connection_failed';
  const code = publicErrorCode(cause);
  if (kind === 'transient') return code === 'throttled' ? 'throttled' : 'aws_unavailable';
  // The role or External ID on the connection is not one AWS accepts.
  return awsErrorLogFields(cause).name === 'ValidationError' ? 'connection_failed' : code;
}

/** The customer-facing code for `error`. Its message is only tested, never kept. */
export function publicErrorCode(error: unknown): PublicErrorCode {
  const text = messageOf(error);
  // DevControl's own tag: a role that could not be assumed, or a connection that is missing or incomplete.
  if (text.startsWith('AWS_NOT_CONNECTED:')) {
    const { kind } = error as { kind?: unknown };
    const cause = causeOf(error);
    return typeof kind === 'string' && cause !== error ? assumeRoleCode(kind, cause) : kind === 'transient' ? 'aws_unavailable' : 'connection_failed';
  }
  // DevControl's own limits: one AWS call, or a Region's calls, ran past the time allowed.
  if (error instanceof AwsCallTimeoutError || text.startsWith('REGION_DEADLINE:')) return 'aws_unavailable';
  // Refused on taking the role: the connection, not a permission of the role.
  const denied = /\bsts:AssumeRole\b/.test(text) ? 'connection_failed' : 'access_denied';
  const { name, code, httpStatus, fault } = awsErrorLogFields(error);
  const named = (pattern: RegExp) => pattern.test(name) || pattern.test(code ?? '');
  if (named(DENIAL_NAME)) return denied;
  if (named(EXPIRED_NAME) || (fromAwsCall(error) && EXPIRED_TEXT.test(text))) return 'request_expired';
  if (named(/^OptInRequired$/)) return 'service_not_turned_on';
  switch (auditErrorCode(error)) {
    case 'throttled':
      return 'throttled';
    case 'timeout':
    case 'network':
      // The same codes come from DevControl's own database and mail connections.
      return fromAwsCall(error) ? 'aws_unavailable' : 'internal';
    case 'credentials':
      return 'aws_error';
    // Any other 403.
    case 'access_denied':
    case 'aws_service':
      // A 5xx is AWS's own failure, which passes; a 4xx may not.
      if (fault === 'server' || (httpStatus ?? 0) >= 500) return 'aws_unavailable';
      return DENIAL_TEXT.test(text) ? denied : 'aws_error';
    default:
      return 'internal';
  }
}

interface ReportContext {
  /** Row and organization IDs, codes and counts only: written to the log as given. */
  [field: string]: string | number | undefined;
}

const withoutUndefined = (context: ReportContext): ReportContext => Object.fromEntries(Object.entries(context).filter(([, value]) => value !== undefined));

function writeLine(surface: string, { code, reference }: PublicError, detail: string, context: ReportContext = {}): void {
  const { route = 'none', org } = requestLogFields();
  const fields = Object.entries({ time: new Date().toISOString(), route, org, ...withoutUndefined(context) }).flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}`]));
  console.error(['[ErrorReference]', `reference=${reference}`, `surface=${surface}`, `code=${code}`, ...fields, `detail=${detail}`].join(' '));
}

/** The log line's detail: for an AWS error, also its code and its redacted message. Goes to writeLine only. */
function logDetail(error: unknown): string {
  const detail = awsErrorForLog(error);
  if (!fromAwsCall(error)) return detail;
  const { name, code } = awsErrorLogFields(error);
  return `${detail} awsCode=${code ?? name} message=${JSON.stringify(redactAwsMessage(messageOf(error)))}`;
}

/** An error reported once keeps its code and reference, however many layers answer with it. */
const reported = new WeakMap<object, PublicError>();

/** Gives `error` a code and a reference, and writes both to the server log with the safe detail. */
export function reportError(surface: string, error: unknown, options: { code?: PublicErrorCode; context?: ReportContext } = {}): PublicError {
  const key = typeof error === 'object' && error !== null ? error : null;
  const known = key ? reported.get(key) : undefined;
  if (known) return known;
  const result: PublicError = { code: options.code ?? publicErrorCode(error), reference: newReference() };
  if (key) reported.set(key, result);
  // An internal error has no AWS request ID to look up, so the place it came from is logged.
  const frame = result.code === 'internal' ? errorStackFrames(error).split('\n')[0].trim() : '';
  const detail = logDetail(causeOf(error));
  writeLine(surface, result, frame ? `${detail} ${frame}` : detail, options.context);
  return result;
}

/** What a failed operation stores in place of the error's text. */
export const storedError = ({ code, reference }: PublicError): string => `${code} ${reference}`;

/** The code and reference in a value storedError() wrote; null for anything else. */
export function parseStoredError(stored: string): PublicError | null {
  const match = STORED.exec(stored);
  const code = PUBLIC_ERROR_CODES.find((known) => known === match?.[1]);
  return match && code ? { code, reference: match[2] } : null;
}

/** The reference of a stored row, with a log line saying which row it is. For text that is not shown to anyone. */
export function reportStoredRow(surface: string, rowKey: string, code: PublicErrorCode, detail: string, context?: ReportContext): PublicError {
  const result: PublicError = { code, reference: rowReference(surface, rowKey) };
  writeLine(surface, result, detail, { row: rowKey, ...context });
  return result;
}

/**
 * A failed step of a stored row, whose text will hold only the code returned here: writes
 * the step's own line, with AWS's code and redacted message, under the row's reference
 * (the one reportStoredRow gives), so searching the log for it finds what each step met.
 */
export function reportStoredStep(surface: string, rowKey: string, step: string, error: unknown, context?: ReportContext): PublicErrorCode {
  const code = publicErrorCode(error);
  writeLine(surface, { code, reference: rowReference(surface, rowKey) }, logDetail(causeOf(error)), { row: rowKey, step: step.replace(/ /g, '_'), ...context });
  return code;
}

/** A stored error as anyone may read it: what storedError() wrote, or `unspecified` for older free text. Null when there is none. */
export function readStoredError(stored: string | null | undefined, surface: string, rowKey: string): PublicError | null {
  if (!stored) return null;
  return parseStoredError(stored) ?? reportStoredRow(surface, rowKey, 'unspecified', 'stored text withheld');
}

/** The fixed text with its reference, for a place that shows one string. */
export const publicErrorText = ({ code, reference }: PublicError): string => `${publicErrorMessage(code)} Reference: ${reference}.`;

/** The body of a failed request. */
export function errorResponse(error: PublicError): { success: false; error: string; code: PublicErrorCode; reference: string } {
  return { success: false, error: publicErrorText(error), code: error.code, reference: error.reference };
}

/** An error inside a successful answer: `error` as before (null when there is none), with its code and reference when there is one. */
export function errorFields(error: PublicError | null): { error: string | null; errorCode?: PublicErrorCode; errorReference?: string } {
  return error ? { error: publicErrorText(error), errorCode: error.code, errorReference: error.reference } : { error: null };
}
