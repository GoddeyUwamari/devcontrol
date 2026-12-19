/**
 * D11 billing-hold truth, M-1 (locked mock r2.1; inventory hold-feature, rm-see-plans-feat): the Security V2
 * frameworks plan card while held gets the Compliance card's treatment. The hold is the 402's details.reason or,
 * for a 402 without one, usePlan().holdReasonFor('enterprise').
 *  - owner/admin: the billing sentence, then "Go to billing"; member: the sentence, then an "Ask…" paragraph.
 *  - Never "See plans". Not held (contrast case below): today's plan sentence and "See plans".
 * Moved verbatim from compliance/frameworks/__tests__/d11-frameworks-hold.test.tsx (RN-1) so the held placements
 * guard counts this card's held cases on their own.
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
import { within } from '@testing-library/react'
import SecurityOverviewV2 from '../overview/SecurityOverviewV2'
import {
  SCANS_PATH, connectedRoutes, installFetch, newClient, ok, renderWith, scan, settled, type Harness, type Route,
} from './security-v2-fixtures'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, status: 'active' }], connection: 'connected' }) },
}))
vi.mock('@/lib/api', async () => (await import('./security-v2-fixtures')).apiModule(m.h as never))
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

async function showSecurity(routes: Record<string, Route>) {
  h.routes = { ...connectedRoutes(), [SCANS]: ok([scan('s-old', 'fw-1', 'completed', '90', 9 * DAY)]), ...routes }
  const client = newClient()
  renderWith(client, <SecurityOverviewV2 />)
  await settled(client)
  return client
}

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
