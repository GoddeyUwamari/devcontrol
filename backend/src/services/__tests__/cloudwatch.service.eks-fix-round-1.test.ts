/**
 * EKS health truth, backend fix round 1 (founder rulings Dec 7, R1-R8): one regression test
 * per ruling, through the real evaluator and every consumer of its row -- the Dashboard's
 * fleet counts (fleetHealthOf), Operational Health (observabilityRowFor), Services
 * Intelligence (resourceHealthFrom) -- and the sweep. No database, no AWS: clients are
 * mocked. Placeholders only.
 *
 *   R1  DELETING: neutral, left out of the active health counts (kept as built).
 *   R2  CREATING with no health data: the neutral `creating` state, left out of pass/fail and
 *       never undetermined; CREATING with health data is judged on it (issues still count).
 *       UPDATING with no health data stays undetermined.
 *   R3  the 18 named issue codes fail; Other / unknown codes need attention (kept as built).
 *   R4  no test in round 1 (the trace found no conversion between Resource Explorer's type
 *       forms). Round 2 built the founder's fallback match: resourceExplorer.eks-cluster-match.test.ts.
 *   R5  the extended-support mismatch flag is read by nothing on the health path (guard here;
 *       behaviour in eks-discovery-freshness.test.ts and services-coverage-eks-discovery.test.ts).
 *   R6  clusters outside the home region are described, listed and checked; countedOnDashboard
 *       says which clusters count; the Dashboard's counts hold only those.
 *   R7  "Health issues" is AWS's raw issue count.
 *   R8  at most 5 DescribeCluster calls in flight; no retries; throttled is couldn't check.
 */
import * as fs from 'fs'
import * as path from 'path'
import { EKSClient } from '@aws-sdk/client-eks'
import { CloudWatchService, EKS_DESCRIBE_CONCURRENCY, fleetHealthOf, type CloudWatchServiceHealth } from '../cloudwatch.service'
import { AWSClientFactory } from '../aws-client-factory.service'
import awsCostService from '../aws-cost.service'
import { observabilityRowFor, type RowContext } from '../observability-states'
import { resourceHealthFrom } from '../resource-health'
import { EKS_ISSUE_SEVERITY } from '../eks-cluster-health'

// PR-5a: #422's R6 behaviour is the effectively-ON gate (eks_only); the OFF gate is pinned in multi-region-pr5a-gate.test.ts.
const MULTI_REGION_ON = { effective: true, platform: 'on', workspace: 'on', account: 'inherit' }

const HOME = 'us-east-1'
const EU = 'eu-west-1'
const ACCOUNT = '123456789012'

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

const awsError = (name: string, status: number) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } })
const cluster = (status: string, health?: unknown) => async () => ({ cluster: { status, version: '1.30', ...(health === undefined ? {} : { health }) } })

const ANSWERS: Record<string, () => Promise<unknown>> = {
  passing: cluster('ACTIVE', { issues: [] }),
  deleting: cluster('DELETING', { issues: [] }),
  creating_nohealth: cluster('CREATING'),
  creating_emptyhealth: cluster('CREATING', {}),
  creating_passing: cluster('CREATING', { issues: [] }),
  creating_issue: cluster('CREATING', { issues: [{ code: 'IamRoleNotFound' }] }),
  creating_other: cluster('CREATING', { issues: [{ code: 'Other' }] }),
  updating_nohealth: cluster('UPDATING'),
  twice: cluster('ACTIVE', { issues: [{ code: 'Ec2SubnetNotFound' }, { code: 'Ec2SubnetNotFound' }, { code: 'VpcNotFound' }] }),
  throttled: async () => { throw awsError('ThrottlingException', 400) },
}

function eksClient(onSend?: (name: string) => Promise<unknown>) {
  const client = new EKSClient({ region: HOME })
  ;(client as any).send = jest.fn(async (command: any) => {
    const name: string = command.input.name
    if (onSend) return onSend(name)
    const key = Object.keys(ANSWERS).sort((a, b) => b.length - a.length).find((k) => name === k || name.startsWith(`${k}-`))
    if (!key) throw new Error(`no answer for ${name}`)
    return ANSWERS[key]()
  })
  return client
}

async function evaluated(name: string, region: string | null = HOME) {
  const resource = inventoryRow(name, region)
  const evidence = new Map<string, any>()
  const row: CloudWatchServiceHealth = await (new CloudWatchService() as any).evaluateEksService(eksClient(), resource, HOME, evidence)
  return { resource, row, evidence: evidence.get(resource.id) }
}

async function sweep(rows: ReturnType<typeof inventoryRow>[], eks: EKSClient) {
  const service = new CloudWatchService()
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ enabled: true, region: HOME, accountId: ACCOUNT, eks, getEKSClientForRegion: () => eks } as any)
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 0, byService: [], period: { start: '', end: '' } } as any)
  jest.spyOn(service as any, 'getAccount').mockResolvedValue({ account_id: ACCOUNT, nickname: null })
  jest.spyOn(service as any, 'getResourceInventory').mockResolvedValue(rows)
  jest.spyOn(service as any, 'buildObservabilitySnapshot').mockResolvedValue(null)
  return (service as any).computeMetrics('00000000-0000-4000-8000-00000000000f', '1h', MULTI_REGION_ON)
}

const ec2 = { resourceType: 'ec2', status: 'healthy', monitored: true } as unknown as CloudWatchServiceHealth
const ctx: RowContext = { accountId: ACCOUNT, region: HOME, rangeLabel: '1h', sweepAt: new Date('2026-12-07T12:00:00Z'), blockFailed: false, stored: undefined }
const SUBJECT = { type: 'eks', lifecycleState: 'unknown', metadataType: null }
const evaluation = { capturedAt: '2026-12-07T12:00:00.000Z' }
const undetermined = (h: ReturnType<typeof fleetHealthOf>['healthSummary']) => Math.max(0, h.monitored - h.healthy - h.degraded - h.critical - h.down)

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('R1: DELETING is neutral, left out of the active health counts', () => {
  it('deleting + 2 passing EC2 → 2 of 2, nothing undetermined, Stopped in Operational Health, not running in SI', async () => {
    const { resource, row, evidence } = await evaluated('deleting')
    const { healthSummary, systemStatus } = fleetHealthOf([ec2, ec2, row])
    expect(healthSummary).toMatchObject({ total: 3, monitored: 2, healthy: 2, degraded: 0, critical: 0 })
    expect(undetermined(healthSummary)).toBe(0)
    expect(healthSummary.eks).toMatchObject({ deleting: 1 })
    expect(systemStatus).toBe('healthy')
    expect(observabilityRowFor(resource as any, row, evidence, ctx).check_status).toBe('stopped')
    expect(resourceHealthFrom(SUBJECT, evaluation, row)).toMatchObject({ state: 'no_signal', reasons: [{ kind: 'not_running' }] })
  })
})

describe('R2: CREATING vs health data', () => {
  it.each(['creating_nohealth', 'creating_emptyhealth'])('%s: the neutral creating state, out of pass/fail, never undetermined', async (name) => {
    const { resource, row, evidence } = await evaluated(name)
    expect(row.eks).toMatchObject({ lifecycle: 'creating', health: 'neutral', couldntCheckReason: null })
    expect([row.status, row.monitored]).toEqual(['unknown', false])
    expect(row.metrics).toBeUndefined()

    const { healthSummary, systemStatus } = fleetHealthOf([ec2, ec2, row])
    expect(healthSummary).toMatchObject({ total: 3, monitored: 2, healthy: 2, degraded: 0, critical: 0 })
    expect(undetermined(healthSummary)).toBe(0)
    expect(healthSummary.eks).toMatchObject({ creating: 1 })
    expect(systemStatus).toBe('healthy')

    const oh = observabilityRowFor(resource as any, row, evidence, ctx)
    expect([oh.check_status, oh.unknown_reason]).toEqual(['stopped', null])
    expect(evidence).toMatchObject({ queries: { describe: 'complete' }, stopped: true, unsupported: false })
    expect(resourceHealthFrom(SUBJECT, evaluation, row).reasons).not.toContainEqual({ kind: 'undetermined' })
  })

  it.each([
    ['creating_issue', 'critical', 'failing'],
    ['creating_other', 'degraded', 'needs_attention'],
  ])('%s: the health data is judged; the issue counts (%s)', async (name, status, checkStatus) => {
    const { resource, row, evidence } = await evaluated(name)
    expect(row.eks).toMatchObject({ lifecycle: 'creating', health: 'needs_attention' })
    const { healthSummary, systemStatus } = fleetHealthOf([ec2, row])
    expect(healthSummary.monitored).toBe(2)
    expect(healthSummary[status as 'critical' | 'degraded']).toBe(1)
    expect(systemStatus).toBe(status)
    expect(observabilityRowFor(resource as any, row, evidence, ctx).check_status).toBe(checkStatus)
  })

  it('CREATING with health data and no issues passes; UPDATING with no health data is undetermined', async () => {
    expect((await evaluated('creating_passing')).row).toMatchObject({ status: 'healthy', monitored: true })
    const updating = (await evaluated('updating_nohealth')).row
    expect(updating.eks).toMatchObject({ lifecycle: 'updating', health: 'couldnt_check', couldntCheckReason: 'health_missing' })
    expect(undetermined(fleetHealthOf([ec2, updating]).healthSummary)).toBe(1)
  })
})

describe('R3: severities kept as built', () => {
  it('18 named codes fail; Other claims none', () => {
    const entries = Object.entries(EKS_ISSUE_SEVERITY)
    expect(entries.filter(([, s]) => s === 'failing')).toHaveLength(18)
    expect(entries.filter(([, s]) => s === null).map(([c]) => c)).toEqual(['Other'])
  })
})

describe('R5: the extended-support mismatch flag is diagnostic only', () => {
  it('only the coverage route imports it: no health, count, status, Dashboard or scan-state module reads it', () => {
    const src = path.join(__dirname, '..', '..')
    const importers: string[] = []
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) { if (entry.name !== '__tests__' && entry.name !== 'node_modules') walk(full); continue }
        if (!/\.ts$/.test(entry.name)) continue
        if (/eks-discovery-freshness/.test(fs.readFileSync(full, 'utf8')) && !full.endsWith('eks-discovery-freshness.ts')) importers.push(path.relative(src, full))
      }
    }
    walk(src)
    expect(importers).toEqual([path.join('routes', 'services-coverage.routes.ts')])
    expect(fs.readFileSync(path.join(src, 'routes', 'services-coverage.routes.ts'), 'utf8').match(/extended_support_mismatch/g) ?? []).toEqual([])
  })
})

describe('R6: clusters outside the home region are back; countedOnDashboard scopes the Dashboard', () => {
  it('an out-of-region cluster is described and in the API with countedOnDashboard false; the home one true; only the home one counts', async () => {
    const eks = eksClient()
    const rows = [inventoryRow('passing-home'), inventoryRow('passing-eu', EU)]
    const result = await sweep(rows, eks)

    expect((eks.send as jest.Mock).mock.calls.map((c) => c[0].input.name)).toEqual(['passing-home', 'passing-eu'])
    const eksRows = result.services.filter((s: any) => s.resourceType === 'eks')
    expect(eksRows.map((s: any) => [s.name, s.region, s.countedOnDashboard, s.status])).toEqual([
      ['passing-home', HOME, true, 'healthy'],
      ['passing-eu', EU, false, 'healthy'],
    ])
    expect(result.healthSummary).toMatchObject({ total: 1, monitored: 1, healthy: 1, eks: { outsideHomeRegion: 1 } })
  })

  it('an out-of-region cluster with an issue never changes the Dashboard totals or systemStatus', async () => {
    const issue = (await evaluated('creating_issue', EU)).row
    expect(issue.countedOnDashboard).toBe(false)
    const { healthSummary, systemStatus } = fleetHealthOf([ec2, issue])
    expect(healthSummary).toMatchObject({ total: 1, monitored: 1, healthy: 1, critical: 0 })
    expect(systemStatus).toBe('healthy')
  })

  it('a fleet with out-of-scope clusters always carries the scope signal (never a bare all-healthy summary)', async () => {
    const eu = (await evaluated('passing', EU)).row
    const { healthSummary } = fleetHealthOf([ec2, eu])
    // Fix round 5 (G3) added the last three keys: the cluster still exists, so it is in outsideHomeRegionExisting.
    expect(healthSummary.eks).toEqual({ creating: 0, updating: 0, deleting: 0, notFound: 0, outsideHomeRegion: 1, creatingWithoutHealthData: 0, deletingOrDeleted: 0, outsideHomeRegionExisting: 1 })
    // And with none out of scope the summary keeps its exact keys.
    expect(Object.keys(fleetHealthOf([ec2, (await evaluated('passing')).row]).healthSummary)).toEqual(['total', 'healthy', 'degraded', 'critical', 'down', 'monitored', 'ecs'])
  })

  it('Operational Health lists it outside the region with counted_on_dashboard false; the home row true', async () => {
    const eu = await evaluated('passing', EU)
    const ohEu = observabilityRowFor(eu.resource as any, eu.row, eu.evidence, ctx)
    expect([ohEu.region, ohEu.unknown_reason, ohEu.counted_on_dashboard]).toEqual([EU, 'outside_region', false])
    const home = await evaluated('passing')
    const ohHome = observabilityRowFor(home.resource as any, home.row, home.evidence, ctx)
    expect([ohHome.check_status, ohHome.counted_on_dashboard]).toEqual(['passing', true])
  })

  it('Services Intelligence reads the out-of-region cluster\'s real state, as before this branch', async () => {
    expect(resourceHealthFrom(SUBJECT, evaluation, (await evaluated('passing', EU)).row).state).toBe('checks_passing')
  })
})

describe('R7: "Health issues" is AWS\'s raw issue count', () => {
  it('3 issues (2 with the same code) → 3, while the codes list stays the distinct codes', async () => {
    const { row } = await evaluated('twice')
    expect(row.signals).toEqual({ issueCount: 3 })
    expect(row.metrics).toEqual([{ label: 'Health issues', value: 3 }])
    expect(row.eks?.issues.map((i) => i.code)).toEqual(['Ec2SubnetNotFound', 'VpcNotFound'])
  })
})

describe('R8: concurrency cap 5, no retries, throttled is couldn\'t check', () => {
  it('at most 5 in flight across regions; a throttled cluster is described once and is undetermined', async () => {
    let inFlight = 0
    let peak = 0
    const eks = eksClient(async (name) => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 5))
      inFlight--
      return name.startsWith('throttled') ? ANSWERS.throttled() : ANSWERS.passing()
    })
    const rows = [inventoryRow('throttled-1'), ...Array.from({ length: 11 }, (_, i) => inventoryRow(`passing-${i}`, i % 2 ? EU : HOME))]
    const result = await sweep(rows, eks)
    expect(EKS_DESCRIBE_CONCURRENCY).toBe(5)
    expect(peak).toBe(5)
    expect((eks.send as jest.Mock).mock.calls).toHaveLength(12)
    const throttled = result.services.find((s: any) => s.name === 'throttled-1')
    expect(throttled.eks).toMatchObject({ health: 'couldnt_check', couldntCheckReason: 'describe_throttled' })
  })
})
