/**
 * Multi-region PR-6b, Dashboard (FD-B, L-3): the AWS gates read listed_resources (every listed row,
 * retained and held included; sent only when it differs from total_services) for "anything discovered?";
 * the mapper keeps it only as a whole number ≥ 0. Unmarked responses map and gate exactly as before
 * (pr6b-dashboard-identity).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ body: {} as Record<string, unknown> }))
vi.mock('@/lib/api', () => {
  const client = { get: async () => ({ data: { success: true, data: h.body } }) }
  return { default: client, api: client, handleApiResponse: (r: { data: { data: unknown } }) => r.data.data }
})

import { platformStatsService } from '@/lib/services/platform-stats.service'
import { computeDashboardAwsGates } from '../dashboardAwsGates'

const base = { total_services: 0, active_deployments: 0, total_infrastructure_cost: '0', total_teams: 0, cost_source: 'estimated', cost_estimate_coverage: null }

beforeEach(() => { h.body = { ...base } })

describe('mapper: listed_resources', () => {
  it('a whole number ≥ 0 is kept', async () => {
    h.body = { ...base, listed_resources: 4 }
    expect((await platformStatsService.getDashboardStats()).listedResources).toBe(4)
    h.body = { ...base, total_services: 3, listed_resources: 0 }
    expect((await platformStatsService.getDashboardStats()).listedResources).toBe(0)
  })
  it.each([[undefined], [null], [-1], [1.5], ['4'], [Number.NaN]])('%s: no field', async (v) => {
    h.body = { ...base, ...(v === undefined ? {} : { listed_resources: v }) }
    expect('listedResources' in (await platformStatsService.getDashboardStats())).toBe(false)
  })
})

describe('gates: anything discovered?', () => {
  const gates = (stats: { totalServices: number; listedResources?: number }) => computeDashboardAwsGates({
    isDemoActive: false, isAwsConnected: true, statsLoading: false,
    stats: { monthlyAwsCost: 0, costSource: 'estimated', costEstimateCoverage: null, ...stats },
  })
  it('counted 0, four rows listed (retained or held): services shown, not "syncing"', () => {
    expect(gates({ totalServices: 0, listedResources: 4 })).toMatchObject({ hasServicesOnly: true, isBillingSyncing: false })
  })
  it('without listedResources: totalServices, as before', () => {
    expect(gates({ totalServices: 0 })).toMatchObject({ hasServicesOnly: false, isBillingSyncing: true })
    expect(gates({ totalServices: 5 })).toMatchObject({ hasServicesOnly: true, isBillingSyncing: false })
  })
  it('nothing listed: syncing, as before', () => {
    expect(gates({ totalServices: 0, listedResources: 0 })).toMatchObject({ hasServicesOnly: false, isBillingSyncing: true })
  })
})
