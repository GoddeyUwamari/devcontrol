/**
 * ECS UI follow-up: the shared ECS state module (lib/ecs-service-state.ts). It reads
 * the backend's codes back, words them with the founder-approved copy
 * (review-logs/ecs-fargate/ui-followup-copy.md), and ignores any block it doesn't
 * recognise, so a row never shows a guessed state.
 */
import { describe, expect, it } from 'vitest'
import {
  ECS_COULDNT_CHECK_REASON,
  ecsAllNeutralLine,
  ecsCouldntCheckText,
  ecsLaunchTypeText,
  ecsListLabel,
  ecsNeutralCountParts,
  ecsViewFromMetricsRow,
  ecsViewFromObservabilityRow,
} from '../ecs-service-state'

const metricsBlock = (over: Record<string, unknown> = {}) => ({
  state: 'running', stateReason: 'tasks_meet_desired', launchType: 'fargate', launchTypeUnknownReason: null,
  capacityProviders: [], desiredCount: 2, runningCount: 2, pendingCount: 0, deployment: null, ...over,
})

describe('reading the backend block', () => {
  it('reads every state with each of its reasons', () => {
    const pairs: Array<[string, string]> = [
      ['running', 'tasks_meet_desired'], ['scaled_to_zero', 'desired_zero'],
      ['degraded', 'tasks_below_desired'], ['degraded', 'no_tasks_running'], ['degraded', 'deployment_tasks_failing'],
      ['deploying', 'rollout_in_progress'], ['deploying', 'deployments_overlapping'], ['deploying', 'task_set_stabilizing'],
      ['deployment_failed', 'rollout_failed'], ['deleting', 'service_draining'], ['inactive', 'service_inactive'],
      ...Object.keys(ECS_COULDNT_CHECK_REASON).map((r) => ['couldnt_check', r] as [string, string]),
    ]
    for (const [state, stateReason] of pairs) {
      expect(ecsViewFromMetricsRow(metricsBlock({ state, stateReason }))).toMatchObject({ state, stateReason })
      expect(ecsViewFromObservabilityRow({ state, state_reason: stateReason, launch_type: 'ec2', capacity_kinds: [] })).toMatchObject({ state, stateReason, launchType: 'ec2' })
    }
  })

  it.each([
    ['no block', undefined],
    ['an unknown state', metricsBlock({ state: 'paused' })],
    ['a reason the state cannot have', metricsBlock({ state: 'running', stateReason: 'desired_zero' })],
    ['an unknown couldn\'t-check reason', metricsBlock({ state: 'couldnt_check', stateReason: 'SENTINEL' })],
    ['an unknown launch type', metricsBlock({ launchType: 'external' })],
    ['a non-object', 'running'],
  ])('ignores %s (the row reads as before: never a guess)', (_name, raw) => {
    expect(ecsViewFromMetricsRow(raw)).toBeUndefined()
  })

  it('capacity kinds follow the backend rule: weight-0 providers place no tasks; none placing → all listed', () => {
    const kinds = (capacityProviders: unknown[]) => ecsViewFromMetricsRow(metricsBlock({ launchType: 'mixed', capacityProviders }))!.capacityKinds
    expect(kinds([{ kind: 'fargate', weight: 1, base: 0 }, { kind: 'fargate_spot', weight: 3, base: null }])).toEqual(['fargate', 'fargate_spot'])
    expect(kinds([{ kind: 'fargate', weight: 1, base: null }, { kind: 'fargate_spot', weight: 0, base: 0 }])).toEqual(['fargate'])
    expect(kinds([{ kind: 'fargate_spot', weight: 0, base: 2 }, { kind: 'fargate', weight: 0, base: 0 }])).toEqual(['fargate_spot'])
    expect(kinds([{ kind: 'fargate', weight: 0, base: 0 }, { kind: 'fargate_spot', weight: 0, base: 0 }])).toEqual(['fargate', 'fargate_spot'])
    expect(kinds([{ kind: 'SENTINEL-name', weight: 1 }])).toEqual([])
  })
})

describe('launch type (copy §1; D3: nothing when ECS named none)', () => {
  it.each([
    ['fargate', [], 'Fargate'],
    ['fargate_spot', [], 'Fargate Spot'],
    ['ec2', [], 'EC2'],
    ['mixed', ['fargate', 'fargate_spot'], 'Fargate and Fargate Spot'],
    ['mixed', ['fargate_spot', 'fargate'], 'Fargate and Fargate Spot'],
    ['mixed', ['fargate', 'custom'], 'Mixed capacity'],
    ['unknown', [], null],
    ['unknown', ['custom'], null],
  ] as const)('%s %j → %s', (launchType, capacityKinds, text) => {
    expect(ecsLaunchTypeText({ launchType, capacityKinds: [...capacityKinds] })).toBe(text)
  })
})

describe('list labels (copy §4) and couldn\'t-check reasons (§2.1)', () => {
  it.each([
    ['running', 'tasks_meet_desired', 'Running'],
    ['deploying', 'rollout_in_progress', 'Deploying'],
    ['deploying', 'task_set_stabilizing', 'Deploying'],
    ['degraded', 'tasks_below_desired', 'Fewer tasks than desired'],
    ['degraded', 'no_tasks_running', 'No tasks running'],
    ['degraded', 'deployment_tasks_failing', 'Deployment tasks failing'],
    ['deployment_failed', 'rollout_failed', 'Deployment failed'],
    ['scaled_to_zero', 'desired_zero', 'Scaled to zero'],
    ['deleting', 'service_draining', 'Being deleted'],
    ['inactive', 'service_inactive', 'Deleted'],
    ['couldnt_check', 'counts_missing', 'Undetermined'],
  ] as const)('%s / %s → %s', (state, stateReason, label) => {
    expect(ecsListLabel({ state, stateReason })).toBe(label)
  })

  it.each([
    ['arn_unparsed', "Couldn't check: DevControl couldn't read this service's cluster from its ARN"],
    ['service_not_found', "Couldn't check: ECS didn't find this service"],
    ['describe_failure', "Couldn't check: ECS returned an error for this service"],
    ['api_error', "Couldn't check: DevControl couldn't reach ECS for this service"],
    ['status_missing', "Couldn't check: ECS didn't return the service's status"],
    ['status_unrecognized', "Couldn't check: ECS returned a service status DevControl doesn't recognise"],
    ['counts_missing', "Couldn't check: ECS didn't return the desired and running task counts"],
    ['counts_invalid', "Couldn't check: ECS returned task counts DevControl couldn't read"],
  ])('%s', (stateReason, text) => {
    expect(ecsCouldntCheckText({ stateReason })).toBe(text)
  })

  it('covers exactly the eight couldn\'t-check codes', () => {
    expect(Object.keys(ECS_COULDNT_CHECK_REASON).sort()).toEqual(
      ['api_error', 'arn_unparsed', 'counts_invalid', 'counts_missing', 'describe_failure', 'service_not_found', 'status_missing', 'status_unrecognized'],
    )
  })
})

describe('neutral count parts (D2)', () => {
  it.each([
    [{ scaledToZero: 0, deleted: 0 }, []],
    [{ scaledToZero: 1, deleted: 0 }, ['1 scaled to zero']],
    [{ scaledToZero: 0, deleted: 2 }, ['2 deleted']],
    [{ scaledToZero: 3, deleted: 1 }, ['3 scaled to zero', '1 deleted']],
  ])('%j → %j', (counts, parts) => {
    expect(ecsNeutralCountParts(counts)).toEqual(parts)
  })
})

describe('all scaled to zero or deleted (founder-approved line; singular for 1)', () => {
  it.each([
    [1, '1 ECS service, scaled to zero or deleted · nothing running to check'],
    [2, '2 ECS services, all scaled to zero or deleted · nothing running to check'],
    [12, '12 ECS services, all scaled to zero or deleted · nothing running to check'],
  ])('%i → %s', (n, line) => {
    expect(ecsAllNeutralLine(n)).toBe(line)
  })
})
