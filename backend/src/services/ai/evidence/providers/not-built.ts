/**
 * Sources whose data no context carries, registered so that every context says
 * so from a provider state, never from a hard-coded sentence, and never as
 * "none found".
 *
 *   anomalies.cost  (S20, A-D11): DevControl detects spend anomalies
 *                   (services/cost-anomalies), but no result is read into
 *                   evidence, so it is 'unavailable' with a pointer to the
 *                   page. Not 'not_built', whose wording tells the model that
 *                   DevControl doesn't provide it; not 'available, none
 *                   found', which would claim its results were read. The
 *                   reason names no plan: a provider isn't given one.
 *   alerts.history  (S21, A-D10): alert_history (the Prometheus sync) stores
 *                   no organization, so it can never be read for one.
 *                   CloudWatch alarms (ops.cloudwatch_alarms) are the alerts
 *                   source; this provider is only the history of past alerts.
 */
import { collectSection, notBuilt } from '../../../ai-context-contract';
import { defineProvider } from './shared';

/** Model-facing and repeated to customers: names no internal mechanism. */
export const ANOMALIES_NOT_INCLUDED_REASON = "Cost anomaly results aren't included in this answer; see the Anomalies page.";
export const ALERT_HISTORY_NOT_BUILT_REASON =
  'DevControl does not keep a history of past alerts for your organization yet; CloudWatch alarms show the current alarm state';

export const anomaliesProvider = defineProvider<never>({
  id: 'anomalies.cost',
  version: 1,
  title: 'Cost anomalies',
  source: 'DevControl anomaly detection',
  dataSourceIds: ['S20'],
  topics: ['cost', 'ops'],
  priority: 3,
  maxTokens: 200,
  async collect() {
    return collectSection<never>({ source: 'DevControl anomaly detection' }, async () => ({
      state: 'unavailable',
      reason: ANOMALIES_NOT_INCLUDED_REASON,
    }));
  },
});

export const alertHistoryProvider = defineProvider<never>({
  id: 'alerts.history',
  version: 1,
  title: 'Alert history (past alerts)',
  source: 'DevControl alert history',
  dataSourceIds: ['S21'],
  topics: ['ops'],
  priority: 3,
  maxTokens: 200,
  async collect() {
    return notBuilt<never>({ source: 'DevControl alert history' }, ALERT_HISTORY_NOT_BUILT_REASON);
  },
});
