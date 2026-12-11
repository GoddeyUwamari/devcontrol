/**
 * EKS health truth, backend fix round 4, F3 (founder ruling Dec 8; review N-3, mutant V07):
 * an EKS cluster is de-duplicated by its ARN, never by its name.
 *
 *   1. Two distinct clusters named "prod" in two different regions: both discovered (each by
 *      its own region's search), both listed, and each counted by its own state (the home one
 *      on the Dashboard, the other outside the home region). Two distinct "prod" ARNs that
 *      reach the same search (an organization-wide view: two accounts, one region) are both
 *      recorded: the case a name key would collapse.
 *   2. One cluster matching both discovery paths (CfnResourceType AWS::EKS::Cluster and
 *      ResourceType eks:cluster) is listed exactly once.
 *
 * No database, no AWS: clients are mocked. Placeholder accounts and synthetic ARNs only.
 */
import { Resource as REResource } from '@aws-sdk/client-resource-explorer-2'
import { EKSClient } from '@aws-sdk/client-eks'
import { ResourceExplorerService } from '../resourceExplorer.service'
import { CloudWatchService } from '../cloudwatch.service'
import { AWSClientFactory } from '../aws-client-factory.service'
import awsCostService from '../aws-cost.service'

// PR-5a: #422's R6 behaviour is the effectively-ON gate (eks_only); the OFF gate is pinned in multi-region-pr5a-gate.test.ts.
const MULTI_REGION_ON = { effective: true, platform: 'on', workspace: 'on', account: 'inherit' }

const HOME = 'us-east-1'
const EU = 'eu-west-1'
const ACCOUNT = '111122223333'
const OTHER_ACCOUNT = '123456789012'
const NAME = 'prod'
const arnOf = (region: string, account = ACCOUNT, name = NAME) => `arn:aws:eks:${region}:${account}:cluster/${name}`
const tags = [{ Name: 'tags', Data: [] }]

const normalize = (resources: Partial<REResource>[], region: string) => new ResourceExplorerService().normalize(resources as REResource[], region)
const eksArns = (resources: Partial<REResource>[], region: string) =>
  normalize(resources, region).genericEntries.filter((e) => e.resourceType === 'eks').map((e) => e.arn)
const byCfn = (arn: string, region: string) => ({ Arn: arn, Region: region, Service: 'eks', CfnResourceType: 'AWS::EKS::Cluster', Properties: tags })
const byType = (arn: string, region: string) => ({ Arn: arn, Region: region, Service: 'eks', ResourceType: 'eks:cluster', Properties: tags })
const byBoth = (arn: string, region: string) => ({ ...byCfn(arn, region), ResourceType: 'eks:cluster' })

const quiet = () => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
  jest.spyOn(console, 'log').mockImplementation(() => {})
}
beforeEach(quiet)
afterEach(() => jest.restoreAllMocks())

describe('F3.1: two distinct clusters named "prod" are two clusters', () => {
  it('in two regions: each region\'s own search records its own "prod"; neither search drops or takes the other', () => {
    const [home, eu] = [arnOf(HOME), arnOf(EU)]
    // Each search may also return the other region's result (left to that region's own search).
    expect(eksArns([byType(eu, EU), byType(home, HOME)], HOME)).toEqual([home])
    expect(eksArns([byCfn(home, HOME), byCfn(eu, EU)], EU)).toEqual([eu])
    // Across both regions' searches: two clusters, one entry each.
    const all = [...eksArns([byBoth(home, HOME), byBoth(eu, EU)], HOME), ...eksArns([byBoth(home, HOME), byBoth(eu, EU)], EU)]
    expect(all).toEqual([home, eu])
  })

  it('in one search (an organization-wide view: two accounts, one region): both are recorded, whichever field matched each', () => {
    const [mine, other] = [arnOf(HOME), arnOf(HOME, OTHER_ACCOUNT)]
    expect(eksArns([byType(mine, HOME), byType(other, HOME)], HOME)).toEqual([mine, other])
    expect(eksArns([byCfn(mine, HOME), byType(other, HOME)], HOME)).toEqual([mine, other])
    expect(eksArns([byBoth(other, HOME), byBoth(mine, HOME), byCfn(other, HOME)], HOME)).toEqual([other, mine])
  })

  it('both are listed and each is counted by its own state (the home one on the Dashboard, the other outside it)', async () => {
    let n = 0
    const row = (region: string) => {
      n++
      return {
        id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
        resource_id: NAME,
        resource_name: NAME,
        resource_type: 'eks',
        resource_arn: arnOf(region),
        region,
        status: 'unknown',
        metadata: null,
      }
    }
    const regionalClient = (region: string, health: unknown) => {
      const client = new EKSClient({ region })
      ;(client as any).send = jest.fn(async (command: any) => {
        if (command.input.name !== NAME) throw new Error('unexpected cluster')
        return { cluster: { name: NAME, arn: arnOf(region), status: 'ACTIVE', version: '1.30', health } }
      })
      return client
    }
    const sweep = async (homeHealth: unknown, euHealth: unknown) => {
      const clients: Record<string, EKSClient> = { [HOME]: regionalClient(HOME, homeHealth), [EU]: regionalClient(EU, euHealth) }
      const service = new CloudWatchService()
      jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({
        enabled: true, region: HOME, accountId: ACCOUNT, eks: clients[HOME], getEKSClientForRegion: (region: string) => clients[region],
      } as any)
      jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 0, byService: [], period: { start: '', end: '' } } as any)
      jest.spyOn(service as any, 'getAccount').mockResolvedValue({ account_id: ACCOUNT, nickname: null })
      jest.spyOn(service as any, 'getResourceInventory').mockResolvedValue([row(HOME), row(EU)])
      jest.spyOn(service as any, 'buildObservabilitySnapshot').mockResolvedValue(null)
      const result = await (service as any).computeMetrics('00000000-0000-4000-8000-00000000000f', '1h', MULTI_REGION_ON)
      for (const region of [HOME, EU]) expect((clients[region].send as jest.Mock).mock.calls).toHaveLength(1)
      return result
    }
    const failing = { issues: [{ code: 'IamRoleNotFound' }] }

    // Home passing, EU failing: both listed with their own state; only the home one counts.
    const a = await sweep({ issues: [] }, failing)
    expect(a.services.filter((s: any) => s.resourceType === 'eks').map((s: any) => [s.name, s.region, s.status, s.countedOnDashboard])).toEqual([
      [NAME, HOME, 'healthy', true],
      [NAME, EU, 'critical', false],
    ])
    expect(a.healthSummary).toMatchObject({ total: 1, monitored: 1, healthy: 1, critical: 0, eks: { outsideHomeRegion: 1 } })
    expect(a.systemStatus).toBe('healthy')

    // The other way round: the home "prod" is the failing one, and it is the one counted.
    jest.restoreAllMocks()
    quiet()
    const b = await sweep(failing, { issues: [] })
    expect(b.services.filter((s: any) => s.resourceType === 'eks').map((s: any) => [s.name, s.region, s.status, s.countedOnDashboard])).toEqual([
      [NAME, HOME, 'critical', true],
      [NAME, EU, 'healthy', false],
    ])
    expect(b.healthSummary).toMatchObject({ total: 1, monitored: 1, healthy: 0, critical: 1, eks: { outsideHomeRegion: 1 } })
    expect(b.systemStatus).toBe('critical')
  })
})

describe('F3.2: one cluster matching both discovery paths is listed exactly once', () => {
  it('one result carrying both fields, and the same ARN returned again by either field: one entry', () => {
    const arn = arnOf(HOME)
    const { genericEntries } = normalize([byBoth(arn, HOME), byCfn(arn, HOME), byType(arn, HOME)], HOME)
    expect(genericEntries).toEqual([{ arn, resourceType: 'eks', region: HOME, service: 'eks', tags: {}, tagsState: 'observed' }])
  })

  it('beside another account\'s "prod" in the same search: the doubly matched one once, the other once', () => {
    const [mine, other] = [arnOf(HOME), arnOf(HOME, OTHER_ACCOUNT)]
    expect(eksArns([byCfn(mine, HOME), byType(mine, HOME), byType(other, HOME), byBoth(mine, HOME)], HOME)).toEqual([mine, other])
  })
})
