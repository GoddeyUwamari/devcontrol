import { PUBLIC_ERROR_CODES, publicErrorMessage, type PublicErrorCode } from '../config/public-error-messages';
import { ERROR_REFERENCE_PATTERN } from './error-reference';
import { PLATFORM_AWS_UNAVAILABLE_MESSAGE } from './platform-sts';
import { DISCOVERY_INTERRUPTED_MESSAGE, DISCOVERY_LEASE_LOST_MESSAGE } from './scan-session';

/**
 * The text a discovery job's error_message may show its organization.
 *
 * resource_discovery_jobs.error_message keeps the full text discovery wrote,
 * including raw provider errors from individual steps ("EC2: <AWS error>"), for
 * diagnostics. GET /api/aws-resources/discovery/jobs returns it only through
 * publicDiscoveryErrorMessage(): a segment that is exactly one of the approved
 * fixed messages passes through, and anything else becomes one fixed line.
 * No prefix or substring match: an approved prefix followed by raw text is
 * still raw text. The one form with a part that varies is a code's fixed text and its
 * reference (codedFailureText).
 */

/**
 * Texts earlier releases stored for a scan that failed before finishing. They told the
 * customer to check the AWS connection whatever had failed, and the real cause was not
 * recorded, so each reads as the approved "This failed earlier..." text (PR-P2b D5).
 * Rows keep their text: no data migration rewrites them. Exact match only.
 */
export const OLD_DISCOVERY_FAILED_MESSAGES: readonly string[] = [
  'Discovery could not complete. Check the AWS connection under Integrations, then try again.',
  'Discovery could not complete. Check the AWS connection in Settings, then try again.',
  'Discovery could not complete. Check the AWS connection on the Connect AWS page, then try again.',
];

/** The log surface of a job's own reference: its answer's line, and one line for each step that failed. */
export const DISCOVERY_JOB_SURFACE = 'discovery.job';

/** Stored without a reference by the release before PR-P2b; still shown as they are. */
export const TEMPORARY_AWS_CODES = ['throttled', 'aws_unavailable'] as const satisfies readonly PublicErrorCode[];

/**
 * The text of a scan that failed as a whole, at the start of `text`, or null: one code's
 * fixed text and its reference (publicErrorText), exactly what the live answer said. A
 * failed scan stores that text, so the live answer, the jobs list and a joined scan show
 * one text and one reference (PR-P2b).
 */
export function codedFailureText(text: string): { text: string; code: PublicErrorCode; reference: string } | null {
  for (const code of PUBLIC_ERROR_CODES) {
    const fixed = `${publicErrorMessage(code)} Reference: `;
    if (!text.startsWith(fixed)) continue;
    const reference = new RegExp(`^(${ERROR_REFERENCE_PATTERN})\\.(?:${SEPARATOR}|$)`).exec(text.slice(fixed.length))?.[1];
    if (reference) return { text: `${fixed}${reference}.`, code, reference };
  }
  return null;
}

/** The job's error text when no cost detector completed (approved, PR 1 #5). */
export const COST_NO_CHECK_COMPLETED = 'none of the checks completed.';
export const COST_NO_CHECK_COMPLETED_MESSAGE = `Cost analysis: ${COST_NO_CHECK_COMPLETED}`;

/** What every other error segment reads as (founder ruling A4b, 2026-12-28): no word of support, as the jobs list shows no reference. */
export const DISCOVERY_STEPS_INCOMPLETE_MESSAGE =
  "Some discovery steps didn't complete, so these results may be incomplete. Run discovery again.";

const SEPARATOR = '; ';

/** Read at call time, so an import cycle can never leave an entry undefined. */
export function approvedDiscoveryMessages(): readonly string[] {
  return [
    PLATFORM_AWS_UNAVAILABLE_MESSAGE,
    DISCOVERY_LEASE_LOST_MESSAGE,
    DISCOVERY_INTERRUPTED_MESSAGE,
    COST_NO_CHECK_COMPLETED_MESSAGE,
    ...TEMPORARY_AWS_CODES.map(publicErrorMessage),
  ];
}

/**
 * A job's error text as the API returns it. Takes the error part only (warning
 * codes already removed by splitDiscoveryMessage). Null stays null. Each
 * segment is kept only if it is exactly an approved message; every other
 * segment is replaced, and the replacement appears once. A scan that failed as a whole
 * shows that failure alone: its failed steps are part of it.
 *
 * An approved message may itself contain the separator (the platform message
 * does), so at each position an approved message is matched whole first, and
 * only otherwise is the text up to the next separator taken as one segment.
 */
export function publicDiscoveryErrorMessage(errorMessage: string | null | undefined): string | null {
  if (errorMessage === null || errorMessage === undefined || errorMessage === '') return null;
  const approved = [...approvedDiscoveryMessages(), ...OLD_DISCOVERY_FAILED_MESSAGES];
  const out: string[] = [];
  const add = (shown: string) => {
    if (!out.includes(shown)) out.push(shown);
  };
  let rest = errorMessage;
  while (rest.length > 0) {
    const coded = codedFailureText(rest);
    if (coded) return coded.text;
    const whole = approved.find((message) => rest === message || rest.startsWith(message + SEPARATOR));
    if (whole) {
      add(OLD_DISCOVERY_FAILED_MESSAGES.includes(whole) ? publicErrorMessage('unspecified') : whole);
      rest = rest.slice(whole.length + SEPARATOR.length);
      continue;
    }
    add(DISCOVERY_STEPS_INCOMPLETE_MESSAGE);
    const next = rest.indexOf(SEPARATOR);
    rest = next < 0 ? '' : rest.slice(next + SEPARATOR.length);
  }
  return out.join(SEPARATOR);
}
