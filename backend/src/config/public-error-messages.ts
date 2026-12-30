/**
 * What a customer reads when something failed (PR-P2; founder decision D2): one
 * fixed text per stable code. Never AWS's own text, for any role (D1).
 *
 * Founder-approved wording (rulings of 2026-12-28): change a text only with a new
 * approval. Every text a code can show is in this file.
 *
 * Rules (safeguard 2): each text says what happened and what to do. "Update the
 * role" and "check the role" appear only where the error itself supports them, and a
 * refused permission never reads like a temporary AWS failure, or the reverse.
 */
export const PUBLIC_ERROR_CODES = [
  'access_denied',
  'connection_failed',
  'regions_not_checked',
  'throttled',
  'aws_unavailable',
  'aws_error',
  'internal',
  'unspecified',
  'security_hub_not_enabled',
  'cost_explorer_not_enabled',
  'connection_changed',
  'delivery_failed_email',
  'delivery_failed_slack',
  'delivery_failed',
  'discovery_incomplete',
  'request_expired',
  'service_not_turned_on',
  'mail_service_failed',
  'mail_service_and_slack_failed',
  'billing_access_denied',
] as const;

export type PublicErrorCode = (typeof PUBLIC_ERROR_CODES)[number];

/** What running a scheduled report again does: executeReport generates it anew and tries every method, whatever worked before. */
const REPORT_RERUN = 'Running it again sends a new report by every delivery method on the schedule, including any that worked this time.';

export function publicErrorMessage(code: PublicErrorCode): string {
  switch (code) {
    case 'access_denied':
      return "AWS refused this request because DevControl's role doesn't have permission for it. Update the DevControl role in your AWS account, then try again. If your organization's AWS policies block this permission, ask your AWS administrator.";
    case 'connection_failed':
      return "DevControl couldn't use its role in your AWS account. Check that the DevControl role still exists and hasn't been changed. If it was removed, or you need to set the connection up again, contact support with the reference.";
    // A multi-region scan in which no Region could be checked, for more than one reason (PR-P2b T6).
    case 'regions_not_checked':
      return "DevControl couldn't check any AWS Region in this scan. Run it again. If it keeps happening, contact support with the reference.";
    case 'throttled':
      return 'AWS is limiting requests right now. This is temporary. Wait a few minutes, then try again.';
    case 'aws_unavailable':
      return "AWS was unavailable or didn't answer in time. This is usually temporary. Wait a few minutes, then try again.";
    case 'aws_error':
      return 'AWS returned an error for this request. Try again. If it keeps happening, contact support with the reference.';
    case 'internal':
      return 'Something went wrong while DevControl was handling this. Try again. If it keeps happening, contact support with the reference.';
    case 'unspecified':
      return "This failed earlier. Details of failures from before this update aren't shown. Run it again to get a current result.";
    case 'security_hub_not_enabled':
      return "Security Hub isn't turned on for this AWS account and Region. Turn it on in AWS, then sync again.";
    case 'cost_explorer_not_enabled':
      return "AWS Cost Explorer isn't turned on for this account. Turn it on in the AWS Billing console. AWS can take up to 24 hours to show cost data after that.";
    case 'connection_changed':
      return 'The AWS connection changed while this was running, so it stopped. Run it again for the current connection.';
    case 'delivery_failed_email':
      return `The report was created, but it couldn't be delivered by email. Check the email recipients. ${REPORT_RERUN}`;
    case 'delivery_failed_slack':
      return `The report was created, but it couldn't be delivered to Slack. Check the Slack connection. ${REPORT_RERUN}`;
    // Both failed.
    case 'delivery_failed':
      return `The report was created, but it couldn't be delivered by email or to Slack. Check the email recipients and the Slack connection. ${REPORT_RERUN}`;
    // DevControl's own mail service: checking the recipients would not help.
    case 'mail_service_failed':
      return `The report was created, but DevControl's email service couldn't send it. Your recipient list doesn't need any change. ${REPORT_RERUN}`;
    case 'mail_service_and_slack_failed':
      return `The report was created, but DevControl's email service couldn't send it, and it couldn't be delivered to Slack. Check the Slack connection. ${REPORT_RERUN}`;
    // AWS judged the request's time: DevControl's clock, or a request that took too long.
    case 'request_expired':
      return "AWS refused this request because of a timing problem on DevControl's side. Your AWS account doesn't need any change. Try again. If it keeps happening, contact support with the reference.";
    case 'service_not_turned_on':
      return "AWS refused this request because this AWS account hasn't turned on this service or this Region. Turn it on in the AWS console, then try again.";
    // A billing read by someone who is not a workspace owner or admin (founder ruling PR-P3 D7, text approved 2026-12-30).
    case 'billing_access_denied':
      return 'Only workspace owners and admins can see invoices, payments and refunds. Ask a workspace owner or admin.';
    // The discover answer only: the jobs list shows no reference, so its text (DISCOVERY_STEPS_INCOMPLETE_MESSAGE) doesn't mention support.
    case 'discovery_incomplete':
      return "Some discovery steps didn't complete, so these results may be incomplete. Run discovery again. If it keeps happening, contact support with the reference.";
  }
}

/**
 * Chat and Ask AI, when the account-ID guard stops AI because the workspace's two AWS
 * account tables disagree or an account ID in them is malformed (founder rulings of
 * 2026-12-30, exact text). Trying again doesn't help, so it isn't the 'internal' text.
 * Not a code: the log line keeps 'internal'.
 */
export const aiAccountTablesDisagreeLine = (reference: string): string =>
  `AI answers are paused for this workspace because of a problem in DevControl's records of your connected AWS accounts. Contact support with the reference. Reference: ${reference}.`;

/** The line an old remediation log ends with when some of it is not shown (founder decision D3, exact text). */
export const hiddenDetailsLine = (reference: string): string => `Some details were hidden for security. Reference: ${reference}.`;
