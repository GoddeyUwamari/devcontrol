/**
 * EKS health truth, backend fix round 5 (founder rulings Dec 8): additive fields only, every count
 * from the complete data. Through the real evaluator (evaluateEksService), Operational Health's row
 * (observabilityRowFor) and breakdown (breakdownOf), and the Dashboard's fleet counts
 * (fleetHealthOf). No database, no AWS: the EKS client is mocked. Placeholders only.
 *
 *   G1  an EKS cluster outside the home region carries its REAL result (own_region_result + eks),
 *       counted_on_dashboard false; the row's existing fields and every home total are unchanged.
 *   G2  type_breakdown.eks splits "stopped": creating_no_health_data, being_deleted, deleted;
 *       outside_region_checked counts the other-region clusters. stopped keeps its value.
 *   G3  healthSummary.eks: creatingWithoutHealthData, deletingOrDeleted, outsideHomeRegionExisting.
 *
 * The mock fleet is eks-fix-round-5-fleet.ts. The same fleet through both routes (real snapshot,
 * live Postgres, the 25-row pages) is routes/__tests__/eks-fix-round-5.routes.test.ts.
 */
import { EKSClient } from '@aws-sdk/client-eks'
import { CloudWatchService, fleetHealthOf, type CloudWatchServiceHealth } from '../cloudwatch.service'
import { breakdownOf, observabilityRowFor, typeSummaryOf, type ObservabilityRow, type RowContext } from '../observability-states'
import { ACCOUNT, ANSWERS, EU, HOME, MOCK_FLEET, WEST, bigFleet, type AnswerKey, type FleetCluster } from './eks-fix-round-5-fleet'

const SWEEP_AT = new Date('2026-12-08T12:00:00Z')
const ctx: RowContext = { accountId: ACCOUNT, region: HOME, rangeLabel: '1h', sweepAt: SWEEP_AT, blockFailed: false, stored: undefined }

let n = 0
function inventoryRow(name: string, region: string | null) {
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

async function evaluate(name: string, region: string | null, answer: AnswerKey) {
  const resource = inventoryRow(name, region)
  const client = new EKSClient({ region: region ?? HOME })
  ;(client as any).send = jest.fn(ANSWERS[answer])
  const evidence = new Map<string, any>()
  const row: CloudWatchServiceHealth = await (new CloudWatchService() as any).evaluateEksService(client, resource, HOME, evidence)
  const oh = observabilityRowFor(resource as any, row, evidence.get(resource.id), ctx)
  return { name, resource, row, evidence: evidence.get(resource.id), oh }
}

const evaluateFleet = (fleet: FleetCluster[]) => Promise.all(fleet.map((c) => evaluate(c.name, c.region, c.answer)))

// The 2 EC2 instances of the mock fleet: passing, in the home region (OH rows and legacy rows).
const EC2_OH: ObservabilityRow[] = ['web-a', 'web-b'].map((name) => ({
  resource_id: name,
  resource_type: 'ec2',
  name,
  region: HOME,
  check_status: 'passing',
  unknown_reason: null,
  telemetry: 'reporting',
  activity: null,
  status_detail: null,
  last_seen: SWEEP_AT.toISOString(),
  last_seen_source: 'datapoint',
  metrics: [],
}))
const EC2_ROWS = [0, 1].map(() => ({ resourceType: 'ec2', status: 'healthy', monitored: true }) as unknown as CloudWatchServiceHealth)

/** A row as it was before round 5: the added keys removed (own_region_result; the eks block of an out-of-region row). */
function withoutRound5(row: ObservabilityRow): ObservabilityRow {
  const rest: Partial<ObservabilityRow> = { ...row }
  delete rest.own_region_result
  if (row.unknown_reason === 'outside_region' || row.unknown_reason === 'outside_account') delete rest.eks
  return rest as ObservabilityRow
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('G1: an EKS cluster in another region carries its real result', () => {
  it('prod (us-west-2, passing): own_region_result passing with AWS\'s issue count and Last seen; eks block; counted_on_dashboard false', async () => {
    const { oh } = await evaluate('prod', WEST, 'passing')
    expect(oh.counted_on_dashboard).toBe(false)
    expect(oh.own_region_result).toEqual({
      region: WEST,
      check_status: 'passing',
      unknown_reason: null,
      telemetry: 'reporting',
      activity: null,
      status_detail: null,
      last_seen: SWEEP_AT.toISOString(),
      last_seen_source: 'observation',
      metrics: [{ label: 'Health issues', value: 0, statistic: null, window: 'current' }],
    })
    expect(oh.eks).toEqual({ lifecycle: 'active', health: 'passing', severity: null, couldnt_check_reason: null, issues: [], version: '1.30' })
  })

  it('dr-cluster (eu-west-1, access denied): its specific couldn\'t-check reason, no metric, no Last seen', async () => {
    const { oh } = await evaluate('dr-cluster', EU, 'accessDenied')
    expect(oh.counted_on_dashboard).toBe(false)
    expect(oh.own_region_result).toEqual({
      region: EU,
      check_status: 'unknown',
      unknown_reason: 'access_denied',
      telemetry: 'unknown',
      activity: null,
      status_detail: null,
      last_seen: null,
      last_seen_source: null,
      metrics: [],
    })
    expect(oh.eks).toMatchObject({ lifecycle: null, health: 'couldnt_check', couldnt_check_reason: 'describe_refused' })
  })

  it('every other result a home cluster can get, exactly as the same answer in the home region gets it', async () => {
    for (const answer of Object.keys(ANSWERS) as AnswerKey[]) {
      const home = (await evaluate(`home-${answer}`, HOME, answer)).oh
      const away = (await evaluate(`away-${answer}`, EU, answer)).oh
      const { region: ownRegion, ...own } = away.own_region_result!
      expect(ownRegion).toBe(EU)
      expect(own).toEqual({
        check_status: home.check_status,
        unknown_reason: home.unknown_reason,
        telemetry: home.telemetry,
        activity: home.activity,
        status_detail: home.status_detail,
        last_seen: home.last_seen,
        last_seen_source: home.last_seen_source,
        metrics: home.metrics,
      })
      expect(away.eks).toEqual(home.eks)
    }
  })

  it('the row\'s existing fields keep their value: unknown / outside_region, no Last seen, no metrics', async () => {
    for (const [name, region, answer] of [['prod', WEST, 'passing'], ['dr-cluster', EU, 'accessDenied']] as const) {
      const { oh } = await evaluate(name, region, answer)
      expect(withoutRound5(oh)).toEqual({
        resource_id: name,
        resource_type: 'eks',
        name,
        region,
        check_status: 'unknown',
        unknown_reason: 'outside_region',
        telemetry: 'unknown',
        activity: null,
        status_detail: null,
        last_seen: null,
        last_seen_source: null,
        metrics: [],
        counted_on_dashboard: false,
      })
    }
  })

  it('home-region clusters carry no own_region_result; nor does an EKS row of another account, one with no region, or one the sweep did not describe', async () => {
    const fleet = await evaluateFleet(MOCK_FLEET.filter((c) => c.region === HOME))
    for (const { oh } of fleet) expect(oh).not.toHaveProperty('own_region_result')
    const { resource, row, evidence } = await evaluate('other-account', HOME, 'passing')
    const otherAccount = observabilityRowFor({ ...resource, resource_arn: `arn:aws:eks:${HOME}:111122223333:cluster/other-account` } as any, row, evidence, ctx)
    expect(otherAccount.unknown_reason).toBe('outside_account')
    expect(otherAccount).not.toHaveProperty('own_region_result')
    expect(otherAccount).not.toHaveProperty('eks')
    const noRegion = await evaluate('no-region', null, 'passing')
    expect(noRegion.oh.unknown_reason).toBe('outside_region')
    expect(noRegion.oh).not.toHaveProperty('own_region_result')
    const notDescribed = observabilityRowFor(inventoryRow('not-described', EU) as any, undefined, undefined, ctx)
    expect(notDescribed).not.toHaveProperty('own_region_result')
    expect(notDescribed).not.toHaveProperty('eks')
  })

  it('other resource types outside the home region keep "outside, not checked" with nothing added', () => {
    const ec2 = { id: 'x', resource_id: 'i-1234567890abcdef0', resource_name: 'web-eu', resource_type: 'ec2', resource_arn: `arn:aws:ec2:${EU}:${ACCOUNT}:instance/i-1234567890abcdef0`, region: EU, status: 'running', metadata: null }
    const evaluated = { status: 'healthy' as const, responseTimeMs: null, metrics: [{ label: 'CPU', value: 5 }] }
    const evidence = { kind: 'cloudwatch' as const, queries: { cpu: 'complete' as const }, newestDatapointAt: SWEEP_AT }
    expect(observabilityRowFor(ec2, evaluated, evidence, ctx)).toEqual({
      resource_id: 'i-1234567890abcdef0',
      resource_type: 'ec2',
      name: 'web-eu',
      region: EU,
      check_status: 'unknown',
      unknown_reason: 'outside_region',
      telemetry: 'unknown',
      activity: null,
      status_detail: null,
      last_seen: null,
      last_seen_source: null,
      metrics: [],
    })
  })

  it('other-region rows stay out of home totals, fleet_summary and type_summary (the existing keys equal the pre-round-5 rows\')', async () => {
    const rows = [...EC2_OH, ...(await evaluateFleet(MOCK_FLEET)).map((e) => e.oh)]
    const now = breakdownOf(rows)
    const before = breakdownOf(rows.map(withoutRound5))
    const existingKeys = Object.keys(before.fleet)
    const pick = (b: object) => Object.fromEntries(existingKeys.map((k) => [k, (b as Record<string, unknown>)[k]]))
    expect(now.fleet).toEqual(before.fleet)
    expect(pick(now.byType.eks)).toEqual(pick(before.byType.eks))
    expect(now.byType.ec2).toEqual(before.byType.ec2)
    expect(typeSummaryOf(rows)).toEqual(typeSummaryOf(rows.map(withoutRound5)))
    // prod passes in us-west-2 but is not a passing home resource; dr-cluster is not a home couldn't-check.
    expect(now.fleet).toMatchObject({ count: 12, measured: 7, passing: 3, failing: 2, needs_attention: 1, check_unknown: 1, check_failed: 0, outside_scope: 2 })
    expect(now.byType.eks).toMatchObject({ count: 10, measured: 5, passing: 1, check_unknown: 1, check_failed: 0, outside_scope: 2 })
  })
})

describe('G2: Operational Health type breakdown splits EKS "stopped"', () => {
  it('the mock fleet: 1 creating with no health data, 1 being deleted, 1 deleted, 2 in other regions; stopped stays 3', async () => {
    const rows = [...EC2_OH, ...(await evaluateFleet(MOCK_FLEET)).map((e) => e.oh)]
    const { byType, fleet } = breakdownOf(rows)
    expect(byType.eks).toEqual({
      count: 10,
      measured: 5,
      passing: 1,
      needs_attention: 1,
      failing: 2,
      check_unknown: 1,
      check_failed: 0,
      neutral: 3,
      stopped: 3,
      no_activity: 0,
      not_enough_traffic: 0,
      not_measured: 0,
      outside_scope: 2,
      // PR-5a (FD-E): the additive per-type count of rows outside the checked region.
      outside_region: 2,
      reporting: 4,
      no_telemetry: 0,
      unknown: 1,
      creating_no_health_data: 1,
      being_deleted: 1,
      deleted: 1,
      outside_region_checked: 2,
    })
    // Only the EKS type gains them; other types and the fleet are unchanged.
    expect(byType.ec2).not.toHaveProperty('creating_no_health_data')
    expect(fleet).not.toHaveProperty('creating_no_health_data')
    expect(fleet).not.toHaveProperty('outside_region_checked')
  })

  it('a creating cluster judged on health data is not "creating with no health data"; a deleting cluster with an issue is being deleted, not failing', async () => {
    const rows = (await Promise.all([evaluate('a', HOME, 'creatingIssue'), evaluate('b', HOME, 'creatingPassing'), evaluate('c', HOME, 'deletingWithIssue')])).map((e) => e.oh)
    expect(breakdownOf(rows).byType.eks).toMatchObject({ failing: 1, passing: 1, stopped: 1, creating_no_health_data: 0, being_deleted: 1, deleted: 0 })
  })

  it('the split adds up to stopped, and outside_region_checked counts only described other-region EKS clusters (outside_scope keeps its value)', async () => {
    const rows = (await evaluateFleet(bigFleet())).map((e) => e.oh)
    rows.push(observabilityRowFor(inventoryRow('not-described', EU) as any, undefined, undefined, ctx))
    const eks = breakdownOf(rows).byType.eks
    expect(eks).toMatchObject({ count: 43, stopped: 13, creating_no_health_data: 6, being_deleted: 4, deleted: 3, outside_scope: 7, outside_region_checked: 6 })
    expect(eks.creating_no_health_data! + eks.being_deleted! + eks.deleted!).toBe(eks.stopped)
  })

  it('a type with no EKS rows gets no EKS keys; an EKS type always has all four (0 when none)', async () => {
    expect(breakdownOf(EC2_OH).byType.ec2).not.toHaveProperty('deleted')
    const { oh } = await evaluate('only', HOME, 'passing')
    expect(breakdownOf([oh]).byType.eks).toMatchObject({ creating_no_health_data: 0, being_deleted: 0, deleted: 0, outside_region_checked: 0 })
  })
})

describe('G3: explicit Dashboard counts in healthSummary.eks', () => {
  it('the mock fleet: (a) 1 staging-new, (b) 2 legacy-old + temp-test, (c) 2 prod + dr-cluster; existing fields keep their meaning', async () => {
    const rows = [...EC2_ROWS, ...(await evaluateFleet(MOCK_FLEET)).map((e) => e.row)]
    const { healthSummary, systemStatus } = fleetHealthOf(rows)
    expect(healthSummary.eks).toEqual({
      creating: 2,
      updating: 0,
      deleting: 1,
      notFound: 1,
      outsideHomeRegion: 2,
      creatingWithoutHealthData: 1,
      deletingOrDeleted: 2,
      outsideHomeRegionExisting: 2,
    })
    expect(healthSummary).toMatchObject({ total: 10, monitored: 7, healthy: 3, degraded: 1, critical: 2, down: 0 })
    expect(systemStatus).toBe('critical')
  })

  it('(a) excludes a creating cluster judged on health data; (b) is home-region only; (c) excludes deleted clusters but keeps creating, deleting, passing, failing and couldn\'t check', async () => {
    const fleet: FleetCluster[] = [
      { name: 'home-creating-judged', region: HOME, answer: 'creatingIssue' },
      { name: 'home-creating-judged-2', region: HOME, answer: 'creatingPassing' },
      { name: 'eu-creating', region: EU, answer: 'creatingNoHealth' },
      { name: 'eu-deleting', region: EU, answer: 'deleting' },
      { name: 'eu-passing', region: EU, answer: 'passing' },
      { name: 'eu-failing', region: EU, answer: 'failing' },
      { name: 'eu-denied', region: EU, answer: 'accessDenied' },
      { name: 'eu-throttled', region: EU, answer: 'throttled' },
      { name: 'eu-gone', region: EU, answer: 'notFound' },
      { name: 'west-gone', region: WEST, answer: 'notFound' },
    ]
    const { healthSummary } = fleetHealthOf((await evaluateFleet(fleet)).map((e) => e.row))
    expect(healthSummary.eks).toEqual({
      creating: 2,
      updating: 0,
      deleting: 0,
      notFound: 0,
      outsideHomeRegion: 8,
      creatingWithoutHealthData: 0,
      deletingOrDeleted: 0,
      outsideHomeRegionExisting: 6,
    })
  })

  it('a cluster with no recorded region is outside the counting scope and, unless deleted, in (c), as in outsideHomeRegion', async () => {
    const { healthSummary } = fleetHealthOf((await Promise.all([evaluate('nowhere', null, 'passing'), evaluate('nowhere-gone', null, 'notFound')])).map((e) => e.row))
    expect(healthSummary.eks).toMatchObject({ outsideHomeRegion: 2, outsideHomeRegionExisting: 1, deletingOrDeleted: 0 })
  })

  it('more than 25 clusters: every count is over the whole list', async () => {
    const rows = (await evaluateFleet(bigFleet())).map((e) => e.row)
    expect(rows).toHaveLength(42)
    expect(fleetHealthOf(rows).healthSummary.eks).toEqual({
      creating: 9,
      updating: 0,
      deleting: 4,
      notFound: 3,
      outsideHomeRegion: 6,
      creatingWithoutHealthData: 6,
      deletingOrDeleted: 7,
      outsideHomeRegionExisting: 4,
    })
    // The first 25 rows alone would give other numbers (the route test proves the API reads the whole list).
    expect(fleetHealthOf(rows.slice(0, 25)).healthSummary.eks).not.toEqual(fleetHealthOf(rows).healthSummary.eks)
  })

  it('backward compatibility: a fleet with no neutral or out-of-region cluster still has no eks key; every other field is unchanged', async () => {
    const rows = [...EC2_ROWS, ...(await Promise.all([evaluate('p', HOME, 'passing'), evaluate('f', HOME, 'failing')])).map((e) => e.row)]
    const { healthSummary } = fleetHealthOf(rows)
    expect(Object.keys(healthSummary)).toEqual(['total', 'healthy', 'degraded', 'critical', 'down', 'monitored', 'ecs'])
    expect(healthSummary).toEqual({ total: 4, healthy: 3, degraded: 0, critical: 1, down: 0, monitored: 4, ecs: { scaledToZero: 0, deleting: 0, inactive: 0 } })
  })
})
