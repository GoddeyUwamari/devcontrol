/**
 * D11 billing-hold truth, A5 (locked mock r2.1 A5Card, A5Start, A5Security; inventory hold-feature): the
 * custom-frameworks notices while held, by viewer, on the rendered pages. The hold is the 402's details.reason
 * (useStartEvaluation now keeps it) or, for a 402 without one, usePlan().holdReasonFor('enterprise').
 *  - Compliance plan card: the billing sentence; owner/admin "Go to billing", member an "Ask…" paragraph.
 *  - Compliance and Security V2 start lines: the sentence; owner/admin then "Go to billing", member the
 *    sentence + " Ask…" and no link. Never "See plans". Not held: d11-baseline-frameworks-plan.test.tsx.
 */
const m = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  return {
    h: { log: [] as string[], routes: {} as Record<string, unknown>, posts: [] as { path: string; body: unknown }[] },
    role: 'owner' as string | null,
    org: { id: 'org-1' } as Record<string, unknown>,
  }
})

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import ComplianceFrameworksPage from '../page'
import SecurityOverviewV2 from '../../../security/overview/SecurityOverviewV2'
import {
  SCANS_PATH, connectedRoutes, framework, installFetch, newClient, ok, renderWith, scan, settled, type Harness, type Route,
} from '../../../security/__tests__/security-v2-fixtures'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, status: 'active' }], connection: 'connected' }) },
}))
vi.mock('@/lib/api', async () => (await import('../../../security/__tests__/security-v2-fixtures')).apiModule(m.h as never))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: m.org, organizationStatus: 'ready' }) }))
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

/** requireTier('enterprise')'s refusal while held: the same body with details.reason (subscription.middleware.ts). */
const held402 = (reason?: string): Route => ({
  status: 402,
  body: {
    success: false, error: 'Subscription tier insufficient', code: 'TIER_REQUIRED',
    details: { currentTier: 'free', requiredTier: 'enterprise', message: 'x', ...(reason ? { reason } : {}) },
    upgrade: { cta: 'x', url: '/settings/billing?upgrade=enterprise', nextTier: 'enterprise' },
  },
}) as Route
const SENT = {
  BILLING_RESTRICTED: 'This feature is paused because of a payment issue. Your Revenue Protection plan is unchanged — update your payment details to restore access.',
  SUBSCRIPTION_INACTIVE: "This feature is paused because your Revenue Protection subscription isn't active. Go to billing to complete or resume it.",
} as const
const ASK = 'Ask an organization owner or admin to update billing.'

beforeEach(() => {
  m.org = { id: 'org-1' }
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

describe('D11 A5: custom-frameworks notices while held', () => {
  for (const reason of ['BILLING_RESTRICTED', 'SUBSCRIPTION_INACTIVE'] as const) {
    for (const role of ['owner', 'admin'] as const) {
      heldIt(`${reason}, ${role}: Compliance plan card: the billing sentence and "Go to billing"`, async () => {
        m.role = role
        await showCompliance({ [FRAMEWORKS]: held402(reason), [SCANS]: held402(reason) })
        const plan = screen.getByTestId('compliance-plan')
        expect(plan.textContent).toBe(`${SENT[reason]}Go to billing`)
        expect(within(plan).getByRole('link', { name: 'Go to billing' })).toHaveAttribute('href', '/settings/billing')
        expect(screen.queryByRole('link', { name: 'See plans' })).toBeNull()
      })

      heldIt(`${reason}, ${role}: Compliance start line: the sentence, then "Go to billing"`, async () => {
        m.role = role
        const client = await showCompliance({ [START]: held402(reason) })
        const row = screen.getByTestId('compliance-custom-framework')
        fireEvent.click(within(row).getAllByRole('button', { name: /Re-evaluate now/ })[0])
        await waitFor(() => expect(within(row).getByText(SENT[reason])).toBeInTheDocument())
        await settled(client)
        const line = within(row).getByText(SENT[reason])
        expect(line.textContent).toBe(SENT[reason])
        expect(line.nextElementSibling?.textContent).toBe('Go to billing')
        expect(line.nextElementSibling).toHaveAttribute('href', '/settings/billing')
        expect(within(row).queryByRole('link', { name: 'See plans' })).toBeNull()
      })

      heldIt(`${reason}, ${role}: Security V2 start line: the sentence, then "Go to billing"`, async () => {
        m.role = role
        const client = await showSecurity({ [START]: held402(reason) })
        const row = screen.getByTestId('security-framework')
        const before = row.textContent
        fireEvent.click(within(row).getByRole('button', { name: 'Re-evaluate now' }))
        await waitFor(() => expect(row).toHaveTextContent(SENT[reason]))
        await settled(client)
        expect(row.textContent).toBe(`${before}${SENT[reason]}Go to billing`)
        expect(within(row).getByRole('link', { name: 'Go to billing' })).toHaveAttribute('href', '/settings/billing')
        expect(within(row).queryByRole('link', { name: 'See plans' })).toBeNull()
      })
    }

    heldIt(`${reason}, member: Compliance plan card: the sentence and an "Ask…" paragraph, no link`, async () => {
      m.role = 'member'
      await showCompliance({ [FRAMEWORKS]: held402(reason), [SCANS]: held402(reason) })
      const plan = screen.getByTestId('compliance-plan')
      expect(plan.textContent).toBe(`${SENT[reason]}${ASK}`)
      expect(within(plan).getByText(ASK).tagName).toBe('P')
      expect(within(plan).queryByRole('link')).toBeNull()
    })

    heldIt(`${reason}, member: Compliance start line: the sentence + " Ask…", no link`, async () => {
      m.role = 'member'
      const client = await showCompliance({ [START]: held402(reason) })
      const row = screen.getByTestId('compliance-custom-framework')
      fireEvent.click(within(row).getAllByRole('button', { name: /Re-evaluate now/ })[0])
      await waitFor(() => expect(within(row).getByText(`${SENT[reason]} ${ASK}`)).toBeInTheDocument())
      await settled(client)
      const line = within(row).getByText(`${SENT[reason]} ${ASK}`)
      expect(line.nextElementSibling?.tagName ?? null).not.toBe('A')
      expect(within(row).queryByRole('link', { name: /Go to billing|See plans/ })).toBeNull()
    })

    heldIt(`${reason}, member: Security V2 start line: the sentence + " Ask…", no link`, async () => {
      m.role = 'member'
      const client = await showSecurity({ [START]: held402(reason) })
      const row = screen.getByTestId('security-framework')
      const before = row.textContent
      fireEvent.click(within(row).getByRole('button', { name: 'Re-evaluate now' }))
      await waitFor(() => expect(row).toHaveTextContent(SENT[reason]))
      await settled(client)
      expect(row.textContent).toBe(`${before}${SENT[reason]} ${ASK}`)
      expect(within(row).queryByRole('link', { name: /Go to billing|See plans/ })).toBeNull()
    })
  }

  heldIt('a 402 without a reason while the plan says held (holdReasonFor): the Security V2 start line says billing', async () => {
    m.role = 'owner'
    m.org = { id: 'org-1', subscriptionTier: 'enterprise', effectiveTier: 'free', entitlementHold: 'subscription_inactive' }
    const client = await showSecurity({ [START]: held402() })
    const row = screen.getByTestId('security-framework')
    fireEvent.click(within(row).getByRole('button', { name: 'Re-evaluate now' }))
    await waitFor(() => expect(row).toHaveTextContent(SENT.SUBSCRIPTION_INACTIVE))
    await settled(client)
    expect(within(row).getByRole('link', { name: 'Go to billing' })).toHaveAttribute('href', '/settings/billing')
    expect(within(row).queryByRole('link', { name: 'See plans' })).toBeNull()
  })
})

describe('D11 M-1: Security V2 frameworks plan card while held (the Compliance card\'s treatment)', () => {
  const card = () => document.querySelector('section[aria-labelledby="security-frameworks-heading"]') as HTMLElement
  /** The card's own lines, after its heading and "Manage frameworks" link. */
  const lines = (el: HTMLElement) => Array.from(el.children).slice(1).map((c) => c.textContent)
  for (const reason of ['BILLING_RESTRICTED', 'SUBSCRIPTION_INACTIVE'] as const) {
    for (const role of ['owner', 'admin'] as const) {
      heldIt(`${reason}, ${role}: the billing sentence, then "Go to billing"; never "See plans"`, async () => {
        m.role = role
        await showSecurity({ [FRAMEWORKS]: held402(reason), [SCANS]: held402(reason) })
        expect(lines(card())).toEqual([SENT[reason], 'Go to billing'])
        expect(within(card()).getByRole('link', { name: 'Go to billing' })).toHaveAttribute('href', '/settings/billing')
        expect(within(card()).queryByRole('link', { name: 'See plans' })).toBeNull()
        expect(within(card()).queryByText(/on the Revenue Protection plan\./)).toBeNull()
      })
    }

    heldIt(`${reason}, member: the sentence, then "Ask an organization owner or admin…", no billing link`, async () => {
      m.role = 'member'
      await showSecurity({ [FRAMEWORKS]: held402(reason), [SCANS]: held402(reason) })
      expect(lines(card())).toEqual([SENT[reason], ASK])
      expect(within(card()).getByText(ASK).tagName).toBe('P')
      expect(within(card()).queryByRole('link', { name: /Go to billing|See plans/ })).toBeNull()
    })
  }

  heldIt('owner without a Stripe subscription (managed): still "Go to billing" (role only, as the Compliance card); no billing read', async () => {
    m.role = 'owner'
    m.org = { id: 'org-1', subscriptionTier: 'enterprise', effectiveTier: 'free', entitlementHold: 'payment', planSource: 'managed' }
    await showSecurity({ [FRAMEWORKS]: held402('BILLING_RESTRICTED'), [SCANS]: held402('BILLING_RESTRICTED') })
    expect(lines(card())).toEqual([SENT.BILLING_RESTRICTED, 'Go to billing'])
    expect(h.log.some((line) => line.includes('/api/stripe'))).toBe(false)
  })

  heldIt('a 402 without a reason while the plan says held (holdReasonFor): the card still says billing', async () => {
    m.role = 'owner'
    m.org = { id: 'org-1', subscriptionTier: 'enterprise', effectiveTier: 'free', entitlementHold: 'subscription_inactive' }
    await showSecurity({ [FRAMEWORKS]: held402(), [SCANS]: held402() })
    expect(lines(card())).toEqual([SENT.SUBSCRIPTION_INACTIVE, 'Go to billing'])
  })

  it('not held (a 402 without a reason, plan not held): today\'s plan sentence and "See plans", unchanged', async () => {
    m.role = 'owner'
    await showSecurity({ [FRAMEWORKS]: held402(), [SCANS]: held402() })
    expect(lines(card())).toEqual(['Custom compliance frameworks are on the Revenue Protection plan.', 'See plans'])
    expect(within(card()).getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/settings/billing/upgrade')
  })
})
