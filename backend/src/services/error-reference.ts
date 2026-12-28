/**
 * Error codes and reference IDs for customers (PR-P2; founder decision D1,
 * safeguard 1).
 *
 * A failure is answered with a stable code, its fixed text, and a reference ID.
 * The ID is made here, and the same call writes it to the server log beside the
 * safe detail (awsErrorForLog: error name, code, HTTP status, AWS request ID):
 *
 *   [ErrorReference] reference=DC-… surface=… code=… detail=…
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

/** The customer-facing code for `error`. Its message is only tested, never kept. */
export function publicErrorCode(error: unknown): PublicErrorCode {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  const text = typeof message === 'string' ? message : '';
  // DevControl's own tag: the connection itself is missing or incomplete.
  if (text.startsWith('AWS_NOT_CONNECTED:')) return 'connection_failed';
  // DevControl's own limits: one AWS call, or a Region's calls, ran past the time allowed.
  if (error instanceof AwsCallTimeoutError || text.startsWith('REGION_DEADLINE:')) return 'aws_unavailable';
  const { httpStatus, fault } = awsErrorLogFields(error);
  switch (auditErrorCode(error)) {
    case 'access_denied':
      // Refused on taking the role: the connection, not a permission of the role.
      return /\bsts:AssumeRole\b/.test(text) ? 'connection_failed' : 'access_denied';
    case 'throttled':
      return 'throttled';
    case 'timeout':
    case 'network':
      return 'aws_unavailable';
    case 'credentials':
      return 'aws_error';
    case 'aws_service':
      // A 5xx is AWS's own failure, which passes; a 4xx may not.
      return fault === 'server' || (httpStatus ?? 0) >= 500 ? 'aws_unavailable' : 'aws_error';
    default:
      return 'internal';
  }
}

interface ReportContext {
  /** Row and organization IDs, codes and counts only: written to the log as given. */
  [field: string]: string | number | undefined;
}

function writeLine(surface: string, { code, reference }: PublicError, detail: string, context: ReportContext = {}): void {
  const fields = Object.entries(context).flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}`]));
  console.error(['[ErrorReference]', `reference=${reference}`, `surface=${surface}`, `code=${code}`, ...fields, `detail=${detail}`].join(' '));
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
  writeLine(surface, result, frame ? `${awsErrorForLog(error)} ${frame}` : awsErrorForLog(error), options.context);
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
