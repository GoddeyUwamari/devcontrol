/**
 * D11 billing-hold truth, commit 1: the /services/new limit notice for a workspace that is NOT held, pinned
 * at the base commit (4799ac68) before any D11 change (Stage A §11.1, §12.1; inventory keep-nonheld), role by
 * role. new-service-limit.test.tsx pins C1–C7 with the role unread; this file adds owner, admin, member and
 * viewer for the not-held notices (C2 "See plans", C3 contact us, C5 over the limit), and that no billing
 * summary is read for them. Nothing here may change while D11 is built.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ServiceLimit } from '@/lib/types'

const h = vi.hoisted(() => ({ limit: undefined as ServiceLimit | undefined, role: 'owner' as string | null, getSubscription: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), back: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { loading: vi.fn(), success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/hooks/use-service-limit', () => ({ useServiceLimit: () => ({ data: h.limit, refetch: vi.fn() }) }))
vi.mock('@/lib/services/services.service', () => ({ servicesService: { create: vi.fn() } }))
vi.mock('@/lib/services/teams.service', () => ({ teamsService: { getAll: async () => [] } }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ user: { email: 'signed-in@example.com' }, organization: { id: 'org-test' }, isLoading: false }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => h.role, useIsBillingAdmin: () => h.role === 'owner' || h.role === 'admin' }))
vi.mock('@/lib/services/stripe.service', () => ({ getSubscription: (...a: unknown[]) => h.getSubscription(...a), openCustomerPortal: vi.fn() }))

import NewServicePage from '../page'

const at = (over: Partial<ServiceLimit> = {}): ServiceLimit => ({
  used: 5, max: 5, plan: 'Visibility', freePlan: 'Visibility', reached: true, upgradeAvailable: true, reason: null, ...over,
})

function notice() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><NewServicePage /></QueryClientProvider>)
  return screen.getByTestId('service-limit-notice')
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('D11 baseline: /services/new limit notice, not held', () => {
  for (const role of ['owner', 'admin', 'member', 'viewer', null] as const) {
    const who = role ?? 'role not read'
    it(`${who}, C2: the plan sentence and "See plans" to the upgrade page`, () => {
      h.role = role
      h.limit = at()
      const n = notice()
      expect(n.textContent).toBe("Service limit reachedYour Visibility plan includes 5 services, and this workspace has 5. Your existing services, deployments and GitHub mappings aren't affected. See plans")
      expect(within(n).getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/settings/billing/upgrade')
      expect(h.getSubscription).not.toHaveBeenCalled()
    })
    it(`${who}, C3: a managed plan gets "contact us"`, () => {
      h.role = role
      h.limit = at({ plan: 'Cost Control', max: 20, used: 20, upgradeAvailable: false })
      const n = notice()
      expect(n.textContent).toBe("Service limit reachedYour Cost Control plan includes 20 services, and this workspace has 20. Your existing services, deployments and GitHub mappings aren't affected. To change your plan's limits, contact us.")
      expect(within(n).getByRole('link', { name: 'contact us' })).toHaveAttribute('href', 'mailto:support@getdevcontrol.com')
      expect(h.getSubscription).not.toHaveBeenCalled()
    })
    it(`${who}, C5: over the limit after a downgrade, the real count`, () => {
      h.role = role
      h.limit = at({ used: 7 })
      expect(notice().textContent).toBe("Service limit reachedYour Visibility plan includes 5 services, and this workspace has 7. Your existing services, deployments and GitHub mappings aren't affected. See plans")
    })
  }
})
