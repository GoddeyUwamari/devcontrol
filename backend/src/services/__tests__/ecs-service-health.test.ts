/**
 * ECS service state (ecs-service-health.ts): table-driven over the pure rule, from
 * DescribeServices-shaped responses. Placeholders only; no AWS call.
 */
import {
  ECS_NEUTRAL_STATES,
  ECS_SERVICE_STATES,
  ECS_STATE_REASON_TEXT,
  isEcsNeutralState,
  ecsCouldntCheck,
  ecsLaunchTypeOf,
  evaluateEcsServiceState,
  legacyEcsReasonOf,
  legacyEcsStatusOf,
  type EcsServiceState,
  type EcsStateReason,
} from '../ecs-service-health'

const T0 = new Date('2026-12-01T10:00:00Z')
const T1 = new Date('2026-12-01T11:00:00Z')

const primary = (over: Record<string, unknown> = {}) => ({ status: 'PRIMARY', rolloutState: 'COMPLETED', failedTasks: 0, createdAt: T1, ...over })
const active = (over: Record<string, unknown> = {}) => ({ status: 'ACTIVE', rolloutState: 'COMPLETED', failedTasks: 0, createdAt: T0, ...over })
const svc = (over: Record<string, unknown> = {}) => ({
  status: 'ACTIVE',
  desiredCount: 2,
  runningCount: 2,
  pendingCount: 0,
  launchType: 'FARGATE',
  deployments: [primary()],
  ...over,
})
const one = (service: Record<string, unknown>) => ({ services: [service], failures: [] }) as any

type Row = [name: string, response: any, state: EcsServiceState, reason: EcsStateReason, legacy: string, monitored: boolean]

const TABLE: Row[] = [
  // running
  ['running: 2 of 2, rollout completed', one(svc()), 'running', 'tasks_meet_desired', 'healthy', true],
  ['running: more than desired, no deployment (scale-in settling)', one(svc({ runningCount: 3 })), 'running', 'tasks_meet_desired', 'healthy', true],
  ['running: old failed tasks on a completed rollout', one(svc({ deployments: [primary({ failedTasks: 4 })] })), 'running', 'tasks_meet_desired', 'healthy', true],
  ['running: no deployments returned', one(svc({ deployments: undefined })), 'running', 'tasks_meet_desired', 'healthy', true],

  // scaled to zero: never healthy, never a failure
  ['scaled to zero: desired 0, running 0', one(svc({ desiredCount: 0, runningCount: 0 })), 'scaled_to_zero', 'desired_zero', 'unknown', true],
  ['scaled to zero: desired 0 while 2 tasks are still draining', one(svc({ desiredCount: 0, runningCount: 2 })), 'scaled_to_zero', 'desired_zero', 'unknown', true],
  ['scaled to zero: desired 0 during a deployment', one(svc({ desiredCount: 0, runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' }), active()] })), 'scaled_to_zero', 'desired_zero', 'unknown', true],

  // degraded
  ['degraded: 1 of 2, no deployment in progress', one(svc({ runningCount: 1 })), 'degraded', 'tasks_below_desired', 'degraded', true],
  ['degraded: 1 of 2, no deployments returned', one(svc({ runningCount: 1, deployments: undefined })), 'degraded', 'tasks_below_desired', 'degraded', true],
  ['degraded: 0 of 2, no deployment in progress', one(svc({ runningCount: 0 })), 'degraded', 'no_tasks_running', 'critical', true],
  ['degraded: deployment in progress with failed tasks, 0 of 2', one(svc({ runningCount: 0, deployments: [primary({ rolloutState: 'IN_PROGRESS', failedTasks: 3 })] })), 'degraded', 'deployment_tasks_failing', 'critical', true],
  ['degraded: deployment in progress with failed tasks, 1 of 2', one(svc({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS', failedTasks: 1 })] })), 'degraded', 'deployment_tasks_failing', 'degraded', true],

  // deploying
  ['deploying: rollout in progress, 1 of 2', one(svc({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] })), 'deploying', 'rollout_in_progress', 'degraded', true],
  ['deploying: first deployment of a new service, 0 of 2 (was critical)', one(svc({ runningCount: 0, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] })), 'deploying', 'rollout_in_progress', 'degraded', true],
  // A deployment already at full capacity is Running (founder ruling, 2026-12-03).
  ['running: rollout in progress, 4 of 2 (old and new tasks)', one(svc({ runningCount: 4, deployments: [primary({ rolloutState: 'IN_PROGRESS' }), active()] })), 'running', 'tasks_meet_desired', 'healthy', true],
  ['running: rollout in progress with failed tasks, already at desired', one(svc({ deployments: [primary({ rolloutState: 'IN_PROGRESS', failedTasks: 2 })] })), 'running', 'tasks_meet_desired', 'healthy', true],
  ['deploying: two live deployments, no rolloutState (Classic LB)', one(svc({ runningCount: 1, deployments: [primary({ rolloutState: undefined }), active({ rolloutState: undefined })] })), 'deploying', 'deployments_overlapping', 'degraded', true],
  ['deploying: failed rollout, then a new deployment (latest wins)', one(svc({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' }), active({ rolloutState: 'FAILED', failedTasks: 5 })] })), 'deploying', 'rollout_in_progress', 'degraded', true],
  ['deploying: CODE_DEPLOY, two live task sets', one(svc({ runningCount: 1, deployments: undefined, taskSets: [{ status: 'PRIMARY', stabilityStatus: 'STEADY_STATE' }, { status: 'ACTIVE', stabilityStatus: 'STEADY_STATE' }] })), 'deploying', 'task_set_stabilizing', 'degraded', true],
  ['running: CODE_DEPLOY, one task set stabilizing at 2 of 2', one(svc({ deployments: [], taskSets: [{ status: 'PRIMARY', stabilityStatus: 'STABILIZING' }] })), 'running', 'tasks_meet_desired', 'healthy', true],
  ['deploying: CODE_DEPLOY, one task set stabilizing at 1 of 2', one(svc({ runningCount: 1, deployments: [], taskSets: [{ status: 'PRIMARY', stabilityStatus: 'STABILIZING' }] })), 'deploying', 'task_set_stabilizing', 'degraded', true],

  // deployment failed
  ['deployment failed: latest rollout FAILED at 2 of 2 (was healthy)', one(svc({ deployments: [primary({ rolloutState: 'FAILED', failedTasks: 3 })] })), 'deployment_failed', 'rollout_failed', 'critical', true],
  ['deployment failed: latest FAILED beside an older completed one', one(svc({ deployments: [primary({ rolloutState: 'FAILED' }), active()] })), 'deployment_failed', 'rollout_failed', 'critical', true],
  ['deployment failed: beats desired 0', one(svc({ desiredCount: 0, runningCount: 0, deployments: [primary({ rolloutState: 'FAILED' })] })), 'deployment_failed', 'rollout_failed', 'critical', true],
  ['deployment failed: two PRIMARY entries, the newer one FAILED', one(svc({ deployments: [primary({ rolloutState: 'COMPLETED', createdAt: T0 }), primary({ rolloutState: 'FAILED', createdAt: T1 })] })), 'deployment_failed', 'rollout_failed', 'critical', true],

  // couldn't check: missing or unreadable fields, never defaulted
  ['couldn\'t check: desiredCount missing', one(svc({ desiredCount: undefined })), 'couldnt_check', 'counts_missing', 'unknown', false],
  ['couldn\'t check: runningCount missing', one(svc({ runningCount: undefined })), 'couldnt_check', 'counts_missing', 'unknown', false],
  ['couldn\'t check: both counts missing on an ACTIVE service (was healthy 0/0)', one(svc({ desiredCount: undefined, runningCount: undefined })), 'couldnt_check', 'counts_missing', 'unknown', false],
  ['couldn\'t check: negative count', one(svc({ runningCount: -1 })), 'couldnt_check', 'counts_invalid', 'unknown', false],
  ['couldn\'t check: non-integer count', one(svc({ desiredCount: 1.5 })), 'couldnt_check', 'counts_invalid', 'unknown', false],
  ['couldn\'t check: count as a string', one(svc({ desiredCount: '2' })), 'couldnt_check', 'counts_invalid', 'unknown', false],
  ['couldn\'t check: NaN count', one(svc({ runningCount: Number.NaN })), 'couldnt_check', 'counts_invalid', 'unknown', false],
  ['couldn\'t check: status missing', one(svc({ status: undefined })), 'couldnt_check', 'status_missing', 'unknown', false],
  ['couldn\'t check: status empty', one(svc({ status: '' })), 'couldnt_check', 'status_missing', 'unknown', false],
  ['couldn\'t check: status unrecognized', one(svc({ status: 'PAUSED' })), 'couldnt_check', 'status_unrecognized', 'unknown', false],
  ['couldn\'t check: failures MISSING', { services: [], failures: [{ arn: 'arn:aws:ecs:us-east-1:123456789012:service/example-cluster/example-service', reason: 'MISSING' }] }, 'couldnt_check', 'service_not_found', 'unknown', false],
  ['couldn\'t check: another failure', { services: [svc()], failures: [{ reason: 'SOMETHING_ELSE' }] }, 'couldnt_check', 'describe_failure', 'unknown', false],
  ['couldn\'t check: no service returned', { services: [], failures: [] }, 'couldnt_check', 'service_not_found', 'unknown', false],
  ['couldn\'t check: services and failures absent', {}, 'couldnt_check', 'service_not_found', 'unknown', false],

  // lifecycle: a deleted service is neutral (founder ruling 2), never a failure
  ['deleting: DRAINING, tasks still stopping', one(svc({ status: 'DRAINING', desiredCount: 0, runningCount: 1 })), 'deleting', 'service_draining', 'unknown', true],
  ['deleting: DRAINING with counts still at 2 of 2', one(svc({ status: 'DRAINING' })), 'deleting', 'service_draining', 'unknown', true],
  ['deleting: DRAINING beats a failed rollout', one(svc({ status: 'DRAINING', deployments: [primary({ rolloutState: 'FAILED' })] })), 'deleting', 'service_draining', 'unknown', true],
  ['inactive: INACTIVE', one(svc({ status: 'INACTIVE', desiredCount: 0, runningCount: 0 })), 'inactive', 'service_inactive', 'unknown', true],
  ['inactive: INACTIVE with counts missing', one(svc({ status: 'INACTIVE', desiredCount: undefined, runningCount: undefined })), 'inactive', 'service_inactive', 'unknown', true],
]

describe('evaluateEcsServiceState: states', () => {
  it.each(TABLE)('%s', (_name, response, state, reason, legacy, monitored) => {
    const detail = evaluateEcsServiceState(response)
    expect(detail.state).toBe(state)
    expect(detail.stateReason).toBe(reason)
    expect(legacyEcsStatusOf(detail)).toEqual({ status: legacy, monitored })
  })

  it('the table covers every state', () => {
    expect(new Set(TABLE.map((row) => row[2]))).toEqual(new Set(ECS_SERVICE_STATES))
  })

  it('the API-free couldn\'t-check paths (unparsed ARN, API error) read as couldn\'t check, unmonitored', () => {
    for (const reason of ['arn_unparsed', 'api_error'] as const) {
      const detail = ecsCouldntCheck(reason)
      expect(detail).toMatchObject({ state: 'couldnt_check', stateReason: reason, desiredCount: null, runningCount: null, deployment: null })
      expect(legacyEcsStatusOf(detail)).toEqual({ status: 'unknown', monitored: false })
    }
  })
})

describe('regression: "healthy when scaled to zero" (pre-state mapping)', () => {
  it.each([
    ['desired 0 / running 0', { desiredCount: 0, runningCount: 0 }],
    ['desired 0 / running 2 (draining)', { desiredCount: 0, runningCount: 2 }],
    ['counts missing (were read as 0 / 0)', { desiredCount: undefined, runningCount: undefined }],
  ])('%s is never healthy and never a failure', (_name, counts) => {
    const { status } = legacyEcsStatusOf(evaluateEcsServiceState(one(svc(counts))))
    expect(status).toBe('unknown')
  })
})

describe('neutral states (founder ruling 2): scaled to zero, deleting, inactive', () => {
  it('are exactly these three', () => {
    expect([...ECS_NEUTRAL_STATES].sort()).toEqual(['deleting', 'inactive', 'scaled_to_zero'])
    for (const state of ECS_SERVICE_STATES) expect(isEcsNeutralState(state)).toBe(ECS_NEUTRAL_STATES.has(state))
    expect(isEcsNeutralState(undefined)).toBe(false)
  })

  it.each([
    ['DRAINING (was degraded)', { status: 'DRAINING', desiredCount: 0, runningCount: 1 }],
    ['INACTIVE (was down)', { status: 'INACTIVE', desiredCount: 0, runningCount: 0 }],
  ])('a deleted service, %s, is neither healthy nor any failure status, and still monitored', (_name, fields) => {
    expect(legacyEcsStatusOf(evaluateEcsServiceState(one(svc(fields))))).toEqual({ status: 'unknown', monitored: true })
  })

  it('every non-neutral state is unchanged by the ruling', () => {
    const legacy = (fields: Record<string, unknown>) => legacyEcsStatusOf(evaluateEcsServiceState(one(svc(fields)))).status
    expect(legacy({})).toBe('healthy')
    expect(legacy({ runningCount: 1 })).toBe('degraded')
    expect(legacy({ deployments: [primary({ rolloutState: 'FAILED' })] })).toBe('critical')
  })
})

describe('founder ruling: a deployment already at full capacity is Running', () => {
  it.each([
    ['rolling update, 2 of 2', { deployments: [primary({ rolloutState: 'IN_PROGRESS' }), active()] }, 'deployments'],
    ['rolling update, 4 of 2 (old and new tasks)', { runningCount: 4, deployments: [primary({ rolloutState: 'IN_PROGRESS' }), active()] }, 'deployments'],
    ['Classic LB overlap, 2 of 2', { deployments: [primary({ rolloutState: undefined }), active({ rolloutState: undefined })] }, 'deployments'],
    ['CODE_DEPLOY, two live task sets at 2 of 2', { deployments: undefined, taskSets: [{ status: 'PRIMARY', stabilityStatus: 'STEADY_STATE' }, { status: 'ACTIVE', stabilityStatus: 'STEADY_STATE' }] }, 'task_sets'],
  ])('%s: Running, reason null, the deployment still reported in progress', (_name, fields, source) => {
    const detail = evaluateEcsServiceState(one(svc(fields)))
    expect(detail.state).toBe('running')
    expect(detail.stateReason).toBe('tasks_meet_desired')
    expect(detail.deployment).toMatchObject({ source, inProgress: true })
    expect(legacyEcsStatusOf(detail)).toEqual({ status: 'healthy', monitored: true })
    expect(legacyEcsReasonOf(detail)).toBeNull()
  })

  it('one task below desired during the same deployment is Deploying', () => {
    const detail = evaluateEcsServiceState(one(svc({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' }), active()] })))
    expect(detail.state).toBe('deploying')
    expect(legacyEcsStatusOf(detail)).toEqual({ status: 'degraded', monitored: true })
  })
})

describe('one neutral list: the legacy status reads ECS_NEUTRAL_STATES, the list the screens use', () => {
  const detailIn = (state: EcsServiceState) => ({ ...ecsCouldntCheck('api_error'), state, desiredCount: 2, runningCount: 1 })

  it('for every state, legacy unknown-and-monitored holds exactly when the state is in the shared list', () => {
    for (const state of ECS_SERVICE_STATES) {
      const neutralInLegacy = JSON.stringify(legacyEcsStatusOf(detailIn(state))) === JSON.stringify({ status: 'unknown', monitored: true })
      expect([state, neutralInLegacy]).toEqual([state, isEcsNeutralState(state)])
    }
  })

  it('a state added to the shared list becomes neutral in the legacy status too (no second list)', () => {
    const shared = ECS_NEUTRAL_STATES as Set<EcsServiceState>
    for (const state of ECS_SERVICE_STATES.filter((s) => !ECS_NEUTRAL_STATES.has(s))) {
      expect(legacyEcsStatusOf(detailIn(state))).not.toEqual({ status: 'unknown', monitored: true })
      shared.add(state)
      try {
        expect([state, legacyEcsStatusOf(detailIn(state))]).toEqual([state, { status: 'unknown', monitored: true }])
      } finally {
        shared.delete(state)
      }
    }
    expect([...ECS_NEUTRAL_STATES].sort()).toEqual(['deleting', 'inactive', 'scaled_to_zero'])
  })
})

describe('evaluateEcsServiceState: evidence it returns', () => {
  it('counts, pending and deployment evidence as read', () => {
    const detail = evaluateEcsServiceState(one(svc({ runningCount: 1, pendingCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS', failedTasks: 0 }), active()] })))
    expect(detail).toEqual({
      state: 'deploying',
      stateReason: 'rollout_in_progress',
      launchType: 'fargate',
      launchTypeUnknownReason: null,
      capacityProviders: [],
      desiredCount: 2,
      runningCount: 1,
      pendingCount: 1,
      deployment: { source: 'deployments', inProgress: true, primaryRolloutState: 'in_progress', primaryFailedTasks: 0, activeDeployments: 2 },
    })
  })

  it('a missing pendingCount is null, never 0, and does not change the state', () => {
    const detail = evaluateEcsServiceState(one(svc({ pendingCount: undefined })))
    expect(detail.state).toBe('running')
    expect(detail.pendingCount).toBeNull()
  })

  it('an unknown rolloutState value is not read as any state', () => {
    const detail = evaluateEcsServiceState(one(svc({ runningCount: 1, deployments: [primary({ rolloutState: 'SOMETHING_NEW' })] })))
    expect(detail.deployment).toMatchObject({ primaryRolloutState: null, inProgress: false })
    expect(detail.state).toBe('degraded')
  })

  it('unreadable counts are returned as null, not as the bad value', () => {
    const detail = evaluateEcsServiceState(one(svc({ runningCount: -1 })))
    expect(detail.runningCount).toBeNull()
    expect(detail.desiredCount).toBe(2)
  })
})

describe('ecsLaunchTypeOf', () => {
  const cp = (capacityProvider: string | undefined, weight?: number, base?: number) => ({ capacityProvider, weight, base })
  it.each([
    ['launchType FARGATE', { launchType: 'FARGATE' }, 'fargate', null],
    ['launchType EC2', { launchType: 'EC2' }, 'ec2', null],
    ['launchType EXTERNAL', { launchType: 'EXTERNAL' }, 'unknown', 'unrecognized'],
    ['launchType MANAGED_INSTANCES', { launchType: 'MANAGED_INSTANCES' }, 'unknown', 'unrecognized'],
    ['a launchType added later', { launchType: 'SOMETHING_NEW' }, 'unknown', 'unrecognized'],
    ['nothing returned', {}, 'unknown', 'not_returned'],
    ['empty strategy, launchType FARGATE', { capacityProviderStrategy: [], launchType: 'FARGATE' }, 'fargate', null],
    ['FARGATE provider only', { capacityProviderStrategy: [cp('FARGATE', 1)] }, 'fargate', null],
    ['FARGATE_SPOT provider only', { capacityProviderStrategy: [cp('FARGATE_SPOT', 1)] }, 'fargate_spot', null],
    ['FARGATE + FARGATE_SPOT', { capacityProviderStrategy: [cp('FARGATE', 1, 1), cp('FARGATE_SPOT', 3)] }, 'mixed', null],
    ['FARGATE base only + FARGATE_SPOT weight', { capacityProviderStrategy: [cp('FARGATE', 0, 1), cp('FARGATE_SPOT', 1)] }, 'mixed', null],
    ['FARGATE_SPOT at weight 0 places nothing', { capacityProviderStrategy: [cp('FARGATE', 1), cp('FARGATE_SPOT', 0, 0)] }, 'fargate', null],
    ['custom provider only (EC2 ASG or Managed Instances)', { capacityProviderStrategy: [cp('example-asg-provider', 1)] }, 'unknown', 'custom_capacity_provider'],
    ['custom + FARGATE', { capacityProviderStrategy: [cp('example-asg-provider', 1), cp('FARGATE', 1)] }, 'mixed', null],
    ['the strategy wins over launchType', { capacityProviderStrategy: [cp('FARGATE_SPOT', 1)], launchType: 'EC2' }, 'fargate_spot', null],
    ['unnamed strategy entries are ignored', { capacityProviderStrategy: [cp(undefined, 1)], launchType: 'EC2' }, 'ec2', null],
    ['all weights 0: every listed provider counts', { capacityProviderStrategy: [cp('FARGATE', 0), cp('FARGATE_SPOT', 0)] }, 'mixed', null],
  ])('%s', (_name, input, launchType, unknownReason) => {
    const result = ecsLaunchTypeOf(input as any)
    expect(result.launchType).toBe(launchType)
    expect(result.launchTypeUnknownReason).toBe(unknownReason)
  })

  it('reports each provider by kind, weight and base; custom names are never returned', () => {
    const result = ecsLaunchTypeOf({ capacityProviderStrategy: [cp('FARGATE', 1, 2), cp('FARGATE_SPOT', 3), cp('example-asg-provider', 1)] } as any)
    expect(result.capacityProviders).toEqual([
      { kind: 'fargate', weight: 1, base: 2 },
      { kind: 'fargate_spot', weight: 3, base: null },
      { kind: 'custom', weight: 1, base: null },
    ])
    expect(JSON.stringify(result)).not.toContain('example-asg-provider')
  })

  it('a service in a couldn\'t-check state still reports its launch type', () => {
    expect(evaluateEcsServiceState(one(svc({ desiredCount: undefined, launchType: 'EC2' }))).launchType).toBe('ec2')
  })
})

describe('no AWS text is returned (S-1)', () => {
  const SENTINEL = 'AWS-TEXT-SENTINEL'
  it.each([
    ['failures[].reason', { services: [], failures: [{ arn: `arn:${SENTINEL}`, reason: `${SENTINEL} reason`, detail: `${SENTINEL} detail` }] }],
    ['rolloutStateReason on a failed rollout', one(svc({ deployments: [primary({ rolloutState: 'FAILED', rolloutStateReason: `${SENTINEL} circuit breaker` })] }))],
    ['rolloutStateReason in progress', one(svc({ deployments: [primary({ rolloutState: 'IN_PROGRESS', rolloutStateReason: `${SENTINEL} started` })] }))],
    ['service events', one(svc({ events: [{ id: 'x', message: `${SENTINEL} has reached a steady state.` }] }))],
    ['a custom capacity provider name', one(svc({ capacityProviderStrategy: [{ capacityProvider: `${SENTINEL}-provider`, weight: 1 }] }))],
    ['an unrecognized status value', one(svc({ status: `${SENTINEL}_STATUS` }))],
    ['an unrecognized launch type value', one(svc({ launchType: `${SENTINEL}_TYPE` }))],
  ])('%s', (_name, response) => {
    const detail = evaluateEcsServiceState(response as any)
    expect(JSON.stringify(detail)).not.toContain(SENTINEL)
    expect(legacyEcsReasonOf(detail) ?? '').not.toContain(SENTINEL)
  })
})

describe('legacyEcsReasonOf', () => {
  it('is null for a running service and DevControl wording otherwise', () => {
    expect(legacyEcsReasonOf(evaluateEcsServiceState(one(svc())))).toBeNull()
    expect(legacyEcsReasonOf(evaluateEcsServiceState(one(svc({ runningCount: 1 }))))).toBe('Running 1 of 2 desired tasks')
    expect(legacyEcsReasonOf(evaluateEcsServiceState(one(svc({ runningCount: 0, deployments: [primary({ rolloutState: 'IN_PROGRESS', failedTasks: 2 })] }))))).toBe(
      'Running 0 of 2 desired tasks; tasks in the current deployment are failing'
    )
    expect(legacyEcsReasonOf(evaluateEcsServiceState(one(svc({ desiredCount: 0, runningCount: 0 }))))).toBe(ECS_STATE_REASON_TEXT.desired_zero)
    expect(legacyEcsReasonOf(evaluateEcsServiceState(one(svc({ deployments: [primary({ rolloutState: 'FAILED' })] }))))).toBe(ECS_STATE_REASON_TEXT.rollout_failed)
  })

  it.each([
    ['rolling update, 1 of 2', { runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] }, 'A deployment is in progress (1 of 2 tasks running)'],
    ['new service, 0 of 3', { desiredCount: 3, runningCount: 0, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] }, 'A deployment is in progress (0 of 3 tasks running)'],
    ['Classic LB overlap, 1 of 2', { runningCount: 1, deployments: [primary({ rolloutState: undefined }), active({ rolloutState: undefined })] }, 'A deployment is in progress (1 of 2 tasks running)'],
    ['CODE_DEPLOY, 1 of 2', { runningCount: 1, deployments: undefined, taskSets: [{ status: 'PRIMARY', stabilityStatus: 'STABILIZING' }] }, 'A deployment is in progress (1 of 2 tasks running)'],
  ])('a deployment below desired keeps its counts in the reason: %s', (_name, fields, reason) => {
    const detail = evaluateEcsServiceState(one(svc(fields)))
    expect(detail.state).toBe('deploying')
    expect(legacyEcsReasonOf(detail)).toBe(reason)
  })

  it('keeps the pre-state wording for the cases that existed before', () => {
    expect(ECS_STATE_REASON_TEXT.arn_unparsed).toBe('Could not determine cluster/service from resource ARN')
    expect(ECS_STATE_REASON_TEXT.service_not_found).toBe('ECS service not found')
    expect(ECS_STATE_REASON_TEXT.api_error).toBe('Failed to reach the ECS API for this service')
    expect(ECS_STATE_REASON_TEXT.service_inactive).toBe('ECS service is inactive')
    // Reworded: AWS uses DRAINING only for a service being deleted.
    expect(ECS_STATE_REASON_TEXT.service_draining).toBe('ECS service is being deleted (its tasks are draining)')
    expect(ECS_STATE_REASON_TEXT.no_tasks_running).toBe('No tasks running for a service with a nonzero desired count')
  })
})
