import { Pool, PoolClient } from 'pg';
import { RiskScoreHistoryRepository } from '../repositories/risk-score-history.repository';
import { AWSResourcesRepository } from '../repositories/awsResources.repository';
import { AccountSecurityFindingsRepository } from '../repositories/account-security-findings.repository';
import { calculateRiskScore, RiskScore } from '../utils/riskScoring';
import { CONNECTION_FENCE_STATEMENT_TIMEOUT_MS, currentConnectionIdentity, lockConnectionShared } from './aws-connection-fence';
import { DEMO_EXCLUSION_SQL } from '../demo/demo-workspace';
import { ACTIVE_WORKSPACE_SQL, lockActiveWorkspace } from '../organizations/active-workspace';
import { stampAwsAccount, workspaceTagSql } from '../config/aws-account-scope';
import { awsAccountIdOfIdentity, awsConnectionIdOfIdentity } from '../repositories/aws-accounts.repository';
import { readEligibleAwsAccounts, runInAwsAccount } from './aws-account-selection';

type SeverityCounts = { critical: number; high: number; medium: number; low: number };

export interface RiskScoreTrendPoint {
  date: string; // ISO date string
  score: number;
  grade: 'A' | 'B' | 'C' | 'D' | 'F';
  factors: {
    encryption: number;
    publicAccess: number;
    backup: number;
    compliance: number;
    resourceManagement: number;
  };
}

export interface RiskScoreTrendResponse {
  current: RiskScore;
  trend: 'improving' | 'stable' | 'declining';
  trendPercentage: number; // % change from period start
  history: RiskScoreTrendPoint[];
  period: {
    start: string;
    end: string;
    days: number;
  };
}

/**
 * The organizations the daily risk snapshot covers: every active
 * workspace (organizations/active-workspace.ts) except the demo
 * (demo/demo-workspace.ts).
 */
export async function listRiskSnapshotOrganizations(executor: Pool | PoolClient): Promise<Array<{ id: string; name: string }>> {
  const { rows } = await executor.query<{ id: string; name: string }>(
    `SELECT o.id, o.name FROM organizations o WHERE ${ACTIVE_WORKSPACE_SQL} AND ${DEMO_EXCLUSION_SQL}`
  );
  return rows;
}

export class RiskTrackingService {
  private repository: RiskScoreHistoryRepository;
  private resourcesRepository: AWSResourcesRepository;
  private accountFindingsRepository: AccountSecurityFindingsRepository;

  constructor(private pool: Pool) {
    this.repository = new RiskScoreHistoryRepository(pool);
    this.resourcesRepository = new AWSResourcesRepository(pool);
    this.accountFindingsRepository = new AccountSecurityFindingsRepository();
  }

  /**
   * Check out a dedicated client, set RLS context on it, and thread it through fn —
   * same pattern as computeSecurityScore(). Callers must not use `this.pool` directly
   * for org-scoped queries inside fn.
   */
  private async withOrgClient<T>(
    organizationId: string,
    fn: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await this.pool.connect();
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
   * Calculate current risk score for an organization, checking out and RLS-tagging
   * its own dedicated client. Use this from API routes / anywhere that doesn't
   * already have an org-scoped client to pass in.
   */
  async getCurrentRiskScore(organizationId: string): Promise<RiskScore> {
    return this.withOrgClient(organizationId, (client) =>
      this.calculateCurrentRiskScore(organizationId, client)
    );
  }

  /**
   * Account-level findings (open security groups, IAM MFA/key-rotation — see P1-(b))
   * aren't rows in aws_resources, so they're folded into the same severity-count shape
   * as per-resource compliance_issues before calculateRiskScore() applies its existing
   * critical/high/medium/low deduction weights. Combined score still floors at 0 via
   * calculateRiskScore()'s Math.max(0, ...) — no separate cap needed here.
   */
  private combineSeverityCounts(a: SeverityCounts, b: SeverityCounts): SeverityCounts {
    return {
      critical: a.critical + b.critical,
      high: a.high + b.high,
      medium: a.medium + b.medium,
      low: a.low + b.low,
    };
  }

  /**
   * Calculate current risk score for an organization
   * Reuses existing risk scoring logic from lib/utils/riskScoring.ts
   */
  async calculateCurrentRiskScore(organizationId: string, client?: PoolClient): Promise<RiskScore> {
    const stats = await this.resourcesRepository.getStats(organizationId, client);
    const accountFindings = await this.accountFindingsRepository.getStats(organizationId, client);
    const resourceComplianceCounts = stats.compliance_stats?.by_severity || { critical: 0, high: 0, medium: 0, low: 0 };

    const factors = {
      totalResources: stats.total_resources || 0,
      unencryptedResources: stats.unencrypted_count || 0,
      publicResources: stats.public_count || 0,
      missingBackups: stats.missing_backup_count || 0,
      complianceIssues: this.combineSeverityCounts(resourceComplianceCounts, accountFindings.bySeverity),
      // Passed through un-combined too, so callers can display each source separately
      // instead of the blended total above — same conflation bc610ea fixed for the AI
      // summary text, now also fixed for the dashboard's Security health card.
      accountFindingsCounts: accountFindings.bySeverity,
      resourceComplianceCounts,
      orphanedResources: stats.orphaned_count || 0,
      scanCompleted: stats.scan_completed,
    };

    return calculateRiskScore(factors);
  }

  /**
   * Store daily risk score snapshot
   * Should be called once per day via cron job
   *
   * Returns false, storing nothing, when the organization has no evidence to
   * score: no discovered resources and no account findings. calculateRiskScore
   * treats that as a perfect 100, which would otherwise be recorded (and shown
   * in the activity feed) as a real security score.
   */
  async storeDailySnapshot(organizationId: string, client?: PoolClient): Promise<boolean> {
    if (client) return this.storeDailySnapshotFenced(organizationId, client);
    return this.withOrgClient(organizationId, (own) => this.storeDailySnapshotFenced(organizationId, own));
  }

  /**
   * The snapshot's reads and its insert in ONE transaction opened by the
   * connection fence (AWS connect PR B, aws-connection-fence.ts): the shared
   * connection lock is held from the first read to the commit, so no connection
   * change can land between what was read and what is recorded. With no eligible
   * AWS connection nothing is recorded: AWS-derived rows left from a connection
   * that is no longer active are not scored. A workspace deleted since it was
   * picked records nothing either.
   */
  private async storeDailySnapshotFenced(organizationId: string, client: PoolClient): Promise<boolean> {
    await client.query('BEGIN');
    try {
      // The same per-statement limit as every other connection-fenced transaction.
      await client.query(`SET LOCAL statement_timeout = ${CONNECTION_FENCE_STATEMENT_TIMEOUT_MS}`);
      await lockConnectionShared(client, organizationId);
      const active = await lockActiveWorkspace(client, organizationId);
      const connection = await currentConnectionIdentity(client, organizationId);
      // The snapshot, and everything it is computed from, is this connection's account's.
      if (connection !== null) await stampAwsAccount(client, awsAccountIdOfIdentity(connection));
      const stored = active && connection !== null && (await this.storeDailySnapshotIn(organizationId, awsConnectionIdOfIdentity(connection), client));
      await client.query('COMMIT');
      return stored;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  private async storeDailySnapshotIn(organizationId: string, awsConnectionId: string | undefined, client: PoolClient): Promise<boolean> {
    const stats = await this.resourcesRepository.getStats(organizationId, client);
    const accountFindings = await this.accountFindingsRepository.getStats(organizationId, client);
    if ((stats.total_resources || 0) === 0 && (accountFindings.total || 0) === 0) {
      return false;
    }
    const riskScore = await this.calculateCurrentRiskScore(organizationId, client);

    await this.repository.createSnapshot({
      organizationId,
      snapshotDate: new Date(),
      overallScore: riskScore.score,
      grade: riskScore.grade,
      encryptionScore: riskScore.factors.encryption,
      publicAccessScore: riskScore.factors.publicAccess,
      backupScore: riskScore.factors.backup,
      complianceScore: riskScore.factors.compliance,
      resourceManagementScore: riskScore.factors.resourceManagement,
      totalResources: stats.total_resources || 0,
      unencryptedCount: stats.unencrypted_count || 0,
      publicCount: stats.public_count || 0,
      missingBackupCount: stats.missing_backup_count || 0,
      complianceIssues: this.combineSeverityCounts(
        stats.compliance_stats?.by_severity || { critical: 0, high: 0, medium: 0, low: 0 },
        accountFindings.bySeverity
      ),
      orphanedCount: stats.orphaned_count || 0,
      awsConnectionId,
    }, client);
    return true;
  }

  /**
   * Store one snapshot per AWS account of every active organization (M8 V1-B).
   * Called by daily cron job. Each account's runs on a connection of its own, tagged
   * for that account; one account's failure never stops the next.
   */
  async storeAllOrganizationSnapshots(): Promise<void> {
    const client = await this.pool.connect();
    let organizations: Array<{ id: string; name: string }>;
    try {
      organizations = await listRiskSnapshotOrganizations(client);
    } finally {
      client.release();
    }

    for (const org of organizations) {
      try {
        const accounts = await readEligibleAwsAccounts(this.pool, org.id);
        if (accounts.length === 0) console.log(`[Risk Tracking] No active AWS connection for ${org.name}; snapshot skipped`);
        for (const { id: connectionId } of accounts) {
          // The connection ID, never the AWS account ID, and only where it tells two accounts apart.
          const label = accounts.length > 1 ? `${org.name} (connection ${connectionId})` : org.name;
          try {
            const stored = await runInAwsAccount(this.pool, org.id, connectionId, () => this.storeDailySnapshot(org.id));
            console.log(
              stored
                ? `[Risk Tracking] Snapshot stored for ${label}`
                : `[Risk Tracking] No resources or findings for ${label}; snapshot skipped`
            );
          } catch (error: any) {
            console.error(`[Risk Tracking] Failed for ${label}:`, error.message);
          }
        }
      } catch (error: any) {
        console.error(`[Risk Tracking] Failed for ${org.name}:`, error.message);
      }
    }
  }

  /**
   * Get risk score trend for a date range
   * @param organizationId - Organization UUID
   * @param dateRange - Time period: 7d, 30d, or 90d
   */
  async getRiskScoreTrend(
    organizationId: string,
    dateRange: '7d' | '30d' | '90d' = '30d'
  ): Promise<RiskScoreTrendResponse> {
    const days = parseInt(dateRange);
    // One tagged connection for both: row level security shows the history to a tagged one only.
    const { history, current } = await this.withOrgClient(organizationId, async (client) => ({
      history: await this.repository.getHistory(organizationId, days, client),
      current: await this.calculateCurrentRiskScore(organizationId, client),
    }));

    // Calculate trend
    let trend: 'improving' | 'stable' | 'declining' = 'stable';
    let trendPercentage = 0;

    if (history.length >= 2) {
      const firstScore = history[history.length - 1].overall_score;
      const lastScore = history[0].overall_score;

      trendPercentage = Math.round(lastScore - firstScore); // point difference, not %

      if (Math.abs(trendPercentage) < 5) {
        trend = 'stable';
      } else if (trendPercentage > 0) {
        trend = 'improving'; // Higher score = better
      } else {
        trend = 'declining';
      }
    }

    // Map to response format. `history` is DESC (newest first, as required by the
    // trend math above) — reverse to ASC before handing to chart consumers, which
    // plot this array left-to-right and assume oldest-to-newest order.
    const trendPoints: RiskScoreTrendPoint[] = [...history]
      .reverse()
      .map((h) => ({
        date: h.snapshot_date.toISOString().split('T')[0],
        score: h.overall_score,
        grade: h.grade as 'A' | 'B' | 'C' | 'D' | 'F',
        factors: {
          encryption: h.encryption_score,
          publicAccess: h.public_access_score,
          backup: h.backup_score,
          compliance: h.compliance_score,
          resourceManagement: h.resource_management_score,
        },
      }));

    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    return {
      current,
      trend,
      trendPercentage: Math.round(trendPercentage * 10) / 10,
      history: trendPoints,
      period: {
        start: startDate.toISOString().split('T')[0],
        end: new Date().toISOString().split('T')[0],
        days,
      },
    };
  }
}
