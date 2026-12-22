/**
 * Monitoring-row failure truth (P2, PB-3): a resource type whose whole evaluation block fails keeps its
 * resources in the Dashboard's total, undetermined, and never makes the fleet look smaller or healthier.
 *
 * healthSummary.total is the eligible inventory, counted before any check runs, so every case below must
 * give the total of the run where every block succeeds. RDS is the one exception in what a failure shows:
 * its legacy row is decided by the stored status alone (OB3), so its rows are simply the usual ones.
 *
 * No database: the account and inventory reads are stubbed. Placeholders only.
 */
import { CloudWatchService } from '../cloudwatch.service'
import { AWSClientFactory } from '../aws-client-factory.service'
import awsCostService from '../aws-cost.service'
import { fakeClients, type MetricBehaviour } from '../../routes/__tests__/observability-fleet-fixture'
import { clampPageSize, decodeCursor, paginateServices } from '../cloudwatch-pagination.util'

const HOME = 'us-east-1'
const EU = 'eu-west-1'
const ACCOUNT = '111122223333'
const OTHER_ACCOUNT = '123456789012'
const OFF = { effective: false, platform: 'off', workspace: 'on', account: 'inherit' } as const
const ON = { effective: true, platform: 'on', workspace: 'on', account: 'inherit' } as const

const TYPES = ['ec2', 'load-balancer', 'rds', 'lambda', 'dynamodb', 'ecs', 'eks', 'ebs', 'cloudfront', 'aurora'] as const
type Type = (typeof TYPES)[number]

const ARN: Record<Type, (name: string, region: string) => string> = {
  ec2: (n, r) => `arn:aws:ec2:${r}:${ACCOUNT}:instance/${n}`,
  'load-balancer': (n, r) => `arn:aws:elasticloadbalancing:${r}:${ACCOUNT}:loadbalancer/app/${n}/0123456789abcdef`,
  rds: (n, r) => `arn:aws:rds:${r}:${ACCOUNT}:db:${n}`,
  lambda: (n, r) => `arn:aws:lambda:${r}:${ACCOUNT}:function:${n}`,
  dynamodb: (n, r) => `arn:aws:dynamodb:${r}:${ACCOUNT}:table/${n}`,
  ecs: (n, r) => `arn:aws:ecs:${r}:${ACCOUNT}:service/cluster-a/${n}`,
  eks: (n, r) => `arn:aws:eks:${r}:${ACCOUNT}:cluster/${n}`,
  ebs: (n, r) => `arn:aws:ec2:${r}:${ACCOUNT}:volume/${n}`,
  cloudfront: (n) => `arn:aws:cloudfront::${ACCOUNT}:distribution/${n}`,
  aurora: (n, r) => `arn:aws:rds:${r}:${ACCOUNT}:cluster:${n}`,
}
const STORED_STATUS: Partial<Record<Type, string>> = { ec2: 'running', rds: 'available', cloudfront: 'active', ebs: 'in-use', aurora: 'available' }
const METADATA: Partial<Record<Type, Record<string, unknown>>> = { 'load-balancer': { type: 'application' }, cloudfront: { is_enabled: true } }

let n = 0
function resource(type: Type, name: string, region = type === 'cloudfront' ? 'global' : HOME) {
  n += 1
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    resource_id: name,
    resource_name: name,
    resource_type: type,
    resource_arn: ARN[type](name, region),
    region,
    status: STORED_STATUS[type] ?? 'active',
    metadata: METADATA[type] ?? null,
  }
}
type Resource = ReturnType<typeof resource>

/** Two of every type (one Aurora cluster: the fake API answers for one). */
const wholeFleet = (): Resource[] => TYPES.flatMap((type) => (type === 'aurora' ? [resource(type, 'aurora-main')] : [resource(type, `${type}-a`), resource(type, `${type}-b`)]))

const HEALTHY: Record<string, number> = { StatusCheckFailed: 0, CPUUtilization: 10, TargetResponseTime: 0.01, RequestCount: 500, Invocations: 10, Errors: 0, SystemErrors: 0, ThrottledRequests: 0, TotalErrorRate: 0 }
function healthyMetrics(rows: Resource[]): Record<string, MetricBehaviour> {
  const values = { kind: 'values', byMetric: HEALTHY } as const
  return Object.fromEntries(rows.flatMap((r) => [[r.resource_id, values], [`app/${r.resource_id}/0123456789abcdef`, values]]))
}

/** Makes the named types' whole blocks throw, whatever the evaluator (never an ordinary AWS error, which PR-5b handles per query). */
function failBlocks(service: CloudWatchService, types: readonly Type[]) {
  const proto = CloudWatchService.prototype as any
  const failing = new Set<string>(types)
  const batch = proto.evaluateCapabilityBatchInRegions
  jest.spyOn(service as any, 'evaluateCapabilityBatchInRegions').mockImplementation(function (this: any, ...args: any[]) {
    if (failing.has(args[2].resourceType)) throw new Error('simulated block failure')
    return batch.apply(service, args)
  })
  const own: Array<[Type, string]> = [['ecs', 'evaluateEcsService'], ['eks', 'evaluateEksService'], ['ebs', 'evaluateEbsVolumes'], ['cloudfront', 'evaluateCloudFrontDistributions'], ['aurora', 'evaluateAuroraClusters']]
  for (const [type, method] of own) {
    if (failing.has(type)) jest.spyOn(service as any, method).mockRejectedValue(new Error('simulated block failure'))
  }
}

async function sweep(rows: Resource[], failed: readonly Type[] = [], setting: typeof ON | typeof OFF = OFF) {
  const service = new CloudWatchService()
  jest.spyOn(service as any, 'getAccount').mockResolvedValue({ account_id: ACCOUNT, nickname: null })
  jest.spyOn(service as any, 'getResourceInventory').mockResolvedValue(rows)
  const snapshot = jest.spyOn(service as any, 'buildObservabilitySnapshot').mockResolvedValue(null)
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({
    ...fakeClients({ metrics: healthyMetrics(rows), accountId: ACCOUNT }),
    getEKSClientForRegion: () => ({ send: async () => ({ cluster: { status: 'ACTIVE', version: '1.30', health: { issues: [] } } }) }),
  })
  failBlocks(service, failed)
  const result = await (service as any).computeMetrics('00000000-0000-4000-8000-00000000000f', '1h', setting)
  return { result, snapshotInput: snapshot.mock.calls[0][0] as any }
}

const undetermined = (h: any) => h.monitored - h.healthy - h.degraded - h.critical - h.down
const stable = (services: any[]) => services.map((s) => JSON.stringify(s))

beforeEach(() => {
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 0 } as any)
  jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('one type block failing among ten', () => {
  it.each(TYPES)('%s: the total is unchanged, its resources are undetermined, every other type keeps its results', async (type) => {
    const rows = wholeFleet()
    const good = (await sweep(rows)).result
    jest.restoreAllMocks()
    jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 0 } as any)
    const { result, snapshotInput } = await sweep(rows, [type])
    const mine = rows.filter((r) => r.resource_type === type).length

    // The baseline is a real one: everything checked passed (RDS is never monitored on the Dashboard).
    expect(good.healthSummary).toMatchObject({ total: 19, monitored: 17, healthy: 17 })

    expect(result.healthSummary.total).toBe(19)
    expect(result.services.map((s: any) => s.resourceDbId)).toEqual(good.services.map((s: any) => s.resourceDbId))
    // No other type's row changed in any way.
    const others = (r: any) => stable(r.services.filter((s: any) => s.resourceType !== type))
    expect(others(result)).toEqual(others(good))

    const failedRows = result.services.filter((s: any) => s.resourceType === type)
    expect(failedRows).toHaveLength(mine)
    if (type === 'rds') {
      expect(stable(result.services)).toEqual(stable(good.services))
      expect(result.healthSummary).toEqual(good.healthSummary)
    } else {
      for (const s of failedRows) {
        expect(s).toMatchObject({ status: 'unknown', monitored: true, checkOutcome: 'check_failed', checkFailure: 'query_failed', uptime: null, responseTimeMs: null, errorRate: null })
        expect(s.countedOnDashboard).not.toBe(false)
      }
      expect(result.healthSummary).toMatchObject({ monitored: 17, healthy: 17 - mine, degraded: 0, critical: 0, down: 0 })
      expect(undetermined(result.healthSummary)).toBe(mine)
    }

    // Operational Health gets what it got before: the evaluated rows only, and the failed block's name.
    expect([...snapshotInput.failedBlocks]).toEqual([type])
    expect(stable(snapshotInput.services)).toEqual(others(good))
  })

  it('a failed block does not hide another type\'s real issue: the aggregate still says so', async () => {
    const rows = [resource('ec2', 'ec2-ok'), resource('cloudfront', 'cdn-off'), resource('lambda', 'fn-a')]
    rows[1].metadata = { is_enabled: false }
    const { result } = await sweep(rows, ['lambda'])
    expect(result.systemStatus).toBe('down')
    expect(result.healthSummary).toMatchObject({ total: 3, monitored: 3, healthy: 1, down: 1 })
    expect(undetermined(result.healthSummary)).toBe(1)
  })
})

it('every block failing: the total is unchanged and nothing passes', async () => {
  const rows = wholeFleet()
  const { result, snapshotInput } = await sweep(rows, TYPES)
  expect(result.healthSummary).toMatchObject({ total: 19, monitored: 17, healthy: 0, degraded: 0, critical: 0, down: 0 })
  expect(undetermined(result.healthSummary)).toBe(17)
  expect(result.services).toHaveLength(19)
  expect(snapshotInput.services).toEqual([])
})

it('zero findings and a failed check are different answers for the same fleet', async () => {
  const rows = [...Array.from({ length: 10 }, (_, i) => resource('ec2', `web-${i}`)), ...Array.from({ length: 5 }, (_, i) => resource('lambda', `fn-${i}`))]
  const passed = (await sweep(rows)).result.healthSummary
  jest.restoreAllMocks()
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 0 } as any)
  const failed = (await sweep(rows, ['lambda'])).result.healthSummary
  expect([passed.total, passed.monitored, passed.healthy, undetermined(passed)]).toEqual([15, 15, 15, 0])
  expect([failed.total, failed.monitored, failed.healthy, undetermined(failed)]).toEqual([15, 15, 10, 5])
})

it('the total is the eligible inventory, not the rows that came back (review L-1): a check that loses its rows without failing changes nothing', async () => {
  const rows = wholeFleet()
  jest.spyOn(CloudWatchService.prototype as any, 'evaluateEbsVolumes').mockResolvedValue([])
  const { result, snapshotInput } = await sweep(rows)
  expect([...snapshotInput.failedBlocks]).toEqual([])
  expect(result.services).toHaveLength(17)
  expect(result.healthSummary).toMatchObject({ total: 19, monitored: 15, healthy: 15 })
})

describe('resources that were never eligible stay out of the total', () => {
  it('another region (not checked) and another account: listed once, not counted, with or without the failure', async () => {
    const rows = [resource('lambda', 'fn-home'), resource('lambda', 'fn-eu', EU), resource('lambda', 'fn-other')]
    rows[2].resource_arn = rows[2].resource_arn.replace(ACCOUNT, OTHER_ACCOUNT)
    const { result } = await sweep(rows, ['lambda'])
    expect(result.healthSummary).toMatchObject({ total: 1, monitored: 1, healthy: 0 })
    expect(result.services.map((s: any) => [s.name, s.checkOutcome, s.countedOnDashboard])).toEqual([
      ['fn-home', 'check_failed', undefined],
      ['fn-eu', 'not_checked', false],
      ['fn-other', 'check_failed', false],
    ])
  })

  it('EKS while multi-region is on: an other-region cluster is listed, named as elsewhere, not counted', async () => {
    const { result } = await sweep([resource('eks', 'home'), resource('eks', 'eu', EU)], ['eks'], ON)
    expect(result.healthSummary).toMatchObject({ total: 1, monitored: 1, healthy: 0, eks: { outsideHomeRegion: 1, outsideHomeRegionExisting: 1 } })
    expect(result.services.map((s: any) => [s.name, s.region, s.countedOnDashboard])).toEqual([['home', HOME, true], ['eu', EU, false]])
  })

  it('a load balancer with no metric dimension, a network load balancer, S3: in neither total', async () => {
    const odd = resource('load-balancer', 'odd')
    odd.resource_arn = `arn:aws:elasticloadbalancing:${HOME}:${ACCOUNT}:unparsed`
    const nlb = resource('load-balancer', 'nlb')
    nlb.metadata = { type: 'network' }
    const bucket = { ...resource('lambda', 'bucket'), resource_type: 's3' as any }
    const rows = [resource('load-balancer', 'app'), odd, nlb, bucket]
    const good = (await sweep(rows)).result
    jest.restoreAllMocks()
    jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 0 } as any)
    const { result } = await sweep(rows, ['load-balancer'])
    expect([good.healthSummary.total, good.services.length]).toEqual([1, 1])
    expect([result.healthSummary.total, result.services.length]).toEqual([1, 1])
  })
})

it('pages of a fleet with failed blocks: fixed type order, nothing repeated or skipped', async () => {
  const { result } = await sweep(wholeFleet(), ['lambda', 'cloudfront'])
  const seen: any[] = []
  let cursor: string | undefined
  do {
    const page = paginateServices(result.services, decodeCursor(cursor), clampPageSize('4'))
    seen.push(...page.services)
    cursor = page.pagination.cursor ?? undefined
  } while (cursor)
  expect(seen.map((s) => s.resourceDbId)).toEqual(result.services.map((s: any) => s.resourceDbId))
  expect([...new Set(seen.map((s) => s.resourceType))]).toEqual(['ec2', 'load-balancer', 'rds', 'lambda', 'dynamodb', 'ecs', 'eks', 'ebs', 'cloudfront', 'aurora'])
})
