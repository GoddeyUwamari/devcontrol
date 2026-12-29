/**
 * lib/ecs-service-state.ts keeps its own copy of two backend rules
 * (backend/src/services/ecs-service-health.ts): the reasons each state can have, and
 * which capacity providers place tasks. These tests run the backend's own code beside
 * the copy and fail when either side changes alone. A reason the frontend doesn't know
 * drops the row's whole block, so a counted service would silently go unlisted.
 */
import { describe, expect, it } from 'vitest'
import {
  ECS_SERVICE_STATES,
  ECS_STATE_REASON_TEXT,
  ecsCouldntCheck,
  ecsPlacingKinds,
  evaluateEcsServiceState,
  type EcsCapacityProvider,
  type EcsServiceHealthDetail,
} from '../../backend/src/services/ecs-service-health'
import { ECS_COULDNT_CHECK_REASON, ECS_STATE_REASONS, ecsViewFromMetricsRow } from '../ecs-service-state'

type Response = Parameters<typeof evaluateEcsServiceState>[0]
const service = (over: Record<string, unknown> = {}) =>
  evaluateEcsServiceState({ services: [{ status: 'ACTIVE', desiredCount: 2, runningCount: 2, launchType: 'FARGATE', ...over }], failures: [] } as Response)
const primary = (over: Record<string, unknown>) => ({ status: 'PRIMARY', ...over })

/** The backend's own verdicts, at least one per reason. */
const VERDICTS: EcsServiceHealthDetail[] = [
  ecsCouldntCheck('arn_unparsed'),
  ecsCouldntCheck('api_error'),
  evaluateEcsServiceState({ services: [], failures: [{ reason: 'MISSING' }] } as Response),
  evaluateEcsServiceState({ services: [], failures: [{ reason: 'OTHER' }] } as Response),
  service({ status: undefined }),
  service({ status: 'PAUSED' }),
  service({ desiredCount: undefined }),
  service({ runningCount: -1 }),
  service({ status: 'INACTIVE', desiredCount: 0, runningCount: 0 }),
  service({ status: 'DRAINING', desiredCount: 0, runningCount: 1 }),
  service({ deployments: [primary({ rolloutState: 'FAILED' })] }),
  service({ desiredCount: 0, runningCount: 0 }),
  service({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] }),
  service({ runningCount: 1, deployments: [primary({}), { status: 'ACTIVE' }] }),
  service({ runningCount: 1, taskSets: [primary({ stabilityStatus: 'STABILIZING' })] }),
  service({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS', failedTasks: 1 })] }),
  service({ runningCount: 0 }),
  service({ runningCount: 1 }),
  service(),
]

const sorted = (values: Iterable<string>) => [...values].sort()

describe('state reasons: the frontend copy and the backend agree', () => {
  it('the same states, and the same reasons in all', () => {
    expect(sorted(Object.keys(ECS_STATE_REASONS))).toEqual(sorted(ECS_SERVICE_STATES))
    expect(sorted(Object.values(ECS_STATE_REASONS).flat())).toEqual(sorted(Object.keys(ECS_STATE_REASON_TEXT)))
  })

  it('every couldn\'t-check reason has its wording', () => {
    expect(sorted(Object.keys(ECS_COULDNT_CHECK_REASON))).toEqual(sorted(ECS_STATE_REASONS.couldnt_check))
  })

  it('the verdicts above cover every backend reason', () => {
    expect(sorted(new Set(VERDICTS.map((v) => v.stateReason)))).toEqual(sorted(Object.keys(ECS_STATE_REASON_TEXT)))
  })

  it.each(VERDICTS.map((v) => [v.state, v.stateReason, v] as const))('%s / %s: the block the backend sends is read, not dropped', (state, stateReason, verdict) => {
    expect(ecsViewFromMetricsRow(verdict)).toMatchObject({ state, stateReason })
  })
})

describe('capacity providers that place tasks: the frontend copy and ecsPlacingKinds agree', () => {
  const PROVIDERS: EcsCapacityProvider[] = (['fargate', 'fargate_spot', 'custom'] as const).flatMap((kind) =>
    [null, 0, 1].flatMap((weight) => [null, 0, 2].map((base) => ({ kind, weight, base }))),
  )
  const STRATEGIES = [[], ...PROVIDERS.map((p) => [p]), ...PROVIDERS.flatMap((a) => PROVIDERS.map((b) => [a, b]))]

  it('for every strategy of up to two providers, over every kind and weight/base null, 0 or set', () => {
    const differ = STRATEGIES.filter((capacityProviders) => {
      const view = ecsViewFromMetricsRow({ state: 'running', stateReason: 'tasks_meet_desired', launchType: 'mixed', capacityProviders })
      return JSON.stringify(view?.capacityKinds) !== JSON.stringify(ecsPlacingKinds(capacityProviders))
    })
    expect(STRATEGIES).toHaveLength(1 + 27 + 27 * 27)
    expect(differ).toEqual([])
  })
})
