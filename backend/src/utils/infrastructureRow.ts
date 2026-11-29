import { lifecycleStateFor } from './resourceLifecycle';

/**
 * How one aws_resources row reads in GET /api/infrastructure.
 *
 * Kept apart from the controller so the state rule below can be tested without a
 * database. The cost shown is not decided here: the controller sends the shared pricing
 * rule's result (services/inventory-cost.ts inventoryCostOfResourceRow, placeholder-costs
 * PR 2), never the stored figure, which for most types is a flat placeholder.
 */

/**
 * The lifecycle state to show for a row, or null when there is none to show
 * (see lifecycleStateFor).
 *
 * An EBS volume's state is AWS's own volume state, as discovery stored it:
 * 'available' means not attached to any instance, 'in-use' means attached. A
 * volume does not run, so it is never reported as 'running' or 'pending'.
 * Every other type keeps the running/stopped/pending reading.
 */
export function infrastructureStatusFor(resourceType: string, storedStatus: string | null | undefined): string | null {
  const state = lifecycleStateFor(resourceType, storedStatus);
  if (state === null) return null;
  const s = state.toLowerCase();
  if (resourceType.toLowerCase() === 'ebs') return s;
  return s === 'available' ||
    s === 'running' ||
    s === 'active' ||
    s === 'in-use'
    ? 'running'
    : s === 'stopped'
      ? 'stopped'
      : 'pending';
}

