/**
 * Multi-region PR-6b: every "anything listed?" decision on the Services page reads LISTED rows (/stats'
 * regions facet: earlier-scan, retained and held rows included; founder Q2, proven on PR-6a's routes),
 * never the counted total (L-3, MK-3b): the status headline, the legacy "No resources discovered yet",
 * the redesign's no-resources cards. The numbers shown stay the counted ones. Three page variants:
 * V2 + redesign, V2 without redesign, and the legacy page (V2 off).
 */
process.env.TZ = 'UTC'

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AWSServicesPage } from '@/lib/services/aws-services.service'
import { PLAN_COUNT_COPY as P } from '@/lib/plan/plan-count-copy'
import ServicesPage from '../page'
import { tab5 } from './redesign-fixtures'
import { NOW, mk3bPage, mk3bRows, mk4Rows, page, statsOf, type Row } from './__fixtures__/pr6b-fixtures'

const h = vi.hoisted(() => ({
  page: null as unknown,
  stats: null as unknown,
  role: 'owner' as string | null,
  hold: null as string | null,
  summary: vi.fn(),
  portal: vi.fn(),
  requests: [] as string[],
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
    getCoverage: async () => tab5(),
    discoverServices: async () => ({}),
  },
}))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'acct-1' }], connection: 'connected' }) } }))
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
  h.stats = statsOf(rows)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ServicesPage /></QueryClientProvider>)
  await waitFor(() => expect(client.isFetching()).toBe(0))
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull())
  return client
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'false')
  h.requests = []
  h.role = 'owner'
  h.hold = null
  h.summary.mockReset()
  h.portal.mockReset()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })


const VARIANTS = [
  ['V2 + redesign', { v2: 'true', redesign: 'true' }],
  ['V2, redesign off', { v2: 'true', redesign: 'false' }],
  ['legacy (V2 off)', { v2: 'false', redesign: 'false' }],
] as const

const heldOnlyRows: Row[] = mk4Rows.filter((r) => r.not_counted_reason === 'billing_hold')
const heldOnlyPage = page(heldOnlyRows, { countsExclude: () => true, extra: { billing_hold: heldOnlyRows.length } })

describe.each(VARIANTS)('%s', (_name, flags) => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', flags.v2)
    vi.stubEnv('NEXT_PUBLIC_SERVICES_REDESIGN', flags.redesign)
    h.summary.mockImplementation(async () => ({ success: false }))
  })
  it.each([
    ['only rows kept from an earlier plan (MK-3b)', mk3bPage, mk3bRows],
    ['only rows held by a billing hold', heldOnlyPage, heldOnlyRows],
  ] as const)('%s: counted 0, never "No resources discovered"', async (_label, p, rows) => {
    expect(statsOf(rows as Row[]).total).toBe(0)
    await renderPage(p as never, rows as Row[])
    expect(screen.queryByText(/No resources discovered/)).toBeNull()
  })
  it('nothing listed at all: "No resources discovered" as before', async () => {
    await renderPage(page([]), [])
    expect(screen.getAllByText(/No resources discovered/).length).toBeGreaterThan(0)
  })
})

describe.each([['V2 + redesign', 'true'], ['V2, redesign off', 'false']] as const)('%s, MK-3b: the cards over listed rows stay (noResources reads listed rows)', (_n, redesign) => {
  it('"What needs attention" is shown (counted 0, four rows listed)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
    vi.stubEnv('NEXT_PUBLIC_SERVICES_REDESIGN', redesign)
    h.summary.mockImplementation(async () => ({ success: false }))
    await renderPage(mk3bPage, mk3bRows)
    expect(screen.getByRole('region', { name: 'What needs attention' })).toBeInTheDocument()
  })
  it('nothing listed: no "What needs attention" (as before)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
    vi.stubEnv('NEXT_PUBLIC_SERVICES_REDESIGN', redesign)
    await renderPage(page([]), [])
    expect(screen.queryByRole('region', { name: 'What needs attention' })).toBeNull()
  })
})

describe('the numbers shown stay counted (V2 + redesign, MK-3b)', () => {
  it('the All resources header says 0 resources while the four rows stay listed', async () => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
    vi.stubEnv('NEXT_PUBLIC_SERVICES_REDESIGN', 'true')
    h.summary.mockImplementation(async () => ({ success: false }))
    await renderPage(mk3bPage, mk3bRows)
    expect(screen.getByRole('heading', { name: 'All resources' }).nextElementSibling!.textContent).toMatch(/^0 resources in /)
    expect(screen.getAllByTestId('not-counted-not_on_plan')).toHaveLength(4)
  })
})
