/**
 * Multi-region PR-5b, final truth fix: a failed required NON-CloudWatch lookup -- EBS DescribeVolumeStatus, Aurora
 * DescribeDBClusters -- is the row's outcome: undetermined and counted (checkOutcome 'check_failed' + checkFailure),
 * never "No telemetry received", never healthy, never dropped. A lookup that answered with no status for a resource
 * stays "no telemetry" (monitored false, no checkOutcome).
 *
 * Calls the real evaluators with fake SDK clients (a real EC2Client with `send` replaced, as cloudwatch.service.ebs.test.ts
 * does; an RDS and a CloudWatch double answering per command). No AWS call, no database. Synthetic placeholders only.
 * Consumers: the evidence each path records is read through Operational Health's own predicates, and the rows through
 * Services Intelligence / the AI's resourceHealthFrom. The Dashboard count and the Monitoring table are covered in
 * multi-region-pr5b-failure-truth.test.ts and ServiceHealthTable.pr5b.test.tsx.
 */
import { EC2Client } from '@aws-sdk/client-ec2'
import { CloudWatchService, CONTROL_PLANE_LOOKUP, requiredFailureOf, type CloudWatchServiceHealth } from '../cloudwatch.service'
import { checkCompleted, queryFailed, type EvidenceSink } from '../observability-states'
import { resourceHealthFrom } from '../resource-health'
import { MAX_LISTING_PAGES } from '../../utils/awsCallPolicy'

const service = new CloudWatchService()
const EVALUATION = { capturedAt: '2026-01-02T03:00:00.000Z' }
const NO_BLOCK = { blockFailed: false }

// The three failure classes, as the SDKs name them (classified by the existing describeFailureOutcome).
const DENIED_EC2 = () => Object.assign(new Error('not authorized'), { name: 'UnauthorizedOperation', $metadata: { httpStatusCode: 403 } })
const DENIED_RDS = () => Object.assign(new Error('not authorized'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } })
const THROTTLED_EC2 = () => Object.assign(new Error('slow down'), { name: 'RequestLimitExceeded', $metadata: { httpStatusCode: 503 } })
const THROTTLED_RDS = () => Object.assign(new Error('slow down'), { name: 'Throttling', $metadata: { httpStatusCode: 400 } })
const BROKEN = () => Object.assign(new Error('internal'), { name: 'InternalError', $metadata: { httpStatusCode: 500 } })

const FAILURES = [
  ['access_denied', DENIED_EC2, DENIED_RDS],
  ['throttled', THROTTLED_EC2, THROTTLED_RDS],
  ['query_failed', BROKEN, BROKEN],
] as const

// ---------------------------------------------------------------------------------------------------------------- EBS

const VOL_A = 'vol-0aaaaaaaaaaaaaaaa'
const VOL_B = 'vol-0bbbbbbbbbbbbbbbb'

function volume(resourceId: string, status = 'in-use', dbId = `db-${resourceId}`) {
  return { id: dbId, resource_id: resourceId, resource_name: resourceId, resource_type: 'ebs' as const, resource_arn: null, status, metadata: { volume_type: 'gp3' } }
}

function ec2(send: jest.Mock): EC2Client {
  return Object.assign(new EC2Client({ region: 'us-east-1', credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' } }), { send })
}

const statusOf = (id: string, status: string) => ({ VolumeId: id, VolumeStatus: { Status: status }, Events: [] })

async function ebs(send: jest.Mock, volumes = [volume(VOL_A)]): Promise<{ rows: CloudWatchServiceHealth[]; evidence: EvidenceSink }> {
  const evidence: EvidenceSink = new Map()
  const rows: CloudWatchServiceHealth[] = await (service as any).evaluateEbsVolumes(ec2(send), volumes, evidence)
  return { rows, evidence }
}

describe('EBS volume-status lookup (DescribeVolumeStatus)', () => {
  it('success: an "ok" status is healthy and answered (no checkOutcome)', async () => {
    const { rows: [row], evidence } = await ebs(jest.fn().mockResolvedValue({ VolumeStatuses: [statusOf(VOL_A, 'ok')] }))
    expect(row).toMatchObject({ status: 'healthy', monitored: true, reason: null })
    expect(row).not.toHaveProperty('checkOutcome')
    expect(row.metrics).toEqual([{ label: 'Status check events', value: 0 }])
    expect(evidence.get(`db-${VOL_A}`)?.queries).toEqual({ describe: 'complete' })
  })

  it.each(FAILURES)('failure classified as %s: undetermined and counted, never "no telemetry"', async (outcome, error) => {
    const { rows, evidence } = await ebs(jest.fn().mockRejectedValue(error()), [volume(VOL_A), volume(VOL_B)])
    expect(rows).toHaveLength(2) // never dropped
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'unknown', monitored: true, reason: null, checkOutcome: 'check_failed', checkFailure: outcome })
      expect(row).not.toHaveProperty('metrics')
      expect(row).not.toHaveProperty('signals')
      // Operational Health reads the same failure from the evidence.
      const ev = evidence.get(row.resourceDbId)
      expect(ev?.queries).toEqual({ describe: outcome })
      expect(queryFailed(ev, NO_BLOCK)).toBe(true)
    }
  })

  it('a partial answer from a failed lookup never makes a volume healthy: page 1 said "ok", page 2 failed', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ VolumeStatuses: [statusOf(VOL_A, 'ok')], NextToken: 'page-2' })
      .mockRejectedValueOnce(THROTTLED_EC2())
    const { rows, evidence } = await ebs(send, [volume(VOL_A), volume(VOL_B)])
    expect(send).toHaveBeenCalledTimes(2)
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'unknown', checkOutcome: 'check_failed', checkFailure: 'throttled' })
      expect(row).not.toHaveProperty('metrics')
      expect(evidence.get(row.resourceDbId)?.queries).toEqual({ describe: 'throttled' })
    }
  })

  it('each chunk keeps its own outcome: a denied chunk and a throttled chunk are not mixed', async () => {
    const send = jest.fn().mockRejectedValueOnce(DENIED_EC2()).mockRejectedValueOnce(THROTTLED_EC2())
    const volumes = Array.from({ length: 201 }, (_, i) => volume(`vol-${i}`))
    const { rows } = await ebs(send, volumes)
    expect(rows.slice(0, 200).every((r) => r.checkFailure === 'access_denied')).toBe(true)
    expect(rows[200].checkFailure).toBe('throttled')
  })

  it('successful no-data stays distinct: no entry for the volume is "no telemetry" (monitored false, no checkOutcome)', async () => {
    const { rows: [row], evidence } = await ebs(jest.fn().mockResolvedValue({ VolumeStatuses: [] }))
    expect(row).toMatchObject({ status: 'unknown', monitored: false, reason: 'No volume status check data available for this volume' })
    expect(row).not.toHaveProperty('checkOutcome')
    expect(evidence.get(`db-${VOL_A}`)?.queries).toEqual({ describe: 'empty' })
    expect(checkCompleted(evidence.get(`db-${VOL_A}`), NO_BLOCK)).toBe(true)
    expect(queryFailed(evidence.get(`db-${VOL_A}`), NO_BLOCK)).toBe(false)
  })

  it('unchanged: "insufficient-data" is an answered unknown (monitored, no checkOutcome); "creating" with no status is no telemetry', async () => {
    const { rows: [insufficient] } = await ebs(jest.fn().mockResolvedValue({ VolumeStatuses: [statusOf(VOL_A, 'insufficient-data')] }))
    expect(insufficient).toMatchObject({ status: 'unknown', monitored: true })
    expect(insufficient).not.toHaveProperty('checkOutcome')
    const { rows: [creating] } = await ebs(jest.fn().mockResolvedValue({ VolumeStatuses: [] }), [volume(VOL_A, 'creating')])
    expect(creating).toMatchObject({ status: 'unknown', monitored: false })
    expect(creating).not.toHaveProperty('checkOutcome')
  })

  it('a "creating" volume whose lookup failed is undetermined (the failure, not "still being created")', async () => {
    const { rows: [row] } = await ebs(jest.fn().mockRejectedValue(BROKEN()), [volume(VOL_A, 'creating')])
    expect(row).toMatchObject({ checkOutcome: 'check_failed', checkFailure: 'query_failed', monitored: true, reason: null })
  })

  it('unchanged: an inventory lifecycle verdict (error / deleting) needs no lookup and stands when the lookup failed', async () => {
    const { rows, evidence } = await ebs(jest.fn().mockRejectedValue(DENIED_EC2()), [volume(VOL_A, 'error'), volume(VOL_B, 'deleting')])
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'down', monitored: true })
      expect(row).not.toHaveProperty('checkOutcome')
      expect(evidence.get(row.resourceDbId)?.queries).toEqual({ describe: 'complete' })
    }
  })
})

// ------------------------------------------------------------------------------------------------------------- Aurora

const CLUSTER_A = 'aurora-a'
const CLUSTER_B = 'aurora-b'

function cluster(resourceId: string) {
  return { id: `db-${resourceId}`, resource_id: resourceId, resource_name: resourceId, resource_type: 'aurora' as const, resource_arn: null, status: 'available', metadata: null }
}

const described = (id: string, reader: boolean) => ({
  DBClusterIdentifier: id, Engine: 'aurora-postgresql', Status: 'available',
  DBClusterMembers: reader ? [{ IsClusterWriter: true }, { IsClusterWriter: false }] : [{ IsClusterWriter: true }],
})

type MetricAnswer = number | 'empty' | 'forbidden' | 'internal'

/** GetMetricData answered per metric name (every cluster alike). */
function cloudWatch(answers: Record<string, MetricAnswer>) {
  const at = new Date(Date.now() - 5 * 60 * 1000)
  return {
    send: jest.fn(async (command: any) => ({
      MetricDataResults: command.input.MetricDataQueries.map((q: any) => {
        const answer = answers[q.MetricStat.Metric.MetricName] ?? 'empty'
        if (answer === 'forbidden') return { Id: q.Id, StatusCode: 'Forbidden', Timestamps: [], Values: [] }
        if (answer === 'internal') return { Id: q.Id, StatusCode: 'InternalError', Timestamps: [], Values: [] }
        if (answer === 'empty') return { Id: q.Id, StatusCode: 'Complete', Timestamps: [], Values: [] }
        return { Id: q.Id, StatusCode: 'Complete', Timestamps: [at], Values: [answer] }
      }),
    })),
  }
}

const HEALTHY_METRICS = { CPUUtilization: 20, AuroraReplicaLagMaximum: 100 }

async function aurora(rdsSend: jest.Mock, clusters = [cluster(CLUSTER_A)], metrics: Record<string, MetricAnswer> = HEALTHY_METRICS) {
  const cw = cloudWatch(metrics)
  const evidence: EvidenceSink = new Map()
  const now = new Date()
  const rows: CloudWatchServiceHealth[] = await (service as any).evaluateAuroraClusters(
    { send: rdsSend }, cw, clusters, new Date(now.getTime() - 3600_000), now, 300, evidence
  )
  return { rows, evidence, cwSend: cw.send }
}

describe('Aurora cluster lookup (DescribeDBClusters)', () => {
  it('success with a reader: CPU and lag read, healthy, answered', async () => {
    const { rows: [row], cwSend } = await aurora(jest.fn().mockResolvedValue({ DBClusters: [described(CLUSTER_A, true)] }))
    expect(row).toMatchObject({ status: 'healthy', monitored: true })
    expect(row).not.toHaveProperty('checkOutcome')
    expect(cwSend).toHaveBeenCalledTimes(1)
  })

  it('success without a reader: lag not required (a failed lag query is not a failure), healthy, answered', async () => {
    const { rows: [row] } = await aurora(jest.fn().mockResolvedValue({ DBClusters: [described(CLUSTER_A, false)] }), undefined, { CPUUtilization: 20, AuroraReplicaLagMaximum: 'forbidden' })
    expect(row).toMatchObject({ status: 'healthy', monitored: true })
    expect(row).not.toHaveProperty('checkOutcome')
  })

  it.each(FAILURES)('failure classified as %s: undetermined and counted, never "no reader", no CloudWatch read', async (outcome, _ec2, error) => {
    // CloudWatch would answer a healthy writer-only reading: it must not be asked.
    const { rows, evidence, cwSend } = await aurora(jest.fn().mockRejectedValue(error()), [cluster(CLUSTER_A), cluster(CLUSTER_B)], { CPUUtilization: 20 })
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'unknown', monitored: true, reason: null, checkOutcome: 'check_failed', checkFailure: outcome })
      expect(evidence.get(row.resourceDbId)?.queries).toEqual({ describe: outcome })
      expect(queryFailed(evidence.get(row.resourceDbId), NO_BLOCK)).toBe(true)
    }
    expect(cwSend).not.toHaveBeenCalled()
  })

  it('a partial answer from a failed lookup never makes a cluster healthy: page 1 listed it, page 2 failed', async () => {
    const rdsSend = jest.fn()
      .mockResolvedValueOnce({ DBClusters: [described(CLUSTER_A, false)], Marker: 'page-2' })
      .mockRejectedValueOnce(THROTTLED_RDS())
    const { rows: [row], cwSend } = await aurora(rdsSend)
    expect(row).toMatchObject({ status: 'unknown', checkOutcome: 'check_failed', checkFailure: 'throttled' })
    expect(cwSend).not.toHaveBeenCalled()
  })

  it('a listing stopped at its page limit: a cluster it reached is evaluated; one it did not reach is undetermined, never "not found"', async () => {
    let page = 0
    const rdsSend = jest.fn(async () => (++page === 1 ? { DBClusters: [described(CLUSTER_A, false)], Marker: 'more' } : { DBClusters: [], Marker: 'more' }))
    const { rows, evidence } = await aurora(rdsSend, [cluster(CLUSTER_A), cluster(CLUSTER_B)])
    expect(rdsSend).toHaveBeenCalledTimes(MAX_LISTING_PAGES)
    const byId = Object.fromEntries(rows.map((r) => [r.resourceId, r]))
    expect(byId[CLUSTER_A]).toMatchObject({ status: 'healthy', monitored: true })
    expect(byId[CLUSTER_A]).not.toHaveProperty('checkOutcome')
    expect(byId[CLUSTER_B]).toMatchObject({ status: 'unknown', monitored: true, reason: null, checkOutcome: 'check_failed', checkFailure: 'query_failed' })
    expect(evidence.get(`db-${CLUSTER_B}`)).toEqual({ kind: 'cloudwatch', queries: { describe: 'query_failed' }, newestDatapointAt: null })
  })

  it('successful no-data stays distinct: a cluster absent from a COMPLETE listing is "not found" (monitored false, no checkOutcome)', async () => {
    const { rows: [row], evidence } = await aurora(jest.fn().mockResolvedValue({ DBClusters: [] }))
    expect(row).toMatchObject({ status: 'unknown', monitored: false })
    expect(row.reason).toContain('not found')
    expect(row).not.toHaveProperty('checkOutcome')
    expect(queryFailed(evidence.get(`db-${CLUSTER_A}`), NO_BLOCK)).toBe(false)
  })

  it('several required failures on one row: access denied beats throttled beats query failed', async () => {
    // With the lookup answered, a cluster with a reader needs CPU and lag: both fail, differently.
    const { rows: [row] } = await aurora(jest.fn().mockResolvedValue({ DBClusters: [described(CLUSTER_A, true)] }), undefined, { CPUUtilization: 'internal', AuroraReplicaLagMaximum: 'forbidden' })
    expect(row).toMatchObject({ checkOutcome: 'check_failed', checkFailure: 'access_denied' })
  })
})

describe('the shared selection for a control-plane lookup', () => {
  it('requiredFailureOf over the lookup: its own failure, nothing when it answered; priority holds across keys', () => {
    expect(CONTROL_PLANE_LOOKUP).toEqual(['describe'])
    expect(requiredFailureOf({ describe: 'throttled' }, CONTROL_PLANE_LOOKUP)).toBe('throttled')
    expect(requiredFailureOf({ describe: 'complete' }, CONTROL_PLANE_LOOKUP)).toBeNull()
    expect(requiredFailureOf({ describe: 'empty' }, CONTROL_PLANE_LOOKUP)).toBeNull()
    expect(requiredFailureOf({ describe: 'query_failed', cpu: 'throttled', lag: 'access_denied' }, ['describe', 'cpu', 'lag'])).toBe('access_denied')
    expect(requiredFailureOf({ describe: 'query_failed', cpu: 'throttled' }, ['describe', 'cpu'])).toBe('throttled')
  })
})

describe('review L-1: the failure priority holds whatever position the winner has in the list', () => {
  const KEYS = ['a', 'b', 'c']
  const permutations = <T,>(items: readonly T[]): T[][] =>
    items.length <= 1 ? [[...items]] : items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]))

  it.each(permutations(['access_denied', 'throttled', 'query_failed'] as const).map((order) => [order.join(' > '), order]))(
    'all three failed, listed %s: access denied',
    (_label, order) => {
      const outcomes = Object.fromEntries(KEYS.map((key, i) => [key, order[i]]))
      expect(requiredFailureOf(outcomes, KEYS)).toBe('access_denied')
    },
  )

  it.each(permutations(['throttled', 'query_failed'] as const).map((order) => [order.join(' > '), order]))('throttled and query failed, listed %s: throttled', (_label, order) => {
    expect(requiredFailureOf({ a: order[0], b: order[1] }, ['a', 'b'])).toBe('throttled')
  })

  it('the winner first, middle and last among answers and other failures', () => {
    expect(requiredFailureOf({ a: 'access_denied', b: 'complete', c: 'query_failed' }, KEYS)).toBe('access_denied')
    expect(requiredFailureOf({ a: 'query_failed', b: 'access_denied', c: 'throttled' }, KEYS)).toBe('access_denied')
    expect(requiredFailureOf({ a: 'throttled', b: 'empty', c: 'access_denied' }, KEYS)).toBe('access_denied')
    expect(requiredFailureOf({ a: 'throttled', b: 'query_failed', c: 'complete' }, KEYS)).toBe('throttled')
  })

  it('Aurora with a reader: CPU denied (first required key) and lag failed: access denied', async () => {
    const { rows: [row] } = await aurora(jest.fn().mockResolvedValue({ DBClusters: [described(CLUSTER_A, true)] }), undefined, { CPUUtilization: 'forbidden', AuroraReplicaLagMaximum: 'internal' })
    expect(row).toMatchObject({ checkOutcome: 'check_failed', checkFailure: 'access_denied' })
  })
})

describe('Services Intelligence / AI keep the explicit failure (resourceHealthFrom on the evaluators\' own rows)', () => {
  it('EBS and Aurora failed lookups: undetermined, never no_telemetry, never passing', async () => {
    const { rows: [vol] } = await ebs(jest.fn().mockRejectedValue(DENIED_EC2()))
    const { rows: [db] } = await aurora(jest.fn().mockRejectedValue(THROTTLED_RDS()))
    for (const [row, type, lifecycleState] of [[vol, 'ebs', 'in-use'], [db, 'aurora', 'available']] as const) {
      const health = resourceHealthFrom({ type, lifecycleState, metadataType: null }, EVALUATION, row)
      expect(health.state).toBe('no_signal')
      expect(health.reasons).toEqual([{ kind: 'undetermined' }])
    }
  })

  it('successful no-data: no_telemetry (distinct from undetermined)', async () => {
    const { rows: [vol] } = await ebs(jest.fn().mockResolvedValue({ VolumeStatuses: [] }))
    const { rows: [db] } = await aurora(jest.fn().mockResolvedValue({ DBClusters: [] }))
    for (const [row, type, lifecycleState] of [[vol, 'ebs', 'in-use'], [db, 'aurora', 'available']] as const) {
      const health = resourceHealthFrom({ type, lifecycleState, metadataType: null }, EVALUATION, row)
      expect(health.reasons).toEqual([{ kind: 'no_telemetry' }])
    }
  })
})
