/**
 * Fargate billed spend breakdown (ECS/Fargate plan item 3, Phase 1a): the
 * feature flag.
 *
 * FARGATE_SPEND_BREAKDOWN_ENABLED is on only when it is exactly "true".
 * Default OFF. While it is off:
 *   - GET /api/platform/costs/fargate answers 503 FARGATE_SPEND_NOT_ENABLED
 *     (after authentication), before any database read or Cost Explorer request;
 *   - AWSCostService.fetchFargateSpend() refuses before it reads anything, so no
 *     other caller can make the extra Cost Explorer request either.
 * Read per call, never at module load, so a restart with a new value is all a
 * change needs.
 */
export const FARGATE_SPEND_BREAKDOWN_ENABLED_ENV = 'FARGATE_SPEND_BREAKDOWN_ENABLED';

export function fargateSpendBreakdownEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[FARGATE_SPEND_BREAKDOWN_ENABLED_ENV] === 'true';
}

/** The error code a caller sees while the flag is off. */
export const FARGATE_SPEND_NOT_ENABLED = 'FARGATE_SPEND_NOT_ENABLED';

/**
 * The short negative cache (fix round M-3). A fill that fails (the 90d read,
 * AssumeRole, the ECS read, a group without the metric) is remembered for this
 * long per organization + connection + period. A read refused past 20 pages
 * (CostExplorerPageCapError) is held longer, for the success cache's 4 h
 * (MONTHLY_COST_CACHE_TTL, founder Q-F7): it will keep failing for the rest of
 * the month, since a month to date only grows.
 * and calls in that window fail at once with FARGATE_SPEND_RECENTLY_FAILED,
 * without any Cost Explorer request. The failure is stored as a time only:
 * never as data, never as $0.
 *
 * 30 minutes bounds any other failing read to 48 fills per UTC day per
 * process, while a fixed role or a transient throttle is retried within half
 * an hour; the 4 h hold bounds the 20-page refusal to 6 × 20 = 120 billed
 * pages (USD 1.20), the cost of a success at 20 pages. A reconnect (a new
 * connection identity) is not held back at all (fargate-spend-build.md §13).
 */
export const FARGATE_SPEND_FAILURE_TTL_MS = 30 * 60 * 1000;

/** The error code of a call refused by the negative cache. */
export const FARGATE_SPEND_RECENTLY_FAILED = 'FARGATE_SPEND_RECENTLY_FAILED';

/**
 * The Cost Explorer SERVICE dimension value the read is filtered to. The same
 * raw string the by-service trend already maps to "ECS"
 * (aws-cost.service.ts SERVICE_DISPLAY_NAMES), and the `servicename` of every
 * product in AWS's public AmazonECS price list (offer version 20261125150250).
 */
export const ECS_COST_EXPLORER_SERVICE = 'Amazon Elastic Container Service';
