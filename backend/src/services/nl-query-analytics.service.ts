/**
 * NL Query Analytics Service
 * Tracks query patterns, success rates, and usage statistics
 *
 * A question can name any AWS account, and the model's own words (target,
 * action, confidence) can repeat it. So no text of nl_query_analytics is
 * stored, or returned, with a full account ID in it (RD-5). This is the only
 * code that reads or writes the table, and it masks both ways: on the way out
 * too because rows stored before this rule hold the text as typed, and those
 * rows are not rewritten.
 */

import { Pool } from 'pg';
import { accountIdMasker } from '../utils/unlisted-account-ids';

const maskAccountIds = accountIdMasker();

/**
 * GROUP BY rows as [label, count], labels masked. Rows that then read the same
 * are added together, highest count first.
 */
function maskedCounts(rows: Array<Record<string, string>>, column: string): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const label = maskAccountIds(row[column]);
    counts.set(label, (counts.get(label) ?? 0) + parseInt(row.count));
  }
  return [...counts].sort((a, b) => b[1] - a[1]);
}

export interface QueryAnalytics {
  id: string;
  organizationId: string;
  query: string;
  target: string;
  action: string;
  filterCount: number;
  confidence: string;
  wasCached: boolean;
  responseTime: number;
  createdAt: Date;
}

export class NLQueryAnalyticsService {
  constructor(private pool: Pool) {}

  /**
   * Log a query for analytics
   */
  async logQuery(data: {
    organizationId: string;
    query: string;
    target: string;
    action: string;
    filterCount: number;
    confidence: string;
    wasCached: boolean;
    responseTime: number;
  }): Promise<void> {
    try {
      await this.pool.query(
        `INSERT INTO nl_query_analytics
         (organization_id, query, target, action, filter_count, confidence, was_cached, response_time)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          data.organizationId,
          maskAccountIds(data.query),
          maskAccountIds(data.target),
          maskAccountIds(data.action),
          data.filterCount,
          maskAccountIds(data.confidence),
          data.wasCached,
          data.responseTime,
        ]
      );

      // Neither the question nor model text is logged (AI truth PR 1): only a known target name.
      const target = typeof data.target === 'string' && /^[a-z_]{1,32}$/.test(data.target) ? data.target : 'other';
      console.log(`[NL Analytics] Logged a query -> ${target} (${data.responseTime}ms)`);
    } catch (error: any) {
      // Don't fail the request if analytics logging fails
      console.error('[NL Analytics] Failed to log query:', error.message);
    }
  }

  /**
   * Get query statistics
   */
  async getStats(organizationId: string, days: number = 30): Promise<{
    totalQueries: number;
    cacheHitRate: number;
    avgResponseTime: number;
    topTargets: Array<{ target: string; count: number }>;
    confidenceDistribution: { high: number; medium: number; low: number };
    topQueries: Array<{ query: string; count: number }>;
  }> {
    try {
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - days);

      // Total queries
      const totalResult = await this.pool.query(
        `SELECT COUNT(*) as total FROM nl_query_analytics
         WHERE organization_id = $1 AND created_at >= $2`,
        [organizationId, startDate]
      );

      const totalQueries = parseInt(totalResult.rows[0]?.total || '0');

      if (totalQueries === 0) {
        return {
          totalQueries: 0,
          cacheHitRate: 0,
          avgResponseTime: 0,
          topTargets: [],
          confidenceDistribution: { high: 0, medium: 0, low: 0 },
          topQueries: [],
        };
      }

      // Cache hit rate
      const cacheResult = await this.pool.query(
        `SELECT COUNT(*) as cached FROM nl_query_analytics
         WHERE organization_id = $1 AND created_at >= $2 AND was_cached = true`,
        [organizationId, startDate]
      );

      const cachedQueries = parseInt(cacheResult.rows[0]?.cached || '0');
      const cacheHitRate = (cachedQueries / totalQueries) * 100;

      // Avg response time
      const timeResult = await this.pool.query(
        `SELECT AVG(response_time) as avg_time FROM nl_query_analytics
         WHERE organization_id = $1 AND created_at >= $2`,
        [organizationId, startDate]
      );

      const avgResponseTime = parseFloat(timeResult.rows[0]?.avg_time || '0');

      // Top targets
      const targetsResult = await this.pool.query(
        `SELECT target, COUNT(*) as count FROM nl_query_analytics
         WHERE organization_id = $1 AND created_at >= $2
         GROUP BY target
         ORDER BY count DESC
         LIMIT 5`,
        [organizationId, startDate]
      );

      const topTargets = maskedCounts(targetsResult.rows, 'target').map(([target, count]) => ({ target, count }));

      // Confidence distribution
      const confResult = await this.pool.query(
        `SELECT confidence, COUNT(*) as count FROM nl_query_analytics
         WHERE organization_id = $1 AND created_at >= $2
         GROUP BY confidence`,
        [organizationId, startDate]
      );

      const confidenceDistribution = {
        high: 0,
        medium: 0,
        low: 0,
      };

      for (const [label, count] of maskedCounts(confResult.rows, 'confidence')) {
        confidenceDistribution[label as 'high' | 'medium' | 'low'] = count;
      }

      // Top queries
      const queriesResult = await this.pool.query(
        `SELECT query, COUNT(*) as count FROM nl_query_analytics
         WHERE organization_id = $1 AND created_at >= $2
         GROUP BY query
         ORDER BY count DESC
         LIMIT 10`,
        [organizationId, startDate]
      );

      const topQueries = maskedCounts(queriesResult.rows, 'query').map(([query, count]) => ({ query, count }));

      return {
        totalQueries,
        cacheHitRate: Math.round(cacheHitRate * 10) / 10,
        avgResponseTime: Math.round(avgResponseTime),
        topTargets,
        confidenceDistribution,
        topQueries,
      };
    } catch (error: any) {
      console.error('[NL Analytics] Failed to get stats:', error.message);
      return {
        totalQueries: 0,
        cacheHitRate: 0,
        avgResponseTime: 0,
        topTargets: [],
        confidenceDistribution: { high: 0, medium: 0, low: 0 },
        topQueries: [],
      };
    }
  }

  /**
   * Checks, from the catalog only, that nl_query_analytics and its two indexes
   * exist. It never issues DDL: they are created by admin migration
   * 202611091300_harden_database_ownership.sql, and the application role has
   * no CREATE on schema public (PostgreSQL checks that privilege even for
   * CREATE ... IF NOT EXISTS on an existing table). When something is missing
   * it reports once per process and returns; logQuery() and getStats() then
   * fail softly as they always have.
   */
  async initializeTable(): Promise<void> {
    try {
      const { rows } = await this.pool.query(
        'SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass(name) IS NULL',
        [NL_ANALYTICS_RELATIONS]
      );
      if (rows.length === 0) return;
      reportOnce(() =>
        console.warn(
          `[NL Analytics] ${rows.map((r: { name: string }) => r.name).join(', ')} missing; ` +
            'Ask AI analytics are not recorded until the admin migration that creates them is applied'
        )
      );
    } catch (error: any) {
      reportOnce(() => console.error('[NL Analytics] Could not check the analytics table:', error.message));
    }
  }
}

/** What admin migration 202611091300_harden_database_ownership.sql creates for this service. */
export const NL_ANALYTICS_RELATIONS = [
  'public.nl_query_analytics',
  'public.idx_nl_analytics_org_created',
  'public.idx_nl_analytics_query',
] as const;

let reported = false;
/** At most one report per process, however many services check the table. */
function reportOnce(report: () => void): void {
  if (reported) return;
  reported = true;
  report();
}
