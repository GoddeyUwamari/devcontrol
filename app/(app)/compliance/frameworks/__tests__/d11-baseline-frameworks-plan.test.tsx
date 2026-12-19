/**
 * D11 billing-hold truth, commit 1: the custom-frameworks plan notices (A5) for a workspace that is NOT held,
 * pinned at the base commit (4799ac68) before any D11 change (Stage A §7 A5, §11.1, §12.1; inventory
 * keep-nonheld), owner, admin and member: the Compliance page's plan card and start line, and the Security
 * V2 framework start line, each "Custom compliance frameworks are on the Revenue Protection plan." with
 * "See plans". Reused, not duplicated: compliance-frameworks-evaluation.test.tsx ("402: the custom-frameworks
 * plan sentence and See plans", owner) and security-v2-evaluate.test.tsx ("402 → the Enterprise plan
 * sentence", owner). This file adds the other roles and the server's real TIER_REQUIRED body (no reason).
 */
const m = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  return {
    h: { log: [] as string[], routes: {} as Record<string, unknown>, posts: [] as { path: string; body: unknown }[] },
    role: 'owner' as string | null,
  }
})

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import ComplianceFrameworksPage from '../page'
import SecurityOverviewV2 from '../../../security/overview/SecurityOverviewV2'
import {
  SCANS_PATH, connectedRoutes, framework, installFetch, newClient, ok, renderWith, scan, settled, type Harness, type Route,
} from '../../../security/__tests__/security-v2-fixtures'

vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, status: 'active' }], connection: 'connected' }) },
}))
vi.mock('@/lib/api', async () => (await import('../../../security/__tests__/security-v2-fixtures')).apiModule(m.h as never))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-1' } }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => m.role, useIsBillingAdmin: () => m.role === 'owner' || m.role === 'admin' }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: () => ({ enabled: false }) }))
vi.mock('@/lib/hooks/useSecurityHub', () => ({ useSecurityHub: () => ({ capability: null, cis: null, pci: null, nist: null, error: null, syncing: false, triggerSync: vi.fn(), loading: false, refetch: vi.fn() }) }))
vi.mock('@/lib/hooks/useSoc2Readiness', () => ({ useSoc2Readiness: () => ({ data: [], isLoading: false, error: null, refetch: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

const h = m.h as unknown as Required<Harness>
Element.prototype.scrollIntoView = function scrollIntoView() {}
const DAY = 86_400_000
const FRAMEWORKS = 'GET /api/compliance-frameworks'
const SCANS = `GET ${SCANS_PATH}`
const START = 'POST /api/compliance-frameworks/fw-1/scan'
const PLAN_TEXT = 'Custom compliance frameworks are on the Revenue Protection plan.'

/** requireTier('enterprise')'s refusal for a plan below it, no billing hold (no details.reason). */
const TIER_402: Route = {
  status: 402,
  body: {
    success: false, error: 'Subscription tier insufficient', code: 'TIER_REQUIRED',
    details: { currentTier: 'pro', requiredTier: 'enterprise', message: 'This feature is on the Revenue Protection plan.' },
    upgrade: { cta: 'Upgrade to Revenue Protection for unlimited resources, SAML/SSO and a named support contact.', url: '/settings/billing?upgrade=enterprise', nextTier: 'enterprise' },
  },
} as Route

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-23T15:00:00Z') })
  h.log.length = 0
  h.posts.length = 0
  localStorage.clear()
  localStorage.setItem('accessToken', 'fake-token')
  installFetch(h)
})

async function showCompliance(routes: Record<string, Route>) {
  h.routes = { [FRAMEWORKS]: ok([framework('fw-1', 'Example baseline')]), [SCANS]: ok([scan('s-1', 'fw-1', 'completed', '0.00', 9 * DAY)]), ...routes }
  const client = newClient()
  renderWith(client, <ComplianceFrameworksPage />)
  await settled(client)
  return client
}
async function showSecurity(routes: Record<string, Route>) {
  h.routes = { ...connectedRoutes(), [SCANS]: ok([scan('s-old', 'fw-1', 'completed', '90', 9 * DAY)]), ...routes }
  const client = newClient()
  renderWith(client, <SecurityOverviewV2 />)
  await settled(client)
  return client
}

describe('D11 baseline: custom-frameworks plan notices, not held', () => {
  for (const role of ['owner', 'admin', 'member'] as const) {
    it(`${role}: the Compliance plan card (results 402): the plan sentence and "See plans"`, async () => {
      m.role = role
      await showCompliance({ [FRAMEWORKS]: TIER_402, [SCANS]: TIER_402 })
      const plan = screen.getByTestId('compliance-plan')
      expect(plan.textContent).toBe(`${PLAN_TEXT}See plans`)
      expect(within(plan).getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/settings/billing/upgrade')
      expect(screen.queryByText('Go to billing')).toBeNull()
    })

    it(`${role}: the Compliance start line (start 402): the plan sentence, then "See plans"`, async () => {
      m.role = role
      const client = await showCompliance({ [START]: TIER_402 })
      const row = screen.getByTestId('compliance-custom-framework')
      fireEvent.click(within(row).getAllByRole('button', { name: /Re-evaluate now/ })[0])
      await waitFor(() => expect(within(row).getByText(PLAN_TEXT)).toBeInTheDocument())
      await settled(client)
      const reason = within(row).getByText(PLAN_TEXT)
      expect(reason.textContent).toBe(PLAN_TEXT)
      expect(reason.nextElementSibling?.textContent).toBe('See plans')
      expect(reason.nextElementSibling).toHaveAttribute('href', '/settings/billing/upgrade')
      expect(within(row).queryByText('Go to billing')).toBeNull()
    })

    it(`${role}: the Security V2 framework start line (start 402): the plan sentence, then "See plans"`, async () => {
      m.role = role
      const client = await showSecurity({ [START]: TIER_402 })
      const row = screen.getByTestId('security-framework')
      const before = row.textContent
      fireEvent.click(within(row).getByRole('button', { name: 'Re-evaluate now' }))
      await waitFor(() => expect(row).toHaveTextContent(PLAN_TEXT))
      await settled(client)
      expect(row.textContent).toBe(`${before}${PLAN_TEXT}See plans`)
      expect(within(row).getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/settings/billing/upgrade')
    })
  }
})
