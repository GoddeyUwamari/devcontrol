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

/** The account field of any ARN, in every partition: arn:aws:iam::123456789012:user/x. */
const ARN_ACCOUNT = /(arn:[a-z0-9-]+:[a-z0-9-]*:[a-z0-9-]*:)(\d{12})(?!\d)/gi;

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
 *   - the account field of an ARN becomes "ending 1234", whichever account;
 *   - any other mention of an ID those fields hold (a bucket name, a queue URL,
 *     the customer's own question) becomes "ending 1234".
 * Other 12-digit runs are left alone: they may be timestamps or amounts. The
 * input is never changed, so what the customer sees keeps its own values.
 */
export function hideAwsAccountIds<T>(input: T): T {
  const ids = new Set<string>();
  collectAccountIds(input, ids);
  const mentions = ids.size > 0 ? new RegExp(`(?<!\\d)(?:${[...ids].join('|')})(?!\\d)`, 'g') : null;

  const hideText = (text: string): string => {
    const arnsHidden = text.replace(ARN_ACCOUNT, (_match, prefix: string, id: string) => `${prefix}${awsAccountEnding(id)}`);
    return mentions ? arnsHidden.replace(mentions, (id) => `${awsAccountEnding(id)}`) : arnsHidden;
  };
  const hide = (value: unknown): unknown => {
    if (typeof value === 'string') return hideText(value);
    if (Array.isArray(value)) return value.map(hide);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, ACCOUNT_ID_FIELDS.has(key) && typeof item === 'string' ? awsAccountEnding(item) : hide(item)]));
  };
  return hide(input) as T;
}
