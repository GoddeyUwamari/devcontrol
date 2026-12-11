/**
 * EKS health truth (Stage A §5 matrix, founder rulings Dec 7): how each EKS outcome lands
 * on every consumer of the evaluator's row -- the Dashboard's fleet counts (fleetHealthOf),
 * Operational Health (observabilityRowFor / breakdownOf / evidence), Services Intelligence
 * (resourceHealthFrom) -- plus the sweep's Dashboard scope (FD-7 as ruled in fix round 1, R6:
 * every cluster described and listed, only home-region ones counted) and its bounded
 * DescribeCluster concurrency (EKS-14). No database, no AWS: clients are mocked. Placeholders only.
 *
 * Matrix rows covered: 1 (passing), 4 / 8 / 9 (describe refused, throttled, failed),
 * 10 (row outside the home region), 11 (deleted cluster), + health missing, + CREATING /
 * UPDATING / DELETING, + mixed. Rows 2-3 (node groups, FD-4) have no call to test; rows
 * 5-7 and 12-14 are discovery (eks-discovery-freshness.test.ts, #412's tests).
 */
import { EKSClient } from '@aws-sdk/client-eks'
import { CloudWatchService, EKS_DESCRIBE_CONCURRENCY, fleetHealthOf, type CloudWatchServiceHealth } from '../cloudwatch.service'
import { AWSClientFactory } from '../aws-client-factory.service'
import awsCostService from '../aws-cost.service'
import { breakdownOf, observabilityRowFor, type RowContext } from '../observability-states'
import { resourceHealthFrom } from '../resource-health'
import { ecsCouldntCheck } from '../ecs-service-health'

// PR-5a: #422's R6 behaviour is the effectively-ON gate (eks_only); the OFF gate is pinned in multi-region-pr5a-gate.test.ts.
const MULTI_REGION_ON = { effective: true, platform: 'on', workspace: 'on', account: 'inherit' }

const HOME = 'us-east-1'
const ACCOUNT = '123456789012'
const SENTINEL = 'AWS-TEXT-SENTINEL'

let n = 0
const inventoryRow = (name: string, region: string | null = HOME) => {
  n++
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    resource_id: name,
    resource_name: name,
    resource_type: 'eks',
    resource_arn: `arn:aws:eks:${region ?? HOME}:${ACCOUNT}:cluster/${name}`,
    region,
    status: 'unknown',
    metadata: null,
  }
}

const awsError = (name: string, status: number) => Object.assign(new Error(`${SENTINEL} ${name}`), { name, $metadata: { httpStatusCode: status } })

/** What DescribeCluster answers per cluster name. */
const ANSWERS: Record<string, () => Promise<unknown>> = {
  passing: async () => ({ cluster: { status: 'ACTIVE', version: '1.30', health: { issues: [] } } }),
  issue: async () => ({ cluster: { status: 'ACTIVE', version: '1.30', health: { issues: [{ code: 'IamRoleNotFound', message: SENTINEL, resourceIds: [SENTINEL] }] } } }),
  other: async () => ({ cluster: { status: 'ACTIVE', version: '1.30', health: { issues: [{ code: 'Other', message: SENTINEL }] } } }),
  refused: async () => { throw awsError('AccessDeniedException', 403) },
  throttled: async () => { throw awsError('ThrottlingException', 400) },
  failed: async () => { throw awsError('ServerException', 500) },
  deleted: async () => { throw awsError('ResourceNotFoundException', 404) },
  health_missing: async () => ({ cluster: { status: 'ACTIVE', version: '1.30' } }),
  creating: async () => ({ cluster: { status: 'CREATING', version: '1.30', health: { issues: [] } } }),
  updating: async () => ({ cluster: { status: 'UPDATING', version: '1.30', health: { issues: [] } } }),
  deleting: async () => ({ cluster: { status: 'DELETING', version: '1.30', health: { issues: [] } } }),
  failed_state: async () => ({ cluster: { status: 'FAILED', version: '1.30', health: { issues: [] } } }),
}

function eksClient(onSend?: (name: string) => Promise<unknown>) {
  const client = new EKSClient({ region: HOME })
  ;(client as any).send = jest.fn(async (command: any) => {
    const name: string = command.input.name
    if (onSend) return onSend(name)
    const key = Object.keys(ANSWERS).find((k) => name === k || name.startsWith(`${k}-`))
    if (!key) throw new Error(`no answer for ${name}`)
    return ANSWERS[key]()
  })
  return client
}

/** One cluster through the real evaluator: its legacy row and its evidence. */
async function evaluated(name: string) {
  const service = new CloudWatchService()
  const resource = inventoryRow(name)
  const evidence = new Map<string, any>()
  const row: CloudWatchServiceHealth = await (service as any).evaluateEksService(eksClient(), resource, HOME, evidence)
  return { resource, row, evidence: evidence.get(resource.id) }
}

const ec2Passing = (id: string): Pick<CloudWatchServiceHealth, 'status' | 'monitored' | 'resourceType'> => ({ resourceType: 'ec2', status: 'healthy', monitored: true })
const undetermined = (h: ReturnType<typeof fleetHealthOf>['healthSummary']) => Math.max(0, h.monitored - h.healthy - h.degraded - h.critical - h.down)

const ctx: RowContext = { accountId: ACCOUNT, region: HOME, rangeLabel: '1h', sweepAt: new Date('2026-12-07T12:00:00Z'), blockFailed: false, stored: undefined }
const SUBJECT = { type: 'eks', lifecycleState: 'unknown', metadataType: null }
const evaluation = { capturedAt: '2026-12-07T12:00:00.000Z' }

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('EKS-1: a couldn\'t-check EKS cluster stays in the Dashboard denominator, as undetermined', () => {
  it.each(['refused', 'throttled', 'failed', 'health_missing'])('1 %s cluster + 2 passing EC2 → 2 of 3, 1 undetermined; never "2 of 2 · No issues detected"', async (name) => {
    const { row } = await evaluated(name)
    const { healthSummary, systemStatus } = fleetHealthOf([ec2Passing('a') as any, ec2Passing('b') as any, row])

    expect(healthSummary).toMatchObject({ total: 3, monitored: 3, healthy: 2, degraded: 0, critical: 0, down: 0 })
    expect(undetermined(healthSummary)).toBe(1)
    // Before: monitored 2, healthy 2 -- the Dashboard's green "2 of 2 · No issues detected".
    expect(healthSummary.monitored).not.toBe(healthSummary.healthy)
    // Undetermined never raises the system status (no failing result exists).
    expect(systemStatus).toBe('healthy')
    // Nothing in the summary marks it neutral.
    expect(healthSummary.eks).toBeUndefined()
  })
})

describe('FD-3: a deleted or deleting cluster is neutral and left out of the counts', () => {
  it.each([
    ['deleted', 'notFound'],
    ['deleting', 'deleting'],
  ])('%s + 2 passing EC2 → 2 of 2; counted on its own in healthSummary.eks', async (name, key) => {
    const { row } = await evaluated(name)
    const { healthSummary, systemStatus } = fleetHealthOf([ec2Passing('a') as any, ec2Passing('b') as any, row])

    expect(healthSummary).toMatchObject({ total: 3, monitored: 2, healthy: 2 })
    expect(undetermined(healthSummary)).toBe(0)
    // Fix round 5 (G3) added the last three keys; deleting and deleted are both in deletingOrDeleted.
    expect(healthSummary.eks).toEqual({ creating: 0, updating: 0, deleting: 0, notFound: 0, outsideHomeRegion: 0, creatingWithoutHealthData: 0, deletingOrDeleted: 1, outsideHomeRegionExisting: 0, [key]: 1 })
    expect(systemStatus).toBe('healthy')
  })
})

describe('FD-2: CREATING / UPDATING never count as an issue', () => {
  it.each(['creating', 'updating'])('a %s cluster with no issues counts as passing; healthSummary.eks says so on its own', async (name) => {
    const { row } = await evaluated(name)
    const { healthSummary, systemStatus } = fleetHealthOf([row])

    expect(healthSummary).toMatchObject({ monitored: 1, healthy: 1, degraded: 0, critical: 0 })
    expect(systemStatus).toBe('healthy')
    expect(healthSummary.eks?.[name as 'creating' | 'updating']).toBe(1)
  })
})

describe('FD-9 through the fleet: severity per code', () => {
  it('a named code is critical; Other (no severity claimed) is degraded', async () => {
    const issue = (await evaluated('issue')).row
    const other = (await evaluated('other')).row
    expect(fleetHealthOf([issue]).systemStatus).toBe('critical')
    expect(fleetHealthOf([other]).systemStatus).toBe('degraded')
  })

  it('FAILED is critical', async () => {
    expect((await evaluated('failed_state')).row.status).toBe('critical')
  })
})

describe('byte-identity: no healthSummary.eks key without a neutral EKS lifecycle', () => {
  it('passing, issue and couldn\'t-check clusters leave the summary exactly as before', async () => {
    const rows = [(await evaluated('passing')).row, (await evaluated('issue')).row, (await evaluated('refused')).row]
    expect(Object.keys(fleetHealthOf(rows).healthSummary)).toEqual(['total', 'healthy', 'degraded', 'critical', 'down', 'monitored', 'ecs'])
  })
})

describe('Operational Health: each outcome\'s row, codes only', () => {
  const ohRow = async (name: string) => {
    const { resource, row, evidence } = await evaluated(name)
    return observabilityRowFor(resource as any, row, evidence, ctx)
  }

  it.each([
    ['passing', 'passing', null],
    ['issue', 'failing', null],
    ['other', 'needs_attention', null],
    ['creating', 'passing', null],
    ['updating', 'passing', null],
    ['deleting', 'stopped', null],
    ['deleted', 'stopped', null],
    ['refused', 'unknown', 'access_denied'],
    ['throttled', 'unknown', 'throttled'],
    ['failed', 'unknown', 'query_failed'],
    ['health_missing', 'unknown', 'not_supported'],
  ])('%s → check_status %s (%s)', async (name, checkStatus, reason) => {
    const row = await ohRow(name)
    expect([row.check_status, row.unknown_reason]).toEqual([checkStatus, reason])
    expect(row.eks).toBeDefined()
    expect(JSON.stringify(row)).not.toContain(SENTINEL)
  })

  it('UPDATING was Needs attention before; now Passing with the lifecycle in the eks block', async () => {
    expect((await ohRow('updating')).eks).toEqual({
      lifecycle: 'updating', health: 'passing', severity: null, couldnt_check_reason: null, issues: [], version: '1.30',
    })
  })

  it('the eks block carries the issue codes and severities, never the message or resource ids', async () => {
    expect((await ohRow('issue')).eks?.issues).toEqual([{ code: 'IamRoleNotFound', severity: 'failing' }])
  })

  it('mixed (passing, refused, deleted): measured 2, check_failed 1, the deleted one neutral (not a failed query)', async () => {
    const rows = await Promise.all(['passing', 'refused', 'deleted'].map(ohRow))
    const { fleet } = breakdownOf(rows)
    expect(fleet).toMatchObject({ count: 3, measured: 2, passing: 1, check_unknown: 1, check_failed: 1, neutral: 1, stopped: 1 })
  })

  // Fix round 5 (G1) replaced "carries no eks block (not checked)": the sweep describes the cluster in its
  // own region, so the row now carries that eks block and its real result (own_region_result); the row's
  // outside-region fields are unchanged.
  it('a cluster outside the home region keeps its outside-region fields and carries its eks block (G1)', async () => {
    const { row, evidence } = await evaluated('passing')
    const home = observabilityRowFor({ ...inventoryRow('passing-h') } as any, row, evidence, ctx)
    const outside = observabilityRowFor({ ...inventoryRow('passing-x', 'eu-west-1') } as any, row, evidence, ctx)
    expect([outside.check_status, outside.unknown_reason, outside.last_seen, outside.metrics]).toEqual(['unknown', 'outside_region', null, []])
    expect(outside.eks).toEqual(home.eks)
    expect(outside.own_region_result?.check_status).toBe('passing')
  })
})

describe('EKS-7: Services Intelligence says couldn\'t check (undetermined), never "no telemetry"', () => {
  it.each([
    ['refused', 'no_signal', 'undetermined'],
    ['throttled', 'no_signal', 'undetermined'],
    ['failed', 'no_signal', 'undetermined'],
    ['health_missing', 'no_signal', 'undetermined'],
    ['deleted', 'no_signal', 'not_running'],
    ['deleting', 'no_signal', 'not_running'],
    ['passing', 'checks_passing', null],
    ['updating', 'checks_passing', null],
    ['issue', 'check_failing', null],
  ])('%s → %s (%s)', async (name, state, reason) => {
    const { row } = await evaluated(name)
    const health = resourceHealthFrom(SUBJECT, evaluation, row)
    expect([health.state, health.reasons[0]?.kind ?? null]).toEqual([state, reason])
  })

  it('ECS couldn\'t check, the same path: undetermined too (was no_telemetry)', () => {
    const row = { resourceType: 'ecs', status: 'unknown', monitored: false, ecs: ecsCouldntCheck('api_error') } as unknown as CloudWatchServiceHealth
    const health = resourceHealthFrom({ type: 'ecs', lifecycleState: 'active', metadataType: null }, evaluation, row)
    expect([health.state, health.reasons]).toEqual(['no_signal', [{ kind: 'undetermined' }]])
  })
})

describe('the sweep: every region described, home region counted (R6) and bounded DescribeCluster concurrency (EKS-14)', () => {
  async function sweep(rows: ReturnType<typeof inventoryRow>[], eks: EKSClient) {
    const service = new CloudWatchService()
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({
      enabled: true, region: HOME, accountId: ACCOUNT, eks, getEKSClientForRegion: () => eks,
    } as any)
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 0, byService: [], period: { start: '', end: '' } } as any)
    jest.spyOn(service as any, 'getAccount').mockResolvedValue({ account_id: ACCOUNT, nickname: null })
    jest.spyOn(service as any, 'getResourceInventory').mockResolvedValue(rows)
    jest.spyOn(service as any, 'buildObservabilitySnapshot').mockResolvedValue(null)
    return (service as any).computeMetrics('00000000-0000-4000-8000-00000000000f', '1h', MULTI_REGION_ON)
  }

  it('a cluster outside the home region is described and listed, but not counted (R6); one with no region is not described (fix round 1, decision 3)', async () => {
    const eks = eksClient()
    const rows = [inventoryRow('passing-home'), inventoryRow('passing-eu', 'eu-west-1'), inventoryRow('passing-null', null)]
    const result = await sweep(rows, eks)

    expect((eks.send as jest.Mock).mock.calls.map((c) => c[0].input.name)).toEqual(['passing-home', 'passing-eu'])
    expect(result.services.filter((s: any) => s.resourceType === 'eks').map((s: any) => [s.name, s.region, s.countedOnDashboard])).toEqual([
      ['passing-home', HOME, true],
      ['passing-eu', 'eu-west-1', false],
      ['passing-null', null, false],
    ])
    // "In another region" names only the eu-west-1 cluster; the no-region one is never called that.
    expect(result.healthSummary).toMatchObject({ total: 1, monitored: 1, healthy: 1, eks: { outsideHomeRegion: 1 } })
    expect(result.services.find((s: any) => s.name === 'passing-null')).toMatchObject({ status: 'unknown', monitored: false })
  })

  it(`at most ${EKS_DESCRIBE_CONCURRENCY} DescribeCluster calls in flight; every cluster still evaluated once, in inventory order`, async () => {
    let inFlight = 0
    let peak = 0
    const eks = eksClient(async () => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return ANSWERS.passing()
    })
    const rows = Array.from({ length: 12 }, (_, i) => inventoryRow(`passing-${String(i).padStart(2, '0')}`))
    const result = await sweep(rows, eks)

    expect(EKS_DESCRIBE_CONCURRENCY).toBe(5)
    expect(peak).toBe(EKS_DESCRIBE_CONCURRENCY)
    expect((eks.send as jest.Mock).mock.calls).toHaveLength(12)
    expect(result.services.map((s: any) => s.resourceDbId)).toEqual(rows.map((r) => r.id))
  })

  it('a failing call is not retried (each cluster described exactly once)', async () => {
    const eks = eksClient()
    await sweep([inventoryRow('throttled-1')], eks)
    expect((eks.send as jest.Mock).mock.calls).toHaveLength(1)
  })
})
