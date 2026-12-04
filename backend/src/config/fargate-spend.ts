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
 * The Cost Explorer SERVICE dimension value the read is filtered to. The same
 * raw string the by-service trend already maps to "ECS"
 * (aws-cost.service.ts SERVICE_DISPLAY_NAMES), and the `servicename` of every
 * product in AWS's public AmazonECS price list (offer version 20261125150250).
 */
export const ECS_COST_EXPLORER_SERVICE = 'Amazon Elastic Container Service';
