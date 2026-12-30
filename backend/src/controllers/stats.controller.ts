import { Request, Response } from 'express';
import { Pool } from 'pg';
import { DeploymentsRepository } from '../repositories/deployments.repository';
import { AIChatContextRepository } from '../repositories/ai-chat-context.repository';
import { AWS_ACCOUNT_AMBIGUOUS_MESSAGE, isAwsAccountAmbiguous } from '../repositories/aws-accounts.repository';
import { ApiResponse, PlatformStats } from '../types';
import { pool } from '../config/database';
import { readDiscoveryScope, resourceInScopeSql } from '../repositories/multi-region-switch.repository';
import { planPageFilterSql, retainedConditionOn } from '../repositories/plan-count.repository';
import { readPlanCountScope } from '../middleware/subscription.middleware';
import { NO_LIFECYCLE_RESOURCE_TYPES, NOT_APPLICABLE_STATUS, UNKNOWN_STATUS } from '../utils/resourceLifecycle';
import awsCostService, { CostTrendRange, otherServicesFrom } from '../services/aws-cost.service';
import { monthOverMonthSection, spendSection } from '../services/cost-context-sections';
import { awsErrorForLog } from '../utils/aws-error-log';
import { classifyAwsFailure } from '../services/aws-connection-failure';
import { errorResponse, reportError } from '../services/error-reference';
import { FARGATE_SPEND_NOT_ENABLED, fargateSpendBreakdownEnabled } from '../config/fargate-spend';
import type { ChatCostSection } from '../services/ai-chat.service';
import { scopesFor } from '../services/account-privacy';

/**
 * Review N-3 follow-up: whether the cost summary carries billingScopePending. Only when the month
 * to date came from Cost Explorer (a failed or unavailable read starts no scope read, and asking
 * again could retry Cost Explorer); then the cost service's cache-only lookup decides
 * (AWSCostService.billingScopePending). Any lookup error: false.
 */
async function billingScopePendingFor(organizationId: string, costs: ChatCostSection): Promise<boolean> {
  if (costs.state !== 'available' || costs.costExplorer?.state !== 'available') return false;
  const scope = costs.scope as { kind?: string; consolidatedBilling?: boolean | 'unknown' } | undefined;
  if (scope?.kind !== 'cost_explorer' || scope.consolidatedBilling === undefined) return false;
  try {
    return (await awsCostService.billingScopePending(organizationId, scope.consolidatedBilling)) === true;
  } catch {
    return false;
  }
}

/**
 * When the consolidated scope this summary shows was read (MA-D13 copy, founder
 * ruling 4, 2026-12-25), for copy that states the account count with its date
 * (the Costs CSV). From the cost service's cache only: no Cost Explorer
 * request. Null for any other scope, one that is out of date or being read
 * again, a count that changed since, or a lookup error.
 */
async function billingScopeAsOfFor(organizationId: string, costs: ChatCostSection): Promise<string | null> {
  const scope = costs.scope;
  if (scope?.kind !== 'cost_explorer' || scope.consolidatedBilling !== true || typeof scope.linkedAccountCount !== 'number') return null;
  try {
    const bill = await awsCostService.currentConsolidatedBill(organizationId);
    return bill && bill.accountCount === scope.linkedAccountCount + 1 ? bill.asOf : null;
  } catch {
    return null;
  }
}

const deploymentsRepo = new DeploymentsRepository();
const VALID_TREND_RANGES: CostTrendRange[] = ['7d', '30d', '90d', '6mo', '1yr'];

export class StatsController {
  private costContext: AIChatContextRepository;

  constructor(dbPool: Pool = pool) {
    this.costContext = new AIChatContextRepository(dbPool);
  }

  async getDashboardStats(req: Request, res: Response): Promise<void> {
    try {
      const organizationId = (req as any).user?.organizationId;

      if (!organizationId) {
        const stats: PlatformStats = {
          total_services: 0,
          active_deployments: 0,
          total_infrastructure_cost: 0,
          cost_source: 'estimated',
          free_tier_remaining: 25,
          recent_deployments: [],
          service_health: { healthy: 0, unhealthy: 0 },
        };
        const response: ApiResponse<PlatformStats> = { success: true, data: stats };
        res.json(response);
        return;
      }

      // Default-on PR-1 (D5, OD-4): while multi-region discovery is off, resources from an
      // earlier scan of a region not scanned now are in none of these counts ('' otherwise:
      // every statement as before). Spend is never filtered by region (#418): it is the
      // whole bill, read below exactly as before.
      const inScope = resourceInScopeSql(await readDiscoveryScope(pool, organizationId, { logLabel: null }));
      // Multi-region PR-6a (D6 (b), founder ruling Q2): rows a billing hold keeps out or not on
      // the plan are in none of these counts either (always in the statement: FALSE where the
      // plan marks nothing); proven default VPCs stay in (D2). listed_resources is the count
      // before that exclusion, present only when it differs from total_services.
      const planScope = await readPlanCountScope(organizationId);
      const planKept = planPageFilterSql(planScope);

      const [
        resourceCountResult,
        healthyCountResult,
        noLifecycleResult,
        activeDeployments,
        recentDeployments,
      ] = await Promise.all([
        pool.query(
          `SELECT COUNT(*) FILTER (WHERE (${retainedConditionOn(planScope, 'resource_type')}) IS NOT TRUE) as total, COUNT(*) AS listed
             FROM aws_resources WHERE organization_id = $1 AND status != 'terminated'${inScope}`,
          [organizationId]
        ),
        pool.query(
          `SELECT COUNT(*) as healthy FROM aws_resources WHERE organization_id = $1 AND status IN ('running', 'active', 'available')${inScope}${planKept}`,
          [organizationId]
        ),
        // Resources with no lifecycle state to judge: a type that has none (stored
        // 'not_applicable', or still carrying an earlier release's made-up status)
        // or one whose state was not read. Neither healthy nor unhealthy.
        pool.query(
          `SELECT COUNT(*) FILTER (WHERE resource_type = ANY($2::text[]) AND status IN ('running', 'active', 'available')) AS counted_healthy,
                  COUNT(*) FILTER (WHERE resource_type = ANY($2::text[]) OR status IN ('${NOT_APPLICABLE_STATUS}', '${UNKNOWN_STATUS}', 'UNKNOWN')) AS without_state
             FROM aws_resources WHERE organization_id = $1 AND status != 'terminated'${inScope}${planKept}`,
          [organizationId, NO_LIFECYCLE_RESOURCE_TYPES]
        ),
        deploymentsRepo.countByStatus(organizationId, 'running'),
        deploymentsRepo.findRecentByLimit(organizationId, 5),
      ]);

      // Live Cost Explorer, falling back to the DB estimate — see
      // AWSCostService.getMonthlySpendWithFallback (the single canonical
      // implementation of this decision, shared with system-intelligence.service.ts).
      const { amount: totalCost, source: costSource, estimateCoverage } =
        await awsCostService.getMonthlySpendWithFallback(organizationId);

      const totalResources = parseInt(resourceCountResult.rows[0].total, 10);
      const listedResources = parseInt(resourceCountResult.rows[0].listed, 10);
      const withoutLifecycleState = parseInt(noLifecycleResult.rows[0].without_state, 10);
      // A no-lifecycle row an earlier release stored as 'active'/'available' is not healthy either.
      const healthyResources =
        parseInt(healthyCountResult.rows[0].healthy, 10) - parseInt(noLifecycleResult.rows[0].counted_healthy, 10);

      const stats: PlatformStats = {
        total_services: totalResources,
        active_deployments: activeDeployments,
        total_infrastructure_cost: totalCost,
        cost_source: costSource,
        cost_estimate_coverage: estimateCoverage
          ? { priced_resources: estimateCoverage.pricedResources, total_resources: estimateCoverage.totalResources, excluded_resources: estimateCoverage.excludedResources, priced_lambda_resources: estimateCoverage.pricedLambdaResources }
          : null,
        free_tier_remaining: Math.max(0, 25 - totalCost),
        recent_deployments: recentDeployments,
        service_health: {
          healthy: healthyResources,
          unhealthy: totalResources - healthyResources - withoutLifecycleState,
        },
        ...(listedResources !== totalResources ? { listed_resources: listedResources } : {}),
      };

      const response: ApiResponse<PlatformStats> = { success: true, data: stats };
      res.json(response);
    } catch (error) {
      console.error('Error fetching dashboard stats:', error);
      const response: ApiResponse = {
        success: false,
        error: 'Failed to fetch dashboard stats',
      };
      res.status(500).json(response);
    }
  }

  /**
   * GET /api/platform/costs/trend
   * Time-series cost breakdown by category (compute/storage/database/network/other)
   * from AWS Cost Explorer, for the requested range.
   *
   * Body: { success, data, otherServices }. `data` is the points, unchanged
   * (each also carries the additive netTotal, the unclamped net). `otherServices`
   * (additive, range-level) lists the display names the points' byServiceDisplay
   * folds into "Other" (otherServicesFrom), empty when nothing is folded in.
   */
  async getCostTrend(req: Request, res: Response): Promise<void> {
    const organizationId = (req as any).user?.organizationId;
    const rangeParam = (req.query.range as string) || '90d';

    if (!VALID_TREND_RANGES.includes(rangeParam as CostTrendRange)) {
      res.status(400).json({
        success: false,
        error: `Invalid range. Must be one of: ${VALID_TREND_RANGES.join(', ')}`,
      });
      return;
    }

    try {
      const data = await awsCostService.fetchCostTrend(organizationId, rangeParam as CostTrendRange);
      res.json({ success: true, data, otherServices: otherServicesFrom(data) });
    } catch (error: any) {
      console.error('Error fetching cost trend:', awsErrorForLog(error));
      if (isAwsAccountAmbiguous(error)) {
        res.status(409).json({ success: false, error: AWS_ACCOUNT_AMBIGUOUS_MESSAGE });
        return;
      }
      // No connected account: there is nothing to query, so an empty series
      // is the honest answer. Any other failure is not "no spend" -- it must
      // not reach the client as a successful empty series.
      const { class: failure } = classifyAwsFailure(error);
      if (failure === 'never_connected') {
        res.json({ success: true, data: [], otherServices: [] });
        return;
      }
      if (failure === 'connection_broken') {
        res.status(502).json(errorResponse(reportError('costs.trend', error, { context: { org: organizationId } })));
        return;
      }
      res.status(502).json({ success: false, error: 'The AWS Cost Explorer trend could not be retrieved' });
    }
  }

  /**
   * GET /api/platform/costs/fargate
   * The Fargate billed spend breakdown (ECS/Fargate plan item 3): the ECS line of the UTC
   * month to date split by usage type, account level only (AWSCostService.fetchFargateSpend,
   * services/fargate-spend.ts). Plan gating as the Costs page's other spend views
   * (/costs/trend, /costs/summary): authentication only, every plan.
   *
   * - Flag off (FARGATE_SPEND_BREAKDOWN_ENABLED not exactly "true"): 503
   *   FARGATE_SPEND_NOT_ENABLED, before any read.
   * - No connected account: { success: true, data: null, reason: 'not_connected' }.
   * - More than one eligible account: 409, as the trend.
   * - Any other failure: 502. Never an empty or $0 breakdown. That includes a call
   *   inside the negative-cache window after a failed read (FARGATE_SPEND_RECENTLY_FAILED,
   *   M-3), which makes no Cost Explorer request.
   */
  async getFargateSpend(req: Request, res: Response): Promise<void> {
    if (!fargateSpendBreakdownEnabled()) {
      res.status(503).json({ success: false, code: FARGATE_SPEND_NOT_ENABLED, error: 'The Fargate spend breakdown is not available yet' });
      return;
    }
    const organizationId = (req as any).user?.organizationId;
    if (!organizationId) {
      res.status(401).json({ success: false, error: 'Unauthorized - organization context required' });
      return;
    }
    try {
      const data = await awsCostService.fetchFargateSpend(organizationId);
      res.json({ success: true, data });
    } catch (error: any) {
      if (isAwsAccountAmbiguous(error)) {
        res.status(409).json({ success: false, error: AWS_ACCOUNT_AMBIGUOUS_MESSAGE });
        return;
      }
      const { class: failure } = classifyAwsFailure(error);
      if (failure === 'never_connected') {
        res.json({ success: true, data: null, reason: 'not_connected' });
        return;
      }
      console.error('Error fetching Fargate spend:', awsErrorForLog(error));
      if (failure === 'connection_broken') {
        res.status(502).json(errorResponse(reportError('costs.fargate', error, { context: { org: organizationId } })));
        return;
      }
      res.status(502).json({ success: false, error: 'The Fargate spend breakdown could not be retrieved' });
    }
  }

  /**
   * GET /api/platform/costs/summary
   * The Costs page's month-to-date spend and month-over-month comparison, as
   * the shared evidence sections (cost-context-sections.ts over
   * AIChatContextRepository.gatherCostContext() -- the path AI Reports, the
   * Dashboard AI summary, and Ask AI already use). Like
   * getMonthlySpendWithFallback(), any Cost Explorer success is 'actual' (a
   * real $0 or net-credit month included); this endpoint adds the sections and
   * the month's state (spend.data.monthState, cost-month-state.ts) and the
   * state's reason code (monthStateReason, also when spend has no data). The
   * inventory estimate stays 'estimated', and a missing figure or comparison
   * is a state, never 0 or 0%. `fargateSpendBreakdown: true` only while the
   * Fargate breakdown flag is on (the Costs page's capability bit, L-4).
   */
  async getCostSummary(req: Request, res: Response): Promise<void> {
    const organizationId = (req as any).user?.organizationId;
    if (!organizationId) {
      res.status(401).json({ success: false, error: 'Unauthorized - organization context required' });
      return;
    }

    try {
      const { costs } = await this.costContext.gatherCostContext(organizationId);
      // The sections' scopes name the connected account: last four digits for a non-owner.
      const [spend, monthOverMonth] = scopesFor(req.user?.role, await Promise.all([spendSection(costs, { previousMonth: true }), monthOverMonthSection(costs)]));
      // The month state's reason as a code and words, in every state. A section
      // without data (e.g. DAY1-D17 cost_metric_missing) keeps only its words.
      const monthStateReason = costs.monthState?.reason ?? null;
      // Cost Explorer not-ready fix (F6): only when Cost Explorer isn't enabled or its data isn't
      // ready yet, that code (cost_explorer_not_enabled / cost_explorer_not_ready), also when an
      // inventory estimate stands in (monthStateReason then says estimate_only). The Dashboard,
      // "What this scan covers" and the Infrastructure overview word both as one state. Absent
      // otherwise, so every other response is byte-for-byte what it was.
      const ceCode = costs.costExplorer?.code;
      const notReady = ceCode === 'cost_explorer_not_enabled' || ceCode === 'cost_explorer_not_ready' ? { costExplorerCode: ceCode } : {};
      // Fargate spend UI (review L-4): whether the Costs page may offer the Fargate breakdown. Present, as
      // `fargateSpendBreakdown: true`, only while FARGATE_SPEND_BREAKDOWN_ENABLED is on; absent otherwise, so a
      // flag-off response is byte-for-byte what it was. Reads the flag only: no Cost Explorer request, no query.
      const fargate = fargateSpendBreakdownEnabled() ? { fargateSpendBreakdown: true as const } : {};
      // Review N-3 follow-up: the billing-scope read runs after this response's month to date, so
      // the day's first answer usually has no scope yet. billingScopePending: true (only then; absent
      // otherwise, so every other response is byte-for-byte what it was) tells the page to ask once
      // more; that second answer comes from the backend's caches, with no Cost Explorer request.
      const pending = await billingScopePendingFor(organizationId, costs) ? { billingScopePending: true as const } : {};
      // Present only while the summary shows a consolidated bill whose scope is current.
      const billingScopeAsOf = await billingScopeAsOfFor(organizationId, costs);
      res.json({ success: true, data: { spend, monthOverMonth, monthStateReason, ...notReady, ...fargate, ...pending, ...(billingScopeAsOf ? { billingScopeAsOf } : {}) } });
    } catch (error: any) {
      // The raw failure can carry SQL or AWS detail: server log only.
      console.error('[Stats Controller] Cost summary error:', awsErrorForLog(error));
      res.status(500).json({ success: false, error: 'Failed to load cost summary' });
    }
  }
}
