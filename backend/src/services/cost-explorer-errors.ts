/**
 * What a failed Cost Explorer request means (Cost Explorer not-ready fix,
 * review-logs/connect/ce-not-ready-stage-a.md §3.1; founder rulings F1-F7, Dec 2).
 * A pure function: it reads the error in memory and returns a kind, nothing else.
 *
 *   not_enabled     AccessDeniedException (or another name of the narrow denied set)
 *                   whose message contains, case-insensitive, the exact phrase
 *                   NOT_ENABLED_PHRASE. Community reports (not AWS documentation)
 *                   give it for an account where Cost Explorer was never opened,
 *                   and possibly while its data is being prepared.
 *   data_not_ready  DataUnavailableException or BillingViewHealthStatusException,
 *                   only for the reads where it means "not ready yet" (F3): the
 *                   connect check and the month to date. A longer-range read keeps
 *                   today's handling: `other`.
 *   denied          a name of the narrow denied set without that phrase: exactly
 *                   today's rule (connect-permission-check.ts permissionStatusOf).
 *   transient       throttling, a 5xx, a timeout, an abort, a network error.
 *   other           anything else (today's not_verified).
 *
 * Fail-safe (F1): the phrase is undocumented. If AWS rewords it, or sends a
 * denial with any other text (an IAM policy, a service control policy or a
 * permissions boundary), the error is `denied`, as it is today. A name of the
 * denied set is never `transient`, whatever its HTTP status or code: today such
 * an error is always denied, so the denied rules come first (a deliberate change
 * of order from §3.1, which listed the transient rule first; F1 wins).
 *
 * The message is read here only. It is never returned, stored or logged: callers
 * log the error name and the kind.
 */

export type CostExplorerErrorKind = 'not_enabled' | 'data_not_ready' | 'denied' | 'transient' | 'other';

/**
 * Which read failed (F3). `data_not_ready` applies to the connect check's
 * one-day request and the month to date only; on any longer-range read
 * (`cost_range`) a DataUnavailableException can have other causes, such as a
 * period past what Cost Explorer keeps, and stays `other`.
 */
export type CostExplorerRead = 'connect_check' | 'month_to_date' | 'cost_range';

/** The one phrase that makes a denial "not enabled" (F1). Lower case; matched case-insensitively. */
export const NOT_ENABLED_PHRASE = 'user not enabled for cost explorer access';

/** The narrow denied set, the same names as connect-permission-check.ts PERMISSION_DENIED_NAMES. */
const DENIED_NAMES: ReadonlySet<string> = new Set(['AccessDenied', 'AccessDeniedException', 'UnauthorizedOperation']);

const DATA_NOT_READY_NAMES: ReadonlySet<string> = new Set(['DataUnavailableException', 'BillingViewHealthStatusException']);

const TRANSIENT_NAMES: ReadonlySet<string> = new Set([
  'ThrottlingException',
  'LimitExceededException',
  'TooManyRequestsException',
  'ServiceUnavailable',
  'ServiceUnavailableException',
  'InternalFailure',
  'InternalServerError',
  'RequestTimeout',
  'RequestTimeoutException',
  'TimeoutError',
  'AbortError',
]);

const NETWORK_CODES: ReadonlySet<string> = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND']);

export function classifyCostExplorerError(error: unknown, read: CostExplorerRead): CostExplorerErrorKind {
  if (error === null || typeof error !== 'object') return 'other';
  const e = error as { name?: unknown; Code?: unknown; code?: unknown; message?: unknown; $metadata?: { httpStatusCode?: unknown } };
  const names = [e.name, e.Code, e.code].filter((n): n is string => typeof n === 'string');
  const named = (set: ReadonlySet<string>) => names.some((n) => set.has(n));

  if (named(DENIED_NAMES)) {
    const message = typeof e.message === 'string' ? e.message.toLowerCase() : '';
    return message.includes(NOT_ENABLED_PHRASE) ? 'not_enabled' : 'denied';
  }
  if (named(DATA_NOT_READY_NAMES)) return read === 'cost_range' ? 'other' : 'data_not_ready';
  const status = e.$metadata?.httpStatusCode;
  if (named(TRANSIENT_NAMES) || named(NETWORK_CODES) || (typeof status === 'number' && status >= 500)) return 'transient';
  return 'other';
}

/**
 * The cost context's reason for a not_enabled or data_not_ready month to date (F6: the AI
 * context reason text): what the AI and the evidence sections say instead of "the Cost
 * Explorer request failed".
 */
export const COST_EXPLORER_NOT_READY_REASON = "AWS Cost Explorer isn't enabled or its data isn't ready yet";

/** Whether a kind means "Cost Explorer isn't available for this account yet" (F2: one state on every page). */
export function isCostExplorerNotReady(kind: CostExplorerErrorKind): kind is 'not_enabled' | 'data_not_ready' {
  return kind === 'not_enabled' || kind === 'data_not_ready';
}
