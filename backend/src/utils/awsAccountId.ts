/**
 * The one definition of a well-formed AWS account ID: exactly 12 digits.
 * Shared by startup validation (config/validateEnv.ts) and the connect flow
 * (routes/aws.routes.ts) so the two can never disagree about AWS_ACCOUNT_ID.
 *
 * Also the one rule for which AWS account a role ARN names
 * (parseAccountIdFromArn): the scan context, the scan lease and the coverage
 * route all key on it. Its one import is the shared account-ID rule, which has
 * none, so a module that must not load the AWS SDK or the client factory can use it.
 */
import { GROUP_SEPARATOR, NO_DIGIT_BEFORE, accountIdMasker } from './unlisted-account-ids';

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
 * `text` with the account field of every ARN shortened to "…1234", whichever
 * account it is: that field is always an account ID. One cut short right before
 * the "…" of a length limit loses its digits.
 */
export function maskArnAccounts(text: string): string {
  return text
    .replace(ARN_ACCOUNT, (_match, prefix: string, id: string) => `${prefix}${maskInsideName(id)}`)
    .replace(ARN_ACCOUNT_CUT, '$1');
}

/**
 * The first 5 to 11 digits of an ID, bare or in groups, right before the "…"
 * that marks text cut to a length limit (evidence/render.ts cuts at 200
 * characters; the cut may also fall inside an encoded separator). Whose digits
 * they are is a set lookup, never part of the pattern.
 */
const CUT_ID = new RegExp(
  `${NO_DIGIT_BEFORE}(\\d{4})${GROUP_SEPARATOR}(?:(\\d{4})${GROUP_SEPARATOR}(\\d{1,3})|(\\d{1,4}))(?=${GROUP_SEPARATOR}(?:%[0-9a-f]?|\\\\+)?…)`,
  'gi'
);

/**
 * Removes from a text what a length limit left of `ids`: "logs-12345678…"
 * becomes "logs-…". Four digits or fewer are not told apart from any other
 * number. Build it once for all the texts of a request.
 */
export function cutAccountIdRemover(ids: Iterable<string>): (text: string) => string {
  const starts = new Set<string>();
  for (const id of ids) for (let digits = 5; digits <= 11; digits += 1) starts.add(id.slice(0, digits));
  return (text) => {
    if (starts.size === 0 || !text.includes('…')) return text;
    let kept = '';
    let copied = 0;
    CUT_ID.lastIndex = 0;
    for (let match = CUT_ID.exec(text); match; match = CUT_ID.exec(text)) {
      if (starts.has(match[1] + (match[2] ?? '') + (match[3] ?? match[4]))) {
        kept += text.slice(copied, match.index);
        copied = match.index + match[0].length;
      } else {
        // In 9999 1111 2222… the ID may start at the second group.
        CUT_ID.lastIndex = match.index + 1;
      }
    }
    return kept + text.slice(copied);
  };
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
 * it. Every AI call site calls this on its inputs, before any text is cut to
 * length and before a number becomes text (Q5, 2026-12-30):
 *   - a connectedAccountId / accountId field becomes "ending 1234" (null when
 *     malformed, which the prompts state as unknown);
 *   - the account field of an ARN becomes "…1234", whichever account;
 *   - every other text value goes through the shared rule, accountIdMasker()
 *     (RD-2): any 12-digit number in it is shortened, whether or not DevControl
 *     knows the account, and the IDs those fields hold in more forms.
 * Numbers, dates and object keys are never touched, so outside text must not be
 * used as a key. The input is never changed: what the customer sees keeps its
 * own values (RD-2 replaces MA-D13's narrower rule for the AI's copy only).
 *
 * Of known IDs, this has only those its input names. The outbound guard
 * (services/ai/account-id-guard.ts) covers the workspace's IDs from the
 * database, on every request.
 */
export function hideAwsAccountIds<T>(input: T): T {
  const ids = new Set<string>();
  collectAccountIds(input, ids);

  const mask = accountIdMasker(ids);
  const hideText = (text: string): string => mask(maskArnAccounts(text));
  const hide = (value: unknown): unknown => {
    if (typeof value === 'string') return hideText(value);
    if (Array.isArray(value)) return value.map(hide);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, ACCOUNT_ID_FIELDS.has(key) && typeof item === 'string' ? awsAccountEnding(item) : hide(item)]));
  };
  return hide(input) as T;
}
