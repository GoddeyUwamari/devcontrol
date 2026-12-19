/**
 * The form an email address takes in a log line: the first character of the
 * local part, then "***", then "@" and the domain. A local part of one
 * character shows none of it (just "***", "@" and the domain), and a plus
 * alias is hidden with the rest of the local part.
 *
 * Anything that is not one plain address (not a string, no "@", more than one
 * "@", whitespace, an empty side, a domain without a dot or with characters a
 * host name cannot have) gives "[redacted]". Nothing of the input is echoed
 * then, since a malformed value can be the whole address or something else
 * entirely.
 */
export const REDACTED_EMAIL = '[redacted]';

const DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

export function maskEmail(value: unknown): string {
  if (typeof value !== 'string') return REDACTED_EMAIL;
  const at = value.indexOf('@');
  if (at <= 0 || at !== value.lastIndexOf('@') || /\s/.test(value)) return REDACTED_EMAIL;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1).toLowerCase();
  if (local.length > 64 || !DOMAIN.test(domain)) return REDACTED_EMAIL;
  return `${local.length > 1 ? local[0] : ''}***@${domain}`;
}
