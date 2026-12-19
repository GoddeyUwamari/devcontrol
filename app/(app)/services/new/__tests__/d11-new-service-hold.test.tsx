/**
 * D11 billing-hold truth, /services/new limit notice while held (locked mock r2.1 SvcNew; inventory
 * svcnew-roles; FD-7), by viewer, on the rendered page:
 *  - owner/admin with a Stripe subscription: the hold sentence and "Update billing" (to Billing);
 *  - owner/admin without one (managed): the sentence alone;
 *  - member, viewer, role not read: the sentence and "Ask an organization owner or admin to update billing."
 * Never "See plans". Not held: d11-baseline-new-service.test.tsx.
 */
import { beforeEach, describe, expect, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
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
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

const held = (reason: 'BILLING_RESTRICTED' | 'SUBSCRIPTION_INACTIVE', used = 7): ServiceLimit => ({
  used, max: 5, plan: 'Visibility', freePlan: 'Visibility', reached: true, upgradeAvailable: false, reason,
})
const summary = (manage: boolean) => ({ success: true, data: { tier: 'starter', plan: { entitlementHold: 'payment' }, actions: { selfServe: manage ? 'change_plan' : 'none', showUpgrade: false, manageSubscription: manage } } })
const SENTENCE = (used: number) => `Billing needs attention, so this workspace has the Visibility limit of 5 services until it's resolved. It has ${used}. Your existing services aren't affected.`
const ASK = 'Ask an organization owner or admin to update billing.'

function notice() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><NewServicePage /></QueryClientProvider>)
  return screen.getByTestId('service-limit-notice')
}

beforeEach(() => { vi.clearAllMocks() })

describe('D11 /services/new while held, by viewer', () => {
  for (const reason of ['BILLING_RESTRICTED', 'SUBSCRIPTION_INACTIVE'] as const) {
    for (const role of ['owner', 'admin'] as const) {
      heldIt(`${reason}, ${role} with a Stripe subscription: the sentence and "Update billing" to Billing`, async () => {
        h.role = role
        h.limit = held(reason)
        h.getSubscription.mockResolvedValue(summary(true))
        const n = notice()
        const link = await within(n).findByRole('link', { name: 'Update billing' })
        expect(link).toHaveAttribute('href', '/settings/billing')
        expect(n.textContent).toBe(`Service limit reached${SENTENCE(7)} Update billing`)
        expect(within(n).queryByRole('link', { name: 'See plans' })).toBeNull()
      })
    }

    heldIt(`${reason}, owner/admin without a Stripe subscription (managed): the sentence alone`, async () => {
      h.role = 'owner'
      h.limit = held(reason, 6)
      h.getSubscription.mockResolvedValue(summary(false))
      const n = notice()
      await waitFor(() => expect(h.getSubscription).toHaveBeenCalled())
      await new Promise((r) => setTimeout(r, 0))
      expect(n.textContent).toBe(`Service limit reached${SENTENCE(6)}`)
      expect(within(n).queryByRole('link')).toBeNull()
    })

    for (const role of ['member', 'viewer', null] as const) {
      heldIt(`${reason}, ${role ?? 'role not read'}: the sentence and "Ask an organization owner or admin…"`, async () => {
        h.role = role
        h.limit = held(reason)
        h.getSubscription.mockResolvedValue(summary(true))
        const n = notice()
        await waitFor(() => expect(h.getSubscription).toHaveBeenCalled())
        await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
        expect(n.textContent).toBe(`Service limit reached${SENTENCE(7)} ${ASK}`)
        expect(within(n).queryByRole('link')).toBeNull()
      })
    }
  }

  heldIt('owner, the billing summary unreadable: the sentence alone, never a guess', async () => {
    h.role = 'owner'
    h.limit = held('BILLING_RESTRICTED')
    h.getSubscription.mockResolvedValue({ success: false })
    const n = notice()
    await waitFor(() => expect(h.getSubscription).toHaveBeenCalled())
    await new Promise((r) => setTimeout(r, 0))
    expect(n.textContent).toBe(`Service limit reached${SENTENCE(7)}`)
  })
})
