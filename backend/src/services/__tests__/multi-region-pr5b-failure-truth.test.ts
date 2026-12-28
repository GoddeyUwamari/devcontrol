/**
 * Multi-region PR-5b: CloudWatch failure truth through the real sweep (getMetrics -> computeMetrics), real Postgres
 * for the inventory, and a fake CloudWatch that answers per dimension and metric (no AWS call is made). Synthetic
 * placeholders only: resource IDs use at most 2 distinct hex characters; the account is the fixture's random one.
 *
 * Covers (lock record, locked mock board 0 and "Required-metric contract"):
 *   §3.1  failed is never 0, healthy, no-data or dropped; answered-empty stays "no telemetry"; not-checked explicit
 *   §3.2  required metrics per type (EC2, Lambda, ALB, DynamoDB, CloudFront, Aurora with/without reader); a
 *         non-required failure never invalidates the row and never becomes 0
 *   §3.4  the worked example: 7 monitored = 2 healthy + 1 attention + 4 undetermined; not-checked and answered-empty
 *         rows stay out of the denominator, failed rows stay in
 *   §3.5  placeholders keep region and from_earlier_scan (OFF), never from_earlier_scan without a region
 *   §3.6  how a row failed: access denied, throttled, query failed
 *   §5    the 45 s cache holds failed rows like any answer; a forced refresh sweeps again
 *   §4    the sweep builds its own clients with the D14 option
 *   final truth fix: a failed EBS DescribeVolumeStatus / Aurora DescribeDBClusters lookup is undetermined and counted;
 *         an answered lookup with no status for a volume stays "no telemetry" and out of the count
 */
import { Pool } from 'pg'
import { AWSClientFactory } from '../aws-client-factory.service'
import { CloudWatchService, asCheckFailed, requiredFailureOf, REQUIRED_METRICS, type CloudWatchMetrics, type CloudWatchServiceHealth } from '../cloudwatch.service'
import * as switchRepository from '../../repositories/multi-region-switch.repository'
import { pool as appPool } from '../../config/database'
import { deleteFleetOrgs, fakeClients, insertFleetOrg, type FleetResource } from '../../routes/__tests__/observability-fleet-fixture'

// No platform AWS identity, as in CI: anything these stubs do not cover (the month's cost, say) is refused
// here instead of asking real STS. A module mock, so restoreAllMocks() never lifts it under a late call.
jest.mock('../platform-sts', () => {
  const actual = jest.requireActual('../platform-sts')
  return {
    ...actual,
    assumeRoleAsPlatform: async () => { throw new actual.PlatformAwsCredentialsUnavailableError(new Error('no AWS in this test')) },
  }
})

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
})
const HOME = 'us-east-1'
const EU = 'eu-west-1'
const OFF = { effective: false, platform: 'on', workspace: 'no_row', account: 'inherit' } as const
const ON = { effective: true, platform: 'on', workspace: 'on', account: 'inherit' } as const
const createdOrgIds: string[] = []

type Answer = number | 'empty' | 'forbidden' | 'internal' | { partialData: number }
type Answers = Record<string, Record<string, Answer>>

/**
 * A CloudWatch double: GetMetricData answered per query from answers[dimension][metric] (missing: empty). A request
 * containing any dimension in `throttle` is rejected whole with a throttling error (as AWS does).
 */
function cloudWatchDouble(answers: Answers, throttle: ReadonlySet<string> = new Set()) {
  const requests: number[] = []
  const send = jest.fn(async (command: any) => {
    if (command.constructor.name !== 'GetMetricDataCommand') throw new Error(`unexpected ${command.constructor.name}`)
    const queries = command.input.MetricDataQueries ?? []
    requests.push(queries.length)
    if (queries.some((q: any) => throttle.has(q.MetricStat?.Metric?.Dimensions?.[0]?.Value))) {
      throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: { httpStatusCode: 400 } })
    }
    const at = new Date(Date.now() - 5 * 60 * 1000)
    return {
      MetricDataResults: queries.map((q: any) => {
        const metric = q.MetricStat.Metric
        const answer = answers[metric.Dimensions?.[0]?.Value]?.[metric.MetricName] ?? 'empty'
        if (answer === 'forbidden') return { Id: q.Id, StatusCode: 'Forbidden', Timestamps: [], Values: [] }
        if (answer === 'internal') return { Id: q.Id, StatusCode: 'InternalError', Timestamps: [], Values: [] }
        if (answer === 'empty') return { Id: q.Id, StatusCode: 'Complete', Timestamps: [], Values: [] }
        // A partial series beside a failed outcome (review M-4): the last page says PartialData with values, so the util
        // keeps the values AND records query_failed (a Forbidden page never carries values: the util drops them).
        if (typeof answer === 'object') return { Id: q.Id, StatusCode: 'PartialData', Timestamps: [at], Values: [answer.partialData] }
        return { Id: q.Id, StatusCode: 'Complete', Timestamps: [at], Values: [answer] }
      }),
    }
  })
  return { send, requests }
}

interface Sweep { orgId: string; metrics: CloudWatchMetrics; byName: Record<string, CloudWatchServiceHealth>; send: jest.Mock; create: jest.SpyInstance }

async function sweep(label: string, fleet: (accountId: string) => FleetResource[], answers: Answers, options: { throttle?: string[]; setting?: typeof OFF | typeof ON; aurora?: any[]; ec2Send?: jest.Mock; rdsSend?: jest.Mock } = {}): Promise<Sweep> {
  const { orgId, accountId } = await insertFleetOrg(pool, `pr5b-${label}`, fleet)
  createdOrgIds.push(orgId)
  jest.spyOn(switchRepository, 'resolveMultiRegionDiscovery').mockResolvedValue(options.setting ?? OFF)
  const { send } = cloudWatchDouble(answers, new Set(options.throttle ?? []))
  const clients = fakeClients({ metrics: {}, accountId })
  clients.cloudWatch = { send }
  clients.getCloudWatchClientForRegion = () => clients.cloudWatch
  if (options.aurora) clients.rds = { send: async () => ({ DBClusters: options.aurora }) }
  if (options.rdsSend) clients.rds = { send: options.rdsSend }
  if (options.ec2Send) Object.assign(clients.ec2, { send: options.ec2Send })
  const create = jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(clients)
  const service = new CloudWatchService()
  const metrics = (await service.getMetrics(orgId, '1h'))!
  expect(metrics).not.toBeNull()
  const byName = Object.fromEntries(metrics.services.map((s) => [s.name, s]))
  return { orgId, metrics, byName, send, create }
}

const arnOf = (accountId: string) => (service: string, rest: string, region = HOME) => `arn:aws:${service}:${region}:${accountId}:${rest}`

/** Locked board 0's example, at the sweep: 7 counted = 2 healthy + 1 needs attention + 4 undetermined. */
function exampleFleet(accountId: string): FleetResource[] {
  const arn = arnOf(accountId)
  return [
    { name: 'web-1', type: 'ec2', resourceId: 'i-0aaaaaaaaaaaaaaaa', arn: arn('ec2', 'instance/i-0aaaaaaaaaaaaaaaa'), status: 'running' },
    { name: 'orders', type: 'dynamodb', resourceId: 'orders', arn: arn('dynamodb', 'table/orders'), status: 'ACTIVE' },
    { name: 'slow-alb', type: 'load-balancer', resourceId: 'slow-alb', arn: arn('elasticloadbalancing', 'loadbalancer/app/slow-alb/0000000000000000'), status: 'active', metadata: { type: 'application' } },
    { name: 'edge-alb', type: 'load-balancer', resourceId: 'edge-alb', arn: arn('elasticloadbalancing', 'loadbalancer/app/edge-alb/1111111111111111'), status: 'active', metadata: { type: 'application' } },
    { name: 'api-alb', type: 'load-balancer', resourceId: 'api-alb', arn: arn('elasticloadbalancing', 'loadbalancer/app/api-alb/2222222222222222'), status: 'active', metadata: { type: 'application' } },
    { name: 'checkout-handler', type: 'lambda', resourceId: 'checkout-handler', arn: arn('lambda', 'function:checkout-handler'), status: 'Active', metadata: { runtime: 'nodejs20.x' } },
    { name: 'batch-import', type: 'lambda', resourceId: 'batch-import', arn: arn('lambda', 'function:batch-import'), status: 'Active', metadata: { runtime: 'nodejs20.x' } },
    { name: 'cdn', type: 'cloudfront', resourceId: 'E2EXAMPLE1', arn: `arn:aws:cloudfront::${accountId}:distribution/E2EXAMPLE1`, region: 'global', status: 'active', metadata: { is_enabled: true } },
    // Not checked (PR-5a): another region, and a row with no recorded region.
    { name: 'eu-web', type: 'ec2', resourceId: 'i-0dddddddddddddddd', arn: arn('ec2', 'instance/i-0dddddddddddddddd', EU), region: EU, status: 'running' },
    { name: 'blank-web', type: 'ec2', resourceId: 'i-0bbbbbbbbbbbbbbbb', arn: arn('ec2', 'instance/i-0bbbbbbbbbbbbbbbb'), region: '', status: 'running' },
  ]
}
const EXAMPLE_ANSWERS: Answers = {
  'i-0aaaaaaaaaaaaaaaa': { StatusCheckFailed: 0, CPUUtilization: 12 },
  orders: { SystemErrors: 0, ThrottledRequests: 0 },
  'app/slow-alb/0000000000000000': { TargetResponseTime: 0.74, RequestCount: 120, HTTPCode_Target_5XX_Count: 0 },
  // Target 5xx failed: latency and requests answered (kept), no error rate (never 0).
  'app/edge-alb/1111111111111111': { TargetResponseTime: 0.12, RequestCount: 5400, HTTPCode_Target_5XX_Count: 'internal' },
  // Latency refused: the error rate from answered queries is kept.
  'app/api-alb/2222222222222222': { TargetResponseTime: 'forbidden', RequestCount: 1000, HTTPCode_Target_5XX_Count: 4 },
  // Errors failed: invocations and duration kept, no error rate (never 0).
  'checkout-handler': { Invocations: 1240, Errors: 'internal', Duration: 85 },
  // batch-import: every query answered with no datapoints ("No telemetry received", not counted).
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())
afterAll(async () => {
  await deleteFleetOrgs(pool, createdOrgIds)
  await pool.end()
  await appPool.end()
}, 15000)

describe('PR-5b §3.4 the worked example (locked board 0)', () => {
  it('7 counted = 2 healthy + 1 needs attention + 4 undetermined; not-checked and answered-empty rows stay out', async () => {
    const { metrics, byName } = await sweep('example', exampleFleet, EXAMPLE_ANSWERS, { throttle: ['E2EXAMPLE1'] })
    const s = metrics.healthSummary!
    const issues = s.degraded + s.critical + s.down
    expect({ monitored: s.monitored, healthy: s.healthy, issues, undetermined: s.monitored - s.healthy - issues }).toEqual({ monitored: 7, healthy: 2, issues: 1, undetermined: 4 })

    const failed = Object.values(byName).filter((r) => r.checkOutcome === 'check_failed').map((r) => [r.name, r.checkFailure]).sort()
    expect(failed).toEqual([['api-alb', 'access_denied'], ['cdn', 'throttled'], ['checkout-handler', 'query_failed'], ['edge-alb', 'query_failed']])
    for (const [name] of failed) expect(byName[name as string]).toMatchObject({ status: 'unknown', monitored: true })

    // Answered with no datapoints: "no telemetry", never a failure, never counted.
    expect(byName['batch-import']).toMatchObject({ monitored: false })
    expect(byName['batch-import']).not.toHaveProperty('checkOutcome')
    // Not checked: explicit, listed, never counted.
    expect(byName['eu-web']).toMatchObject({ checkOutcome: 'not_checked', countedOnDashboard: false, region: EU, from_earlier_scan: true, monitored: false })
    expect(byName['blank-web']).toMatchObject({ checkOutcome: 'not_checked', countedOnDashboard: false })
    expect(byName['blank-web']).not.toHaveProperty('from_earlier_scan')
    // Answered rows carry no outcome field at all (byte-identical shape).
    for (const name of ['web-1', 'orders', 'slow-alb']) expect(byName[name]).not.toHaveProperty('checkOutcome')
  })

  it('a failed row keeps every figure from an answered query and none from a failed one (never 0)', async () => {
    const { byName } = await sweep('figures', exampleFleet, EXAMPLE_ANSWERS, { throttle: ['E2EXAMPLE1'] })
    expect(byName['edge-alb']).toMatchObject({ responseTimeMs: 120, errorRate: null })
    expect(byName['edge-alb'].metrics).toEqual([{ label: 'Requests/min', value: 90 }])
    expect(byName['api-alb']).toMatchObject({ responseTimeMs: null, errorRate: 0.4 })
    expect(byName['checkout-handler']).toMatchObject({ responseTimeMs: 85, errorRate: null })
    expect((byName['checkout-handler'].metrics ?? []).find((m) => m.label === 'Error rate')).toBeUndefined()
    expect(byName.cdn).toMatchObject({ status: 'unknown', checkFailure: 'throttled' })
  })

  it('ON: the other-region row is "not checked yet" material (no from_earlier_scan); the counts are the same', async () => {
    const { metrics, byName } = await sweep('example-on', exampleFleet, EXAMPLE_ANSWERS, { throttle: ['E2EXAMPLE1'], setting: ON })
    expect(byName['eu-web']).toMatchObject({ checkOutcome: 'not_checked', region: EU })
    expect(byName['eu-web']).not.toHaveProperty('from_earlier_scan')
    expect(metrics.healthSummary!.monitored).toBe(7)
  })
})

describe('PR-5b §3.2 required metrics per type, through the sweep', () => {
  function oneOf(type: string, resourceId: string, arnRest: string, service: string, metadata?: Record<string, unknown>) {
    return (accountId: string): FleetResource[] => [{ name: 'r', type, resourceId, arn: arnOf(accountId)(service, arnRest), status: type === 'ec2' ? 'running' : type === 'lambda' ? 'Active' : type === 'dynamodb' ? 'ACTIVE' : 'active', metadata }]
  }
  const EC2 = oneOf('ec2', 'i-0aaaaaaaaaaaaaaaa', 'instance/i-0aaaaaaaaaaaaaaaa', 'ec2')
  const LAMBDA = oneOf('lambda', 'fn', 'function:fn', 'lambda', { runtime: 'nodejs20.x' })
  const ALB = oneOf('load-balancer', 'lb', 'loadbalancer/app/lb/0000000000000000', 'elasticloadbalancing', { type: 'application' })
  const DDB = oneOf('dynamodb', 'tbl', 'table/tbl', 'dynamodb')
  const ALB_DIM = 'app/lb/0000000000000000'

  const cases: Array<[string, (a: string) => FleetResource[], string, Record<string, Answer>, 'check_failed' | 'answered']> = [
    ['EC2 status check failed', EC2, 'i-0aaaaaaaaaaaaaaaa', { StatusCheckFailed: 'internal', CPUUtilization: 12 }, 'check_failed'],
    ['EC2 CPU refused', EC2, 'i-0aaaaaaaaaaaaaaaa', { StatusCheckFailed: 0, CPUUtilization: 'forbidden' }, 'check_failed'],
    ['Lambda Invocations failed', LAMBDA, 'fn', { Invocations: 'internal', Errors: 0, Duration: 10 }, 'check_failed'],
    ['Lambda Errors failed', LAMBDA, 'fn', { Invocations: 10, Errors: 'internal', Duration: 10 }, 'check_failed'],
    ['Lambda Throttles failed (sweep-only)', LAMBDA, 'fn', { Invocations: 10, Errors: 0, Duration: 10, Throttles: 'internal' }, 'answered'],
    ['Lambda Duration failed (display-only)', LAMBDA, 'fn', { Invocations: 10, Errors: 0, Duration: 'forbidden' }, 'answered'],
    ['ALB latency failed', ALB, ALB_DIM, { TargetResponseTime: 'internal', RequestCount: 10, HTTPCode_Target_5XX_Count: 0 }, 'check_failed'],
    ['ALB RequestCount failed', ALB, ALB_DIM, { TargetResponseTime: 0.1, RequestCount: 'internal', HTTPCode_Target_5XX_Count: 0 }, 'check_failed'],
    ['ALB target 5xx failed', ALB, ALB_DIM, { TargetResponseTime: 0.1, RequestCount: 10, HTTPCode_Target_5XX_Count: 'forbidden' }, 'check_failed'],
    ['ALB ELB 5xx failed (sweep-only)', ALB, ALB_DIM, { TargetResponseTime: 0.1, RequestCount: 10, HTTPCode_Target_5XX_Count: 0, HTTPCode_ELB_5XX_Count: 'internal' }, 'answered'],
    ['DynamoDB SystemErrors failed', DDB, 'tbl', { SystemErrors: 'internal', ThrottledRequests: 0 }, 'check_failed'],
    ['DynamoDB ThrottledRequests failed', DDB, 'tbl', { SystemErrors: 0, ThrottledRequests: 'forbidden' }, 'check_failed'],
  ]

  it.each(cases)('%s', async (label, fleet, dim, answers, expected) => {
    const { byName } = await sweep(`req-${label.replace(/\W+/g, '-').toLowerCase()}`, fleet, { [dim]: answers })
    if (expected === 'check_failed') {
      expect(byName.r).toMatchObject({ status: 'unknown', monitored: true, checkOutcome: 'check_failed' })
    } else {
      expect(byName.r).not.toHaveProperty('checkOutcome')
      expect(byName.r.status).not.toBe('unknown')
    }
  })

  it('ALB previous-window latency failed (trend only): the row is answered', async () => {
    // The previous window is its own GetMetricData request; refuse only that one.
    const { orgId, accountId } = await insertFleetOrg(pool, 'pr5b-alb-prev', ALB)
    createdOrgIds.push(orgId)
    jest.spyOn(switchRepository, 'resolveMultiRegionDiscovery').mockResolvedValue(OFF)
    const current = cloudWatchDouble({ [ALB_DIM]: { TargetResponseTime: 0.1, RequestCount: 10, HTTPCode_Target_5XX_Count: 0 } })
    const previous = cloudWatchDouble({ [ALB_DIM]: { TargetResponseTime: 'internal' } })
    const clients = fakeClients({ metrics: {}, accountId })
    clients.cloudWatch = {
      send: (command: any) => {
        const ids: string[] = (command.input.MetricDataQueries ?? []).map((q: any) => q.Id)
        const allPrevious = command.input.EndTime && new Date(command.input.EndTime).getTime() < Date.now() - 30 * 60 * 1000 && ids.length > 0
        return allPrevious ? previous.send(command) : current.send(command)
      },
    }
    clients.getCloudWatchClientForRegion = () => clients.cloudWatch
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(clients)
    const metrics = (await new CloudWatchService().getMetrics(orgId, '1h'))!
    expect(previous.send).toHaveBeenCalled()
    const row = metrics.services.find((s) => s.name === 'r')!
    expect(row).not.toHaveProperty('checkOutcome')
    expect(row.status).toBe('healthy')
  })

  it('a partial series beside a failed outcome is never read (M-4): Lambda Errors PartialData has no error rate', async () => {
    const { byName } = await sweep('partial', LAMBDA, { fn: { Invocations: 100, Errors: { partialData: 50 }, Duration: 10 } })
    expect(byName.r).toMatchObject({ checkOutcome: 'check_failed', checkFailure: 'query_failed', errorRate: null })
    expect((byName.r.metrics ?? []).find((m) => m.label === 'Error rate')).toBeUndefined()
  })

  it('a partial series beside a failed outcome is never read (M-4): ALB latency PartialData shows no latency', async () => {
    const { byName } = await sweep('partial-alb', ALB, { [ALB_DIM]: { TargetResponseTime: { partialData: 0.9 }, RequestCount: 10, HTTPCode_Target_5XX_Count: 0 } })
    expect(byName.r).toMatchObject({ checkOutcome: 'check_failed', checkFailure: 'query_failed', responseTimeMs: null })
  })

  it('review L-1: ALB latency denied (first required key) and target 5xx failed: the reason is access denied', async () => {
    const { byName } = await sweep('priority-alb', ALB, { [ALB_DIM]: { TargetResponseTime: 'forbidden', RequestCount: 10, HTTPCode_Target_5XX_Count: 'internal' } })
    expect(byName.r).toMatchObject({ checkOutcome: 'check_failed', checkFailure: 'access_denied', responseTimeMs: null, errorRate: null })
  })

  it('Lambda Errors answered with no datapoints still means 0 errors (unchanged), never a failure', async () => {
    const { byName } = await sweep('lambda-empty-errors', LAMBDA, { fn: { Invocations: 100, Errors: 'empty', Duration: 10 } })
    expect(byName.r).toMatchObject({ errorRate: 0, status: 'healthy' })
    expect(byName.r).not.toHaveProperty('checkOutcome')
  })

  it('ALB target 5xx answered with no datapoints still means 0% (unchanged)', async () => {
    const { byName } = await sweep('alb-empty-5xx', ALB, { [ALB_DIM]: { TargetResponseTime: 0.1, RequestCount: 10, HTTPCode_Target_5XX_Count: 'empty' } })
    expect(byName.r).toMatchObject({ errorRate: 0, status: 'healthy' })
  })

  describe('CloudFront: TotalErrorRate required; 4xx and 5xx rates display-only', () => {
    const CDN = (accountId: string): FleetResource[] => [{ name: 'r', type: 'cloudfront', resourceId: 'E2EXAMPLE1', arn: `arn:aws:cloudfront::${accountId}:distribution/E2EXAMPLE1`, region: 'global', status: 'active', metadata: { is_enabled: true } }]
    it('TotalErrorRate refused: check_failed', async () => {
      const { byName } = await sweep('cdn-total', CDN, { E2EXAMPLE1: { TotalErrorRate: 'forbidden', '4xxErrorRate': 1, '5xxErrorRate': 0 } })
      expect(byName.r).toMatchObject({ status: 'unknown', monitored: true, checkOutcome: 'check_failed', checkFailure: 'access_denied' })
    })
    it('4xx and 5xx failed: answered, their figures omitted (never 0)', async () => {
      const { byName } = await sweep('cdn-4xx', CDN, { E2EXAMPLE1: { TotalErrorRate: 0.01, '4xxErrorRate': 'internal', '5xxErrorRate': 'forbidden' } })
      expect(byName.r).not.toHaveProperty('checkOutcome')
      expect(byName.r.status).not.toBe('unknown')
      expect(byName.r.metrics).toEqual([])
    })
  })

  describe('Aurora: CPU required; replica lag required only with a reader', () => {
    const AURORA = (accountId: string): FleetResource[] => [{ name: 'r', type: 'aurora', resourceId: 'aurora-main', arn: arnOf(accountId)('rds', 'cluster:aurora-main'), status: 'available' }]
    const writerOnly = [{ DBClusterIdentifier: 'aurora-main', Engine: 'aurora-postgresql', Status: 'available', DBClusterMembers: [{ IsClusterWriter: true }] }]
    const withReader = [{ DBClusterIdentifier: 'aurora-main', Engine: 'aurora-postgresql', Status: 'available', DBClusterMembers: [{ IsClusterWriter: true }, { IsClusterWriter: false }] }]
    it('CPU failed: check_failed', async () => {
      const { byName } = await sweep('aurora-cpu', AURORA, { 'aurora-main': { CPUUtilization: 'internal', AuroraReplicaLagMaximum: 1 } }, { aurora: writerOnly })
      expect(byName.r).toMatchObject({ checkOutcome: 'check_failed', checkFailure: 'query_failed', status: 'unknown' })
    })
    it('lag failed with a reader: check_failed', async () => {
      const { byName } = await sweep('aurora-lag-reader', AURORA, { 'aurora-main': { CPUUtilization: 20, AuroraReplicaLagMaximum: 'forbidden' } }, { aurora: withReader })
      expect(byName.r).toMatchObject({ checkOutcome: 'check_failed', checkFailure: 'access_denied' })
    })
    it('lag failed on a writer-only cluster: answered', async () => {
      const { byName } = await sweep('aurora-lag-writer', AURORA, { 'aurora-main': { CPUUtilization: 20, AuroraReplicaLagMaximum: 'forbidden' } }, { aurora: writerOnly })
      expect(byName.r).not.toHaveProperty('checkOutcome')
      expect(byName.r.status).not.toBe('unknown')
    })
  })
})

describe('PR-5b §3.6 failure priority and the row helpers', () => {
  it('access denied > throttled > query failed; complete and empty are answers; a missing outcome is a failure', () => {
    expect(requiredFailureOf({ a: 'query_failed', b: 'throttled', c: 'access_denied' }, ['a', 'b', 'c'])).toBe('access_denied')
    expect(requiredFailureOf({ a: 'query_failed', b: 'throttled' }, ['a', 'b'])).toBe('throttled')
    expect(requiredFailureOf({ a: 'query_failed', b: 'complete' }, ['a', 'b'])).toBe('query_failed')
    expect(requiredFailureOf({ a: 'complete', b: 'empty' }, ['a', 'b'])).toBeNull()
    expect(requiredFailureOf({ a: 'complete' }, ['a', 'b'])).toBe('query_failed')
    // Only the required keys count.
    expect(requiredFailureOf({ a: 'complete', other: 'access_denied' }, ['a'])).toBeNull()
  })

  it('the required-metric table is the lock record\'s', () => {
    expect(REQUIRED_METRICS).toEqual({
      ec2: ['statusCheckFailed', 'cpu'],
      'load-balancer': ['latencySec', 'requestSum', 'errorSum'],
      lambda: ['invocations', 'errors'],
      dynamodb: ['systemErrors', 'throttledRequests'],
      rds: [],
      cloudfront: ['totalErrorRate'],
      aurora: ['cpu'],
      auroraWithReader: ['cpu', 'lag'],
    })
  })

  it('asCheckFailed: unknown, counted, no reason kept, figures kept', () => {
    const row = { status: 'degraded', monitored: false, reason: 'High CPU', responseTimeMs: 12, errorRate: 0.4 } as unknown as CloudWatchServiceHealth
    expect(asCheckFailed(row, 'throttled')).toEqual({ status: 'unknown', monitored: true, reason: null, responseTimeMs: 12, errorRate: 0.4, checkOutcome: 'check_failed', checkFailure: 'throttled' })
  })
})

describe('PR-5b §5 caching and §4 D14 at the sweep', () => {
  it('a failed row is cached like any answer; a forced refresh sweeps again', async () => {
    const { orgId, accountId } = await insertFleetOrg(pool, 'pr5b-cache', exampleFleet)
    createdOrgIds.push(orgId)
    jest.spyOn(switchRepository, 'resolveMultiRegionDiscovery').mockResolvedValue(OFF)
    const { send } = cloudWatchDouble(EXAMPLE_ANSWERS, new Set(['E2EXAMPLE1']))
    const clients = fakeClients({ metrics: {}, accountId })
    clients.cloudWatch = { send }
    clients.getCloudWatchClientForRegion = () => clients.cloudWatch
    const create = jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(clients)
    const service = new CloudWatchService()

    const first = (await service.getMetrics(orgId, '1h'))!
    const callsAfterFirst = send.mock.calls.length
    const second = (await service.getMetrics(orgId, '1h'))!
    expect(second).toBe(first)
    expect(send.mock.calls.length).toBe(callsAfterFirst)
    expect(second.services.find((s) => s.name === 'cdn')).toMatchObject({ checkOutcome: 'check_failed' })

    const forced = (await service.getMetrics(orgId, '1h', true))!
    expect(forced).not.toBe(first)
    expect(send.mock.calls.length).toBeGreaterThan(callsAfterFirst)
    expect(create).toHaveBeenCalledTimes(2)
  })

  it('the sweep builds its own clients with the monitoring option (one CloudWatch attempt)', async () => {
    const { orgId, create } = await sweep('d14', exampleFleet, EXAMPLE_ANSWERS)
    expect(create).toHaveBeenCalledWith(orgId, { cloudWatchUse: 'monitoring' })
  })
})

describe('PR-5b final truth fix: EBS and Aurora lookup failures at the Dashboard count', () => {
  const VOL_OK = 'vol-0aaaaaaaaaaaaaaaa'
  const VOL_QUIET = 'vol-0bbbbbbbbbbbbbbbb'
  const LOOKUP_FLEET = (accountId: string): FleetResource[] => [
    { name: 'vol-ok', type: 'ebs', resourceId: VOL_OK, arn: arnOf(accountId)('ec2', `volume/${VOL_OK}`), status: 'in-use', metadata: { volume_type: 'gp3' } },
    { name: 'vol-quiet', type: 'ebs', resourceId: VOL_QUIET, arn: arnOf(accountId)('ec2', `volume/${VOL_QUIET}`), status: 'in-use', metadata: { volume_type: 'gp3' } },
    { name: 'db', type: 'aurora', resourceId: 'aurora-main', arn: arnOf(accountId)('rds', 'cluster:aurora-main'), status: 'available' },
  ]
  const countsOf = (metrics: CloudWatchMetrics) => {
    const s = metrics.healthSummary!
    const issues = s.degraded + s.critical + s.down
    return { monitored: s.monitored, healthy: s.healthy, issues, undetermined: s.monitored - s.healthy - issues }
  }
  const okForOneVolume = () => jest.fn(async () => ({ VolumeStatuses: [{ VolumeId: VOL_OK, VolumeStatus: { Status: 'ok' }, Events: [] }] }))
  const auroraQueried = (send: jest.Mock) =>
    send.mock.calls.some(([command]: any[]) => (command.input.MetricDataQueries ?? []).some((q: any) => q.MetricStat.Metric.Dimensions?.[0]?.Name === 'DBClusterIdentifier'))

  it('Aurora lookup throttled: the cluster is undetermined and counted, no CloudWatch read; the answered-empty volume stays out', async () => {
    const rdsSend = jest.fn().mockRejectedValue(Object.assign(new Error('slow down'), { name: 'Throttling', $metadata: { httpStatusCode: 400 } }))
    const { metrics, byName, send } = await sweep('lookup-aurora', LOOKUP_FLEET, { 'aurora-main': { CPUUtilization: 20 } }, { ec2Send: okForOneVolume(), rdsSend })
    expect(countsOf(metrics)).toEqual({ monitored: 2, healthy: 1, issues: 0, undetermined: 1 })
    expect(byName.db).toMatchObject({ status: 'unknown', monitored: true, checkOutcome: 'check_failed', checkFailure: 'throttled' })
    expect(auroraQueried(send)).toBe(false)
    expect(byName['vol-ok']).toMatchObject({ status: 'healthy', monitored: true })
    expect(byName['vol-quiet']).toMatchObject({ monitored: false })
    expect(byName['vol-quiet']).not.toHaveProperty('checkOutcome')
  })

  it('EBS lookup denied: both volumes undetermined and counted (none dropped); the answered Aurora row is healthy', async () => {
    const ec2Send = jest.fn().mockRejectedValue(Object.assign(new Error('not authorized'), { name: 'UnauthorizedOperation', $metadata: { httpStatusCode: 403 } }))
    const { metrics, byName } = await sweep('lookup-ebs', LOOKUP_FLEET, { 'aurora-main': { CPUUtilization: 20 } }, { ec2Send, aurora: [{ DBClusterIdentifier: 'aurora-main', Engine: 'aurora-postgresql', Status: 'available', DBClusterMembers: [{ IsClusterWriter: true }] }] })
    expect(countsOf(metrics)).toEqual({ monitored: 3, healthy: 1, issues: 0, undetermined: 2 })
    for (const name of ['vol-ok', 'vol-quiet']) {
      expect(byName[name]).toMatchObject({ status: 'unknown', monitored: true, checkOutcome: 'check_failed', checkFailure: 'access_denied' })
    }
    expect(byName.db).toMatchObject({ status: 'healthy' })
    expect(byName.db).not.toHaveProperty('checkOutcome')
  })
})
