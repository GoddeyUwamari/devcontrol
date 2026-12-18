/**
 * D11 fix round 1, L-2 (d11-code-review.md): the upgrade page reads the hold from the billing summary, and also
 * from the organization's own plan (usePlan().billingHold's rule, through useBillingHoldIfKnown, which never
 * requires an AuthProvider). So when the summary read fails while the plan reports a hold, no plan button is live:
 * Cost Control and Optimization Engine read "Unavailable while billing needs attention", disabled, no handler;
 * Contact Sales stays active. No hold banner on that path (it needs the summary). Not held (no plan hold): today's
 * "Upgrade Now", unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'

const h = vi.hoisted(() => ({ data: null as unknown, ok: true, checkout: vi.fn(), change: vi.fn(), admin: true, track: vi.fn(), portal: vi.fn(), auth: undefined as unknown }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/services/stripe.service', () => ({
  getSubscription: vi.fn(async () => (h.ok ? { success: true, data: h.data } : { success: false, error: 'unavailable' })),
  createCheckoutSession: (...args: unknown[]) => h.checkout(...args),
  changePlan: (...args: unknown[]) => h.change(...args),
  openCustomerPortal: (...args: unknown[]) => h.portal(...args),
}))
vi.mock('@/lib/hooks/use-current-role', () => ({ useIsBillingAdmin: () => h.admin }))
vi.mock('@/lib/gtag', () => ({ trackLeadQualified: (...a: unknown[]) => h.track(...a) }))
vi.mock('@/lib/contexts/auth-context', () => ({ useOptionalAuth: () => h.auth, useAuth: () => { throw new Error('the upgrade page must not require an AuthProvider') } }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import UpgradePage from '../upgrade/page'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'


/** A held summary as billingSummaryOf sends it (showUpgrade false; selfServe change_plan with a Stripe subscription, none when managed). */
const CARD_NAMES = ['Cost Control', 'Optimization Engine', 'Revenue Protection'] as const
const UNAVAILABLE = 'Unavailable while billing needs attention'
const heldOrg = (hold: 'payment' | 'subscription_inactive') => ({
  organizationStatus: 'ready',
  organization: { id: 'org-1', subscriptionTier: 'pro', effectiveTier: 'free', entitlementHold: hold },
})

function cta(name: string) {
  const card = screen.getByRole('heading', { level: 3, name }).closest('div.rounded-2xl') as HTMLElement
  return within(card).getAllByRole('button').at(-1)! as HTMLButtonElement
}
function reactOnClick(el: Element): unknown {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps'))!
  return (el as unknown as Record<string, { onClick?: unknown }>)[key].onClick
}
async function showFailedSummary() {
  h.ok = false
  render(<UpgradePage />)
  await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'Cost Control' })).toBeInTheDocument())
}

beforeEach(() => {
  vi.clearAllMocks()
  h.ok = true
  h.auth = undefined
  h.admin = true
})

describe('D11 L-2: the summary read fails while the plan reports a hold', () => {
  for (const hold of ['payment', 'subscription_inactive'] as const) {
    for (const admin of [true, false]) {
      heldIt(`${hold}, ${admin ? 'owner/admin' : 'member'}: no live plan button; "Unavailable…" disabled with no handler; Contact Sales active`, async () => {
        h.auth = heldOrg(hold)
        h.admin = admin
        await showFailedSummary()
        expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Change Your Plan')
        for (const name of ['Cost Control', 'Optimization Engine']) {
          const button = cta(name)
          expect(button.textContent).toBe(UNAVAILABLE)
          expect(button).toBeDisabled()
          expect(reactOnClick(button)).toBeUndefined()
          fireEvent.click(button)
        }
        expect(h.track).not.toHaveBeenCalled()
        expect(h.change).not.toHaveBeenCalled()
        expect(h.checkout).not.toHaveBeenCalled()
        const sales = cta('Revenue Protection')
        expect(sales.textContent).toBe('Contact Sales')
        expect(sales).toBeEnabled()
        expect(sales.closest('a')).toHaveAttribute('href', '/contact')
        expect(screen.queryByText('Upgrade Now')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Manage Billing' })).toBeNull()
      })
    }
  }
})

describe('D11 L-2: not held stays today\'s page', () => {
  for (const [label, auth] of [
    ['no AuthProvider above', undefined],
    ['the plan still loading', { organizationStatus: 'loading', organization: { id: 'org-1', entitlementHold: 'payment' } }],
    ['a known plan with no hold', { organizationStatus: 'ready', organization: { id: 'org-1', subscriptionTier: 'pro', effectiveTier: 'pro', entitlementHold: null } }],
  ] as const) {
    it(`summary read fails, ${label}: "Upgrade Now" stays live`, async () => {
      h.auth = auth
      await showFailedSummary()
      for (const name of ['Cost Control', 'Optimization Engine']) {
        expect(cta(name).textContent).toBe('Upgrade Now')
        expect(cta(name)).toBeEnabled()
      }
      expect(screen.queryByText(UNAVAILABLE)).toBeNull()
      for (const name of CARD_NAMES) expect(cta(name)).toBeDefined()
    })
  }
})
