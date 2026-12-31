/**
 * What a caller is told when work that needs the organization's AWS connection
 * finds none (AWS connect PR C, approved copy). Work that started with no
 * eligible connection has nothing AWS-derived to write, so it is refused before
 * it records anything (aws-connection-fence.ts: no connection is never a pass).
 */

import type { AwsFailureClass } from './aws-connection-failure';

/** The stable code for "this organization has no eligible AWS connection". */
export const AWS_NOT_CONNECTED_CODE = 'NOT_CONNECTED';

/** The general answer (cost sync, Security Hub sync). */
export const AWS_NOT_CONNECTED_MESSAGE = 'No AWS account is connected.';

/** A compliance scan asked for with no AWS connection. */
export const COMPLIANCE_SCAN_NOT_CONNECTED_MESSAGE = 'Connect an AWS account to run a compliance scan.';

/** A discovery scan asked for with no AWS connection (PR1 no-account guards, approved copy). */
export const SCAN_NOT_CONNECTED_MESSAGE = 'Connect an AWS account before starting a scan.';

/** A cost analysis asked for with no AWS connection (PR1 no-account guards, approved copy). */
export const COST_ANALYSIS_NOT_CONNECTED_MESSAGE = 'Connect an AWS account before running cost analysis.';

/** A cost forecast asked for with no AWS connection (PR4a, approved copy). */
export const FORECAST_NOT_CONNECTED_MESSAGE = 'Connect an AWS account before generating a forecast.';

/**
 * Why DevControl couldn't use the connection of an organization that has one (PR-P2b,
 * approved copy), by classifyAwsFailure's class. Each is a reason shown inside an
 * existing sentence.
 */
export const CONNECTION_BROKEN_REASON = "DevControl couldn't use its role in your AWS account";
export const AWS_TEMPORARY_REASON = 'AWS was unavailable or limiting requests';
export const DEVCONTROL_SIDE_REASON = "DevControl couldn't complete the AWS request";

export function connectionUseReason(failureClass: AwsFailureClass): string {
  if (failureClass === 'connection_broken') return CONNECTION_BROKEN_REASON;
  return failureClass === 'temporary' ? AWS_TEMPORARY_REASON : DEVCONTROL_SIDE_REASON;
}

/** AI evidence only: Security Hub refused DevControl's role. */
export const SECURITY_HUB_PERMISSION_REASON = "DevControl's role doesn't have permission to read Security Hub";
