/**
 * Multi-region PR-6b, identity for responses without listed_resources (PR-6a sends it only when it
 * differs from total_services): the Dashboard stats mapper returns exactly today's object, and the
 * AWS gates give exactly today's answers over a matrix of states. Written at the PR-6b base
 * (df2bf484) BEFORE any PR-6b change and never regenerated.
 */
import { describe, it, expect, vi } from 'vitest'

const mockGet = vi.fn()
vi.mock('@/lib/api', () => ({
  default: { get: (...args: unknown[]) => mockGet(...args) },
  handleApiResponse: <T,>(response: { data: { success: boolean; data: T } }): T => response.data.data,
}))

import { platformStatsService } from '@/lib/services/platform-stats.service'
import { computeDashboardAwsGates } from '../dashboardAwsGates'

describe('PR-6b identity: Dashboard, no listed_resources', () => {
  it('the stats mapper returns exactly today\'s keys and values', async () => {
    const out: unknown[] = []
    for (const data of [
      { total_services: 0, total_infrastructure_cost: 0, cost_source: 'estimated' },
      { total_services: 12, total_infrastructure_cost: 142.5, cost_source: 'actual', active_deployments: 2, total_teams: 3 },
      { total_services: 7, total_infrastructure_cost: '0', cost_source: 'estimated', cost_estimate_coverage: { priced_resources: 2, total_resources: 7 } },
    ]) {
      mockGet.mockResolvedValue({ data: { success: true, data } })
      out.push(await platformStatsService.getDashboardStats())
    }
    await expect(JSON.stringify(out, null, 2) + '\n').toMatchFileSnapshot('./__snapshots__/pr6b-identity/platform-stats-mapper.json')
  })

  it('the gates give today\'s answers for every state', async () => {
    const rows: unknown[] = []
    for (const isDemoActive of [false, true])
      for (const isAwsConnected of [false, true])
        for (const statsLoading of [false, true])
          for (const stats of [
            undefined,
            { totalServices: 0, monthlyAwsCost: 0, costSource: 'estimated' as const, costEstimateCoverage: null },
            { totalServices: 4, monthlyAwsCost: 0, costSource: 'estimated' as const, costEstimateCoverage: null },
            { totalServices: 4, monthlyAwsCost: 55, costSource: 'actual' as const, costEstimateCoverage: null },
            { totalServices: 0, monthlyAwsCost: 55, costSource: 'actual' as const, costEstimateCoverage: null },
          ])
            rows.push({ isDemoActive, isAwsConnected, statsLoading, stats, gates: computeDashboardAwsGates({ isDemoActive, isAwsConnected, statsLoading, stats }) })
    await expect(JSON.stringify(rows, null, 2) + '\n').toMatchFileSnapshot('./__snapshots__/pr6b-identity/dashboard-gates.json')
  })
})
