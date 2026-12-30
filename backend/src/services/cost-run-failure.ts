/**
 * A cost analysis that failed because DevControl couldn't use the workspace's AWS
 * connection (PR-P2 re-check, R1): what its run stores, and what its history then says.
 *
 * A connected workspace whose role AWS couldn't take just now must never read "No AWS
 * account connected", so the run stores the failure's own code and reference
 * (error-reference.ts), and only a workspace that truly has no account keeps that text.
 * A run row is written only for a workspace with an account (analyze, runDiscovery).
 */
import { AwsAccountNotConnectedError } from '../repositories/aws-accounts.repository';
import { isConnectionUseFailure } from './aws-connection-failure';
import { parseStoredError, publicErrorText, readStoredError, reportError, storedError, type PublicError } from './error-reference';

/** What a run row of an earlier release stores; never matched against an error. */
const STORED_NOT_CONNECTED_TAG = 'AWS_NOT_CONNECTED';
/** What only AwsAccountNotConnectedError's message ends with: the workspace has no account at all. */
const NO_ACCOUNT = /\(no eligible AWS account\)$/;

const messageOf = (error: unknown): string => {
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
};

/** The code and reference of a failure to use the connection of a workspace that has one; null for any other failure. */
export function connectionFailure(error: unknown, organizationId: string | undefined): PublicError | null {
  if (error instanceof AwsAccountNotConnectedError || !isConnectionUseFailure(error)) return null;
  return reportError('cost_analysis.run', error, { context: { org: organizationId } });
}

/** What cost_analysis_runs.error_message stores for a failed run. */
export function storedRunFailure(error: unknown, organizationId: string): string {
  const failure = connectionFailure(error, organizationId);
  return failure ? storedError(failure) : messageOf(error) || 'Unknown error';
}

/** Whether a run's stored failure is one of using the AWS connection, this release's form or an older one's. */
export const isStoredConnectionFailure = (stored: string): boolean => parseStoredError(stored) !== null || stored.includes(STORED_NOT_CONNECTED_TAG);

/**
 * The history text of such a run. An older row didn't record why the role couldn't be
 * used, so it says only that the run failed, unless it says there was no account.
 */
export function storedConnectionFailureText(stored: string, runId: string): string {
  if (NO_ACCOUNT.test(stored)) return 'No AWS account connected for this organization.';
  return publicErrorText(readStoredError(stored, 'cost_analysis.stored_run', runId)!);
}
