/**
 * ECS service state for display (ECS UI follow-up; copy founder-approved Dec 4,
 * review-logs/ecs-fargate/ui-followup-copy.md). Pure. The backend decides the
 * state (backend/src/services/ecs-service-health.ts) and sends codes only; this
 * reads them back, words them, and never infers one. A block this module doesn't
 * recognise (an unknown state, a state with a reason it can't have, an unknown
 * launch type) is ignored, so the row reads exactly as it did before the block
 * existed: never a guess.
 *
 * Two sources send the same codes:
 *   GET /api/cloudwatch/metrics      services[].ecs { state, stateReason, launchType, capacityProviders }
 *   GET /api/observability/resources  rows[].ecs     { state, state_reason, launch_type, capacity_kinds }
 */

export type EcsState = 'running' | 'scaled_to_zero' | 'degraded' | 'deploying' | 'deployment_failed' | 'couldnt_check' | 'deleting' | 'inactive'
export type EcsLaunchType = 'fargate' | 'fargate_spot' | 'ec2' | 'mixed' | 'unknown'
export type EcsCapacityKind = 'fargate' | 'fargate_spot' | 'custom'

export interface EcsView {
  state: EcsState
  stateReason: string
  launchType: EcsLaunchType
  /** The kinds of the capacity providers that place tasks (the backend's ecsPlacingKinds rule). */
  capacityKinds: EcsCapacityKind[]
}

/** Each state's possible reasons, as the backend's rule produces them (EcsStateReason); ecs-service-state-parity.test.ts fails if the two differ. */
export const ECS_STATE_REASONS: Record<EcsState, readonly string[]> = {
  running: ['tasks_meet_desired'],
  scaled_to_zero: ['desired_zero'],
  degraded: ['tasks_below_desired', 'no_tasks_running', 'deployment_tasks_failing'],
  deploying: ['rollout_in_progress', 'deployments_overlapping', 'task_set_stabilizing'],
  deployment_failed: ['rollout_failed'],
  couldnt_check: ['arn_unparsed', 'service_not_found', 'describe_failure', 'api_error', 'status_missing', 'status_unrecognized', 'counts_missing', 'counts_invalid'],
  deleting: ['service_draining'],
  inactive: ['service_inactive'],
}

const LAUNCH_TYPES: readonly EcsLaunchType[] = ['fargate', 'fargate_spot', 'ec2', 'mixed', 'unknown']
const KINDS: readonly EcsCapacityKind[] = ['fargate', 'fargate_spot', 'custom']

const isState = (v: unknown): v is EcsState => typeof v === 'string' && Object.prototype.hasOwnProperty.call(ECS_STATE_REASONS, v)

function viewOf(state: unknown, stateReason: unknown, launchType: unknown, capacityKinds: unknown[]): EcsView | undefined {
  if (!isState(state) || typeof stateReason !== 'string' || !ECS_STATE_REASONS[state].includes(stateReason)) return undefined
  if (typeof launchType !== 'string' || !LAUNCH_TYPES.includes(launchType as EcsLaunchType)) return undefined
  const kinds = capacityKinds.filter((k): k is EcsCapacityKind => typeof k === 'string' && KINDS.includes(k as EcsCapacityKind))
  return { state, stateReason, launchType: launchType as EcsLaunchType, capacityKinds: [...new Set(kinds)] }
}

/** The `ecs` block of a GET /api/cloudwatch/metrics row; undefined when absent or not recognised. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function ecsViewFromMetricsRow(raw: any): EcsView | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const providers: Array<{ kind?: unknown; weight?: unknown; base?: unknown }> = Array.isArray(raw.capacityProviders) ? raw.capacityProviders.filter((p: unknown) => p && typeof p === 'object') : []
  // A provider with weight 0 and base 0 places no tasks; when none places any, every listed one counts.
  // The backend's ecsPlacingKinds rule; ecs-service-state-parity.test.ts fails if the two differ.
  const placing = providers.filter((p) => (typeof p.weight === 'number' && p.weight > 0) || (typeof p.base === 'number' && p.base > 0))
  return viewOf(raw.state, raw.stateReason, raw.launchType, (placing.length > 0 ? placing : providers).map((p) => p.kind))
}

/** The `ecs` block of a GET /api/observability/resources row; undefined when absent or not recognised. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function ecsViewFromObservabilityRow(raw: any): EcsView | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  return viewOf(raw.state, raw.state_reason, raw.launch_type, Array.isArray(raw.capacity_kinds) ? raw.capacity_kinds : [])
}

// ---------------------------------------------------------------- copy

export const ECS_LAUNCH_TYPE_TEXT = {
  fargate: 'Fargate',
  fargate_spot: 'Fargate Spot',
  ec2: 'EC2',
  fargateAndSpot: 'Fargate and Fargate Spot',
  mixed: 'Mixed capacity',
} as const

/** "Fargate", "Fargate Spot", "EC2", "Fargate and Fargate Spot", "Mixed capacity"; null when ECS didn't name one (D3: show nothing). */
export function ecsLaunchTypeText(view: Pick<EcsView, 'launchType' | 'capacityKinds'>): string | null {
  switch (view.launchType) {
    case 'fargate':
    case 'fargate_spot':
    case 'ec2':
      return ECS_LAUNCH_TYPE_TEXT[view.launchType]
    case 'mixed': {
      const kinds = new Set(view.capacityKinds)
      return kinds.size === 2 && kinds.has('fargate') && kinds.has('fargate_spot') ? ECS_LAUNCH_TYPE_TEXT.fargateAndSpot : ECS_LAUNCH_TYPE_TEXT.mixed
    }
    default:
      return null
  }
}

/** Couldn't-check reasons, DevControl's own wording by code (never AWS text). */
export const ECS_COULDNT_CHECK_REASON: Record<string, string> = {
  arn_unparsed: "DevControl couldn't read this service's cluster from its ARN",
  service_not_found: "ECS didn't find this service",
  describe_failure: 'ECS returned an error for this service',
  api_error: "DevControl couldn't reach ECS for this service",
  status_missing: "ECS didn't return the service's status",
  status_unrecognized: "ECS returned a service status DevControl doesn't recognise",
  counts_missing: "ECS didn't return the desired and running task counts",
  counts_invalid: "ECS returned task counts DevControl couldn't read",
}

/** "Couldn't check: {reason}" for a couldn't-check view. */
export const ecsCouldntCheckText = (view: Pick<EcsView, 'stateReason'>) => `Couldn't check: ${ECS_COULDNT_CHECK_REASON[view.stateReason]}`

/** The state labels of both resource check lists (Dashboard section, /admin/monitoring table), and so of the caption. */
export const ECS_LIST_LABEL = {
  running: 'Running',
  deploying: 'Deploying',
  tasks_below_desired: 'Fewer tasks than desired',
  no_tasks_running: 'No tasks running',
  deployment_tasks_failing: 'Deployment tasks failing',
  deployment_failed: 'Deployment failed',
  scaled_to_zero: 'Scaled to zero',
  deleting: 'Being deleted',
  inactive: 'Deleted',
  /** Founder ruling (count-vs-list): a couldn't-check service is listed as Undetermined, as it is counted. */
  couldnt_check: 'Undetermined',
} as const

export function ecsListLabel(view: Pick<EcsView, 'state' | 'stateReason'>): string {
  if (view.state === 'degraded') return ECS_LIST_LABEL[view.stateReason as 'tasks_below_desired' | 'no_tasks_running' | 'deployment_tasks_failing']
  return ECS_LIST_LABEL[view.state]
}

/**
 * The Dashboard's neutral counts (D2): "N scaled to zero" and "N deleted" (being deleted +
 * deleted), each only when > 0, in that order. Shown after "undetermined" wherever it is.
 */
export function ecsNeutralCountParts(counts: { scaledToZero: number; deleted: number }): string[] {
  const parts: string[] = []
  if (counts.scaledToZero > 0) parts.push(`${counts.scaledToZero} scaled to zero`)
  if (counts.deleted > 0) parts.push(`${counts.deleted} deleted`)
  return parts
}

/**
 * The Dashboard's line when every reporting resource is an ECS service scaled to zero or deleted
 * (founder-approved Dec 4): there is a result for each, but nothing running to check, so never
 * "No check results yet". Singular for 1.
 */
export function ecsAllNeutralLine(n: number): string {
  return n === 1
    ? '1 ECS service, scaled to zero or deleted · nothing running to check'
    : `${n} ECS services, all scaled to zero or deleted · nothing running to check`
}

/** The Resource checks info panel's counting note for the neutral states. */
export const ECS_NEUTRAL_COUNTING_NOTE = 'An ECS service scaled to zero or deleted is included in M and shown on its own, never as passing or as an issue.'
