/**
 * D11 billing-hold truth, commit 1: the Costs page Ask AI 402 banner (A4) for a workspace that is NOT held,
 * pinned at the base commit (4799ac68) before any D11 change (Stage A §7 A4, §11.1, §12.1; inventory
 * keep-nonheld), owner/admin and member: a 402 from Ask AI shows "This feature is on the Optimization
 * Engine plan." with "See plans". Nothing here may change while D11 is built.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ role: 'owner' as string | null, execute: vi.fn() }))

vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ isPro: true, tier: 'pro', isKnown: true, billingHold: false, holdReasonFor: () => undefined }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => h.role, useIsBillingAdmin: () => h.role === 'owner' || h.role === 'admin' }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: (s: { enabled: boolean }) => unknown) => selector({ enabled: false }) }))
vi.mock('@/lib/services/platform-stats.service', () => ({ platformStatsService: { getCostSummary: () => new Promise(() => {}) } }))
vi.mock('@/lib/services/cost-recommendations.service', () => ({
  costRecommendationsService: { getStats: () => new Promise(() => {}), getAll: () => new Promise(() => {}), getAnalysisRuns: () => new Promise(() => {}), getOptimizationRules: () => new Promise(() => {}) },
}))
vi.mock('@/lib/services/aws-resources.service', () => ({ awsResourcesService: { getDiscoveryJobs: async () => [] } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'a', status: 'active' }], connection: 'connected' }) } }))
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: async () => ({ account: { connected: true, status: 'active', home_region: 'xx-test-1' } }) } }))
vi.mock('@/lib/services/nl-query.service', () => ({ nlQueryService: { executeQuery: (...a: unknown[]) => h.execute(...a) } }))

import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CostsPage from '../page'

/** As nl-query.service throws on a refused request: an Error carrying the HTTP status. */
const refused = (status: number) => Object.assign(new Error('Failed to execute query'), { status })

async function ask() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><CostsPage /></QueryClientProvider>)
  await screen.findByTestId('ask-ai')
  const input = document.getElementById('ask-ai-input') as HTMLInputElement
  fireEvent.change(input, { target: { value: 'What is my AWS spend this month?' } })
  fireEvent.submit(input.closest('form')!)
}

beforeEach(() => {
  vi.clearAllMocks()
  global.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof fetch
})

describe('D11 baseline: Ask AI 402 banner, not held', () => {
  for (const role of ['owner', 'admin', 'member', 'viewer', null] as const) {
    it(`${role ?? 'role not read'}: "This feature is on the Optimization Engine plan." and "See plans" to the upgrade page`, async () => {
      h.role = role
      h.execute.mockRejectedValue(refused(402))
      await ask()
      const link = await screen.findByRole('link', { name: 'See plans' })
      expect(link).toHaveAttribute('href', '/settings/billing/upgrade')
      expect(link.parentElement!.textContent).toBe('⚠️This feature is on the Optimization Engine plan.See plans')
      expect(screen.queryByText('Go to billing')).toBeNull()
    })
  }
})
