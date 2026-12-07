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
