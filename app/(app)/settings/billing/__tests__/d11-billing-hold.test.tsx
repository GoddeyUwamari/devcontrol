/**
 * D11 billing-hold truth, Billing page (locked mock r2.1 ActionsCard, Usage, HoldBanner; Q2, Q6, Q10,
 * FD-6), by viewer, on the rendered page:
 *  - owner: an owner/admin whose plan has a Stripe subscription (actions.manageSubscription);
 *  - managed: an owner/admin whose plan our team manages (no Stripe subscription);
 *  - member: anyone else.
 * While held: no "Upgrade Plan" (even from a stale summary that says showUpgrade), the 80–100 % line
 * without an upgrade instruction, and each red banner's "Manage Billing" only for the owner (managed:
 * the sentence alone; member: the sentence and "Ask an organization owner or admin…"). The approved
 * exceptions stay working: Manage Billing and Cancel Subscription.
 */
import { describe, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import type { Subscription } from '@/types/billing'

const h = vi.hoisted(() => ({ subscription: null as unknown, apiGet: vi.fn(), isAdmin: true, portal: vi.fn(), push: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: h.push }), usePathname: () => '/settings/billing' }))
vi.mock('@/lib/services/stripe.service', () => ({
  getSubscription: vi.fn(async () => ({ success: true, data: h.subscription })),
  getInvoices: vi.fn(async () => ({ success: true, data: [] })),
  openCustomerPortal: (...a: unknown[]) => h.portal(...a),
  resumeSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
}))
vi.mock('@/lib/api', () => ({ api: { get: (...args: unknown[]) => h.apiGet(...args) } }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useIsBillingAdmin: () => h.isAdmin }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import BillingPage from '../page'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

type Hold = 'payment' | 'subscription_inactive'
type Viewer = 'owner' | 'managed' | 'member'

function held(hold: Hold, viewer: Viewer, used: number, showUpgrade: boolean): Subscription {
  const manage = viewer !== 'managed'
  return {
    tier: 'starter',
    status: manage ? (hold === 'payment' ? 'past_due' : 'incomplete') : null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    billingLifecycleState: hold === 'payment' ? 'restricted' : 'healthy',
    isRestricted: hold === 'payment',
    plan: { storedTier: 'starter', effectiveTier: 'free', entitlementHold: hold, source: manage ? 'subscription' : 'managed', isTopPlan: false },
    subscription: null,
    trial: { used: false, active: false, endsAt: null, eligible: false },
    usage: { awsResources: { used, limit: 20 } },
    actions: { selfServe: manage ? 'change_plan' : 'none', showUpgrade, manageSubscription: manage },
  }
}

async function show(data: Subscription, viewer: Viewer) {
  h.subscription = data
  h.isAdmin = viewer !== 'member'
  render(<BillingPage />)
  await waitFor(() => expect(screen.queryByText('Loading billing information...')).not.toBeInTheDocument())
  await waitFor(() => expect(screen.getByText('API Requests This Hour')).toBeInTheDocument())
}

const BANNER: Record<Hold, string> = {
  payment: 'Access restricted due to a payment issue. Your Cost Control plan and billing history are preserved -- resolve payment to restore full access.',
  subscription_inactive: "Your Cost Control subscription isn't active, so paid features are paused. Complete or resume it in Manage Billing.",
}
const ASK = ' Ask an organization owner or admin to update billing.'

/** The red banner: the <p> whose text starts with the banner sentence, and its box. */
function banner(hold: Hold) {
  const p = [...document.querySelectorAll('p')].find((x) => x.textContent?.startsWith(BANNER[hold].slice(0, 30)))!
  return { text: p.textContent, box: p.parentElement as HTMLElement }
}

beforeEach(() => {
  vi.clearAllMocks()
  h.apiGet.mockResolvedValue({ data: { data: { requestsThisHour: 12, limit: 500 } } })
  h.portal.mockResolvedValue({ success: true, data: { url: null } })
})

describe('D11 Billing while held, by viewer', () => {
  for (const hold of ['payment', 'subscription_inactive'] as const) {
    for (const showUpgrade of [false, true]) {
      const stale = showUpgrade ? ' (a stale summary saying showUpgrade)' : ''
      heldIt(`${hold}, owner${stale}: no Upgrade Plan; Cancel and Manage Billing work; the banner's Manage Billing opens the portal`, async () => {
        await show(held(hold, 'owner', 18, showUpgrade), 'owner')
        expect(screen.queryByRole('button', { name: /Upgrade Plan/ })).toBeNull()
        expect(screen.queryByRole('button', { name: /View Plans/ })).toBeNull()
        expect(screen.getByRole('button', { name: /Cancel Subscription/ })).toBeEnabled()
        const b = banner(hold)
        expect(b.text).toBe(BANNER[hold])
        const bannerButton = within(b.box).getByRole('button', { name: 'Manage Billing' })
        fireEvent.click(bannerButton)
        await waitFor(() => expect(h.portal).toHaveBeenCalledTimes(1))
        expect(h.push).not.toHaveBeenCalledWith('/settings/billing/upgrade')
      })
    }

    heldIt(`${hold}, managed owner/admin (no Stripe subscription): the banner sentence alone, no button, no "Ask…"; no Upgrade Plan`, async () => {
      await show(held(hold, 'managed', 18, false), 'managed')
      const b = banner(hold)
      expect(b.text).toBe(BANNER[hold])
      expect(within(b.box).queryByRole('button')).toBeNull()
      expect(screen.queryByRole('button', { name: /Upgrade Plan/ })).toBeNull()
    })

    heldIt(`${hold}, member: the banner sentence and "Ask an organization owner or admin…", no button; no Upgrade Plan`, async () => {
      await show(held(hold, 'member', 18, true), 'member')
      const b = banner(hold)
      expect(b.text).toBe(BANNER[hold] + ASK)
      expect(within(b.box).queryByRole('button')).toBeNull()
      expect(screen.getByText('Only organization owners and admins can cancel, resume, or manage billing.')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Upgrade Plan/ })).toBeNull()
    })

    for (const viewer of ['owner', 'managed', 'member'] as const) {
      heldIt(`${hold}, ${viewer}, 18 of 20 (90 %): "You're approaching your resource limit." with no upgrade instruction`, async () => {
        await show(held(hold, viewer, 18, true), viewer)
        expect(screen.getByTestId('billing-approaching-hold').textContent).toBe("You're approaching your resource limit.")
        expect(screen.queryByText(/Consider upgrading your plan/)).toBeNull()
      })
    }

    heldIt(`${hold}, 12 of 20 (60 %): no approaching line`, async () => {
      await show(held(hold, 'owner', 12, false), 'owner')
      expect(screen.queryByTestId('billing-approaching-hold')).toBeNull()
      expect(screen.queryByText(/approaching your resource limit/)).toBeNull()
    })
  }
})
