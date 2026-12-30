/**
 * The one definition of a well-formed AWS account ID: exactly 12 digits.
 * Shared by startup validation (config/validateEnv.ts) and the connect flow
 * (routes/aws.routes.ts) so the two can never disagree about AWS_ACCOUNT_ID.
 *
 * Also the one rule for which AWS account a role ARN names
 * (parseAccountIdFromArn): the scan context, the scan lease and the coverage
 * route all key on it. No imports, so a module that must not load the AWS SDK
 * or the client factory can use it.
 */
const AWS_ACCOUNT_ID = /^\d{12}$/;

/** The trimmed value when it is a 12-digit AWS account ID; otherwise null. */
export function parseAwsAccountId(value: string | undefined | null): string | null {
  const trimmed = value?.trim();
  return trimmed && AWS_ACCOUNT_ID.test(trimmed) ? trimmed : null;
}

/** Extracts the 12-digit account ID from an IAM role/user ARN, e.g. arn:aws:iam::123456789012:role/x */
export function parseAccountIdFromArn(arn: string): string | undefined {
  return arn.match(/^arn:aws:iam::(\d{12}):/)?.[1];
}

/**
 * Account ID minimisation (MA-D13): outside AWS calls, authorization, tenant
 * matching, the database relations and the audit log, an account is named by
 * its last four digits only. Null for anything that isn't a 12-digit ID: a
 * malformed or missing ID gets no digits, never a guess.
 */
export function awsAccountLast4(value: unknown): string | null {
  return typeof value === 'string' ? parseAwsAccountId(value)?.slice(-4) ?? null : null;
}

/** "ending 1234", or null when the value isn't a 12-digit account ID. */
export function awsAccountEnding(value: unknown): string | null {
  const last4 = awsAccountLast4(value);
  return last4 === null ? null : `ending ${last4}`;
}

/** The fields that hold the connected account's own ID in what the AI features read. */
const ACCOUNT_ID_FIELDS: ReadonlySet<string> = new Set(['connectedAccountId', 'accountId']);

/** An ARN up to its account field, in every partition; a colon may be URL-encoded (once or more), as in a console link. */
const ARN_COLON = '(?::|%(?:25)*3A)';
/** Partition, service and region: whatever stands there, a policy's * included. */
const ARN_FIELD = '[^\\s:%"]*';
const ARN_BEFORE_ACCOUNT = `arn${ARN_COLON}${ARN_FIELD}${ARN_COLON}${ARN_FIELD}${ARN_COLON}${ARN_FIELD}${ARN_COLON}`;
/** The account field of any ARN: arn:aws:iam::123456789012:user/x. */
const ARN_ACCOUNT = new RegExp(`(${ARN_BEFORE_ACCOUNT})(\\d{12})(?!\\d)`, 'gi');
/** The same field cut short by a length limit: arn:aws:sqs:us-east-1:12345678… */
const ARN_ACCOUNT_CUT = new RegExp(`(${ARN_BEFORE_ACCOUNT})\\d{1,11}(?=…)`, 'gi');

/** "…1234": how an account ID reads inside an ARN or a resource name (founder ruling 1, 2026-12-25). */
function maskInsideName(id: string): string {
  return `…${id.slice(-4)}`;
}

/**
 * What may stand between an ID's groups of four: nothing, or any run of white
 * space, dashes and dots (1234-5678-9012, 1234 - 5678 - 9012, 1234.5678.9012),
 * in their typographic, URL-encoded and JSON-escaped (once or more) forms too.
 */
const GROUP_SEPARATOR = '(?:[\\s\\u2010-\\u2015\\u2212.-]|%20|%2D|%2E|\\\\+[nrt])*';
/**
 * Not in the middle of a longer number. The digits that end an escape (%20,
 * \u0020) belong to the escape, not to a number.
 */
const NO_DIGIT_BEFORE = '(?:(?<!\\d)|(?<=%[0-9a-f]{2})|(?<=\\\\u[0-9a-f]{4}))';

/** Every way one of `ids` can be written in text, or null when there are none. Each must be 12 digits. */
function accountMentions(ids: Iterable<string>): RegExp | null {
  const forms = [...new Set(ids)].map((id) => [id.slice(0, 4), id.slice(4, 8), id.slice(8)].join(GROUP_SEPARATOR));
  return forms.length > 0 ? new RegExp(`${NO_DIGIT_BEFORE}(?:${forms.join('|')})(?!\\d)`, 'gi') : null;
}

/** Text right before an ID that makes it part of a name, path or ARN (an escaped \n, \r or \t is white space, not a letter). */
const NAME_BEFORE = /(?:[a-z_/@%-]|%[0-9a-f]{2})$/i;
const ESCAPED_SPACE_BEFORE = /\\[nrt]$/;
/** Text right after an ID that makes it part of a name, path or ARN. */
const NAME_AFTER = /^(?:[a-z_/@%-]|[.:][a-z0-9/*])/i;

/**
 * `text` with every mention of `ids` (12-digit AWS account IDs) shortened to
 * the last four digits, bare or in groups (GROUP_SEPARATOR): "…1234" inside an
 * ARN or a resource name, "ending 1234" on its own. Nothing else changes:
 * another 12-digit number, a longer number, an amount or a date stays.
 */
export function maskAccountIds(text: string, ids: Iterable<string>): string {
  const mentions = accountMentions(ids);
  if (!mentions) return text;
  return text.replace(mentions, (match: string, offset: number) => {
    const id = match.slice(-4);
    const before = text.slice(Math.max(0, offset - 6), offset);
    const after = text.slice(offset + match.length, offset + match.length + 2);
    const inName = (NAME_BEFORE.test(before) && !ESCAPED_SPACE_BEFORE.test(before)) || NAME_AFTER.test(after);
    return inName ? maskInsideName(id) : `ending ${id}`;
  });
}

/** Whether `text` still names one of `ids` in full, in any form maskAccountIds() shortens. */
export function mentionsAccountId(text: string, ids: Iterable<string>): boolean {
  return accountMentions(ids)?.test(text) ?? false;
}

/**
 * `text` with the account field of every ARN shortened to "…1234", whichever
 * account it is: that field is always an account ID. One cut short right before
 * the "…" of a length limit loses its digits.
 */
export function maskArnAccounts(text: string): string {
  return text
    .replace(ARN_ACCOUNT, (_match, prefix: string, id: string) => `${prefix}${maskInsideName(id)}`)
    .replace(ARN_ACCOUNT_CUT, '$1');
}

/** Whether `text` holds an ARN whose account field maskArnAccounts() would shorten. */
export function mentionsArnAccount(text: string): boolean {
  return maskArnAccounts(text) !== text;
}

/**
 * The first 5 to 11 digits of one of `ids`, bare or in groups, right before the
 * "…" that marks text cut to a length limit (evidence/render.ts cuts at 200
 * characters; the cut may also fall inside an encoded separator). Four digits
 * or fewer are not told apart from any other number. Null when there are no IDs.
 */
function cutAccountMentions(ids: Iterable<string>): RegExp | null {
  const forms = [...new Set(ids)].map((id) => {
    // From the last digit back: each one is optional, and only after the one before it.
    let rest = '';
    for (let i = 10; i >= 5; i -= 1) rest = `(?:${i === 8 ? GROUP_SEPARATOR : ''}${id[i]}${rest})?`;
    return `${id.slice(0, 4)}${GROUP_SEPARATOR}${id[4]}${rest}`;
  });
  return forms.length > 0 ? new RegExp(`${NO_DIGIT_BEFORE}(?:${forms.join('|')})(?=${GROUP_SEPARATOR}(?:%[0-9a-f]?|\\\\+)?…)`, 'gi') : null;
}

/** `text` without what a length limit left of `ids`: "logs-12345678…" becomes "logs-…". */
export function maskCutAccountIds(text: string, ids: Iterable<string>): string {
  const mentions = cutAccountMentions(ids);
  return mentions ? text.replace(mentions, '') : text;
}

/** Whether `text` still holds a cut-off ID that maskCutAccountIds() removes. */
export function mentionsCutAccountId(text: string, ids: Iterable<string>): boolean {
  return cutAccountMentions(ids)?.test(text) ?? false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function collectAccountIds(value: unknown, found: Set<string>): void {
  if (Array.isArray(value)) value.forEach((item) => collectAccountIds(item, found));
  else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const id = ACCOUNT_ID_FIELDS.has(key) && typeof item === 'string' ? parseAwsAccountId(item) : null;
      if (id) found.add(id);
      else collectAccountIds(item, found);
    }
  }
}

/**
 * A copy of what an AI request is built from, with no full AWS account ID in
 * it. Every AI call site that passes AWS data to the model calls this on its
 * inputs, before any text is cut to length:
 *   - a connectedAccountId / accountId field becomes "ending 1234" (null when
 *     malformed, which the prompts state as unknown);
 *   - the account field of an ARN becomes "…1234", whichever account;
 *   - any other mention of an ID those fields hold is shortened by
 *     maskAccountIds(): "…1234" inside a resource name, "ending 1234" in a
 *     sentence.
 * Other 12-digit runs are left alone: they may be timestamps or amounts. The
 * input is never changed, so what the customer sees keeps its own values.
 *
 * This knows only the IDs its input names. The outbound guard
 * (services/ai/account-id-guard.ts) covers the workspace's IDs from the
 * database, on every request.
 */
export function hideAwsAccountIds<T>(input: T): T {
  const ids = new Set<string>();
  collectAccountIds(input, ids);

  const hideText = (text: string): string => maskAccountIds(maskArnAccounts(text), ids);
  const hide = (value: unknown): unknown => {
    if (typeof value === 'string') return hideText(value);
    if (Array.isArray(value)) return value.map(hide);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, ACCOUNT_ID_FIELDS.has(key) && typeof item === 'string' ? awsAccountEnding(item) : hide(item)]));
  };
  return hide(input) as T;
}
