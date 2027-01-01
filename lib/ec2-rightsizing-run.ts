/**
 * What one cost analysis run's EC2 rightsizing check did (C4b-on ON-7): the one rule every page uses for
 * text about a run. It reads the RUN's own record, never the connection's state now. A check that only
 * completed is not enough: an account state (Compute Optimizer off, an unsupported Region, ...) completes
 * without AWS's records ever being read.
 *
 *   ran         AWS's records were read, or the scan found no running instance
 *   incomplete  AWS answered, but may still be analysing the account
 *   not_read    AWS's records were not read, and nothing failed
 *   failed      the check couldn't run
 *   unproven    no state, or one this page doesn't know: never read as `ran`
 */
export type RightsizingRunClass = 'ran' | 'incomplete' | 'not_read' | 'failed' | 'unproven'

/** backend RightsizingCheckState; ran + incomplete = RIGHTSIZING_STATE_RAN there (ec2-rightsizing-run.test.ts). */
const CLASS_OF_STATE: Readonly<Record<string, RightsizingRunClass>> = {
  checked: 'ran',
  no_instances: 'ran',
  active_not_ready: 'incomplete',
  not_enrolled: 'not_read',
  enrollment_pending: 'not_read',
  enrollment_failed: 'not_read',
  not_available_in_region: 'not_read',
  update_connection: 'not_read',
  not_capable: 'not_read',
}

/** The class of a recorded state (CostRunResult.ec2RightsizingState, or a check's ec2_rightsizing.state). */
export function rightsizingStateClass(state: unknown): RightsizingRunClass {
  return typeof state === 'string' && Object.prototype.hasOwnProperty.call(CLASS_OF_STATE, state) ? CLASS_OF_STATE[state] : 'unproven'
}

interface RunCheck {
  rule_id: string | null
  issue: string
  outcome: 'complete' | 'failed'
  ec2_rightsizing?: { state?: unknown }
}

/** The class of a run's rightsizing check; null when the run has none (not on the plan, or not switched on). */
export function rightsizingRunClass(checks: readonly RunCheck[] | null | undefined): RightsizingRunClass | null {
  // By rule or by issue, as the backend finds it: a recorded rule_id can be null.
  const check = checks?.find((entry) => entry.rule_id === 'ec2_rightsizing' || entry.issue === 'EC2 Rightsizing')
  if (!check) return null
  return check.outcome === 'failed' ? 'failed' : rightsizingStateClass(check.ec2_rightsizing?.state)
}
