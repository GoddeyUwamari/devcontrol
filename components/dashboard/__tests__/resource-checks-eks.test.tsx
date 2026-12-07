/**
 * EKS health truth (Stage A EKS-1, matrix row 4/8): the Dashboard's Resource checks fed the
 * healthSummary the backend now returns for 2 passing EC2 instances + 1 EKS cluster whose
 * DescribeCluster was refused (fleetHealthOf counts it in `monitored`, in no status bucket;
 * backend test cloudwatch.service.eks-truth.test.ts proves that summary). No new wording:
 * existing strings only. All figures are fixtures.
 */
import { describe, expect, it } from 'vitest'
import { resourceChecksView, type ResourceChecksView } from '../resource-checks-section'
import { checkCountsFrom, mapServiceRow } from '@/lib/resource-checks'
import { checkResultLabel } from '@/components/monitoring/ServiceHealthTable'

type Results = Extract<ResourceChecksView, { kind: 'results' }>

const ec2Row = (id: string) => ({ resourceId: id, name: id, description: '', resourceType: 'ec2', status: 'healthy', uptime: 100, responseTimeMs: null, errorRate: null, critical: false, monitored: true })
const eksRefused = {
  resourceId: 'placeholder-cluster', name: 'placeholder-cluster', description: 'EKS cluster', resourceType: 'eks', status: 'unknown',
  uptime: null, responseTimeMs: null, errorRate: null, critical: false, monitored: false, reason: 'The EKS API refused access to this cluster',
  eks: { lifecycle: null, health: 'couldnt_check', severity: null, couldntCheckReason: 'describe_refused', issues: [], version: null },
}
const services = [ec2Row('i-1234567890abcdef0'), ec2Row('i-0123456789abcdef0'), eksRefused]

const AFTER = { total: 3, healthy: 2, degraded: 0, critical: 0, down: 0, monitored: 3, ecs: { scaledToZero: 0, deleting: 0, inactive: 0 } }
// Before this PR the refused cluster was left out of monitored.
const BEFORE = { ...AFTER, monitored: 2 }

const data = (healthSummary: Record<string, unknown>) =>
  ({ status: 'ok', data: { healthSummary, systemStatus: 'healthy', services, pagination: { shown: 3, total: 3, hasMore: false, cursor: null }, capturedAt: null } }) as never

describe('1 refused EKS cluster + 2 passing EC2', () => {
  it('reads 2 of 3 with 1 undetermined, never 2 of 2 · No issues detected', () => {
    const view = resourceChecksView(data(AFTER)) as Results
    expect([view.passing, view.reporting, view.undetermined]).toEqual([2, 3, 1])
    expect(checkCountsFrom(AFTER as never)).toMatchObject({ reporting: 3, noIssues: 2, undetermined: 1 })
    // SummaryCard's all-pass (green check) needs undetermined 0 and no issues: not met.
    expect(view.withIssues === 0 && view.undetermined === 0).toBe(false)
  })

  it('regression: the pre-PR summary was the all-green 2 of 2', () => {
    const view = resourceChecksView(data(BEFORE)) as Results
    expect([view.passing, view.reporting, view.undetermined]).toEqual([2, 2, 0])
  })

  it('the refused cluster is counted but not listed (no EKS row label until the mock: UI follow-up)', () => {
    expect(checkResultLabel(mapServiceRow(eksRefused))).toBeNull()
  })
})

describe('R6 (fix round 1): an EKS cluster outside the home region', () => {
  const eksRow = (name: string, countedOnDashboard: boolean) => ({
    resourceId: name, name, description: 'EKS · Kubernetes 1.30', resourceType: 'eks', status: 'healthy', uptime: null, responseTimeMs: null, errorRate: null,
    critical: false, monitored: true, region: countedOnDashboard ? 'us-east-1' : 'eu-west-1', countedOnDashboard,
    eks: { lifecycle: 'active', health: 'passing', severity: null, couldntCheckReason: null, issues: [], version: '1.30' },
  })
  // The backend summary for 1 EC2 + 1 home cluster + 1 eu-west-1 cluster: the eu-west-1 one is in no count.
  const summary = { total: 2, healthy: 2, degraded: 0, critical: 0, down: 0, monitored: 2, ecs: { scaledToZero: 0, deleting: 0, inactive: 0 }, eks: { creating: 0, updating: 0, deleting: 0, notFound: 0, outsideHomeRegion: 1 } }
  const view = () =>
    resourceChecksView({ status: 'ok', data: { healthSummary: summary, systemStatus: 'healthy', services: [ec2Row('i-1234567890abcdef0'), eksRow('home-cluster', true), eksRow('eu-cluster', false)], pagination: { shown: 3, total: 3, hasMore: false, cursor: null }, capturedAt: null } } as never) as Results

  it('is left out of the Dashboard\'s counts, rows and caption; the home cluster is in them', () => {
    const v = view()
    expect([v.passing, v.reporting]).toEqual([2, 2])
    expect(v.rows.map((r) => [r.resourceType, r.key.includes('eu-cluster')])).toEqual([['ec2', false], ['eks', false]])
    expect(v.caption).not.toMatch(/EKS \(2\)/)
  })

  it('mapServiceRow keeps countedOnDashboard for EKS rows only', () => {
    expect(mapServiceRow(eksRow('eu-cluster', false)).countedOnDashboard).toBe(false)
    expect(mapServiceRow(eksRow('home-cluster', true)).countedOnDashboard).toBe(true)
    expect('countedOnDashboard' in mapServiceRow({ ...ec2Row('i-1234567890abcdef0'), countedOnDashboard: false })).toBe(false)
  })
})
