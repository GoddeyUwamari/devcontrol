/**
 * ECS service state, read from one ecs:DescribeServices response (the call
 * evaluateEcsService() in cloudwatch.service.ts already makes). Pure: no AWS
 * call, no I/O. Every state needs its own evidence in the response; a field
 * that is missing or can't be read is "couldn't check", never a default.
 *
 * States, highest precedence first:
 *   couldnt_check      the service, its status or its task counts could not be read
 *   inactive           AWS status INACTIVE (the service was deleted); neutral
 *   deleting           AWS status DRAINING (deleted; its tasks are being stopped); neutral
 *   deployment_failed  the PRIMARY (latest) deployment's rolloutState is FAILED
 *                      (the deployment circuit breaker stopped it)
 *   scaled_to_zero     desired count 0: neutral, never "running", never a failure, even
 *                      while tasks are still stopping (running > 0)
 *   deploying          a deployment is in progress (PRIMARY rolloutState
 *                      IN_PROGRESS, more than one PRIMARY/ACTIVE deployment, or
 *                      (CODE_DEPLOY/EXTERNAL) a task set STABILIZING or more than one
 *                      PRIMARY/ACTIVE task set) and running < desired
 *   degraded           running < desired outside a deployment, or during one while
 *                      the PRIMARY deployment reports failed tasks
 *   running            desired > 0 and running >= desired, nothing above. This includes
 *                      a deployment in progress that is already at full capacity
 *                      (founder ruling, 2026-12-03): a routine rolling deploy reads
 *                      Running, not Deploying; `deployment.inProgress` still says so
 *
 * Launch type comes from the service's capacityProviderStrategy when it has one,
 * else its launchType. A custom capacity provider can be an EC2 Auto Scaling
 * group or ECS Managed Instances, which this response can't tell apart, so a
 * service on custom providers only is "unknown" (custom_capacity_provider).
 *
 * Nothing here returns AWS text (failures[].reason, rolloutStateReason, events,
 * capacity provider names): only codes and DevControl's own wording below.
 */
import type { CapacityProviderStrategyItem, Deployment, DescribeServicesCommandOutput, Service, TaskSet } from '@aws-sdk/client-ecs'

export type EcsServiceState =
  | 'running'
  | 'scaled_to_zero'
  | 'degraded'
  | 'deploying'
  | 'deployment_failed'
  | 'couldnt_check'
  | 'deleting'
  | 'inactive'

export const ECS_SERVICE_STATES: readonly EcsServiceState[] = [
  'running', 'scaled_to_zero', 'degraded', 'deploying', 'deployment_failed', 'couldnt_check', 'deleting', 'inactive',
]

export type EcsStateReason =
  // couldnt_check
  | 'arn_unparsed'
  | 'service_not_found'
  | 'describe_failure'
  | 'api_error'
  | 'status_missing'
  | 'status_unrecognized'
  | 'counts_missing'
  | 'counts_invalid'
  // inactive / deleting
  | 'service_inactive'
  | 'service_draining'
  // deployment_failed
  | 'rollout_failed'
  // scaled_to_zero
  | 'desired_zero'
  // deploying
  | 'rollout_in_progress'
  | 'deployments_overlapping'
  | 'task_set_stabilizing'
  // degraded
  | 'deployment_tasks_failing'
  | 'no_tasks_running'
  | 'tasks_below_desired'
  // running
  | 'tasks_meet_desired'

export type EcsLaunchType = 'fargate' | 'fargate_spot' | 'ec2' | 'mixed' | 'unknown'
export type EcsLaunchTypeUnknownReason = 'not_returned' | 'custom_capacity_provider' | 'unrecognized'
export type EcsCapacityProviderKind = 'fargate' | 'fargate_spot' | 'custom'

export interface EcsCapacityProvider {
  kind: EcsCapacityProviderKind
  weight: number | null
  base: number | null
}

export interface EcsDeploymentEvidence {
  // Where deployment state was read from: the rolling-update deployments, or task sets
  // (CODE_DEPLOY / EXTERNAL deployment controllers).
  source: 'deployments' | 'task_sets'
  inProgress: boolean
  // The PRIMARY deployment's rolloutState; null when AWS didn't return one (task sets,
  // a Classic Load Balancer, or no PRIMARY deployment).
  primaryRolloutState: 'completed' | 'in_progress' | 'failed' | null
  primaryFailedTasks: number | null
  // PRIMARY + ACTIVE deployments (or task sets): more than one means tasks are being replaced.
  activeDeployments: number
}

/** The `ecs` block on an ECS row of CloudWatchServiceHealth (additive API field). */
export interface EcsServiceHealthDetail {
  state: EcsServiceState
  stateReason: EcsStateReason
  launchType: EcsLaunchType
  launchTypeUnknownReason: EcsLaunchTypeUnknownReason | null
  // The service's capacity provider strategy, provider names reduced to their kind.
  capacityProviders: EcsCapacityProvider[]
  desiredCount: number | null
  runningCount: number | null
  pendingCount: number | null
  deployment: EcsDeploymentEvidence | null
}

/** DevControl's own wording per reason (the legacy `reason` field). Never AWS text. */
export const ECS_STATE_REASON_TEXT: Record<EcsStateReason, string> = {
  arn_unparsed: 'Could not determine cluster/service from resource ARN',
  service_not_found: 'ECS service not found',
  describe_failure: 'ECS reported a failure describing this service',
  api_error: 'Failed to reach the ECS API for this service',
  status_missing: 'ECS did not return a status for this service',
  status_unrecognized: 'Unrecognized ECS service status',
  counts_missing: 'ECS did not return the desired and running task counts',
  counts_invalid: 'ECS returned task counts that could not be read',
  service_inactive: 'ECS service is inactive',
  service_draining: 'ECS service is being deleted (its tasks are draining)',
  rollout_failed: 'The latest deployment failed to roll out',
  desired_zero: 'Scaled to zero: the desired task count is 0',
  rollout_in_progress: 'A deployment is in progress',
  deployments_overlapping: 'A deployment is in progress',
  task_set_stabilizing: 'A deployment is in progress',
  deployment_tasks_failing: 'Tasks in the current deployment are failing',
  no_tasks_running: 'No tasks running for a service with a nonzero desired count',
  tasks_below_desired: 'Running fewer tasks than desired',
  tasks_meet_desired: 'Running the desired number of tasks',
}

type DescribeResponse = Pick<DescribeServicesCommandOutput, 'services' | 'failures'>

const count = (value: unknown): number | null | 'invalid' => {
  if (value === undefined || value === null) return null
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 'invalid'
}

const optionalCount = (value: unknown): number | null => {
  const c = count(value)
  return c === 'invalid' ? null : c
}

const isList = <T>(value: T[] | undefined): value is T[] => Array.isArray(value)

function providerKind(name: string): EcsCapacityProviderKind {
  if (name === 'FARGATE') return 'fargate'
  if (name === 'FARGATE_SPOT') return 'fargate_spot'
  return 'custom'
}

/**
 * The kinds of the providers that place tasks, in strategy order, each once. A provider with
 * weight 0 and base 0 places no tasks, so it doesn't make a strategy mixed; when none places
 * any, every listed provider counts. The one rule behind `mixed` and the kinds a page names.
 */
export function ecsPlacingKinds(capacityProviders: readonly EcsCapacityProvider[]): EcsCapacityProviderKind[] {
  const placing = capacityProviders.filter((p) => (p.weight ?? 0) > 0 || (p.base ?? 0) > 0)
  return [...new Set((placing.length > 0 ? placing : capacityProviders).map((p) => p.kind))]
}

/** Launch type from the strategy (when the service has one) or launchType, as returned. */
export function ecsLaunchTypeOf(svc: Pick<Service, 'launchType' | 'capacityProviderStrategy'>): Pick<EcsServiceHealthDetail, 'launchType' | 'launchTypeUnknownReason' | 'capacityProviders'> {
  const strategy: CapacityProviderStrategyItem[] = isList(svc.capacityProviderStrategy) ? svc.capacityProviderStrategy : []
  const capacityProviders: EcsCapacityProvider[] = strategy
    .filter((item) => typeof item?.capacityProvider === 'string' && item.capacityProvider.length > 0)
    .map((item) => ({ kind: providerKind(item.capacityProvider as string), weight: optionalCount(item.weight), base: optionalCount(item.base) }))

  if (capacityProviders.length > 0) {
    const kinds = new Set(ecsPlacingKinds(capacityProviders))
    if (kinds.size > 1) return { launchType: 'mixed', launchTypeUnknownReason: null, capacityProviders }
    const [kind] = [...kinds]
    if (kind === 'custom') return { launchType: 'unknown', launchTypeUnknownReason: 'custom_capacity_provider', capacityProviders }
    return { launchType: kind, launchTypeUnknownReason: null, capacityProviders }
  }

  if (svc.launchType === 'FARGATE') return { launchType: 'fargate', launchTypeUnknownReason: null, capacityProviders }
  if (svc.launchType === 'EC2') return { launchType: 'ec2', launchTypeUnknownReason: null, capacityProviders }
  // EXTERNAL (ECS Anywhere), MANAGED_INSTANCES, and any value added later.
  if (svc.launchType !== undefined && svc.launchType !== null) return { launchType: 'unknown', launchTypeUnknownReason: 'unrecognized', capacityProviders }
  return { launchType: 'unknown', launchTypeUnknownReason: 'not_returned', capacityProviders }
}

const ROLLOUT: Record<string, EcsDeploymentEvidence['primaryRolloutState']> = {
  COMPLETED: 'completed',
  IN_PROGRESS: 'in_progress',
  FAILED: 'failed',
}

const isLive = (status: string | undefined) => status === 'PRIMARY' || status === 'ACTIVE'

/** Deployment state from deployments[] (rolling update) or taskSets[] (CODE_DEPLOY / EXTERNAL). */
export function ecsDeploymentEvidenceOf(svc: Pick<Service, 'deployments' | 'taskSets'>): EcsDeploymentEvidence | null {
  const deployments: Deployment[] = isList(svc.deployments) ? svc.deployments : []
  if (deployments.length > 0) {
    const primaries = deployments.filter((d) => d?.status === 'PRIMARY')
    // ECS has one PRIMARY deployment; if a response ever carried two, the newest is the latest.
    const primary = primaries.reduce<Deployment | undefined>((latest, d) => {
      if (!latest) return d
      const a = latest.createdAt instanceof Date ? latest.createdAt.getTime() : -Infinity
      const b = d.createdAt instanceof Date ? d.createdAt.getTime() : -Infinity
      return b > a ? d : latest
    }, undefined)
    const primaryRolloutState = primary?.rolloutState !== undefined ? (ROLLOUT[primary.rolloutState] ?? null) : null
    const activeDeployments = deployments.filter((d) => isLive(d?.status)).length
    return {
      source: 'deployments',
      inProgress: primaryRolloutState === 'in_progress' || activeDeployments > 1,
      primaryRolloutState,
      primaryFailedTasks: primary ? optionalCount(primary.failedTasks) : null,
      activeDeployments,
    }
  }

  const taskSets: TaskSet[] = isList(svc.taskSets) ? svc.taskSets : []
  if (taskSets.length > 0) {
    const live = taskSets.filter((t) => isLive(t?.status))
    return {
      source: 'task_sets',
      inProgress: live.length > 1 || taskSets.some((t) => t?.stabilityStatus === 'STABILIZING'),
      primaryRolloutState: null,
      primaryFailedTasks: null,
      activeDeployments: live.length,
    }
  }
  return null
}


/** A couldn't-check detail for a service DevControl could not read at all (no response to judge). */
export function ecsCouldntCheck(reason: 'arn_unparsed' | 'api_error' | 'service_not_found' | 'describe_failure'): EcsServiceHealthDetail {
  return {
    state: 'couldnt_check',
    stateReason: reason,
    launchType: 'unknown',
    launchTypeUnknownReason: 'not_returned',
    capacityProviders: [],
    desiredCount: null,
    runningCount: null,
    pendingCount: null,
    deployment: null,
  }
}

/** The service's state from one DescribeServices response for one service. */
export function evaluateEcsServiceState(response: DescribeResponse): EcsServiceHealthDetail {
  const failures = isList(response.failures) ? response.failures : []
  if (failures.length > 0) {
    // failures[].reason is read only to classify it, never returned: MISSING is AWS's
    // code for a service that doesn't exist.
    return ecsCouldntCheck(failures[0]?.reason === 'MISSING' ? 'service_not_found' : 'describe_failure')
  }
  const svc = isList(response.services) ? response.services[0] : undefined
  if (!svc) return ecsCouldntCheck('service_not_found')

  const launch = ecsLaunchTypeOf(svc)
  const desired = count(svc.desiredCount)
  const running = count(svc.runningCount)
  const pendingCount = optionalCount(svc.pendingCount)
  const deployment = ecsDeploymentEvidenceOf(svc)
  const base = {
    ...launch,
    desiredCount: desired === 'invalid' ? null : desired,
    runningCount: running === 'invalid' ? null : running,
    pendingCount,
    deployment,
  }
  const result = (state: EcsServiceState, stateReason: EcsStateReason): EcsServiceHealthDetail => ({ state, stateReason, ...base })

  if (svc.status === undefined || svc.status === null || svc.status === '') return result('couldnt_check', 'status_missing')
  if (svc.status === 'INACTIVE') return result('inactive', 'service_inactive')
  if (svc.status === 'DRAINING') return result('deleting', 'service_draining')
  if (svc.status !== 'ACTIVE') return result('couldnt_check', 'status_unrecognized')

  if (desired === 'invalid' || running === 'invalid') return result('couldnt_check', 'counts_invalid')
  if (desired === null || running === null) return result('couldnt_check', 'counts_missing')

  if (deployment?.primaryRolloutState === 'failed') return result('deployment_failed', 'rollout_failed')
  if (desired === 0) return result('scaled_to_zero', 'desired_zero')

  if (deployment?.inProgress) {
    if (running < desired && (deployment.primaryFailedTasks ?? 0) > 0) return result('degraded', 'deployment_tasks_failing')
    // Already at full capacity: Running (founder ruling). The deployment evidence still
    // carries inProgress: true.
    if (running >= desired) return result('running', 'tasks_meet_desired')
    const why: EcsStateReason =
      deployment.source === 'task_sets' ? 'task_set_stabilizing'
        : deployment.primaryRolloutState === 'in_progress' ? 'rollout_in_progress'
          : 'deployments_overlapping'
    return result('deploying', why)
  }
  if (running === 0) return result('degraded', 'no_tasks_running')
  if (running < desired) return result('degraded', 'tasks_below_desired')
  return result('running', 'tasks_meet_desired')
}

export type LegacyStatus = 'healthy' | 'degraded' | 'critical' | 'down' | 'unknown'

/**
 * The neutral states (founder ruling 2, 2026-12-03): nothing is meant to run, so the
 * service is neither passing nor failing. Scaled to zero (desired 0), and a service that
 * was deleted (DRAINING: its tasks are stopping; INACTIVE: gone). Operational Health
 * reads them as stopped, Services Intelligence as not running.
 */
const NEUTRAL_STATES = ['scaled_to_zero', 'deleting', 'inactive'] as const satisfies readonly EcsServiceState[]
export type EcsNeutralState = (typeof NEUTRAL_STATES)[number]
export const ECS_NEUTRAL_STATES: ReadonlySet<EcsServiceState> = new Set<EcsServiceState>(NEUTRAL_STATES)

export function isEcsNeutralState(state: EcsServiceState | undefined): state is EcsNeutralState {
  return state !== undefined && ECS_NEUTRAL_STATES.has(state)
}

/**
 * The legacy `status` / `monitored` pair for existing consumers. Changed from the
 * pre-state mapping only where that answer was wrong: scaled to zero and unreadable
 * counts were "healthy"; a failed rollout was "healthy"; a deployment starting from 0
 * running was "critical"; a deleted service (DRAINING / INACTIVE) was degraded / down;
 * an unrecognised status was "unknown" but monitored (now not monitored, like every
 * other couldn't-check row). Everything else keeps its old value.
 */
export function legacyEcsStatusOf(detail: EcsServiceHealthDetail): { status: LegacyStatus; monitored: boolean } {
  // Neutral: neither a passing nor a failing check, still a live control-plane read.
  // Read from ECS_NEUTRAL_STATES, the one list the evaluator's `stopped` evidence
  // (Operational Health) and Services Intelligence also use; no state is listed again here.
  if (isEcsNeutralState(detail.state)) return { status: 'unknown', monitored: true }
  const running = detail.runningCount ?? 0
  switch (detail.state) {
    case 'running':
      return { status: 'healthy', monitored: true }
    case 'degraded':
      return { status: running === 0 ? 'critical' : 'degraded', monitored: true }
    case 'deploying':
      // Deploying is below desired by definition (a deployment at full capacity is
      // Running), so it is degraded, never critical: a deployment starting from 0
      // running is expected, not an outage.
      return { status: 'degraded', monitored: true }
    case 'deployment_failed':
      return { status: 'critical', monitored: true }
    case 'couldnt_check':
    default:
      // Includes status_unrecognized (e.g. a status AWS adds later). Not monitored (no
      // live signal), but the fleet counts still show it as undetermined on the
      // Dashboard: see isCouldntCheckRow (couldnt-check-row.ts) / fleetHealthOf in cloudwatch.service.ts.
      return { status: 'unknown', monitored: false }
  }
}

/** The legacy `reason` line: DevControl's wording, with counts DevControl read. */
export function legacyEcsReasonOf(detail: EcsServiceHealthDetail): string | null {
  if (detail.state === 'running') return null
  if (detail.state === 'deploying') {
    // Counts are proven non-null for deploying (couldn't check returns earlier).
    return `${ECS_STATE_REASON_TEXT[detail.stateReason]} (${detail.runningCount} of ${detail.desiredCount} tasks running)`
  }
  if (detail.stateReason === 'tasks_below_desired' || detail.stateReason === 'deployment_tasks_failing') {
    const counts = `Running ${detail.runningCount} of ${detail.desiredCount} desired tasks`
    return detail.stateReason === 'tasks_below_desired' ? counts : `${counts}; ${ECS_STATE_REASON_TEXT.deployment_tasks_failing.toLowerCase()}`
  }
  return ECS_STATE_REASON_TEXT[detail.stateReason]
}
