/**
 * What a customer reads when something failed (PR-P2; founder decision D2): one
 * fixed text per stable code. Never AWS's own text, for any role (D1).
 *
 * DRAFT TEXTS: the founder approves the exact wording before merge. Every text a
 * code can show is in this file, or imported here when it was approved before.
 *
 * Rules (safeguard 2): each text says what happened and what to do. "Update the
 * stack" and "reconnect" appear only where the error itself supports them, and a
 * refused permission never reads like a temporary AWS failure, or the reverse.
 */
import { DISCOVERY_STEPS_INCOMPLETE_MESSAGE } from '../services/discovery-job-messages';

export const PUBLIC_ERROR_CODES = [
  'access_denied',
  'connection_failed',
  'throttled',
  'aws_unavailable',
  'aws_error',
  'internal',
  'unspecified',
  'security_hub_not_enabled',
  'cost_explorer_not_enabled',
  'connection_changed',
  'delivery_failed',
  'discovery_incomplete',
] as const;

export type PublicErrorCode = (typeof PUBLIC_ERROR_CODES)[number];

/** A switch, not an object, so an imported text is read at call time and an import cycle can't leave one undefined. */
export function publicErrorMessage(code: PublicErrorCode): string {
  switch (code) {
    case 'access_denied':
      return "AWS refused this request because DevControl's role doesn't have permission for it. Update the DevControl stack in your AWS account, then try again.";
    case 'connection_failed':
      return "DevControl couldn't use its role in your AWS account. Check the connection on the Connect AWS page, and reconnect if the role was changed or removed.";
    case 'throttled':
      return 'AWS is limiting requests right now. This is temporary. Wait a few minutes, then try again.';
    case 'aws_unavailable':
      return "AWS was unavailable or didn't answer in time. This is usually temporary. Wait a few minutes, then try again.";
    case 'aws_error':
      return 'AWS returned an error for this request. Try again. If it keeps happening, contact support with the reference.';
    case 'internal':
      return 'Something went wrong while DevControl was handling this. Try again. If it keeps happening, contact support with the reference.';
    case 'unspecified':
      return 'This failed earlier, and the stored details are hidden for security. Try again to get a current result.';
    case 'security_hub_not_enabled':
      return "Security Hub isn't turned on for this AWS account and Region. Turn it on in AWS, then sync again.";
    // In use before PR-P2, unchanged.
    case 'cost_explorer_not_enabled':
      return 'AWS Cost Explorer is not enabled. Please enable it in your AWS account.';
    case 'connection_changed':
      return 'The AWS connection changed while this was running, so it stopped. Run it again for the current connection.';
    case 'delivery_failed':
      return "The report was created, but it couldn't be delivered by every method you chose. Check the email recipients and the Slack connection, then run it again.";
    // Approved earlier (discovery-job-messages.ts), unchanged.
    case 'discovery_incomplete':
      return DISCOVERY_STEPS_INCOMPLETE_MESSAGE;
  }
}

/** The line an old remediation log ends with when some of it is not shown (founder decision D3, exact text). */
export const hiddenDetailsLine = (reference: string): string => `Some details were hidden for security. Reference: ${reference}.`;
