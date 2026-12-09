/**
 * EKS health truth UI, Dashboard → Across DevControl → Monitoring row (board 0 rows 17-20; board 4/5 cases A-C,
 * case C's string from the founder, Dec 8). Built on backend fix round 5's explicit Dashboard counts (G3:
 * healthSummary.eks.creatingWithoutHealthData / deletingOrDeleted / outsideHomeRegionExisting), computed from the
 * whole fleet: never from the 25-row services page. Row 19: the per-type caption counts only the clusters in
 * "N resources monitored" (countedOnDashboard). The summaries are backend-fix-round-5.md §2 G3's for the mock fleet.
 * Fixtures only: synthetic names, the documented placeholder instance IDs, no AWS data.
 */
import { describe, expect, it } from 'vitest'
import { resourceChecksView } from '@/components/dashboard/resource-checks-section'
import { monitoringRowParts } from '@/app/(app)/dashboard/acrossDevControl'

const HOME = 'us-east-1'
type Row = Record<string, unknown>

const ec2 = (id: string): Row => ({ resourceId: id, name: id, description: '', resourceType: 'ec2', status: 'healthy', uptime: 100, responseTimeMs: null, errorRate: null, critical: false, monitored: true })
/** A legacy EKS row as cloudwatch.service.ts sends it (status / monitored from legacyEksStatusOf). */
const eks = (name: string, status: string, monitored: boolean, region = HOME): Row => ({
  resourceId: name, name, description: 'EKS cluster', resourceType: 'eks', status, uptime: null, responseTimeMs: null, errorRate: null,
  critical: false, monitored, region, countedOnDashboard: region === HOME,
})

const EC2 = [ec2('i-1234567890abcdef0'), ec2('i-0bbbbbbbbbbbbbbbb')]
/** The mock fleet's EKS rows in the API's order (inventory by name). */
const FLEET_EKS = [
  eks('analytics', 'unknown', false),
  eks('batch-v2', 'critical', true),
  eks('dr-cluster', 'unknown', false, 'eu-west-1'),
  eks('legacy-old', 'unknown', false),
  eks('payments', 'critical', true),
  eks('prod', 'healthy', true, 'us-west-2'),
  eks('prod-api', 'healthy', true),
  eks('reporting', 'degraded', true),
  eks('staging-new', 'unknown', false),
  eks('temp-test', 'unknown', false),
]
const NO_ECS = { scaledToZero: 0, deleting: 0, inactive: 0 }
const eksSummary = (over: Record<string, number>) => ({
  creating: 0, updating: 0, deleting: 0, notFound: 0, outsideHomeRegion: 0, creatingWithoutHealthData: 0, deletingOrDeleted: 0, outsideHomeRegionExisting: 0, ...over,
})

function row(healthSummary: Row, services: Row[], pagination = { shown: services.length, total: services.length, hasMore: false, cursor: null as string | null }) {
  const view = resourceChecksView({ status: 'ok', data: { healthSummary, systemStatus: 'healthy', services, pagination, capturedAt: null } } as never)
  return monitoringRowParts(view)
}

/** backend-fix-round-5.md §2 G3, the mock fleet (2 EC2 + 10 EKS). */
const CASE_A = {
  total: 10, monitored: 7, healthy: 3, degraded: 1, critical: 2, down: 0, ecs: NO_ECS,
  eks: eksSummary({ creating: 2, deleting: 1, notFound: 1, outsideHomeRegion: 2, creatingWithoutHealthData: 1, deletingOrDeleted: 2, outsideHomeRegionExisting: 2 }),
}

describe('case A (board 4): the mock fleet', () => {
  it('neutral and other-region clusters named, never counted; chip "3 need attention" (danger)', () => {
    expect(row(CASE_A, [...EC2, ...FLEET_EKS])).toEqual({
      // The caption's labels follow the response's order (existing behaviour): the API lists batch-v2 before
      // prod-api, so "3 issue detected" comes first; the mock typed "1 no issues detected, 3 issue detected".
      text: '7 resources monitored · EC2 (2): status checks passing · EKS (4): 3 issue detected, 1 no issues detected · 1 undetermined · 1 being created · 2 deleted · 2 EKS clusters in other regions not counted',
      chip: { label: '3 need attention', tone: 'danger' },
    })
  })

  it('in the mock\'s row order, exactly the mock\'s string', () => {
    const mockOrder = ['prod-api', 'payments', 'batch-v2', 'reporting', 'analytics', 'staging-new', 'legacy-old', 'temp-test', 'prod', 'dr-cluster'].map((n) => FLEET_EKS.find((r) => r.name === n)!)
    expect(row(CASE_A, [...EC2, ...mockOrder]).text).toBe(
      '7 resources monitored · EC2 (2): status checks passing · EKS (4): 1 no issues detected, 3 issue detected · 1 undetermined · 1 being created · 2 deleted · 2 EKS clusters in other regions not counted',
    )
  })

  it('row 19: the caption counts only clusters in "N resources monitored" (prod in us-west-2 passes, but isn\'t in it)', () => {
    const text = row(CASE_A, [...EC2, ...FLEET_EKS]).text
    expect(text).toContain('EKS (4):')
    expect(text).not.toContain('2 no issues detected')
  })
})

describe('case B (board 4): everything counted passes, one cluster in another region', () => {
  const B = { total: 3, monitored: 3, healthy: 3, degraded: 0, critical: 0, down: 0, ecs: NO_ECS, eks: eksSummary({ outsideHomeRegion: 1, outsideHomeRegionExisting: 1 }) }

  it('green chip, and the scope still stated (board 0 row 18)', () => {
    expect(row(B, [...EC2, eks('prod-api', 'healthy', true), eks('prod', 'healthy', true, 'us-west-2')])).toEqual({
      text: '3 resources monitored · EC2 (2): status checks passing · EKS: no issues detected · 1 EKS cluster in another region not counted',
      chip: { label: '0 need attention', tone: 'success' },
    })
  })
})

describe('case C (board 4, founder Dec 8): only clusters being created or deleted', () => {
  const C = { total: 2, monitored: 0, healthy: 0, degraded: 0, critical: 0, down: 0, ecs: NO_ECS, eks: eksSummary({ creating: 1, deleting: 1, creatingWithoutHealthData: 1, deletingOrDeleted: 1 }) }
  const services = [eks('legacy-old', 'unknown', false), eks('staging-new', 'unknown', false)]

  it('"No active clusters to check · 1 EKS cluster being created · 1 deleted", no chip', () => {
    expect(row(C, services)).toEqual({ text: 'No active clusters to check · 1 EKS cluster being created · 1 deleted', chip: null })
  })

  it('only the parts that apply; plural; the other-region part after them', () => {
    expect(row({ ...C, eks: eksSummary({ deleting: 1, notFound: 1, deletingOrDeleted: 2 }) }, services).text).toBe('No active clusters to check · 2 deleted')
    expect(row({ ...C, eks: eksSummary({ creating: 2, creatingWithoutHealthData: 2, outsideHomeRegion: 1, outsideHomeRegionExisting: 1 }) }, services).text).toBe(
      'No active clusters to check · 2 EKS clusters being created · 1 EKS cluster in another region not counted',
    )
  })

  it('anything undetermined keeps "No check results yet"; with no round-5 counts, as before', () => {
    expect(row({ ...C, monitored: 1 }, services)).toEqual({ text: 'No check results yet', chip: null })
    expect(row({ ...C, eks: { creating: 1, updating: 0, deleting: 1, notFound: 0, outsideHomeRegion: 0 } }, services)).toEqual({ text: 'No check results yet', chip: null })
  })
})

describe('founder ruling Dec 9 (review L-2): EKS clusters only in other regions', () => {
  const ONLY_OUTSIDE = (n: number, existing = n) => ({ total: n, monitored: 0, healthy: 0, degraded: 0, critical: 0, down: 0, ecs: NO_ECS, eks: eksSummary({ outsideHomeRegion: n, outsideHomeRegionExisting: existing }) })
  const services = [eks('prod', 'healthy', true, 'us-west-2'), eks('dr-cluster', 'unknown', false, 'eu-west-1')]

  it('"No check results yet · 2 EKS clusters in other regions not counted", no chip', () => {
    expect(row(ONLY_OUTSIDE(2), services)).toEqual({ text: 'No check results yet · 2 EKS clusters in other regions not counted', chip: null })
  })

  it('singular: "1 EKS cluster in another region not counted"', () => {
    expect(row(ONLY_OUTSIDE(1), services.slice(0, 1))).toEqual({ text: 'No check results yet · 1 EKS cluster in another region not counted', chip: null })
  })

  it('N is the whole fleet\'s outsideHomeRegionExisting (deleted ones left out; never the page)', () => {
    expect(row(ONLY_OUTSIDE(3, 2), services).text).toBe('No check results yet · 2 EKS clusters in other regions not counted')
    expect(row(ONLY_OUTSIDE(1, 0), services.slice(0, 1)).text).toBe('No check results yet')
  })

  it('also after "No check results yet" for a fleet whose home resources have no result', () => {
    expect(row({ ...ONLY_OUTSIDE(1), total: 2, monitored: 1 }, [...services.slice(0, 1), eks('analytics', 'unknown', false)]).text).toBe('No check results yet · 1 EKS cluster in another region not counted')
  })
})

describe('board 0 rows 17-18: from the whole fleet, never the page', () => {
  it('42 clusters, 25 rows on the page (backend-fix-round-5.md §3b): the counts are healthSummary\'s, not the page\'s', () => {
    // The page holds 2 EC2, 20 passing home clusters and 3 creating clusters judged on health data; none deleted or elsewhere.
    const page = [...EC2, ...Array.from({ length: 20 }, (_, i) => eks(`aa-pass-${String(i + 1).padStart(2, '0')}`, 'healthy', true)), ...['zz-creating-01', 'zz-creating-02', 'zz-creating-03'].map((n) => eks(n, 'healthy', true))]
    const summary = {
      total: 38, monitored: 25, healthy: 25, degraded: 0, critical: 0, down: 0, ecs: NO_ECS,
      eks: eksSummary({ creating: 9, deleting: 4, notFound: 3, outsideHomeRegion: 6, creatingWithoutHealthData: 6, deletingOrDeleted: 7, outsideHomeRegionExisting: 4 }),
    }
    expect(row(summary, page, { shown: 25, total: 44, hasMore: true, cursor: 'next' })).toEqual({
      // No caption while more pages remain (existing rule): it would describe only part of the fleet.
      text: '25 resources monitored · 6 being created · 7 deleted · 4 EKS clusters in other regions not counted',
      chip: { label: '0 need attention', tone: 'success' },
    })
  })

  it('a deleted cluster in another region is not in N (outsideHomeRegionExisting, not outsideHomeRegion)', () => {
    const summary = { ...CASE_A, eks: eksSummary({ outsideHomeRegion: 2, outsideHomeRegionExisting: 1 }) }
    expect(row(summary, EC2).text).toContain('· 1 EKS cluster in another region not counted')
  })

  it('EKS being deleted / deleted join ECS\'s "{n} deleted" (the ECS precedent); "being created" sits between ECS\'s parts', () => {
    const summary = { total: 6, monitored: 4, healthy: 2, degraded: 0, critical: 0, down: 0, ecs: { scaledToZero: 1, deleting: 1, inactive: 0 }, eks: eksSummary({ creating: 1, deleting: 2, creatingWithoutHealthData: 1, deletingOrDeleted: 2 }) }
    expect(row(summary, EC2).text).toBe('4 resources monitored · EC2 (2): status checks passing · 1 scaled to zero · 1 being created · 3 deleted')
  })

  it('never derived: an answer without the round-5 counts names no EKS part (creating, deleting, notFound are not read)', () => {
    const summary = { ...CASE_A, eks: { creating: 2, updating: 0, deleting: 1, notFound: 1, outsideHomeRegion: 2 } }
    expect(row(summary, [...EC2, ...FLEET_EKS]).text).toBe('7 resources monitored · EC2 (2): status checks passing · EKS (4): 3 issue detected, 1 no issues detected · 1 undetermined')
  })
})
