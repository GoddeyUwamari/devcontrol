/**
 * Detection after each existing Cost Explorer fetch (Anomalies PR-1): the
 * listener aws-cost.service.ts calls after every REAL 90-day trend fetch,
 * registered by server.ts. It costs no Cost Explorer request: it reads only
 * the series that fetch already returned.
 *
 * While COST_ANOMALY_DETECTION_ENABLED is off it returns at once and touches
 * nothing. When on, it runs in the background, outside the request that
 * caused the fetch (never on the request's connection, never delaying or
 * failing that request), and only for an organization whose effective plan
 * is Pro or above and that is not the demo workspace.
 */
import { costAnomalyDetectionEnabled } from '../../config/cost-anomalies';
import { requestContext } from '../../config/database';
import { isDemoOrganization } from '../../demo/demo-workspace';
import { getOrganizationEntitlement, tierMeetsRequirement } from '../../middleware/subscription.middleware';
import type { NinetyDayTrendListener } from '../aws-cost.service';
import { ConnectionSource, defaultSource } from '../github-app/db';
import { recordSpendAlerts } from '../spend-alerts/recorder';
import { DetectionDeps, DetectionResult, runDetection } from './detector';

export interface PiggybackDeps extends DetectionDeps {
  enabled: () => boolean;
  /** After a run that succeeded: records spend alerts from everything stored (Alerts PR 1). Does nothing while its own switch is off; never throws. */
  recordAlerts: typeof recordSpendAlerts;
  /** Called with each finished background run (tests wait on it). */
  onDone?: (result: DetectionResult | { outcome: 'not_entitled' } | { outcome: 'error' }) => void;
}

const defaults = (): PiggybackDeps => ({
  source: defaultSource,
  now: () => new Date(),
  log: (line) => console.log(line),
  enabled: () => costAnomalyDetectionEnabled(),
  recordAlerts: recordSpendAlerts,
});

/** Effective plan Pro or above, and not the demo workspace; read on a dedicated connection. */
export async function entitledToDetection(source: ConnectionSource, organizationId: string): Promise<boolean> {
  const client = await source.connect();
  try {
    if (await isDemoOrganization(client, organizationId)) return false;
    const entitlement = await getOrganizationEntitlement(organizationId, client);
    return entitlement !== null && tierMeetsRequirement(entitlement.effectiveTier, 'pro');
  } finally {
    client.release();
  }
}

export function createCostAnomalyPiggyback(overrides: Partial<PiggybackDeps> = {}): NinetyDayTrendListener {
  const deps = { ...defaults(), ...overrides };
  return (fetched) => {
    if (!deps.enabled()) return;
    // Leave the request's context: nothing below may use the request's connection.
    requestContext.exit(() => {
      void (async () => {
        try {
          if (!(await entitledToDetection(deps.source, fetched.organizationId))) {
            deps.onDone?.({ outcome: 'not_entitled' });
            return;
          }
          const result = await runDetection(deps, {
            organizationId: fetched.organizationId,
            account: fetched.account,
            series: fetched.series,
            fetchedAt: fetched.fetchedAt,
            trigger: 'piggyback',
          });
          if (result.outcome === 'ok') {
            await deps.recordAlerts({ organizationId: fetched.organizationId, awsAccountId: fetched.account.account_id as string });
          }
          deps.onDone?.(result);
        } catch {
          deps.log(`[cost-anomalies] org ${fetched.organizationId}: piggyback run errored`);
          deps.onDone?.({ outcome: 'error' });
        }
      })();
    });
  };
}
