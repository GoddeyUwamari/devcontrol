import { pool } from '../../config/database';
import { COST_ANOMALY_THRESHOLDS, costAnomalyDetectionEnabled } from '../../config/cost-anomalies';
import { findEligibleAwsAccount, type AwsAccountsQueryable } from '../../repositories/aws-accounts.repository';
import { latestRuns, type RunView } from '../../repositories/cost-anomalies.repository';
import { ConnectionSource, defaultSource, withOrgClient } from '../github-app/db';

/**
 * Whether the live spend-anomaly detector (Anomalies PR-1) is checking an
 * organization's connected AWS account (dashboard launch fixes, item 1;
 * founder ruling Dec 3). Read by System Intelligence's cost component so its
 * "anomaly checks" limitation states the truth, instead of the legacy
 * ANOMALY_DETECTION_ACTIVE constant, which governs only the unused
 * anomaly_detections readers and stays false.
 *
 * - off: COST_ANOMALY_DETECTION_ENABLED is not "true" (no table is read).
 * - not_run: on, but the connected account has no successful detection run
 *   (or no account is connected).
 * - collecting: its latest successful run had less history than the rule needs.
 * - on: its latest successful run evaluated.
 * - unknown: the runs or the account could not be read.
 *
 * Only the CONNECTED account's runs count, as on the Anomalies page
 * (anomalies-model.ts connectedCoverage): runs of an account the organization
 * used to have are kept forever and say nothing about today's.
 */
export type AnomalyDetectionState = 'on' | 'collecting' | 'not_run' | 'off' | 'unknown';

/** The decision itself, from what was read. */
export function anomalyDetectionStateOf(
  enabled: boolean,
  connectedAccountId: string | null,
  latestOk: ReadonlyArray<Pick<RunView, 'awsAccountId' | 'kind' | 'accountHistoryDays'>>
): AnomalyDetectionState {
  if (!enabled) return 'off';
  if (!connectedAccountId) return 'not_run';
  const run = latestOk.find((r) => r.kind === 'detection' && r.awsAccountId === connectedAccountId);
  if (!run) return 'not_run';
  if (run.accountHistoryDays !== null && run.accountHistoryDays < COST_ANOMALY_THRESHOLDS.minHistoryDays) return 'collecting';
  return 'on';
}

export interface DetectionStateDeps {
  enabled: () => boolean;
  accounts: AwsAccountsQueryable;
  source: ConnectionSource;
}

const defaultDeps: DetectionStateDeps = { enabled: () => costAnomalyDetectionEnabled(), accounts: pool, source: defaultSource };

export async function anomalyDetectionState(organizationId: string, overrides: Partial<DetectionStateDeps> = {}): Promise<AnomalyDetectionState> {
  const deps = { ...defaultDeps, ...overrides };
  if (!deps.enabled()) return 'off';
  try {
    const account = await findEligibleAwsAccount(deps.accounts, organizationId);
    if (!account?.account_id) return 'not_run';
    const runs = await withOrgClient(deps.source, organizationId, (client) => latestRuns(client, organizationId));
    return anomalyDetectionStateOf(true, account.account_id, runs.latestOk);
  } catch {
    console.error('[cost-anomalies] detection state read failed');
    return 'unknown';
  }
}
