/**
 * Activity Feed Service
 * Reconstructs a chronological "recent activity" feed for an org purely by reading
 * already-existing tables (resource_discovery_jobs, cost_recommendations,
 * account_security_findings, risk_score_history, anomaly_detections) — no new table,
 * no new migration. Each source is queried independently and merged/sorted in JS
 * since the tables have unrelated shapes; a failure reading any one source (missing
 * table, query error) is swallowed so the feed degrades gracefully instead of failing
 * whole.
 */

import { PoolClient } from 'pg';
import { pool } from '../config/database';
import { formatSavingsCents } from '../utils/formatSavingsCurrency';
import { AWS_IDLE_ESTIMATE_KEY, C4B_SERVER_IDENTITY_KEY } from '../config/cost-finding-metadata';
import { AWS_ESTIMATE_BASIS, EC2_PRICE_SOURCE_DEFAULT, LESS_THAN_ONE_CENT, SAVINGS_UNROUNDED_FIELD, savingsFigure } from './estimated-savings';
import { displayIssue, isLowActivityFinding } from './finding-display';
import { PLAN_GATED_COST_ISSUES, visibleCostFindingSql } from './cost-finding-visibility';
import { costFindingAudience, publicCostMetadata, type CostFindingAudience } from './public-cost-finding';
import { awsEstimatePhrase, awsMonthlyFigure } from './aws-estimate-figure';
import { ANOMALY_DETECTION_ACTIVE } from './anomaly-detection.service';
import { awsErrorForLog } from '../utils/aws-error-log';
import { workspaceTagSql } from '../config/aws-account-scope';
import { ACCOUNT_IN_SCOPE_SQL } from '../repositories/aws-account-claim';

export type ActivityEventType = 'sync' | 'optimization' | 'security' | 'score' | 'anomaly';

export interface ActivityEvent {
  type: ActivityEventType;
  message: string;
  timestamp: string;
  severity?: string;
}

const FEED_LIMIT = 15;
const PER_SOURCE_LIMIT = 15;

// Routine, high-frequency event types that are safe to collapse when they repeat.
// Distinct/meaningful types (security, optimization, anomaly) are never collapsed.
const COLLAPSIBLE_TYPES: ActivityEventType[] = ['sync', 'score'];
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export class ActivityFeedService {
  private async withOrgClient<T>(
    organizationId: string,
    fn: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query(
        workspaceTagSql(),
        [organizationId]
      );
      return await fn(client);
    } finally {
      client.release();
    }
  }

  /**
   * Runs one source query and maps its rows to ActivityEvent[]. Any failure (missing
   * table, malformed data) is logged and treated as "this source contributed nothing"
   * rather than failing the whole feed.
   */
  private async runSource(
    label: string,
    fn: () => Promise<ActivityEvent[]>
  ): Promise<ActivityEvent[]> {
    try {
      return await fn();
    } catch (error: any) {
      console.warn(`[Activity Feed] Skipping source "${label}":`, awsErrorForLog(error));
      return [];
    }
  }

  async getActivityFeed(organizationId: string): Promise<ActivityEvent[]> {
    const audience = await costFindingAudience(organizationId);
    return this.withOrgClient(organizationId, async (client) => {
      const [syncs, optimizations, securityFindings, scores, anomalies] = await Promise.all([
        this.runSource('resource_discovery_jobs', () => this.getSyncEvents(client, organizationId)),
        this.runSource('cost_recommendations', () => this.getOptimizationEvents(client, organizationId, audience)),
        this.runSource('account_security_findings', () => this.getSecurityEvents(client, organizationId)),
        this.runSource('risk_score_history', () => this.getScoreEvents(client, organizationId)),
        // Anomaly detection is not operating while this is false, so its old
        // rows are not current activity. The rows themselves are left as they are.
        ANOMALY_DETECTION_ACTIVE
          ? this.runSource('anomaly_detections', () => this.getAnomalyEvents(client, organizationId))
          : Promise.resolve([]),
      ]);

      const collapsed = this.collapseRepeatedEvents([
        ...syncs,
        ...optimizations,
        ...securityFindings,
        ...scores,
        ...anomalies,
      ]);

      return collapsed
        .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
        .slice(0, FEED_LIMIT);
    });
  }

  /**
   * Collapses repeated routine events (sync, score) into a single "N times in the
   * last X days" entry per type, keeping the most recent message/timestamp.
   * Distinct/meaningful events (security, optimization, anomaly) are always
   * returned individually.
   */
  private collapseRepeatedEvents(events: ActivityEvent[]): ActivityEvent[] {
    const passthrough: ActivityEvent[] = [];
    const byType = new Map<ActivityEventType, ActivityEvent[]>();

    for (const event of events) {
      if (!COLLAPSIBLE_TYPES.includes(event.type)) {
        passthrough.push(event);
        continue;
      }
      const group = byType.get(event.type);
      if (group) {
        group.push(event);
      } else {
        byType.set(event.type, [event]);
      }
    }

    const collapsed: ActivityEvent[] = [];
    for (const group of byType.values()) {
      if (group.length === 1) {
        collapsed.push(group[0]);
        continue;
      }
      const sorted = [...group].sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
      const mostRecent = sorted[0];
      const oldest = sorted[sorted.length - 1];
      const daySpan = Math.max(
        1,
        Math.ceil((new Date(mostRecent.timestamp).getTime() - new Date(oldest.timestamp).getTime()) / MS_PER_DAY)
      );
      collapsed.push({
        ...mostRecent,
        message: `${mostRecent.message} (${group.length} times in the last ${daySpan} day${daySpan !== 1 ? 's' : ''})`,
      });
    }

    return [...passthrough, ...collapsed];
  }

  private async getSyncEvents(client: PoolClient, organizationId: string): Promise<ActivityEvent[]> {
    const result = await client.query(
      `SELECT completed_at, resources_updated
       FROM resource_discovery_jobs
       WHERE organization_id = $1 AND status = 'completed' AND completed_at IS NOT NULL
       ORDER BY completed_at DESC LIMIT $2`,
      [organizationId, PER_SOURCE_LIMIT]
    );
    return result.rows.map((row) => {
      const updated = row.resources_updated ?? 0;
      return {
        type: 'sync' as const,
        message: `AWS resources synced · ${updated} resource${updated !== 1 ? 's' : ''} updated`,
        timestamp: new Date(row.completed_at).toISOString(),
      };
    });
  }

  // ACTIVE only: "found" is worded as a current opportunity, which a RESOLVED or
  // DISMISSED row no longer is (the same ACTIVE scope as getStats()). There is
  // no resolution/dismissal event wording yet, so those rows are not shown. EC2
  // rightsizing only for a plan that includes it (C4b-on ON-2).
  private async getOptimizationEvents(client: PoolClient, organizationId: string, audience: CostFindingAudience): Promise<ActivityEvent[]> {
    const { rightsizingVisible } = audience;
    const result = await client.query(
      `SELECT created_at, potential_savings, issue, severity, metadata->>'savings_basis' AS savings_basis,
              metadata->>'price_source' AS price_source,
              metadata->'savings_unrounded_usd' AS savings_unrounded_usd,
              metadata->'rule_version' AS rule_version, metadata->'rule'->>'id' AS rule_id,
              metadata->'rule'->'version' AS rule_object_version,
              metadata->'${AWS_IDLE_ESTIMATE_KEY}' AS aws_idle_estimate,
              metadata->'${C4B_SERVER_IDENTITY_KEY}' AS server_identity,
              metadata->'ec2_rightsizing'->'aws_compute_optimizer_estimate' AS aws_rightsizing_estimate
       FROM cost_recommendations
       WHERE organization_id = $1 AND status = 'ACTIVE'${visibleCostFindingSql(rightsizingVisible)}
       ORDER BY created_at DESC LIMIT $2`,
      [organizationId, PER_SOURCE_LIMIT]
    );
    // The figure is shown only as what savingsFigure() says it is ("Never show
    // $0"): an estimate or an upper bound above $0, a recorded sub-cent amount
    // ("less than $0.01/month"), or no figure at all ("no dollar estimate") --
    // never "~$0.00/month". A default figure for an unpriced EC2 instance type
    // is labelled as such (keyed on price_source, never on the amount).
    type Row = { potential_savings: unknown; savings_basis: unknown; price_source?: unknown; savings_unrounded_usd?: unknown };
    const figureOf = (row: Row) => savingsFigure({
      potential_savings: row.potential_savings as string | number | null,
      metadata: { savings_basis: row.savings_basis, [SAVINGS_UNROUNDED_FIELD]: row.savings_unrounded_usd },
    });
    const savingsPhrase = (row: Row) => {
      const fig = figureOf(row);
      if (fig.kind === 'none') return 'no dollar estimate';
      if (fig.subCent) return `${LESS_THAN_ONE_CENT}/month opportunity${fig.kind === 'ceiling' ? ' (upper bound)' : ''}`;
      if (fig.kind === 'estimate' && row.price_source === EC2_PRICE_SOURCE_DEFAULT) {
        return `~${formatSavingsCents(fig.amount)}/month opportunity (default estimate, price unknown)`;
      }
      if (fig.kind === 'estimate') return `~${formatSavingsCents(fig.amount)}/month opportunity`;
      return `up to ${formatSavingsCents(fig.amount)}/month opportunity`;
    };
    // A low-activity finding (FP2b C-11): its label, and its figure as "up to"
    // -- the full instance cost, saved only if it's no longer needed. No
    // figure: "no dollar estimate", never "up to $0.00/month".
    const lowActivityPhrase = (row: Row) => {
      const fig = figureOf(row);
      if (fig.kind === 'none') return 'no dollar estimate';
      // A recorded sub-cent amount: "less than $0.01/month", never "up to less than ..." (review N-4;
      // the frontend twin, lowActivitySavingsHeadline, reads "Less than $0.01/mo if it's no longer needed").
      const phrase = fig.subCent ? `${LESS_THAN_ONE_CENT}/month` : `up to ${formatSavingsCents(fig.amount)}/month`;
      return row.price_source === EC2_PRICE_SOURCE_DEFAULT
        ? `${phrase} (default estimate, price unknown)`
        : phrase;
    };
    // AWS's own figure, attributed to AWS (C4b-on ON-3, locked mock MK-R): on a finding only AWS
    // makes, and on a low-activity finding whose default AWS's figure replaced. A genuine list
    // price keeps "up to". A figure rule (d) withholds is not read, and that low-activity
    // finding then has no dollar estimate.
    const awsPhrase = (row: Row & { issue: string; aws_idle_estimate?: unknown; server_identity?: unknown; aws_rightsizing_estimate?: unknown }): string | null => {
      const figure = awsMonthlyFigure(row.issue, publicCostMetadata({
        ec2_rightsizing: { aws_compute_optimizer_estimate: row.aws_rightsizing_estimate },
        [AWS_IDLE_ESTIMATE_KEY]: row.aws_idle_estimate,
        [C4B_SERVER_IDENTITY_KEY]: row.server_identity,
      }, audience));
      if (PLAN_GATED_COST_ISSUES.includes(row.issue)) return awsEstimatePhrase(figure);
      return row.savings_basis === AWS_ESTIMATE_BASIS && figure !== null ? awsEstimatePhrase(figure) : null;
    };
    return result.rows.map((row) => {
      const ruleIdentity = { rule_version: row.rule_version, rule: { id: row.rule_id, version: row.rule_object_version } };
      const lowActivity = isLowActivityFinding(row.issue, ruleIdentity);
      return {
        type: 'optimization' as const,
        message: `Cost optimization found · ${displayIssue(row.issue, ruleIdentity)} — ${awsPhrase(row) ?? (lowActivity ? lowActivityPhrase(row) : savingsPhrase(row))}`,
        timestamp: new Date(row.created_at).toISOString(),
        severity: row.severity ? String(row.severity).toLowerCase() : undefined,
      };
    });
  }

  private async getSecurityEvents(client: PoolClient, organizationId: string): Promise<ActivityEvent[]> {
    const result = await client.query(
      `SELECT detected_at, severity, category, status
       FROM account_security_findings
       WHERE organization_id = $1
       ORDER BY detected_at DESC LIMIT $2`,
      [organizationId, PER_SOURCE_LIMIT]
    );
    return result.rows.map((row) => ({
      type: 'security' as const,
      message:
        row.status === 'resolved'
          ? `Security finding resolved · ${row.severity} ${row.category} issue`
          : `Security finding detected · ${row.severity} ${row.category} issue`,
      timestamp: new Date(row.detected_at).toISOString(),
      severity: row.severity,
    }));
  }

  // Snapshots taken with nothing to score (no resources, no issues) recorded a
  // default 100; they are not a security score and are left out of the feed.
  // RiskTrackingService.storeDailySnapshot no longer writes them.
  private async getScoreEvents(client: PoolClient, organizationId: string): Promise<ActivityEvent[]> {
    const result = await client.query(
      `SELECT created_at, overall_score
       FROM risk_score_history
       WHERE organization_id = $1
         AND ${ACCOUNT_IN_SCOPE_SQL}
         AND NOT (
           COALESCE(total_resources, 0) = 0
           AND COALESCE((compliance_issues->>'critical')::int, 0)
             + COALESCE((compliance_issues->>'high')::int, 0)
             + COALESCE((compliance_issues->>'medium')::int, 0)
             + COALESCE((compliance_issues->>'low')::int, 0) = 0
         )
       ORDER BY created_at DESC LIMIT $2`,
      [organizationId, PER_SOURCE_LIMIT]
    );
    return result.rows.map((row) => ({
      type: 'score' as const,
      message: `Security score updated · ${row.overall_score}/100`,
      timestamp: new Date(row.created_at).toISOString(),
    }));
  }

  private async getAnomalyEvents(client: PoolClient, organizationId: string): Promise<ActivityEvent[]> {
    const result = await client.query(
      `SELECT created_at, description, severity
       FROM anomaly_detections
       WHERE organization_id = $1
       ORDER BY created_at DESC LIMIT $2`,
      [organizationId, PER_SOURCE_LIMIT]
    );
    return result.rows.map((row) => ({
      type: 'anomaly' as const,
      message: `Anomaly detected · ${row.description}`,
      timestamp: new Date(row.created_at).toISOString(),
      severity: row.severity,
    }));
  }
}
