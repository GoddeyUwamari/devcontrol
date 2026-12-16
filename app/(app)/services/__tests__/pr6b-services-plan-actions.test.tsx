/**
 * Multi-region PR-6b, the whole Services page (V2, redesign on): the billing-summary read behind the
 * All resources lines (founder Q4). Read only while the list reports held or not-on-plan rows; a failed
 * read never shows an upgrade instruction or "Update billing" (everything else as without it); held
 * from organization.entitlementHold (R22-N2); "Update billing" for owners and admins of a billable
 * workspace only (FD-R2), opening the Customer Portal.
 */
process.env.TZ = 'UTC'

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AWSServicesPage } from '@/lib/services/aws-services.service'
import { PLAN_COUNT_COPY as P } from '@/lib/plan/plan-count-copy'
import ServicesPage from '../page'
import { tab5 } from './redesign-fixtures'
import { NOW, mk1Page, mk1Rows, mk3Page, mk3Rows, mk4Page, mk4Rows, statsOf, type Row } from './__fixtures__/pr6b-fixtures'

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
  await screen.findByRole('heading', { name: 'All resources' })
  await waitFor(() => expect(client.isFetching()).toBe(0))
  return client
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
  vi.stubEnv('NEXT_PUBLIC_SERVICES_REDESIGN', 'true')
  vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'false')
  h.requests = []
  h.role = 'owner'
  h.hold = null
  h.summary.mockReset()
  h.portal.mockReset()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

describe('the billing-summary read (Q4)', () => {
  it('never on a workspace with nothing held or off the plan (default VPCs alone included)', async () => {
    await renderPage(mk1Page, mk1Rows)
    expect(screen.getAllByTestId('not-counted-default_vpc').length).toBeGreaterThan(0)
    expect(h.requests).toEqual([])
  })

  it('MK-3, Billing offers an upgrade: the line with "Upgrade to keep them current"', async () => {
    h.summary.mockImplementation(summaryOk({ showUpgrade: true, manageSubscription: true }))
    await renderPage(mk3Page, mk3Rows)
    const line = await screen.findByTestId('not-on-plan-line')
    await waitFor(() => expect(within(line).getByRole('link', { name: P.upgradeKeepCurrent })).toHaveAttribute('href', '/settings/billing/upgrade'))
    expect(h.requests).toEqual(['GET /api/stripe/subscription'])
  })

  it('MK-3, Billing offers no upgrade: the sentence only', async () => {
    h.summary.mockImplementation(summaryOk({ showUpgrade: false, manageSubscription: true }))
    await renderPage(mk3Page, mk3Rows)
    await waitFor(() => expect(h.summary).toHaveBeenCalled())
    expect(screen.getByTestId('not-on-plan-line').textContent).toBe(P.listNotOnPlan(4))
  })

  for (const [label, impl] of [
    ['answers success: false', async () => ({ success: false, error: 'x' })],
    ['throws', async () => { throw new Error('network') }],
  ] as const) {
    it(`the read ${label}: no "Update billing", no "Upgrade to keep them current"; sentences, notes and counts as without it`, async () => {
      h.summary.mockImplementation(impl)
      await renderPage(mk3Page, mk3Rows)
      await waitFor(() => expect(h.summary).toHaveBeenCalled())
      expect(screen.getByTestId('not-on-plan-line').textContent).toBe(P.listNotOnPlan(4))
      expect(screen.queryByRole('link', { name: P.upgradeKeepCurrent })).toBeNull()
      expect(screen.getAllByTestId('not-counted-not_on_plan')).toHaveLength(4)
    })
    it(`MK-4, the read ${label}: the hold sentence without "Update billing"`, async () => {
      h.hold = 'payment'
      h.summary.mockImplementation(impl)
      await renderPage(mk4Page, mk4Rows)
      await waitFor(() => expect(h.summary).toHaveBeenCalled())
      expect(screen.getByTestId('not-on-plan-line').textContent).toBe(P.holdLine(4))
      expect(screen.queryByRole('button', { name: P.updateBilling })).toBeNull()
    })
  }
})

describe('MK-4: billing hold', () => {
  it('owner, billable: "Update billing" opens the Customer Portal; no upgrade link anywhere in All resources', async () => {
    h.hold = 'payment'
    h.summary.mockImplementation(summaryOk({ showUpgrade: true, manageSubscription: true }))
    h.portal.mockResolvedValue({ success: true, data: { url: 'https://billing.example.test/portal' } })
    const assign = vi.fn()
    const original = window.location
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, set href(v: string) { assign(v) }, get href() { return original.href } } })
    try {
      await renderPage(mk4Page, mk4Rows)
      const button = await screen.findByRole('button', { name: P.updateBilling })
      fireEvent.click(button)
      await waitFor(() => expect(assign).toHaveBeenCalledWith('https://billing.example.test/portal'))
      expect(h.portal).toHaveBeenCalledTimes(1)
      const section = screen.getByRole('heading', { name: 'All resources' }).closest('section')!
      expect(within(section).queryByRole('link', { name: /upgrade/i })).toBeNull()
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original })
    }
  })
  it.each([['admin', true], ['member', false], ['viewer', false], [null, false]])('role %s: action shown = %s', async (role, shown) => {
    h.hold = 'subscription_inactive'
    h.role = role
    h.summary.mockImplementation(summaryOk({ showUpgrade: false, manageSubscription: true }))
    await renderPage(mk4Page, mk4Rows)
    await waitFor(() => expect(h.summary).toHaveBeenCalled())
    await waitFor(() => expect(!!screen.queryByRole('button', { name: P.updateBilling })).toBe(shown))
    expect(screen.getByTestId('not-on-plan-line').textContent).toMatch(/^4 resources aren't updated or counted/)
  })
  it('owner, not billable (no Manage Billing): no action', async () => {
    h.hold = 'payment'
    h.summary.mockImplementation(summaryOk({ showUpgrade: false, manageSubscription: false }))
    await renderPage(mk4Page, mk4Rows)
    await waitFor(() => expect(h.summary).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: P.updateBilling })).toBeNull()
  })
  it('held with retained rows too: Billing offers an upgrade, but the link stays off while held (FD-R2)', async () => {
    h.hold = 'payment'
    h.summary.mockImplementation(summaryOk({ showUpgrade: true, manageSubscription: true }))
    await renderPage(mk3Page, mk3Rows)
    await waitFor(() => expect(h.summary).toHaveBeenCalled())
    expect(screen.getByTestId('not-on-plan-line').textContent).toBe(P.listNotOnPlan(4))
    expect(screen.queryByRole('link', { name: P.upgradeKeepCurrent })).toBeNull()
  })
})
