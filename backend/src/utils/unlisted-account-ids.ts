/**
 * The one rule for hiding AWS account IDs that DevControl may never have
 * recorded (RD-2, founder rulings Q1 to Q4 of 2026-12-30). Text a person or an
 * AWS account's owner wrote can name any account, so this looks for the shape
 * of an ID, not for a list of them. Import it; don't write a second one.
 *
 *   const mask = accountIdMasker();            // the shape alone
 *   const mask = accountIdMasker(knownIds);    // also these, in more forms
 *   mask('logs-111122223333')                  // 'logs-…3333'
 *
 * Hidden, down to the last four digits:
 *   - 12 digits in a row, also when letters touch them (Q1), also when they
 *     read as a date and time (Q4). This includes the account field of every
 *     ARN, which no exception can reach;
 *   - 1234-5678-9012, dashes only (Q3).
 * Left alone:
 *   - a run of 13 digits or more (Q2);
 *   - a whole UUID, and a whole AWS resource ID (AWS_RESOURCE_PREFIXES);
 *   - 1234-5678-9012-3456: four digits, dashed on, make it a longer number;
 *   - 1234 5678 9012 and 1234.5678.9012, unless the ID is a known one.
 *
 * A known ID is hidden in every form maskAccountIds() (awsAccountId.ts) finds:
 * its groups may be apart by spaces, dashes or dots, plain or encoded, and the
 * UUID and resource ID exceptions don't protect it. Finding one is a set
 * lookup, so thousands of known IDs cost no more than one.
 *
 * It takes one text value at a time and returns anything that isn't a string
 * as it came. Numbers are never touched, so don't pass it serialized JSON:
 * there an amount is text and would be shortened.
 *
 * The display is maskAccountIds()'s: "…1234" inside a name, path or ARN,
 * "ending 1234" on its own. Masking masked text changes nothing. No imports,
 * no logging, and no error carries the text or an ID.
 */

/** Resource IDs AWS writes as prefix-17 hex digits, where 12 in a row can all be decimal. */
export const AWS_RESOURCE_PREFIXES = [
  'i', 'vol', 'snap', 'ami', 'sg', 'sgr', 'subnet', 'vpc', 'vpce', 'eni', 'rtb', 'igw', 'nat', 'eipalloc', 'acl', 'lt',
  'tgw', 'pcx', 'fs', 'r',
] as const;

/** Masks one text value; returns a value of any other type unchanged. */
export type AccountIdMasker = <T>(value: T) => T;

/** Not in the middle of a longer number. The digits that end an escape (%20, \u0020) belong to the escape. */
const NO_DIGIT_BEFORE = '(?:(?<!\\d)|(?<=%[0-9a-f]{2})|(?<=\\\\u[0-9a-f]{4}))';
const WHOLE_UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const WHOLE_RESOURCE_ID = `(?:${AWS_RESOURCE_PREFIXES.join('|')})-[0-9a-f]{17}`;

/** The exceptions come first, so an exception's digits are never looked at again. */
const ID_SHAPED = new RegExp(
  `(?<keep>(?<![0-9a-z])(?:${WHOLE_UUID}|${WHOLE_RESOURCE_ID})(?![0-9a-z]))` +
    `|${NO_DIGIT_BEFORE}\\d{12}(?!\\d)` +
    `|${NO_DIGIT_BEFORE}(?<!\\d{4}-)\\d{4}-\\d{4}-\\d{4}(?!\\d)(?!-\\d{4})`,
  'gi'
);

/** What may stand between a known ID's groups of four: the forms maskAccountIds() accepts. */
const GROUP_SEPARATOR = '(?:[\\s\\u2010-\\u2015\\u2212.-]|%20|%2D|%2E|\\\\+[nrt])*';
/** Any 12 digits in groups of four. Which of them are known is a set lookup, never part of the pattern. */
const GROUPED = new RegExp(
  `${NO_DIGIT_BEFORE}(\\d{4})${GROUP_SEPARATOR}(\\d{4})${GROUP_SEPARATOR}(\\d{4})(?!\\d)`,
  'gi'
);

/** Text right before an ID that makes it part of a name, path or ARN (an escaped \n, \r or \t is white space, not a letter). */
const NAME_BEFORE = /(?:[a-z_/@%-]|%[0-9a-f]{2})$/i;
const ESCAPED_SPACE_BEFORE = /\\[nrt]$/;
const ARN_BEFORE = /arn:[a-z0-9-]{1,32}:[a-z0-9-]{0,64}:[a-z0-9-]{0,32}:$/i;
/** Text right after an ID that makes it part of a name, path or ARN. */
const NAME_AFTER = /^(?:[a-z_/@%-]|[.:][a-z0-9/*])/i;

function shortened(text: string, start: number, end: number): string {
  const last4 = text.slice(end - 4, end);
  const before = text.slice(Math.max(0, start - 6), start);
  const inName =
    (NAME_BEFORE.test(before) && !ESCAPED_SPACE_BEFORE.test(before)) ||
    NAME_AFTER.test(text.slice(end, end + 2)) ||
    ARN_BEFORE.test(text.slice(Math.max(0, start - 136), start));
  return inName ? `…${last4}` : `ending ${last4}`;
}

function maskKnown(text: string, known: ReadonlySet<string>): string {
  if (known.size === 0) return text;
  let masked = '';
  let copied = 0;
  GROUPED.lastIndex = 0;
  for (let match = GROUPED.exec(text); match; match = GROUPED.exec(text)) {
    const end = match.index + match[0].length;
    if (known.has(match[1] + match[2] + match[3])) {
      masked += text.slice(copied, match.index) + shortened(text, match.index, end);
      copied = end;
    } else {
      // In 1111 2222 3333 4444 the ID may start at the second group.
      GROUPED.lastIndex = match.index + 1;
    }
  }
  return masked + text.slice(copied);
}

function maskIdShaped(text: string): string {
  return text.replace(ID_SHAPED, (match: string, ...rest: unknown[]) => {
    const { keep } = rest[rest.length - 1] as { keep?: string };
    if (keep !== undefined) return match;
    const start = rest[rest.length - 3] as number;
    return shortened(text, start, start + match.length);
  });
}

/**
 * The masker for a set of known account IDs, or for none. Build it once and
 * use it for every text of a request: the IDs are checked here, not per text.
 * Throws when a known ID isn't 12 digits, without naming it: skipping it would
 * silently hide less than the caller asked for.
 */
export function accountIdMasker(knownIds: Iterable<string> = []): AccountIdMasker {
  const known = new Set<string>();
  for (const id of knownIds) {
    if (typeof id !== 'string' || !/^\d{12}$/.test(id)) throw new Error('A known AWS account ID is not 12 digits');
    known.add(id);
  }
  const maskText = (text: string): string => {
    // Again until nothing changes: in 111122223333-4444-5555 the four digits left form a new dashed ID.
    // Every round that changes the text removes digits, so it ends.
    for (let current = text; ; ) {
      const next = maskIdShaped(maskKnown(current, known));
      if (next === current) return current;
      current = next;
    }
  };
  return <T>(value: T): T => (typeof value === 'string' ? (maskText(value) as T) : value);
}
