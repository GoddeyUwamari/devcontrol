/**
 * D11 billing-hold truth, commit 1: the upgrade page (/settings/billing/upgrade) for a workspace that is
 * NOT held, pinned at the base commit (4799ac68) before any D11 change (Stage A §11.1, §12.1; inventory
 * keep-nonheld). Owner/admin and member, Visibility, Cost Control, Optimization Engine and Revenue
 * Protection. Nothing here may change while D11 is built. upgrade-trial.test.tsx pins the trial line and
 * Checkout vs change-plan; this file pins the heading, every plan button's label and state, the live
 * handlers and Contact Sales.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'

const h = vi.hoisted(() => ({ data: null as unknown, checkout: vi.fn(), change: vi.fn(), admin: true, track: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/services/stripe.service', () => ({
  getSubscription: vi.fn(async () => ({ success: true, data: h.data })),
  createCheckoutSession: (...args: unknown[]) => h.checkout(...args),
  changePlan: (...args: unknown[]) => h.change(...args),
  openCustomerPortal: vi.fn(),
}))
vi.mock('@/lib/hooks/use-current-role', () => ({ useIsBillingAdmin: () => h.admin }))
vi.mock('@/lib/gtag', () => ({ trackLeadQualified: (...a: unknown[]) => h.track(...a) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import UpgradePage from '../upgrade/page'

type Tier = 'free' | 'starter' | 'pro' | 'enterprise'
const summary = (tier: Tier, selfServe: 'checkout' | 'change_plan' | 'none') => ({
  tier, status: tier === 'free' ? null : 'active', cancelAtPeriodEnd: false, currentPeriodEnd: null, cancelAt: null,
  billingLifecycleState: 'healthy', isRestricted: false,
  plan: { storedTier: tier, effectiveTier: tier, entitlementHold: null, source: tier === 'free' ? 'none' : 'subscription', isTopPlan: tier === 'enterprise' },
  subscription: null,
  trial: { used: false, active: false, endsAt: null, eligible: false },
  usage: { awsResources: { used: 3, limit: 20 } },
  actions: { selfServe, showUpgrade: tier !== 'enterprise', manageSubscription: selfServe === 'change_plan' },
})

const CARD_NAMES = ['Cost Control', 'Optimization Engine', 'Revenue Protection'] as const

/** Each paid plan card: its CTA's text, whether it is disabled, and whether it is the Contact Sales link. */
function cards() {
  return CARD_NAMES.map((name) => {
    const card = screen.getByRole('heading', { level: 3, name }).closest('div.rounded-2xl') as HTMLElement
    const button = within(card).getAllByRole('button').at(-1)!
    const link = button.closest('a')
    return { name, label: button.textContent, disabled: (button as HTMLButtonElement).disabled, href: link?.getAttribute('href') ?? null }
  })
}

async function show(tier: Tier, selfServe: 'checkout' | 'change_plan' | 'none', admin: boolean) {
  h.data = summary(tier, selfServe)
  h.admin = admin
  render(<UpgradePage />)
  await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'Cost Control' })).toBeInTheDocument())
}

const NO_HOLD_TEXT = /payment issue|isn't active|billing needs attention|Unavailable while/i

beforeEach(() => {
  vi.clearAllMocks()
  h.checkout.mockResolvedValue({ success: false, error: 'x' })
  h.change.mockResolvedValue({ success: false, error: 'x' })
})

describe('D11 baseline: upgrade page, not held', () => {
  for (const admin of [true, false]) {
    const who = admin ? 'owner/admin' : 'member'

    it(`Visibility (Checkout), ${who}: "Upgrade Your Plan"; Upgrade Now ×2 live; Contact Sales to /contact`, async () => {
      await show('free', 'checkout', admin)
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Upgrade Your Plan')
      expect(cards()).toEqual([
        { name: 'Cost Control', label: 'Upgrade Now', disabled: false, href: null },
        { name: 'Optimization Engine', label: 'Upgrade Now', disabled: false, href: null },
        { name: 'Revenue Protection', label: 'Contact Sales', disabled: false, href: '/contact' },
      ])
      expect(document.body.textContent).not.toMatch(NO_HOLD_TEXT)
      fireEvent.click(screen.getAllByRole('button', { name: 'Upgrade Now' })[0])
      await waitFor(() => expect(h.checkout).toHaveBeenCalledWith('starter', 'monthly'))
      expect(h.track).toHaveBeenCalledWith('Cost Control')
    })

    it(`Cost Control (change plan), ${who}: "Upgrade Your Plan"; Current Plan; ${admin ? 'Upgrade Now live' : '"Owner/admin required" disabled'}; Contact Sales`, async () => {
      await show('starter', 'change_plan', admin)
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Upgrade Your Plan')
      expect(cards()).toEqual([
        { name: 'Cost Control', label: 'Current Plan', disabled: true, href: null },
        { name: 'Optimization Engine', label: admin ? 'Upgrade Now' : 'Owner/admin required', disabled: !admin, href: null },
        { name: 'Revenue Protection', label: 'Contact Sales', disabled: false, href: '/contact' },
      ])
      expect(document.body.textContent).not.toMatch(NO_HOLD_TEXT)
      expect(screen.queryByText('Plan changes take effect immediately, with a prorated charge or credit applied to your next invoice.')).toBeNull()
      if (admin) {
        fireEvent.click(screen.getByRole('button', { name: 'Upgrade Now' }))
        await waitFor(() => expect(h.change).toHaveBeenCalledWith('pro', 'monthly'))
      } else {
        expect(screen.getByRole('button', { name: 'Owner/admin required' })).toHaveAttribute('title', 'Only organization owners and admins can change the plan')
      }
    })

    it(`Optimization Engine (change plan), ${who}: "Change Your Plan"; ${admin ? '"Switch to Cost Control" live' : '"Owner/admin required"'}; the proration line`, async () => {
      await show('pro', 'change_plan', admin)
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Change Your Plan')
      expect(cards()).toEqual([
        { name: 'Cost Control', label: admin ? 'Switch to Cost Control' : 'Owner/admin required', disabled: !admin, href: null },
        { name: 'Optimization Engine', label: 'Current Plan', disabled: true, href: null },
        { name: 'Revenue Protection', label: 'Contact Sales', disabled: false, href: '/contact' },
      ])
      expect(screen.getByText('Plan changes take effect immediately, with a prorated charge or credit applied to your next invoice.')).toBeInTheDocument()
      expect(document.body.textContent).not.toMatch(NO_HOLD_TEXT)
      if (admin) {
        fireEvent.click(screen.getByRole('button', { name: 'Switch to Cost Control' }))
        await waitFor(() => expect(h.change).toHaveBeenCalledWith('starter', 'monthly'))
      }
    })

    it(`Revenue Protection (change plan), ${who}: its card is Current Plan; no Contact Sales`, async () => {
      await show('enterprise', 'change_plan', admin)
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Change Your Plan')
      expect(cards()).toEqual([
        { name: 'Cost Control', label: admin ? 'Switch to Cost Control' : 'Owner/admin required', disabled: !admin, href: null },
        { name: 'Optimization Engine', label: admin ? 'Switch to Optimization Engine' : 'Owner/admin required', disabled: !admin, href: null },
        { name: 'Revenue Protection', label: 'Current Plan', disabled: true, href: null },
      ])
      expect(screen.queryByText('Contact Sales')).toBeNull()
    })
  }
})
