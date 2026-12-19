/**
 * D11 billing-hold truth, commit 1: the Services Scan-now limit prompt for a workspace that is NOT held,
 * pinned at the base commit (4799ac68) before any D11 change (Stage A §11.1, §12.1; inventory keep-nonheld),
 * role by role. services-status-truthfulness.test.tsx ("discovery refused by the plan limit") pins the same
 * prompt with the role unread; this file adds owner/admin and member, a 402 that carries a resource-limit
 * body without a hold reason, and that no billing summary is read for it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const h = vi.hoisted(() => ({ role: 'owner' as string | null, getSubscription: vi.fn(), openPortal: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/services',
}))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: (s: { enabled: boolean }) => unknown) => selector({ enabled: false }) }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ tier: 'starter', isStarter: true, isPro: false, isKnown: true, billingHold: false }) }))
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

const NOT_HELD_BODY = {
  success: false, error: 'Resource limit reached', code: 'RESOURCE_LIMIT_REACHED',
  details: { resourceType: 'aws_resources', currentUsage: 61, maxLimit: 60, tier: 'starter', message: 'You have reached your AWS resources limit (61/60). Upgrade to add more AWS resources.' },
  upgrade: { cta: 'Upgrade to pro to increase your AWS resources limit.', url: '/settings/billing?upgrade=pro', nextTier: 'pro', currentLimit: 60, nextLimit: 500 },
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><ServicesPage /></QueryClientProvider>)
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('D11 baseline: Services Scan-now limit prompt, not held', () => {
  for (const role of ['owner', 'admin', 'member', 'viewer', null] as const) {
    for (const [label, data] of [['bare 402', undefined], ['402 with a resource-limit body, no hold reason', NOT_HELD_BODY]] as const) {
      it(`${role ?? 'role not read'}, ${label}: the stored-plan sentence and "Upgrade plan" to the upgrade page; no billing summary read`, async () => {
        h.role = role
        mockDiscover.mockRejectedValue(Object.assign(new Error('402'), { response: { status: 402, data } }))
        renderPage()
        await waitFor(() => expect(screen.queryByText('Loading resources…')).not.toBeInTheDocument())
        fireEvent.click(await screen.findByRole('button', { name: /Auto Discover/ }))
        const link = await screen.findByRole('link', { name: 'Upgrade plan' })
        expect(link).toHaveAttribute('href', '/settings/billing/upgrade')
        expect(link.parentElement!.textContent).toBe("⚠️You've reached the AWS resource limit on the starter plan, so Scan now is paused. Scheduled scans still discover new resources.Upgrade plan")
        expect(screen.queryByRole('button', { name: 'Update billing' })).toBeNull()
        expect(h.getSubscription).not.toHaveBeenCalled()
      })
    }
  }
})
