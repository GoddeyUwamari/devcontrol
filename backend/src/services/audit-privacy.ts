/**
 * What an audit trail may store about an error, and what each role may read
 * back (PR-P; founder decisions B, N-1, FD-5, FD-11).
 *
 * Owners read audit rows as stored. Everyone else reads them with:
 *   - an AWS account ID shortened to its last four digits ("…3333");
 *   - the account inside the CONNECTION's role ARN shortened the same way;
 *   - raw error text replaced by a code.
 * Resource ARNs stay whole for every member (FD-5), and so does any other
 * 12-digit value. Stored rows are never changed: this only shapes answers.
 */
import { awsErrorLogFields } from '../utils/aws-error-log';
import { awsAccountLast4, parseAwsAccountId } from '../utils/awsAccountId';

// ---------------------------------------------------------------------------
// Writing: a code from a closed list, never the error's own text.
// ---------------------------------------------------------------------------

const AUDIT_ERROR_CODES = ['access_denied', 'credentials', 'throttled', 'timeout', 'network', 'aws_service', 'internal', 'unspecified'] as const;
/** 'unspecified' is only ever read: a row stored before codes existed. */
export type AuditErrorCode = (typeof AUDIT_ERROR_CODES)[number];

const CODE_BY_NAME: ReadonlyArray<readonly [AuditErrorCode, RegExp]> = [
  ['credentials', /^(AWS_NOT_CONNECTED|ExpiredToken(Exception)?|InvalidClientTokenId|UnrecognizedClientException|AuthFailure|SignatureDoesNotMatch|CredentialsProviderError)$/],
  ['access_denied', /^(AccessDenied(Exception)?|UnauthorizedOperation|AuthorizationError(Exception)?)$/],
  ['throttled', /^(Throttl(ing|ed)(Exception)?|TooManyRequests(Exception)?|RequestLimitExceeded|SlowDown)$/],
  ['timeout', /^(TimeoutError|RequestTimeout(Exception)?|ETIMEDOUT|ScanDeadlineError)$/],
  ['network', /^(NetworkingError|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE)$/],
];

/** The code an audit event stores for `error`. */
export function auditErrorCode(error: unknown): AuditErrorCode {
  const { name, tag, code, httpStatus, fault } = awsErrorLogFields(error);
  const names = [tag, code, name].filter((value): value is string => value !== undefined);
  for (const [result, pattern] of CODE_BY_NAME) {
    if (names.some((value) => pattern.test(value))) return result;
  }
  if (httpStatus === 403) return 'access_denied';
  if (httpStatus === 429) return 'throttled';
  return httpStatus !== undefined || fault !== undefined ? 'aws_service' : 'internal';
}

/**
 * The remediation trail's note for a failed execution. Rows written before
 * PR-P read "Execution failed: <the error's own message>"; the bracket keeps
 * the two shapes apart.
 */
export function executionFailedNote(code: AuditErrorCode): string {
  return `Execution failed [${code}]`;
}
const RAW_EXECUTION_FAILED_NOTE = /^Execution failed:/;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The workspace's own AWS connection values: the only ones shortened by value. */
export interface KnownAwsConnections {
  accountIds: ReadonlySet<string>;
  roleArns: ReadonlySet<string>;
}

/** Only the membership role `authenticate` read from the database; anything but 'owner' is not one. */
export function readsAuditInFull(role: unknown): boolean {
  return role === 'owner';
}

/** Metadata keys that hold an AWS account ID by definition, whichever account it is. */
const ACCOUNT_ID_KEY = /^(aws_?account_?id|connected_?account_?id)$/i;
const ROLE_ARN_KEY = /^(aws_?)?role_?arn$/i;
const ROLE_ARN = /^(arn:[a-z0-9-]+:iam::)(\d{12})(:role\/.+)$/;
/** What can continue a role name or path: the match is then another, longer ARN. */
const ARN_CONTINUES = '(?![A-Za-z0-9_+=,@/-]|\\.[A-Za-z0-9_])';

/** "…3333" for a 12-digit account ID. */
export const shortAccountId = (id: string): string => `…${awsAccountLast4(id)}`;
/** A role ARN with only its account segment shortened; any other text as it was. */
export const shortRoleArn = (arn: string): string => arn.replace(ROLE_ARN, (_all, before: string, id: string, after: string) => `${before}${shortAccountId(id)}${after}`);
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

/** A function that copies a value with the connection's account ID and role ARN shortened. */
function shortener(known: KnownAwsConnections, aboutConnection: boolean): (value: unknown) => unknown {
  const roleArns = [...known.roleArns].filter((arn) => ROLE_ARN.test(arn));
  const mentions = roleArns.length > 0 ? new RegExp(`(?:${roleArns.map(escapeRegExp).join('|')})${ARN_CONTINUES}`, 'g') : null;

  const shorten = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string' || typeof value === 'number') {
      const id = parseAwsAccountId(String(value));
      if (id !== null && (known.accountIds.has(id) || (key !== undefined && ACCOUNT_ID_KEY.test(key)))) return shortAccountId(id);
      if (typeof value === 'number') return value;
      // A connection event's own role ARN, even when that connection's row is gone.
      if (aboutConnection && key !== undefined && ROLE_ARN_KEY.test(key)) return shortRoleArn(value);
      return mentions ? value.replace(mentions, shortRoleArn) : value;
    }
    if (Array.isArray(value)) return value.map((item) => shorten(item, key));
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shorten(item, name)]));
  };
  return shorten;
}

/**
 * Raw error text sits in exactly two known places (every writer in the
 * repository's history was checked): `metadata.error` of security.scan.failed,
 * whose only metadata it is, and the `errorMessage` key the audit list serves
 * as error_message. Nothing is guessed from what a text looks like.
 */
function withoutErrorText(action: string, metadata: unknown): unknown {
  if (action === 'security.scan.failed') {
    const stored = isPlainObject(metadata) ? metadata.error_code : undefined;
    return { error_code: AUDIT_ERROR_CODES.find((code) => code === stored) ?? 'unspecified' };
  }
  if (!isPlainObject(metadata) || !('errorMessage' in metadata)) return metadata;
  const { errorMessage: _errorMessage, ...rest } = metadata;
  return rest;
}

export interface AuditRowForReading {
  action: string;
  metadata: unknown;
  error_message?: string | null;
}

/** `rows` as a member who is not an owner reads them. The input is not changed. */
export function auditRowsForNonOwner<T extends AuditRowForReading>(rows: readonly T[], known: KnownAwsConnections): T[] {
  return rows.map((row) => {
    const shorten = shortener(known, row.action.startsWith('aws_account.'));
    const visible = { ...row, metadata: withoutErrorText(row.action, row.metadata), error_message: null };
    return shorten(visible) as T;
  });
}

/** A remediation workflow's audit trail as `role` reads it. The input is not changed. */
export function remediationTrailFor<T extends { note?: string | null }>(role: unknown, entries: readonly T[]): T[] {
  return entries.map((entry) =>
    !readsAuditInFull(role) && RAW_EXECUTION_FAILED_NOTE.test(entry.note ?? '') ? { ...entry, note: executionFailedNote('unspecified') } : entry
  );
}
