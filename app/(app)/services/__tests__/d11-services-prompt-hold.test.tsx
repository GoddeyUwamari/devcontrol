/**
 * D11 billing-hold truth, Services Scan-now limit prompt while held (locked mock r2.1 ServicesPrompt;
 * inventory frd1, upd-billing, rm-svc-upgrade), by viewer, on the rendered page:
 *  - owner (owner/admin AND a Stripe subscription): the frd1 sentence and "Update billing", which opens
 *    the Customer Portal;
 *  - managed owner/admin (no Stripe subscription), member, viewer, role not read: the sentence alone;
 *  - never "Upgrade plan" or a link to the upgrade page.
 * Held = the server's entitlementHold (usePlan().billingHold) or the 402's own details.reason.
 */
import { describe, expect, vi, beforeEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const h = vi.hoisted(() => ({
  role: 'owner' as string | null, getSubscription: vi.fn(), openPortal: vi.fn(),
  plan: { tier: 'starter', isStarter: true, isPro: false, isKnown: true, billingHold: false } as Record<string, unknown>,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/services',
}))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: (s: { enabled: boolean }) => unknown) => selector({ enabled: false }) }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => h.plan }))
vi.mock('../RegisteredServices', () => ({ RegisteredServices: () => null }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' } }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({
  useCurrentRole: () => h.role,
  useIsBillingAdmin: () => h.role === 'owner' || h.role === 'admin',
}))
vi.mock('@/lib/services/stripe.service', () => ({ getSubscription: (...a: unknown[]) => h.getSubscription(...a), openCustomerPortal: (...a: unknown[]) => h.openPortal(...a) }))

const mockDiscover = vi.fn()
vi.mock('@/lib/services/aws-services.service', () => ({
  default: {
    getServices: async (req: { page?: number; limit?: number } = {}) => ({
      services: [{ id: '1', name: 'svc-1', environment: 'production', region: 'us-east-1', type: 'ec2', status: 'healthy', uptime: null, monthly_cost: 10, needs_attention: false, priority_severity: null, reason: null, lastDeployed: null }],
      pagination: { page: req.page ?? 1, limit: req.limit ?? 50, total: 1, total_pages: 1, has_more: false },
      counts: { needs_attention: 0, no_flagged_issues: 1 },
    }),
    getStats: async () => ({ total: 1, healthy: 1, needs_attention: 0, avg_uptime: null }),
    discoverServices: () => mockDiscover(),
  },
}))
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'a1' }], connection: 'connected' }) },
}))

import ServicesPage from '../page'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

const FRD1 = "You're over your plan's resource limit, so Scan now is paused while your payment needs attention."
const heldBody = (reason: string) => ({
  success: false, error: 'Resource limit reached', code: 'RESOURCE_LIMIT_REACHED',
  details: { resourceType: 'aws_resources', currentUsage: 25, maxLimit: 20, tier: 'free', reason, message: `You've reached your AWS resources limit (25/20). Your payment needs attention, so the Visibility plan's limits apply until it's resolved.` },
})
const summary = (manage: boolean) => ({ success: true, data: { tier: 'starter', plan: { entitlementHold: 'payment' }, actions: { selfServe: manage ? 'change_plan' : 'none', showUpgrade: false, manageSubscription: manage } } })

async function refuse(data: unknown) {
  mockDiscover.mockRejectedValue(Object.assign(new Error('402'), { response: { status: 402, data } }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ServicesPage /></QueryClientProvider>)
  await waitFor(() => expect(screen.queryByText('Loading resources…')).not.toBeInTheDocument())
  fireEvent.click(await screen.findByRole('button', { name: /Auto Discover/ }))
  return await screen.findByText(FRD1)
}

beforeEach(() => {
  vi.clearAllMocks()
  h.plan = { tier: 'starter', isStarter: true, isPro: false, isKnown: true, billingHold: false }
  h.openPortal.mockResolvedValue({ success: true, data: { url: null } })
})

/** Let the held billing-summary read answer before asserting an absence (an action could only appear after it). */
async function summarySettled() {
  await waitFor(() => expect(h.getSubscription).toHaveBeenCalled())
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}

describe('D11 Services prompt while held', () => {
  const SOURCES = [
    ['the 402 carries BILLING_RESTRICTED', false, heldBody('BILLING_RESTRICTED')],
    ['the 402 carries SUBSCRIPTION_INACTIVE', false, heldBody('SUBSCRIPTION_INACTIVE')],
    ['entitlementHold (usePlan), a bare 402', true, undefined],
  ] as const

  for (const [label, planHeld, body] of SOURCES) {
    for (const role of ['owner', 'admin'] as const) {
      heldIt(`${label}, ${role} with a Stripe subscription: frd1 and "Update billing" (opens the portal); no upgrade link`, async () => {
        h.role = role
        h.plan = { ...h.plan, billingHold: planHeld }
        h.getSubscription.mockResolvedValue(summary(true))
        const sentence = await refuse(body)
        const box = sentence.closest('div.flex.items-center.justify-between') as HTMLElement
        const button = await screen.findByRole('button', { name: 'Update billing' })
        expect(box.textContent).toBe(`⚠️${FRD1}Update billing`)
        expect(box.contains(button)).toBe(true)
        expect(screen.queryByRole('link', { name: 'Upgrade plan' })).toBeNull()
        expect(document.querySelector('a[href="/settings/billing/upgrade"]')).toBeNull()
        fireEvent.click(button)
        await waitFor(() => expect(h.openPortal).toHaveBeenCalledTimes(1))
      })
    }

    heldIt(`${label}, owner/admin without a Stripe subscription (managed): the sentence alone`, async () => {
      h.role = 'owner'
      h.plan = { ...h.plan, billingHold: planHeld }
      h.getSubscription.mockResolvedValue(summary(false))
      const sentence = await refuse(body)
      await waitFor(() => expect(h.getSubscription).toHaveBeenCalled())
      const box = sentence.closest('div.flex.items-center.justify-between') as HTMLElement
      expect(box.textContent).toBe(`⚠️${FRD1}`)
      expect(screen.queryByRole('button', { name: 'Update billing' })).toBeNull()
      expect(screen.queryByRole('link', { name: 'Upgrade plan' })).toBeNull()
    })

    for (const role of ['member', 'viewer', null] as const) {
      heldIt(`${label}, ${role ?? 'role not read'}: the sentence alone, no action`, async () => {
        h.role = role
        h.plan = { ...h.plan, billingHold: planHeld }
        h.getSubscription.mockResolvedValue(summary(true))
        const sentence = await refuse(body)
        await summarySettled()
        const box = sentence.closest('div.flex.items-center.justify-between') as HTMLElement
        expect(box.textContent).toBe(`⚠️${FRD1}`)
        expect(box.querySelector('a, button')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Update billing' })).toBeNull()
      })
    }
  }

  heldIt('owner, the billing summary unreadable: the sentence alone (never an upgrade link)', async () => {
    h.role = 'owner'
    h.getSubscription.mockResolvedValue({ success: false })
    const sentence = await refuse(heldBody('BILLING_RESTRICTED'))
    await waitFor(() => expect(h.getSubscription).toHaveBeenCalled())
    expect((sentence.closest('div.flex.items-center.justify-between') as HTMLElement).textContent).toBe(`⚠️${FRD1}`)
    expect(screen.queryByRole('link', { name: 'Upgrade plan' })).toBeNull()
  })
})
