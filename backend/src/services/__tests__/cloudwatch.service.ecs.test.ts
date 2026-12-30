/**
 * ECS service health through the evaluator (CloudWatchService.evaluateEcsService) and
 * the consumers that read its row: the API contract of the row (legacy fields kept,
 * `ecs` added), the evidence Operational Health judges from, and the Services
 * Intelligence / AI mapping. A real ECSClient with `send` replaced; no AWS call, no
 * database. Placeholder identifiers only.
 */
import { ECSClient } from '@aws-sdk/client-ecs'
import { CloudWatchService, fleetHealthOf, type CloudWatchServiceHealth } from '../cloudwatch.service'
import { ECS_SERVICE_STATES, isEcsNeutralState } from '../ecs-service-health'
import { observabilityRowFor, type EvidenceSink, type InventoryView, type RowContext } from '../observability-states'
import { resourceHealthFrom } from '../resource-health'

const ACCOUNT = '123456789012'
const ARN = `arn:aws:ecs:us-east-1:${ACCOUNT}:service/example-cluster/example-service`
const SWEEP = new Date('2026-12-01T10:00:00.000Z')
const NO_NEUTRAL = { scaledToZero: 0, deleting: 0, inactive: 0 }

const resource = {
  id: '00000000-0000-4000-8000-0000000000e1',
  resource_id: 'example-service',
  resource_name: 'example-service',
  resource_type: 'ecs' as const,
  resource_arn: ARN,
  region: 'us-east-1',
  status: 'unknown',
  metadata: { source: 'resource-explorer', service: 'ecs' },
}

const ctx: RowContext = { accountId: ACCOUNT, region: 'us-east-1', rangeLabel: '1h', sweepAt: SWEEP, blockFailed: false, stored: undefined }

const primary = (over: Record<string, unknown> = {}) => ({ status: 'PRIMARY', rolloutState: 'COMPLETED', failedTasks: 0, ...over })
const svc = (over: Record<string, unknown> = {}) => ({
  status: 'ACTIVE',
  desiredCount: 2,
  runningCount: 2,
  pendingCount: 0,
  launchType: 'FARGATE',
  deployments: [primary()],
  ...over,
})

function clientReturning(result: unknown | Error): { client: ECSClient; send: jest.Mock } {
  const send = jest.fn(async () => {
    if (result instanceof Error) throw result
    return result
  })
  const client = new ECSClient({ region: 'us-east-1' })
  ;(client as any).send = send
  return { client, send }
}

async function evaluate(result: unknown | Error, over: Partial<typeof resource> = {}) {
  const service = new CloudWatchService()
  const { client, send } = clientReturning(result)
  const evidence: EvidenceSink = new Map()
  const row: CloudWatchServiceHealth = await (service as any).evaluateEcsService(client, { ...resource, ...over }, evidence)
  const inv: InventoryView = { ...resource, ...over }
  return { row, send, evidence: evidence.get(resource.id), ohRow: observabilityRowFor(inv, row, evidence.get(resource.id), ctx) }
}

const LEGACY_KEYS = ['resourceId', 'resourceDbId', 'resourceSortName', 'name', 'description', 'resourceType', 'status', 'uptime', 'responseTimeMs', 'errorRate', 'critical', 'monitored', 'reason']
const ECS_KEYS = ['state', 'stateReason', 'launchType', 'launchTypeUnknownReason', 'capacityProviders', 'desiredCount', 'runningCount', 'pendingCount', 'deployment'].sort()

describe('evaluateEcsService: API contract of the row', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}))
  afterEach(() => jest.restoreAllMocks())

  it('makes exactly the existing DescribeServices call, and nothing else', async () => {
    const { send } = await evaluate({ services: [svc()], failures: [] })
    expect(send).toHaveBeenCalledTimes(1)
    const command = send.mock.calls[0][0]
    expect(command.constructor.name).toBe('DescribeServicesCommand')
    expect(command.input).toEqual({ cluster: 'example-cluster', services: ['example-service'] })
  })

  it('a running service keeps every legacy field and value, with `ecs` added alongside', async () => {
    const { row } = await evaluate({ services: [svc()], failures: [] })
    expect(row).toEqual({
      resourceId: 'example-service',
      resourceDbId: resource.id,
      resourceSortName: 'example-service',
      name: 'example-service',
      description: 'ECS · example-cluster',
      resourceType: 'ecs',
      status: 'healthy',
      uptime: null,
      responseTimeMs: null,
      errorRate: null,
      critical: false,
      monitored: true,
      reason: null,
      signals: { desiredCount: 2, runningCount: 2, pendingCount: 0 },
      metrics: [
        { label: 'Running', value: 2 },
        { label: 'Desired', value: 2 },
        { label: 'Pending', value: 0 },
      ],
      ecs: {
        state: 'running',
        stateReason: 'tasks_meet_desired',
        launchType: 'fargate',
        launchTypeUnknownReason: null,
        capacityProviders: [],
        desiredCount: 2,
        runningCount: 2,
        pendingCount: 0,
        deployment: { source: 'deployments', inProgress: false, primaryRolloutState: 'completed', primaryFailedTasks: 0, activeDeployments: 1 },
      },
    })
  })

  it.each([
    ['running', { services: [svc()], failures: [] }],
    ['scaled to zero', { services: [svc({ desiredCount: 0, runningCount: 0 })], failures: [] }],
    ['deploying', { services: [svc({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] })], failures: [] }],
    ['deployment failed', { services: [svc({ deployments: [primary({ rolloutState: 'FAILED' })] })], failures: [] }],
    ['couldn\'t check (counts missing)', { services: [svc({ desiredCount: undefined })], failures: [] }],
    ['couldn\'t check (not found)', { services: [], failures: [{ reason: 'MISSING' }] }],
    ['couldn\'t check (API error)', Object.assign(new Error('boom'), { name: 'InternalError' })],
  ])('%s: every legacy key is present with its legacy type, and `ecs` has the documented keys', async (_name, result) => {
    const { row } = await evaluate(result)
    for (const key of LEGACY_KEYS) expect(row).toHaveProperty(key)
    expect(['healthy', 'degraded', 'critical', 'down', 'unknown']).toContain(row.status)
    expect(typeof row.monitored).toBe('boolean')
    expect(row.reason === null || typeof row.reason === 'string').toBe(true)
    expect(Object.keys(row.ecs!).sort()).toEqual(ECS_KEYS)
  })

  it('an old-format ARN is couldn\'t check, with no AWS call', async () => {
    const { row, send, evidence, ohRow } = await evaluate({}, { resource_arn: `arn:aws:ecs:us-east-1:${ACCOUNT}:service/example-service` })
    expect(send).not.toHaveBeenCalled()
    expect(row).toMatchObject({ status: 'unknown', monitored: false, description: 'ECS service', reason: 'Could not determine cluster/service from resource ARN' })
    expect(row.ecs).toMatchObject({ state: 'couldnt_check', stateReason: 'arn_unparsed' })
    expect(evidence).toMatchObject({ queries: {}, unsupported: true })
    expect(ohRow).toMatchObject({ check_status: 'unknown', unknown_reason: 'not_supported' })
  })

  it('an API error is couldn\'t check; Operational Health still reports the failed query', async () => {
    const { row, evidence, ohRow } = await evaluate(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))
    expect(row).toMatchObject({ status: 'unknown', monitored: false, reason: 'Failed to reach the ECS API for this service' })
    expect(row.ecs).toMatchObject({ state: 'couldnt_check', stateReason: 'api_error' })
    expect(row.signals).toBeUndefined()
    expect(row.metrics).toBeUndefined()
    expect(evidence).toMatchObject({ queries: { describe: 'access_denied' }, unsupported: false })
    expect(ohRow).toMatchObject({ check_status: 'unknown', unknown_reason: 'access_denied' })
  })

  it('a failure entry never returns its AWS reason text', async () => {
    const { row } = await evaluate({ services: [], failures: [{ arn: ARN, reason: 'AWS-TEXT-SENTINEL', detail: 'AWS-TEXT-SENTINEL detail' }] })
    expect(row.reason).toBe('ECS reported a failure describing this service')
    expect(JSON.stringify(row)).not.toContain('AWS-TEXT-SENTINEL')
  })

  it('rollout reasons and service events are never returned', async () => {
    const { row } = await evaluate({
      services: [svc({ deployments: [primary({ rolloutState: 'FAILED', rolloutStateReason: 'AWS-TEXT-SENTINEL circuit breaker' })], events: [{ message: 'AWS-TEXT-SENTINEL event' }] })],
      failures: [],
    })
    expect(row.ecs!.state).toBe('deployment_failed')
    expect(JSON.stringify(row)).not.toContain('AWS-TEXT-SENTINEL')
  })

  it('missing counts are couldn\'t check: no fabricated 0 in signals or metrics', async () => {
    const { row, evidence, ohRow } = await evaluate({ services: [svc({ desiredCount: undefined, runningCount: undefined })], failures: [] })
    expect(row).toMatchObject({ status: 'unknown', monitored: false, reason: 'ECS did not return the desired and running task counts' })
    expect(row.signals).toBeUndefined()
    expect(row.metrics).toBeUndefined()
    expect(evidence).toMatchObject({ queries: { describe: 'complete' }, unsupported: true })
    expect(ohRow.check_status).toBe('unknown')
  })

  it('a missing pendingCount drops the Pending metric instead of showing 0', async () => {
    const { row } = await evaluate({ services: [svc({ pendingCount: undefined })], failures: [] })
    expect(row.metrics).toEqual([{ label: 'Running', value: 2 }, { label: 'Desired', value: 2 }])
    expect(row.signals).toEqual({ desiredCount: 2, runningCount: 2, pendingCount: null })
  })
})

describe('regression: scaled to zero was "healthy" (Operational Health Passing, Dashboard no issues, SI passing)', () => {
  it.each([
    ['desired 0 / running 0', { desiredCount: 0, runningCount: 0 }],
    ['desired 0 / running 2 (still draining)', { desiredCount: 0, runningCount: 2 }],
  ])('%s', async (_name, counts) => {
    const { row, evidence, ohRow } = await evaluate({ services: [svc(counts)], failures: [] })
    // Legacy row: neither healthy nor any failure status, still a live control-plane read.
    expect(row.status).toBe('unknown')
    expect(row.monitored).toBe(true)
    expect(row.ecs!.state).toBe('scaled_to_zero')
    expect(row.reason).toBe('Scaled to zero: the desired task count is 0')
    // Operational Health: neutral "stopped", never passing, never failing.
    expect(evidence).toMatchObject({ stopped: true, unsupported: false })
    expect(ohRow.check_status).toBe('stopped')
    expect(ohRow.metrics.map((m) => [m.label, m.value])).toEqual([['Running', counts.runningCount], ['Desired', 0], ['Pending', 0]])
    // Services Intelligence / AI context: not running, never passing.
    const health = resourceHealthFrom({ type: 'ecs', lifecycleState: 'unknown', metadataType: null }, { capturedAt: SWEEP.toISOString() }, row)
    expect(health.state).toBe('no_signal')
    expect(health.reasons).toEqual([{ kind: 'not_running' }])
  })
})

describe('founder ruling 2: a deleted service (DRAINING / INACTIVE) is neutral like scaled to zero', () => {
  it.each([
    ['DRAINING', { status: 'DRAINING', desiredCount: 0, runningCount: 1 }, 'deleting', 'ECS service is being deleted (its tasks are draining)'],
    ['INACTIVE', { status: 'INACTIVE', desiredCount: 0, runningCount: 0 }, 'inactive', 'ECS service is inactive'],
  ])('%s', async (_name, fields, state, reason) => {
    const { row, evidence, ohRow } = await evaluate({ services: [svc(fields)], failures: [] })
    expect(row).toMatchObject({ status: 'unknown', monitored: true, reason })
    expect(row.ecs!.state).toBe(state)
    expect(evidence).toMatchObject({ queries: { describe: 'complete' }, stopped: true, unsupported: false })
    expect(ohRow.check_status).toBe('stopped')
    const health = resourceHealthFrom({ type: 'ecs', lifecycleState: 'unknown', metadataType: null }, { capturedAt: SWEEP.toISOString() }, row)
    expect(health.state).toBe('no_signal')
    expect(health.reasons).toEqual([{ kind: 'not_running' }])
  })
})

describe('Operational Health and SI verdicts per state (through the unchanged consumers)', () => {
  const si = (row: CloudWatchServiceHealth) => resourceHealthFrom({ type: 'ecs', lifecycleState: 'unknown', metadataType: null }, { capturedAt: SWEEP.toISOString() }, row).state
  it.each([
    ['running', svc(), 'passing', 'checks_passing'],
    ['degraded 1 of 2', svc({ runningCount: 1 }), 'needs_attention', 'check_failing'],
    ['degraded 0 of 2', svc({ runningCount: 0 }), 'failing', 'check_failing'],
    ['deployment in progress at desired (Running)', svc({ runningCount: 3, deployments: [primary({ rolloutState: 'IN_PROGRESS' }), { status: 'ACTIVE' }] }), 'passing', 'checks_passing'],
    ['deploying below desired', svc({ runningCount: 0, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] }), 'needs_attention', 'check_failing'],
    ['deployment failed', svc({ deployments: [primary({ rolloutState: 'FAILED' })] }), 'failing', 'check_failing'],
    ['couldn\'t check', svc({ runningCount: undefined }), 'unknown', 'no_signal'],
    ['scaled to zero', svc({ desiredCount: 0, runningCount: 0 }), 'stopped', 'no_signal'],
    ['deleting (was needs_attention / check_failing)', svc({ status: 'DRAINING' }), 'stopped', 'no_signal'],
    ['inactive (was failing / no_signal)', svc({ status: 'INACTIVE' }), 'stopped', 'no_signal'],
  ])('%s', async (_name, service, ohStatus, siState) => {
    const { row, ohRow } = await evaluate({ services: [service], failures: [] })
    expect(ohRow.check_status).toBe(ohStatus)
    expect(si(row)).toBe(siState)
  })
})

describe('founder ruling: a routine rolling deploy at full capacity reads Running, not Deploying', () => {
  it('desired 2, running 4 (old and new tasks), PRIMARY IN_PROGRESS', async () => {
    const { row, evidence, ohRow } = await evaluate({
      services: [svc({ runningCount: 4, deployments: [primary({ rolloutState: 'IN_PROGRESS' }), { status: 'ACTIVE', rolloutState: 'COMPLETED' }] })],
      failures: [],
    })
    expect(row).toMatchObject({ status: 'healthy', monitored: true, reason: null })
    expect(row.ecs).toMatchObject({
      state: 'running',
      stateReason: 'tasks_meet_desired',
      deployment: { inProgress: true, primaryRolloutState: 'in_progress', activeDeployments: 2 },
    })
    expect(evidence).not.toHaveProperty('stopped')
    expect(ohRow.check_status).toBe('passing')
  })

  it('the same deploy at 1 of 2 is Deploying, with the counts in the reason', async () => {
    const { row, ohRow } = await evaluate({
      services: [svc({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' }), { status: 'ACTIVE', rolloutState: 'COMPLETED' }] })],
      failures: [],
    })
    expect(row).toMatchObject({ status: 'degraded', monitored: true, reason: 'A deployment is in progress (1 of 2 tasks running)' })
    expect(row.ecs!.state).toBe('deploying')
    expect(ohRow.check_status).toBe('needs_attention')
  })
})

describe('founder ruling (N-2): an ECS service in couldn\'t check is counted as undetermined on the Dashboard, never discovered only', () => {
  // The Dashboard (lib/resource-checks.ts checkCountsFrom) derives
  // undetermined = monitored - healthy - degraded - critical - down from healthSummary.
  const undetermined = (h: ReturnType<typeof fleetHealthOf>['healthSummary']) => Math.max(0, h.monitored - h.healthy - h.degraded - h.critical - h.down)

  it('PAUSED (unrecognised status): couldn\'t check, and counted as undetermined', async () => {
    const { row, evidence, ohRow } = await evaluate({ services: [svc({ status: 'PAUSED' })], failures: [] })
    expect(row).toMatchObject({ status: 'unknown', monitored: false, reason: 'Unrecognized ECS service status' })
    expect(row.ecs).toMatchObject({ state: 'couldnt_check', stateReason: 'status_unrecognized' })
    expect(row.signals).toBeUndefined()
    expect(row.metrics).toBeUndefined()
    expect(evidence).toMatchObject({ queries: { describe: 'complete' }, unsupported: true })
    expect(ohRow).toMatchObject({ check_status: 'unknown', unknown_reason: 'not_supported' })
    const health = resourceHealthFrom({ type: 'ecs', lifecycleState: 'unknown', metadataType: null }, { capturedAt: SWEEP.toISOString() }, row)
    // EKS health truth (EKS-7, Dec 7): the same couldn't-check path as EKS, fixed together;
    // was 'no_telemetry' (the check ran and couldn't conclude: undetermined, not no telemetry).
    expect(health).toMatchObject({ state: 'no_signal', reasons: [{ kind: 'undetermined' }] })

    const { row: running } = await evaluate({ services: [svc()], failures: [] })
    const fleet = fleetHealthOf([running, row])
    expect(fleet.healthSummary).toEqual({ total: 2, healthy: 1, degraded: 0, critical: 0, down: 0, monitored: 2, ecs: NO_NEUTRAL })
    expect(undetermined(fleet.healthSummary)).toBe(1)
    // Undetermined only: never a failure, so the overall status is unchanged.
    expect(fleet.systemStatus).toBe('healthy')
  })

  it.each([
    ['status missing', { services: [svc({ status: undefined })], failures: [] }, 'status_missing'],
    ['counts missing', { services: [svc({ desiredCount: undefined })], failures: [] }, 'counts_missing'],
    ['counts unreadable', { services: [svc({ runningCount: -1 })], failures: [] }, 'counts_invalid'],
    ['service not found', { services: [], failures: [{ reason: 'MISSING' }] }, 'service_not_found'],
    ['another describe failure', { services: [], failures: [{ reason: 'OTHER' }] }, 'describe_failure'],
    ['API error', Object.assign(new Error('denied'), { name: 'AccessDeniedException' }), 'api_error'],
  ])('%s: counted as undetermined', async (_name, result, reason) => {
    const { row } = await evaluate(result)
    expect(row.ecs).toMatchObject({ state: 'couldnt_check', stateReason: reason })
    const fleet = fleetHealthOf([row])
    expect(fleet.healthSummary).toEqual({ total: 1, healthy: 0, degraded: 0, critical: 0, down: 0, monitored: 1, ecs: NO_NEUTRAL })
    expect(undetermined(fleet.healthSummary)).toBe(1)
    expect(fleet.systemStatus).toBe('healthy')
  })

  it('an old-format ARN (no call made) is counted as undetermined too', async () => {
    const { row } = await evaluate({}, { resource_arn: `arn:aws:ecs:us-east-1:${ACCOUNT}:service/example-service` })
    expect(row.ecs!.stateReason).toBe('arn_unparsed')
    expect(undetermined(fleetHealthOf([row]).healthSummary)).toBe(1)
  })

  it('scoped to ECS couldn\'t check: other unmonitored rows stay discovered only', () => {
    const fleet = fleetHealthOf([
      { status: 'unknown', monitored: false, resourceType: 'eks' },
      { status: 'unknown', monitored: false, resourceType: 'ec2' },
      { status: 'unknown', monitored: false, resourceType: 'ecs' },
    ])
    expect(fleet.healthSummary).toEqual({ total: 3, healthy: 0, degraded: 0, critical: 0, down: 0, monitored: 0, ecs: NO_NEUTRAL })
  })
})

describe('one neutral list: evidence, Operational Health, SI, the legacy status and healthSummary.ecs agree for every state', () => {
  const RESPONSE_PER_STATE: Record<string, unknown> = {
    running: svc(),
    scaled_to_zero: svc({ desiredCount: 0, runningCount: 0 }),
    degraded: svc({ runningCount: 1 }),
    deploying: svc({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] }),
    deployment_failed: svc({ deployments: [primary({ rolloutState: 'FAILED' })] }),
    couldnt_check: svc({ status: 'PAUSED' }),
    deleting: svc({ status: 'DRAINING' }),
    inactive: svc({ status: 'INACTIVE' }),
  }

  it('covers every state', () => {
    expect(Object.keys(RESPONSE_PER_STATE).sort()).toEqual([...ECS_SERVICE_STATES].sort())
  })

  it.each([...ECS_SERVICE_STATES])('%s', async (state) => {
    const { row, evidence, ohRow } = await evaluate({ services: [RESPONSE_PER_STATE[state]], failures: [] })
    expect(row.ecs!.state).toBe(state)
    const neutral = isEcsNeutralState(state)
    const health = resourceHealthFrom({ type: 'ecs', lifecycleState: 'unknown', metadataType: null }, { capturedAt: SWEEP.toISOString() }, row)
    // In exactly one of healthSummary.ecs's counts when neutral, in none otherwise.
    const counted = Object.values(fleetHealthOf([row]).healthSummary.ecs).reduce((sum, n) => sum + n, 0)
    expect(counted).toBe(neutral ? 1 : 0)
    expect({
      legacyNeutral: row.status === 'unknown' && row.monitored === true,
      stoppedEvidence: evidence?.stopped === true,
      ohStopped: ohRow.check_status === 'stopped',
      siNotRunning: health.state === 'no_signal' && health.reasons.some((r) => r.kind === 'not_running'),
    }).toEqual({ legacyNeutral: neutral, stoppedEvidence: neutral, ohStopped: neutral, siNotRunning: neutral })
  })
})

describe('ECS UI follow-up (founder D5a): healthSummary.ecs counts the neutral states, so the Dashboard shows them on their own', () => {
  const undetermined = (h: ReturnType<typeof fleetHealthOf>['healthSummary']) =>
    Math.max(0, h.monitored - h.healthy - h.degraded - h.critical - h.down - h.ecs.scaledToZero - h.ecs.deleting - h.ecs.inactive)

  it('one service per state: each neutral state in its own count; the counts add up to monitored', async () => {
    const responses = [
      svc(),
      svc({ desiredCount: 0, runningCount: 0 }),
      svc({ desiredCount: 0, runningCount: 2 }),
      svc({ status: 'DRAINING' }),
      svc({ status: 'INACTIVE' }),
      svc({ runningCount: 1 }),
      svc({ runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] }),
      svc({ deployments: [primary({ rolloutState: 'FAILED' })] }),
      svc({ status: 'PAUSED' }),
    ]
    const rows = await Promise.all(responses.map(async (r) => (await evaluate({ services: [r], failures: [] })).row))
    const { healthSummary: h, systemStatus } = fleetHealthOf(rows)
    expect(h).toEqual({ total: 9, healthy: 1, degraded: 2, critical: 1, down: 0, monitored: 9, ecs: { scaledToZero: 2, deleting: 1, inactive: 1 } })
    // Couldn't check (PAUSED) is the one undetermined service; no neutral state is in it.
    expect(undetermined(h)).toBe(1)
    expect(systemStatus).toBe('critical')
  })

  it('counts only monitored ECS rows in that state: other types and unmonitored rows never', () => {
    const neutral = { state: 'scaled_to_zero' } as CloudWatchServiceHealth['ecs']
    const { healthSummary: h } = fleetHealthOf([
      { status: 'unknown', monitored: true, resourceType: 'ecs', ecs: neutral },
      { status: 'unknown', monitored: false, resourceType: 'ecs', ecs: neutral },
      { status: 'unknown', monitored: true, resourceType: 'eks', ecs: neutral },
      { status: 'unknown', monitored: true, resourceType: 'ecs' },
    ])
    expect(h.ecs).toEqual({ scaledToZero: 1, deleting: 0, inactive: 0 })
    expect(h.monitored).toBe(3)
  })

  it('an empty fleet reports zeros, never a missing key', () => {
    expect(fleetHealthOf([]).healthSummary.ecs).toEqual(NO_NEUTRAL)
  })
})

describe('ECS UI follow-up (founder D5b): the Operational Health row carries the ECS state and launch type, codes only', () => {
  it.each([
    ['running on Fargate', svc(), { state: 'running', state_reason: 'tasks_meet_desired', launch_type: 'fargate', capacity_kinds: [] }],
    ['scaled to zero', svc({ desiredCount: 0, runningCount: 0 }), { state: 'scaled_to_zero', state_reason: 'desired_zero', launch_type: 'fargate', capacity_kinds: [] }],
    ['deleting', svc({ status: 'DRAINING' }), { state: 'deleting', state_reason: 'service_draining', launch_type: 'fargate', capacity_kinds: [] }],
    ['inactive', svc({ status: 'INACTIVE' }), { state: 'inactive', state_reason: 'service_inactive', launch_type: 'fargate', capacity_kinds: [] }],
    ['deploying on EC2', svc({ launchType: 'EC2', runningCount: 1, deployments: [primary({ rolloutState: 'IN_PROGRESS' })] }), { state: 'deploying', state_reason: 'rollout_in_progress', launch_type: 'ec2', capacity_kinds: [] }],
    ['degraded', svc({ runningCount: 0 }), { state: 'degraded', state_reason: 'no_tasks_running', launch_type: 'fargate', capacity_kinds: [] }],
    ['deployment failed', svc({ deployments: [primary({ rolloutState: 'FAILED' })] }), { state: 'deployment_failed', state_reason: 'rollout_failed', launch_type: 'fargate', capacity_kinds: [] }],
    ['couldn\'t check', svc({ desiredCount: undefined }), { state: 'couldnt_check', state_reason: 'counts_missing', launch_type: 'fargate', capacity_kinds: [] }],
    [
      'mixed Fargate and Fargate Spot',
      svc({ launchType: undefined, capacityProviderStrategy: [{ capacityProvider: 'FARGATE', weight: 1 }, { capacityProvider: 'FARGATE_SPOT', weight: 3 }] }),
      { state: 'running', state_reason: 'tasks_meet_desired', launch_type: 'mixed', capacity_kinds: ['fargate', 'fargate_spot'] },
    ],
    [
      'a weight-0 provider places no tasks',
      svc({ launchType: undefined, capacityProviderStrategy: [{ capacityProvider: 'FARGATE', weight: 1 }, { capacityProvider: 'FARGATE_SPOT', weight: 0 }] }),
      { state: 'running', state_reason: 'tasks_meet_desired', launch_type: 'fargate', capacity_kinds: ['fargate'] },
    ],
  ])('%s', async (_name, service, ecs) => {
    const { ohRow } = await evaluate({ services: [service], failures: [] })
    expect(ohRow.ecs).toEqual(ecs)
    // Built field by field: exactly these keys, after every existing key.
    expect(Object.keys(ohRow).slice(-1)).toEqual(['ecs'])
    expect(Object.keys(ohRow.ecs!)).toEqual(['state', 'state_reason', 'launch_type', 'capacity_kinds'])
  })

  it('an API error still carries the couldn\'t-check codes', async () => {
    const { ohRow } = await evaluate(Object.assign(new Error('denied'), { name: 'AccessDeniedException' }))
    expect(ohRow.ecs).toMatchObject({ state: 'couldnt_check', state_reason: 'api_error' })
  })

  it('never a capacity provider name, rollout reason or event text', async () => {
    const { ohRow } = await evaluate({
      services: [svc({
        launchType: undefined,
        capacityProviderStrategy: [{ capacityProvider: 'SENTINEL-asg-provider', weight: 1 }],
        deployments: [primary({ rolloutState: 'FAILED', rolloutStateReason: 'SENTINEL rollout reason' })],
        events: [{ message: 'SENTINEL event' }],
      })],
      failures: [],
    })
    expect(ohRow.ecs).toEqual({ state: 'deployment_failed', state_reason: 'rollout_failed', launch_type: 'unknown', capacity_kinds: ['custom'] })
    expect(JSON.stringify(ohRow)).not.toContain('SENTINEL')
  })

  it('only on ECS rows, and not on a row outside the queried region', async () => {
    const { row } = await evaluate({ services: [svc()], failures: [] })
    const outside = observabilityRowFor({ ...resource, region: 'eu-west-1' }, row, undefined, ctx)
    expect(outside.unknown_reason).toBe('outside_region')
    expect('ecs' in outside).toBe(false)
    const asEks = observabilityRowFor({ ...resource, resource_type: 'eks' }, row, undefined, ctx)
    expect('ecs' in asEks).toBe(false)
  })
})
