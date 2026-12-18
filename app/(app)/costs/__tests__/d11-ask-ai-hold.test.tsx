/**
 * D11 billing-hold truth, A4 (locked mock r2.1 A4; inventory hold-feature): the Costs page Ask AI 402 banner
 * while held, by viewer, on the rendered page. The hold comes from the 402's details.reason or, for a bare
 * 402, usePlan().holdReasonFor('pro'). Owner/admin: the billing sentence and "Go to billing" (to Billing);
 * member, viewer, role not read: the sentence and "Ask an organization owner or admin to update billing.".
 * Never "See plans". Not held: d11-baseline-ask-ai.test.tsx.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ role: 'owner' as string | null, execute: vi.fn(), tier: 'pro', planHold: undefined as string | undefined }))

vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ isPro: true, tier: h.tier, isKnown: true, billingHold: h.planHold !== undefined, holdReasonFor: () => h.planHold }) }))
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
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

/** As nl-query.service throws on a refused request: an Error carrying the HTTP status. */
const refused = (status: number, body: unknown = null) => Object.assign(new Error('Failed to execute query'), { status, body })
const tierRequired = (reason?: string) => ({ success: false, code: 'TIER_REQUIRED', details: { currentTier: 'free', requiredTier: 'pro', message: 'x', ...(reason ? { reason } : {}) }, upgrade: { url: '/settings/billing/upgrade' } })
const SENT = {
  BILLING_RESTRICTED: (plan: string) => `This feature is paused because of a payment issue. Your ${plan} plan is unchanged — update your payment details to restore access.`,
  SUBSCRIPTION_INACTIVE: (plan: string) => `This feature is paused because your ${plan} subscription isn't active. Go to billing to complete or resume it.`,
}
const ASK = 'Ask an organization owner or admin to update billing.'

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
  h.tier = 'pro'
  h.planHold = undefined
  global.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof fetch
})

describe('D11 A4: Ask AI 402 banner while held', () => {
  for (const reason of ['BILLING_RESTRICTED', 'SUBSCRIPTION_INACTIVE'] as const) {
    for (const role of ['owner', 'admin'] as const) {
      heldIt(`${reason} (402 body), ${role}: the billing sentence and "Go to billing" to Billing`, async () => {
        h.role = role
        h.execute.mockRejectedValue(refused(402, tierRequired(reason)))
        await ask()
        const banner = await screen.findByTestId('ask-ai-hold')
        expect(banner.textContent).toBe(`⚠️${SENT[reason]('Optimization Engine')}Go to billing`)
        expect(screen.getByRole('link', { name: 'Go to billing' })).toHaveAttribute('href', '/settings/billing')
        expect(screen.queryByRole('link', { name: 'See plans' })).toBeNull()
        expect(screen.queryByText(/This feature is on the/)).toBeNull()
      })
    }
    for (const role of ['member', 'viewer', null] as const) {
      heldIt(`${reason} (402 body), ${role ?? 'role not read'}: the sentence and "Ask an organization owner or admin…", no link`, async () => {
        h.role = role
        h.execute.mockRejectedValue(refused(402, tierRequired(reason)))
        await ask()
        const banner = await screen.findByTestId('ask-ai-hold')
        expect(banner.textContent).toBe(`⚠️${SENT[reason]('Optimization Engine')} ${ASK}`)
        expect(banner.querySelector('a, button')).toBeNull()
        expect(screen.queryByRole('link', { name: 'See plans' })).toBeNull()
      })
    }
  }

  heldIt('a bare 402 while the plan says held (holdReasonFor): the held banner, never "See plans"', async () => {
    h.role = 'owner'
    h.planHold = 'SUBSCRIPTION_INACTIVE'
    h.execute.mockRejectedValue(refused(402))
    await ask()
    const banner = await screen.findByTestId('ask-ai-hold')
    expect(banner.textContent).toBe(`⚠️${SENT.SUBSCRIPTION_INACTIVE('Optimization Engine')}Go to billing`)
    expect(screen.queryByRole('link', { name: 'See plans' })).toBeNull()
  })

  heldIt('an Enterprise workspace held: names its own plan', async () => {
    h.role = 'admin'
    h.tier = 'enterprise'
    h.execute.mockRejectedValue(refused(402, tierRequired('BILLING_RESTRICTED')))
    await ask()
    expect((await screen.findByTestId('ask-ai-hold')).textContent).toBe(`⚠️${SENT.BILLING_RESTRICTED('Revenue Protection')}Go to billing`)
  })

  it('a 402 without a hold reason, not held: today\'s plan banner and "See plans" (unchanged)', async () => {
    h.role = 'owner'
    h.execute.mockRejectedValue(refused(402, tierRequired()))
    await ask()
    const link = await screen.findByRole('link', { name: 'See plans' })
    expect(link.parentElement!.textContent).toBe('⚠️This feature is on the Optimization Engine plan.See plans')
    expect(screen.queryByTestId('ask-ai-hold')).toBeNull()
  })
})
