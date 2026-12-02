/**
 * /anomalies waits for a known plan: no Pro gate while the organization
 * loads or fails, and anomalies and the last scan load only for a known
 * Pro-or-above plan (custom rules only for Enterprise).
 */
import { describe, it, expect, vi } from 'vitest'
import { screen } from '@testing-library/react'
import {
  describePlanStates, fakeOrgSources, flush, org, renderWithAuth, seedSession,
} from '@/lib/contexts/__tests__/org-load-harness'

// Anomalies PR-2: /anomalies asks /api/cost-anomalies first. With the backend switch off (503
// COST_ANOMALIES_NOT_ENABLED) it shows today's page unchanged, which is what this file tests.
const costList = vi.hoisted(() => vi.fn(async () => {
  throw Object.assign(new Error('not enabled'), { response: { status: 503, data: { success: false, code: 'COST_ANOMALIES_NOT_ENABLED' } } })
}))
vi.mock('@/lib/services/cost-anomalies.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/cost-anomalies.service')>()
  const svc = { ...actual.costAnomaliesService, list: costList }
  return { ...actual, costAnomaliesService: svc, default: svc }
})

const getAnomalies = vi.hoisted(() => vi.fn(async () => ({ anomalies: [], stats: { active: 0, critical: 0, warning: 0, info: 0 } })))
const getLastScan = vi.hoisted(() => vi.fn(async () => null))
const getRules = vi.hoisted(() => vi.fn(async () => []))
// Connected (GET /api/aws/accounts: one active row, as the service parses it): today's page (PR4c).
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, status: 'active' }], connection: 'connected' }) },
}))
vi.mock('@/lib/services/anomaly.service', () => ({
  anomalyService: { getAnomalies, getLastScan, triggerScan: vi.fn(), acknowledge: vi.fn(), resolve: vi.fn(), markFalsePositive: vi.fn() },
}))
vi.mock('@/lib/services/custom-anomaly-rules.service', () => ({
  default: { getRules, createRule: vi.fn(), toggleRule: vi.fn(), deleteRule: vi.fn() },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }) }))

import AnomaliesPage from '../page'

const reset = () => { getAnomalies.mockClear(); getLastScan.mockClear(); getRules.mockClear(); costList.mockClear() }

describePlanStates('/anomalies', {
  render: () => <AnomaliesPage />,
  entitledTier: 'pro',
  notEntitledTier: 'starter',
  reset,
  paidCalls: () => getAnomalies.mock.calls.length + getLastScan.mock.calls.length + getRules.mock.calls.length + costList.mock.calls.length,
  content: /Anomaly detection on measured data isn/,
  gate: 'On the Optimization Engine plan',
})

describe('/anomalies: custom rules are Enterprise-only', () => {
  it('a known Pro plan loads anomalies but never requests custom rules', async () => {
    localStorage.clear()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    seedSession()
    reset()
    const src = fakeOrgSources()
    renderWithAuth(<AnomaliesPage />)
    await flush()
    await src.orgsOk(0, [org('pro')])
    await screen.findAllByText(/Anomaly detection on measured data isn/)
    expect(getAnomalies).toHaveBeenCalled()
    expect(getRules).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })
})
