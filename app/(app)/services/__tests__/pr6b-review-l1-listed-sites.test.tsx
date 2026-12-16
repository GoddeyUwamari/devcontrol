/**
 * Multi-region PR-6b review fix round, L-1: the two Q3 "anything listed?" sites no test pinned (reviewer
 * mutants R17, R18), rendered through the whole Services page with MK-3b-shaped data (counted 0, four
 * rows listed, /stats regions summing to 4):
 * - ServicesOverview storedResources (:320 redesign, :381 V2): with no AWS account connected, the strip keeps
 *   "· showing resources from a previous connection" (the reviewer's case);
 * - YourServices :139 (redesign): nothing mapped to a service, rows listed → the Coming soon line.
 * Nothing listed: neither, as before.
 */
process.env.TZ = 'UTC'

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AWSServicesPage } from '@/lib/services/aws-services.service'
import ServicesPage from '../page'
import { tab5 } from './redesign-fixtures'
import { STORED_RESOURCES_NOTE } from '../CoverageStrip'
import { NOW, mk3bPage, mk3bRows, page, statsOf, type Row } from './__fixtures__/pr6b-fixtures'

const h = vi.hoisted(() => ({
  page: null as unknown,
  stats: null as unknown,
  role: 'owner' as string | null,
  hold: null as string | null,
  summary: vi.fn(),
  portal: vi.fn(),
  requests: [] as string[],
  coverage: null as unknown,
  connection: 'connected' as string,
  extraStats: {} as Record<string, unknown>,
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/services' }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))
vi.mock('@/lib/contexts/auth-context', () => ({
  useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test', subscriptionTier: 'starter', effectiveTier: h.hold ? 'free' : 'starter', entitlementHold: h.hold }, organizationStatus: 'ready' }),
}))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => h.role, useIsBillingAdmin: () => h.role === 'owner' || h.role === 'admin' }))
vi.mock('@/lib/hooks/use-registered-services', () => ({ useRegisteredServices: () => ({ isPending: false, isError: false, isSuccess: true, data: [], refetch: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/lib/services/aws-services.service', () => ({
  default: {
    getServices: async () => h.page,
    getStats: async () => h.stats,
    getCoverage: async () => h.coverage,
    discoverServices: async () => ({}),
  },
}))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => (h.connection === 'connected' ? { accounts: [{ id: 'acct-1' }], connection: 'connected' } : { accounts: [], connection: h.connection }) } }))
vi.mock('@/lib/services/stripe.service', () => ({
  getSubscription: (...a: unknown[]) => { h.requests.push('GET /api/stripe/subscription'); return h.summary(...a) },
  openCustomerPortal: (...a: unknown[]) => h.portal(...a),
}))
vi.mock('@/lib/services/platform-stats.service', () => ({
  platformStatsService: {
    getCostSummary: async () => ({
      spend: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: null, data: null },
      monthOverMonth: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: null, data: null },
    }),
  },
}))

const summaryOk = (actions: { showUpgrade: boolean; manageSubscription: boolean }) =>
  async () => ({ success: true, data: { tier: 'starter', usage: { awsResources: { used: 3, limit: 20 } }, actions: { selfServe: 'change_plan', ...actions } } })

async function renderPage(p: AWSServicesPage, rows: Row[]) {
  h.page = p
  h.stats = { ...statsOf(rows), ...h.extraStats }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ServicesPage /></QueryClientProvider>)
  await screen.findByRole('heading', { name: 'All resources' })
  await waitFor(() => expect(client.isFetching()).toBe(0))
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull())
  return client
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
  h.coverage = tab5()
  h.connection = 'connected'
  h.extraStats = {}
  vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'false')
  h.requests = []
  h.role = 'owner'
  h.hold = null
  h.summary.mockReset()
  h.portal.mockReset()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })


const disconnected = () => ({ ...(tab5() as object), account: { connected: false, status: null, home_region: null }, last_scan: null, last_successful_scan_at: null })

describe.each([['V2 + redesign (ServicesOverview :320)', 'true'], ['V2, redesign off (ServicesOverview :381)', 'false']] as const)('L-1 storedResources, %s', (_n, redesign) => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_REDESIGN', redesign)
    h.coverage = disconnected()
    h.connection = 'none'
    h.summary.mockImplementation(async () => ({ success: false }))
  })
  it('retained rows only (counted 0, listed 4), no account connected: the strip keeps the previous-connection note', async () => {
    expect(statsOf(mk3bRows).total).toBe(0)
    await renderPage(mk3bPage, mk3bRows)
    expect((await screen.findAllByText('No AWS account connected')).length).toBeGreaterThan(0)
    expect(screen.getByText(STORED_RESOURCES_NOTE)).toBeInTheDocument()
  })
  it('nothing listed, no account connected: no note, as before', async () => {
    await renderPage(page([]), [])
    expect((await screen.findAllByText('No AWS account connected')).length).toBeGreaterThan(0)
    expect(screen.queryByText(STORED_RESOURCES_NOTE)).toBeNull()
  })
})

describe('L-1 YourServices :139 (V2 + redesign): the Coming soon line reads listed rows', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_REDESIGN', 'true')
    h.extraStats = { mapped_to_service: 0 }
    h.summary.mockImplementation(async () => ({ success: false }))
  })
  it('nothing mapped, retained rows only (counted 0, listed 4): the line is shown', async () => {
    await renderPage(mk3bPage, mk3bRows)
    expect(screen.getByTestId('coming-soon-line')).toBeInTheDocument()
  })
  it('nothing mapped, nothing listed: no line, as before', async () => {
    await renderPage(page([]), [])
    expect(screen.queryByTestId('coming-soon-line')).toBeNull()
  })
})
