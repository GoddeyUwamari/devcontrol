import { pool } from '../../config/database';
import { COST_ANOMALY_THRESHOLDS, costAnomalyDetectionEnabled } from '../../config/cost-anomalies';
import { findEligibleAwsAccount, type AwsAccountsQueryable } from '../../repositories/aws-accounts.repository';
import { getOrganizationEntitlement, tierMeetsRequirement } from '../../middleware/subscription.middleware';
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
 * - not_on_plan: checked FIRST, by the API's own rule (requireTier('pro') on
 *   /api/cost-anomalies, the 402 the dashboard row reads as "Not on your
 *   plan"): the organization's effective plan is below Pro. The detector never
 *   runs for it (the daily job and the piggyback both require it), but runs from
 *   before a downgrade are kept, so without this check those old runs would
 *   read as "on" (review finding, Dec 3).
 * - off: COST_ANOMALY_DETECTION_ENABLED is not "true" (no cost_anomaly_* table is read).
 * - not_run: on, but the connected account has no successful detection run
 *   (or no account is connected).
 * - collecting: its latest successful run had less history than the rule needs.
 * - on: its latest successful run evaluated.
 * - unknown: the plan, the runs or the account could not be read (never "on").
 *
 * Only the CONNECTED account's runs count, as on the Anomalies page
 * (anomalies-model.ts connectedCoverage): runs of an account the organization
 * used to have are kept forever and say nothing about today's.
 */
export type AnomalyDetectionState = 'on' | 'collecting' | 'not_run' | 'off' | 'not_on_plan' | 'unknown';

/** The decision itself, from what was read: the plan first, then the switch, then the connected account's runs. */
export function anomalyDetectionStateOf(
  entitled: boolean,
  enabled: boolean,
  connectedAccountId: string | null,
  latestOk: ReadonlyArray<Pick<RunView, 'awsAccountId' | 'kind' | 'accountHistoryDays'>>
): AnomalyDetectionState {
  if (!entitled) return 'not_on_plan';
  if (!enabled) return 'off';
  if (!connectedAccountId) return 'not_run';
  const run = latestOk.find((r) => r.kind === 'detection' && r.awsAccountId === connectedAccountId);
  if (!run) return 'not_run';
  if (run.accountHistoryDays !== null && run.accountHistoryDays < COST_ANOMALY_THRESHOLDS.minHistoryDays) return 'collecting';
  return 'on';
}

export interface DetectionStateDeps {
  /** The API's rule: effective plan Pro or above (requireTier('pro'), subscription.middleware.ts). */
  entitled: (organizationId: string) => Promise<boolean>;
  enabled: () => boolean;
  accounts: AwsAccountsQueryable;
  source: ConnectionSource;
}

/** requireTier('pro')'s own test: no organization row is 'free'. */
async function entitledByPlan(organizationId: string): Promise<boolean> {
  const entitlement = await getOrganizationEntitlement(organizationId);
  return tierMeetsRequirement(entitlement ? entitlement.effectiveTier : 'free', 'pro');
}

const defaultDeps: DetectionStateDeps = { entitled: entitledByPlan, enabled: () => costAnomalyDetectionEnabled(), accounts: pool, source: defaultSource };

export async function anomalyDetectionState(organizationId: string, overrides: Partial<DetectionStateDeps> = {}): Promise<AnomalyDetectionState> {
  const deps = { ...defaultDeps, ...overrides };
  let entitled: boolean;
  try {
    entitled = await deps.entitled(organizationId);
  } catch {
    console.error('[cost-anomalies] detection state plan read failed');
    return 'unknown';
  }
  if (!entitled) return 'not_on_plan';
  if (!deps.enabled()) return 'off';
  try {
    const account = await findEligibleAwsAccount(deps.accounts, organizationId);
    if (!account?.account_id) return 'not_run';
    const runs = await withOrgClient(deps.source, organizationId, (client) => latestRuns(client, organizationId));
    return anomalyDetectionStateOf(true, true, account.account_id, runs.latestOk);
  } catch {
    console.error('[cost-anomalies] detection state read failed');
    return 'unknown';
  }
}
