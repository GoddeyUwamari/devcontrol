/**
 * D11 fix round 1, L-1 (d11-code-review.md; Q8 "the billing hold or the 402's own reason, also while the plan is
 * unknown"): through the real /settings/integrations/github page, the over-limit row lines are held when the
 * services limit carries a hold reason (ServiceLimit.reason, set for any hold), even while the organization's plan
 * is still loading or its read failed. Held: no "See plans"; " · Update billing" for an owner/admin with a Stripe
 * subscription, the line alone otherwise. Not held (no reason, plan unknown): today's "See plans", unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

const h = vi.hoisted(() => ({
  orgStatus: 'loading' as string,
  role: 'owner' as string | null,
  limit: undefined as Record<string, unknown> | undefined,
  getSubscription: vi.fn(),
  get: vi.fn(),
}))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-1' }, organizationStatus: h.orgStatus }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => h.role, useIsBillingAdmin: () => h.role === 'owner' || h.role === 'admin' }))
vi.mock('@/lib/github-connection/navigate', () => ({ goToGitHub: vi.fn() }))
vi.mock('@/lib/hooks/use-registered-services', () => ({ useRegisteredServices: () => ({ data: [{ id: 'svc-mobile', name: 'mobile-api' }], isError: false, refetch: vi.fn() }) }))
vi.mock('@/lib/hooks/use-service-limit', () => ({ useServiceLimit: ({ enabled }: { enabled: boolean }) => ({ data: enabled ? h.limit : undefined }) }))
vi.mock('@/lib/services/stripe.service', () => ({ getSubscription: (...a: unknown[]) => h.getSubscription(...a), openCustomerPortal: vi.fn() }))
vi.mock('@/lib/api', () => ({
  default: {
    get: (...a: unknown[]) => h.get(...a),
    put: () => Promise.reject(new Error('unexpected PUT')),
    post: () => Promise.reject(new Error('unexpected POST')),
    delete: () => Promise.reject(new Error('unexpected DELETE')),
  },
}))

import GitHubIntegrationPage from '../page'

const INSTALLATION = {
  installation_id: '42', account_login: 'acme-inc', account_type: 'Organization', repository_selection: 'selected',
  permissions_state: 'expected', permission_differences: [], claimed_at: '2026-11-24T10:00:00.000Z', claimed_by_name: 'Sam Rivera',
  suspended_at: null, deleted_at: null,
}
const REPO = {
  id: 'r-mobile', github_repo_id: 'r-mobile', installation_id: '42', full_name: 'acme-inc/mobile-api', service_id: 'svc-mobile', service_name: 'mobile-api',
  deploy_rule: { v: 1, mode: 'job', workflow_name: 'CI', job_name: 'deploy-prod', branch: 'default' }, access_state: 'accessible', removed_at: null,
  last_event_at: null, held_events: 0, environments_seen: [], jobs_seen: [{ workflow_name: 'CI', job_name: 'deploy-prod' }], last_deployment_at: null,
  over_limit_this_month: 3,
}
const LINE = '3 deployments not recorded this month: plan limit reached'
const limit = (reason: string | null) => ({ used: 4, max: 5, plan: 'Visibility', freePlan: 'Visibility', reached: false, upgradeAvailable: false, reason })
const summary = (manage: boolean) => ({ success: true, data: { tier: 'pro', plan: { entitlementHold: 'payment' }, actions: { selfServe: manage ? 'change_plan' : 'none', showUpgrade: false, manageSubscription: manage } } })
const ok = (data: unknown) => Promise.resolve({ status: 200, data })

beforeEach(() => {
  vi.clearAllMocks()
  h.get.mockImplementation((url: string) => {
    if (url === '/api/integrations/github') return ok({ success: true, data: { configured: true, can_manage: true, demo: false, installations: [INSTALLATION], last_event_at: null } })
    if (url === '/api/integrations/github/repositories') return ok({ success: true, data: { repositories: [REPO], held_event_days: 7 } })
    return Promise.reject(new Error(`unexpected GET ${url}`))
  })
})

async function rowLines() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><GitHubIntegrationPage /></QueryClientProvider>)
  await screen.findByTestId('github-repo-table')
  return screen.getAllByTestId('github-over-limit-r-mobile')
}
async function summarySettled() {
  await waitFor(() => expect(h.getSubscription).toHaveBeenCalled())
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}

describe('D11 L-1: GitHub over-limit rows while the plan is unknown and the services limit says held', () => {
  for (const orgStatus of ['loading', 'error'] as const) {
    for (const reason of ['BILLING_RESTRICTED', 'SUBSCRIPTION_INACTIVE'] as const) {
      heldIt(`plan ${orgStatus === 'loading' ? 'pending' : 'read failed'}, ${reason}, owner with Stripe: " · Update billing", never "See plans"`, async () => {
        h.orgStatus = orgStatus
        h.role = 'owner'
        h.limit = limit(reason)
        h.getSubscription.mockResolvedValue(summary(true))
        await rowLines()
        await waitFor(() => expect(screen.getAllByRole('button', { name: 'Update billing' }).length).toBeGreaterThan(0))
        for (const line of screen.getAllByTestId('github-over-limit-r-mobile')) {
          expect(line.textContent).toBe(`${LINE} · Update billing`)
          expect(within(line).queryByRole('link')).toBeNull()
        }
        expect(screen.queryByRole('link', { name: 'See plans' })).toBeNull()
      })
    }

    heldIt(`plan ${orgStatus === 'loading' ? 'pending' : 'read failed'}, managed admin (no Stripe): the row line alone`, async () => {
      h.orgStatus = orgStatus
      h.role = 'admin'
      h.limit = limit('BILLING_RESTRICTED')
      h.getSubscription.mockResolvedValue(summary(false))
      await rowLines()
      await summarySettled()
      for (const line of screen.getAllByTestId('github-over-limit-r-mobile')) {
        expect(line.textContent).toBe(LINE)
        expect(line.querySelector('a, button')).toBeNull()
      }
    })
  }

  it('not held (plan pending, the services limit carries no reason): today\'s " · See plans", unchanged', async () => {
    h.orgStatus = 'loading'
    h.role = 'owner'
    h.limit = limit(null)
    const lines = await rowLines()
    for (const line of lines) expect(line.textContent).toBe(`${LINE} · See plans`)
    expect(h.getSubscription).not.toHaveBeenCalled()
  })
})
