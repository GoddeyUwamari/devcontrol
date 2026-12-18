/**
 * D11 billing-hold truth, upgrade page while held (locked mock r2.1 UpgradePage; FD-3, FD-4 amended,
 * FD-5; Q10/FD-6 banners), by viewer, on the rendered page:
 *  - heading "Change Your Plan" (FD-5), also from Cost Control;
 *  - the hold banner right after the header (the same one as on Billing: owner → Manage Billing;
 *    managed owner/admin → the sentence alone; member → the sentence and "Ask…");
 *  - every higher plan and "Switch to …" button disabled, labelled "Unavailable while billing needs
 *    attention", with no click handler (React's onClick prop is absent, and a click starts nothing);
 *  - the current plan stays "Current Plan"; Contact Sales stays active and goes to /contact (approved
 *    exception).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'

const h = vi.hoisted(() => ({ data: null as unknown, checkout: vi.fn(), change: vi.fn(), admin: true, track: vi.fn(), portal: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/services/stripe.service', () => ({
  getSubscription: vi.fn(async () => ({ success: true, data: h.data })),
  createCheckoutSession: (...args: unknown[]) => h.checkout(...args),
  changePlan: (...args: unknown[]) => h.change(...args),
  openCustomerPortal: (...args: unknown[]) => h.portal(...args),
}))
vi.mock('@/lib/hooks/use-current-role', () => ({ useIsBillingAdmin: () => h.admin }))
vi.mock('@/lib/gtag', () => ({ trackLeadQualified: (...a: unknown[]) => h.track(...a) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import UpgradePage from '../upgrade/page'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

type Hold = 'payment' | 'subscription_inactive'
type Viewer = 'owner' | 'managed' | 'member'
type Paid = 'starter' | 'pro'

/** A held summary as billingSummaryOf sends it (showUpgrade false; selfServe change_plan with a Stripe subscription, none when managed). */
const held = (tier: Paid, hold: Hold, viewer: Viewer) => {
  const stripe = viewer !== 'managed'
  return {
    tier, status: stripe ? (hold === 'payment' ? 'past_due' : 'incomplete') : null, cancelAtPeriodEnd: false, currentPeriodEnd: null, cancelAt: null,
    billingLifecycleState: hold === 'payment' ? 'restricted' : 'healthy', isRestricted: hold === 'payment',
    plan: { storedTier: tier, effectiveTier: 'free', entitlementHold: hold, source: stripe ? 'subscription' : 'managed', isTopPlan: false },
    subscription: null,
    trial: { used: false, active: false, endsAt: null, eligible: false },
    usage: { awsResources: { used: 3, limit: 20 } },
    actions: { selfServe: stripe ? 'change_plan' : 'none', showUpgrade: false, manageSubscription: stripe },
  }
}

const CARD_NAMES = ['Cost Control', 'Optimization Engine', 'Revenue Protection'] as const
const UNAVAILABLE = 'Unavailable while billing needs attention'

function cta(name: string) {
  const card = screen.getByRole('heading', { level: 3, name }).closest('div.rounded-2xl') as HTMLElement
  return within(card).getAllByRole('button').at(-1)! as HTMLButtonElement
}
/** React's props on the rendered element: the handler that would run, if any. */
function reactOnClick(el: Element): unknown {
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps'))!
  return (el as unknown as Record<string, { onClick?: unknown }>)[key].onClick
}

async function show(tier: Paid, hold: Hold, viewer: Viewer) {
  h.data = held(tier, hold, viewer)
  h.admin = viewer !== 'member'
  render(<UpgradePage />)
  await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'Cost Control' })).toBeInTheDocument())
}

const BANNER: Record<Hold, (plan: string) => string> = {
  payment: (plan) => `Access restricted due to a payment issue. Your ${plan} plan and billing history are preserved -- resolve payment to restore full access.`,
  subscription_inactive: (plan) => `Your ${plan} subscription isn't active, so paid features are paused. Complete or resume it in Manage Billing.`,
}
const PLAN_NAME: Record<Paid, string> = { starter: 'Cost Control', pro: 'Optimization Engine' }

beforeEach(() => {
  vi.clearAllMocks()
  h.portal.mockResolvedValue({ success: true, data: { url: null } })
})

describe('D11 upgrade page while held', () => {
  for (const hold of ['payment', 'subscription_inactive'] as const) {
    for (const viewer of ['owner', 'managed', 'member'] as const) {
      heldIt(`${hold}, Cost Control, ${viewer}: "Change Your Plan"; higher plans disabled "Unavailable…" with no handler; Contact Sales active`, async () => {
        await show('starter', hold, viewer)
        expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Change Your Plan')
        expect(cta('Cost Control').textContent).toBe('Current Plan')
        expect(cta('Cost Control')).toBeDisabled()
        const pro = cta('Optimization Engine')
        expect(pro.textContent).toBe(UNAVAILABLE)
        expect(pro).toBeDisabled()
        expect(reactOnClick(pro)).toBeUndefined()
        expect(pro).not.toHaveAttribute('title')
        fireEvent.click(pro)
        expect(h.track).not.toHaveBeenCalled()
        expect(h.change).not.toHaveBeenCalled()
        expect(h.checkout).not.toHaveBeenCalled()
        // Contact Sales: active, working, unchanged.
        const sales = cta('Revenue Protection')
        expect(sales.textContent).toBe('Contact Sales')
        expect(sales).toBeEnabled()
        expect(sales.closest('a')).toHaveAttribute('href', '/contact')
        expect(screen.queryByText('Upgrade Now')).toBeNull()
        expect(screen.queryByText('Owner/admin required')).toBeNull()
      })
    }

    heldIt(`${hold}, Optimization Engine, owner: "Switch to Cost Control" is "Unavailable…", disabled, no handler; the proration line stays`, async () => {
      await show('pro', hold, 'owner')
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Change Your Plan')
      const down = cta('Cost Control')
      expect(down.textContent).toBe(UNAVAILABLE)
      expect(down).toBeDisabled()
      expect(reactOnClick(down)).toBeUndefined()
      fireEvent.click(down)
      expect(h.change).not.toHaveBeenCalled()
      expect(screen.queryByText(/^Switch to /)).toBeNull()
      expect(cta('Optimization Engine').textContent).toBe('Current Plan')
      expect(cta('Revenue Protection').textContent).toBe('Contact Sales')
      expect(cta('Revenue Protection')).toBeEnabled()
      expect(screen.getByText('Plan changes take effect immediately, with a prorated charge or credit applied to your next invoice.')).toBeInTheDocument()
    })

    for (const tier of ['starter', 'pro'] as const) {
      heldIt(`${hold}, ${PLAN_NAME[tier]}, owner: the hold banner after the header with Manage Billing that opens the portal`, async () => {
        await show(tier, hold, 'owner')
        const p = screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === BANNER[hold](PLAN_NAME[tier]))
        const box = p.parentElement!
        expect(box.previousElementSibling?.querySelector('h1')).not.toBeNull()
        fireEvent.click(within(box).getByRole('button', { name: 'Manage Billing' }))
        await waitFor(() => expect(h.portal).toHaveBeenCalledTimes(1))
      })
    }

    heldIt(`${hold}, managed owner/admin: the banner sentence alone, no button`, async () => {
      await show('starter', hold, 'managed')
      const p = screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === BANNER[hold]('Cost Control'))
      expect(within(p.parentElement!).queryByRole('button')).toBeNull()
    })

    heldIt(`${hold}, member: the banner sentence and "Ask an organization owner or admin to update billing.", no button`, async () => {
      await show('starter', hold, 'member')
      const p = screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === `${BANNER[hold]('Cost Control')} Ask an organization owner or admin to update billing.`)
      expect(within(p.parentElement!).queryByRole('button')).toBeNull()
    })
  }

  it('the hold comes from the summary\'s entitlementHold only: a restricted-looking summary without it is not held', async () => {
    h.data = { ...held('starter', 'payment', 'owner'), plan: { storedTier: 'starter', effectiveTier: 'starter', entitlementHold: null, source: 'subscription', isTopPlan: false }, actions: { selfServe: 'change_plan', showUpgrade: true, manageSubscription: true } }
    h.admin = true
    render(<UpgradePage />)
    await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'Cost Control' })).toBeInTheDocument())
    expect(cta('Optimization Engine').textContent).toBe('Upgrade Now')
    expect(screen.queryByText(UNAVAILABLE)).toBeNull()
    for (const name of CARD_NAMES) expect(cta(name)).toBeDefined()
  })
})
