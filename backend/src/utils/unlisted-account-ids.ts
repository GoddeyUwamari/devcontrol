/**
 * The one rule for hiding AWS account IDs that DevControl may never have
 * recorded (RD-2, founder rulings Q1 to Q4 of 2026-12-30). Text a person or an
 * AWS account's owner wrote can name any account, so this looks for the shape
 * of an ID, not for a list of them. Import it; don't write a second one.
 *
 *   const mask = accountIdMasker();            // the shape alone
 *   const mask = accountIdMasker(knownIds);    // also these, in more forms
 *   const mask = knownAccountIdMasker(knownIds); // these only: for finished text, see there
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
 * A known ID is hidden in more forms: its groups may be apart by spaces, dashes or dots, plain or encoded, and the
 * UUID and resource ID exceptions don't protect it. Finding one is a set
 * lookup, and after the first pass only what just changed is looked at again
 * (maskText()), so thousands of known IDs cost no more than one, also when each
 * ends in the digits the next one starts with.
 *
 * It takes one text value at a time and returns anything that isn't a string
 * as it came. Numbers are never touched, so don't pass it serialized JSON:
 * there an amount is text and would be shortened.
 *
 * The display is "…1234" inside a name, path or ARN,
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
export const NO_DIGIT_BEFORE = '(?:(?<!\\d)|(?<=%[0-9a-f]{2})|(?<=\\\\u[0-9a-f]{4}))';
const WHOLE_UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const WHOLE_RESOURCE_ID = `(?:${AWS_RESOURCE_PREFIXES.join('|')})-[0-9a-f]{17}`;

/** The exceptions come first, so an exception's digits are never looked at again. */
const ID_SHAPED = new RegExp(
  `(?<keep>(?<![0-9a-z])(?:${WHOLE_UUID}|${WHOLE_RESOURCE_ID})(?![0-9a-z]))` +
    `|${NO_DIGIT_BEFORE}\\d{12}(?!\\d)` +
    `|${NO_DIGIT_BEFORE}(?<!\\d{4}-)\\d{4}-\\d{4}-\\d{4}(?!\\d)(?!-\\d{4})`,
  'gi'
);

/**
 * What may stand between a known ID's groups of four: nothing, or any run of
 * white space, dashes and dots (1234 - 5678 - 9012, 1234.5678.9012), in their
 * typographic, URL-encoded and JSON-escaped (once or more) forms too.
 */
export const GROUP_SEPARATOR = '(?:[\\s\\u2010-\\u2015\\u2212.-]|%20|%2D|%2E|\\\\+[nrt])*';
/** Any 12 digits in groups of four. Which of them are known is a set lookup, never part of the pattern. */
const GROUPED_PATTERN = `${NO_DIGIT_BEFORE}(\\d{4})${GROUP_SEPARATOR}(\\d{4})${GROUP_SEPARATOR}(\\d{4})(?!\\d)`;
const GROUPED = new RegExp(GROUPED_PATTERN, 'gi');
/** The same, only where its lastIndex points. */
const GROUPED_HERE = new RegExp(GROUPED_PATTERN, 'iy');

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

/** A stretch of the text: from `start` up to, not including, `end`. */
interface Span { start: number; end: number }

const DIGIT_GROUP = 4;
/** Longer than any exception (a UUID, 36), and than any match plus what its pattern looks at beside it. */
const SHAPE_REACH = 48;
/** More than the patterns look back: an escape, \u0020. */
const LOOK_BACK = 8;
const TOKEN_CHAR = /[0-9a-z-]/i;

/**
 * Known IDs in `text`. `changed` is null to look everywhere, or the stretches
 * shortened since the last look: a new match can only start at the four digits
 * that end one of them. What stands before those is no digit and no separator,
 * so nothing reaches across it from the left; every other start was tried.
 */
function findKnown(text: string, known: ReadonlySet<string>, changed: readonly Span[] | null): Span[] {
  const found: Span[] = [];
  if (known.size === 0) return found;
  const test = (match: RegExpExecArray | null): boolean => {
    if (!match || !known.has(match[1] + match[2] + match[3])) return false;
    found.push({ start: match.index, end: match.index + match[0].length });
    return true;
  };
  if (changed === null) {
    GROUPED.lastIndex = 0;
    for (let match = GROUPED.exec(text); match; match = GROUPED.exec(text)) {
      // In 1111 2222 3333 4444 the ID may start at the second group.
      if (!test(match)) GROUPED.lastIndex = match.index + 1;
    }
    return found;
  }
  for (const { end } of changed) {
    const start = end - DIGIT_GROUP;
    if (found.length > 0 && start < found[found.length - 1].end) continue;
    GROUPED_HERE.lastIndex = start;
    test(GROUPED_HERE.exec(text));
  }
  return found;
}

/**
 * ID-shaped digits in `text`, the exceptions left out. `changed` as above. A
 * match and an exception hold only TOKEN_CHARs, so looking from the start of the
 * token a change touches sees the same exceptions as looking from the start of
 * the text; past the change, only an exception it broke can hold a new match.
 */
function findIdShaped(text: string, changed: readonly Span[] | null): Span[] {
  const found: Span[] = [];
  const windows: Span[] = [];
  if (changed === null) windows.push({ start: 0, end: text.length });
  else {
    for (const change of changed) {
      const last = windows[windows.length - 1];
      const end = change.end + SHAPE_REACH;
      let start = change.start;
      while (start > (last?.end ?? 0) && TOKEN_CHAR.test(text[start - 1])) start -= 1;
      if (last && start <= last.end) last.end = end;
      else windows.push({ start, end });
    }
  }
  for (const { start, end } of windows) {
    const from = Math.max(0, start - LOOK_BACK);
    const part = text.slice(from, end + SHAPE_REACH);
    ID_SHAPED.lastIndex = start - from;
    for (let match = ID_SHAPED.exec(part); match && from + match.index < end; match = ID_SHAPED.exec(part)) {
      if (match.groups?.keep === undefined) found.push({ start: from + match.index, end: from + match.index + match[0].length });
    }
  }
  return found;
}

/**
 * `text` with each of `found` shortened. `fresh` is where those now stand;
 * `changed` is that and where `pending` (stretches a search has yet to look at)
 * now stands, one that a new match overlaps being part of it.
 */
function shorten(text: string, found: readonly Span[], pending: readonly Span[]): { text: string; fresh: Span[]; changed: Span[] } {
  const parts: string[] = [];
  const fresh: Span[] = [];
  const changed: Span[] = [];
  let copied = 0;
  let length = 0;
  let next = 0;
  /** Moves the pending stretches that end by `limit`: all of them lie in the text copied since the last match. */
  const movePending = (limit: number) => {
    for (; next < pending.length && pending[next].end <= limit; next += 1) {
      const shift = length - copied;
      changed.push({ start: pending[next].start + shift, end: pending[next].end + shift });
    }
  };
  for (const { start, end } of found) {
    movePending(start);
    const from = next < pending.length ? Math.min(pending[next].start, start) : start;
    const shift = length - copied;
    while (next < pending.length && pending[next].start < end) next += 1;
    const short = shortened(text, start, end);
    parts.push(text.slice(copied, start), short);
    length += start - copied + short.length;
    copied = end;
    fresh.push({ start: start + shift, end: length });
    changed.push({ start: from + shift, end: length });
  }
  movePending(Infinity);
  parts.push(text.slice(copied));
  return { text: parts.join(''), fresh, changed };
}

/**
 * Shortens until nothing is left to: in 111122223333-4444-5555 the four digits
 * left form a new dashed ID. Each round looks for known IDs, then for the shape.
 * Only the first looks at the whole text. After that a match can only appear
 * where the text just changed, so a long chain of IDs, each ending in the digits
 * the next one starts with, costs one short look per ID and not one whole pass.
 * Every round that changes the text removes digits, so it ends.
 */
function maskText(text: string, known: ReadonlySet<string>, shape: boolean): string {
  let current = text;
  // What each search has yet to look at again; null is everything. Never more: a
  // stretch both have seen would grow with every ID of a chain.
  let forKnown: Span[] | null = null;
  let forShape: Span[] | null = null;
  for (;;) {
    const knownFound = findKnown(current, known, forKnown);
    const afterKnown = shorten(current, knownFound, forShape ?? []);
    const shapeFound = !shape ? [] : findIdShaped(afterKnown.text, forShape === null ? null : afterKnown.changed);
    if (knownFound.length === 0 && shapeFound.length === 0) return current;
    const afterShape = shorten(afterKnown.text, shapeFound, afterKnown.fresh);
    current = afterShape.text;
    forKnown = afterShape.changed;
    forShape = afterShape.fresh;
  }
}

function checked(knownIds: Iterable<string>): Set<string> {
  const known = new Set<string>();
  for (const id of knownIds) {
    if (typeof id !== 'string' || !/^\d{12}$/.test(id)) throw new Error('A known AWS account ID is not 12 digits');
    known.add(id);
  }
  return known;
}

/**
 * The masker for a set of known account IDs, or for none. Build it once and
 * use it for every text of a request: the IDs are checked here, not per text.
 * Throws when a known ID isn't 12 digits, without naming it: skipping it would
 * silently hide less than the caller asked for.
 */
export function accountIdMasker(knownIds: Iterable<string> = []): AccountIdMasker {
  const known = checked(knownIds);
  return <T>(value: T): T => (typeof value === 'string' ? (maskText(value, known, true) as T) : value);
}

/**
 * The same for the known IDs alone: any other 12 digits stay. For a finished
 * prompt or serialized JSON, where an amount is already text and only a number
 * that is certainly an account ID may be shortened. accountIdMasker() must have
 * seen the text values it was built from.
 */
export function knownAccountIdMasker(knownIds: Iterable<string>): AccountIdMasker {
  const known = checked(knownIds);
  return <T>(value: T): T => (typeof value === 'string' ? (maskText(value, known, false) as T) : value);
}
