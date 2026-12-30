/**
 * Multi-region PR-6b, the Billing usage block per locked board (pr6-mock-locked render.tsx Billing, round
 * 2.2): the default-VPC line (MK-1, MK-2), the not-on-plan line and its link (MK-3), the hold line and
 * "Update billing" (MK-4), the over-limit lines (MK-4b held, MK-5 not held), the approaching line only up
 * to 100 %. Held is the server's plan.entitlementHold (founder Q1), never inferred from the counts.
 * Line order and strings exact; owner/admin and member.
 * L7 (founder rulings F1, F2, 2026-12-27): the Region sentence, first under the bar, on plans with a limit only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { Subscription } from '@/types/billing'
import { PLAN_COUNT_COPY as P } from '@/lib/plan/plan-count-copy'
import { EARLIER_SCAN_COPY } from '@/lib/multi-region/earlier-scan-copy'
import { billing } from '../../../services/__tests__/__fixtures__/pr6b-fixtures'

const h = vi.hoisted(() => ({ subscription: null as unknown, apiGet: vi.fn(), isAdmin: true, portal: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/settings/billing' }))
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

type Aws = NonNullable<Subscription['usage']>['awsResources']
type Hold = 'payment' | 'subscription_inactive' | null
function summary(aws: Aws, o: { hold?: Hold; showUpgrade?: boolean; manage?: boolean } = {}): Subscription {
  const manage = o.manage ?? true
  return {
    tier: 'starter', status: manage ? 'active' : null, currentPeriodEnd: null, cancelAtPeriodEnd: false, cancelAt: null,
    billingLifecycleState: 'healthy', isRestricted: false,
    plan: { storedTier: 'starter', effectiveTier: o.hold ? 'free' : 'starter', entitlementHold: o.hold ?? null, source: manage ? 'subscription' : 'none', isTopPlan: false },
    subscription: null,
    trial: { used: false, active: false, endsAt: null, eligible: false },
    usage: { awsResources: aws },
    actions: { selfServe: (o.showUpgrade ?? true) ? 'change_plan' : 'none', showUpgrade: o.showUpgrade ?? true, manageSubscription: manage },
  }
}

async function renderPage(data: Subscription) {
  h.subscription = data
  render(<BillingPage />)
  await waitFor(() => expect(screen.queryByText('Loading billing information...')).not.toBeInTheDocument())
  await waitFor(() => expect(screen.getByText('API Requests This Hour')).toBeInTheDocument())
}
const block = () => screen.getByText('AWS Resources Discovered').closest('.space-y-2') as HTMLElement
/** The usage block's lines, in order: [testid or 'approaching', text]. */
const lines = () => [...block().querySelectorAll(':scope > p')].map((p) => [p.getAttribute('data-testid') ?? (p.textContent?.startsWith("You're approaching") ? 'approaching' : '?'), p.textContent])
const updateButtons = () => screen.queryAllByRole('button', { name: P.updateBilling })
/** L7: the first line under the bar on every plan with a limit. */
const REGIONS = ['billing-regions-line', P.regionsCounted]
const APPROACHING = "You're approaching your resource limit. Consider upgrading your plan."

beforeEach(() => {
  vi.clearAllMocks()
  h.isAdmin = true
  h.apiGet.mockResolvedValue({ data: { data: { requestsThisHour: 12, limit: 500 } } })
})

describe('L7: the limit counts every scanned Region', () => {
  it.each([['free', 3, 20], ['starter', 7, 60], ['pro', 120, 500]])('%s (limit): shown directly under the usage bar', async (_tier, used, limit) => {
    await renderPage(summary({ used, limit }))
    expect(lines()).toEqual([REGIONS])
    expect(within(block()).getByRole('progressbar').nextElementSibling).toBe(screen.getByTestId('billing-regions-line'))
  })
  it('member: shown too', async () => {
    h.isAdmin = false
    await renderPage(summary({ used: 7, limit: 60 }))
    expect(lines()).toEqual([REGIONS])
  })
  it('unlimited plan: absent', async () => {
    await renderPage(summary({ used: 12, limit: null }))
    expect(screen.queryByText(P.regionsCounted)).toBeNull()
  })
})

describe('MK-1 / MK-2: default VPCs', () => {
  it('MK-1: the counted number and the default-VPC line', async () => {
    await renderPage(summary(billing.mk1.proposed))
    expect(within(block()).getByText('7 / 60')).toBeInTheDocument()
    expect(lines()).toEqual([REGIONS, ['billing-default-vpc-line', P.billingDefaultVpc]])
  })
  it('MK-1b-with-field: never on an unlimited plan (B10)', async () => {
    await renderPage(summary({ used: 12, limit: null, notCountedDefaultVpcs: 5 }))
    expect(lines()).toEqual([])
  })
  it('MK-2: the earlier-scan line (C-9) then the default-VPC line', async () => {
    await renderPage(summary(billing.mk2.proposed))
    expect(lines()).toEqual([REGIONS, ['billing-earlier-scan-line', EARLIER_SCAN_COPY.billingLine], ['billing-default-vpc-line', P.billingDefaultVpc]])
  })
})

describe('MK-3: rows kept from an earlier plan', () => {
  it('Billing offers an upgrade, not held: the line and "Upgrade to keep them current"', async () => {
    await renderPage(summary(billing.mk3.proposed))
    expect(lines()).toEqual([REGIONS, ['billing-not-on-plan-line', `${P.billingNotOnPlan} ${P.upgradeKeepCurrent}`]])
    expect(within(screen.getByTestId('billing-not-on-plan-line')).getByRole('link', { name: P.upgradeKeepCurrent })).toHaveAttribute('href', '/settings/billing/upgrade')
  })
  it('no upgrade offered: the sentence only', async () => {
    await renderPage(summary(billing.mk3.proposed, { showUpgrade: false }))
    expect(lines()).toEqual([REGIONS, ['billing-not-on-plan-line', P.billingNotOnPlan]])
  })
  it('held (entitlementHold), Billing offering an upgrade: still no link (FD-R2)', async () => {
    await renderPage(summary(billing.mk3.proposed, { hold: 'payment' }))
    expect(lines()).toEqual([REGIONS, ['billing-not-on-plan-line', P.billingNotOnPlan]])
  })
})

describe('MK-4 / MK-4b: billing hold', () => {
  it('MK-4, owner or admin with Manage Billing: the hold line and "Update billing", the Manage Billing action', async () => {
    h.portal.mockResolvedValue({ success: false, error: 'placeholder' })
    await renderPage(summary(billing.mk4.proposed, { hold: 'payment' }))
    expect(lines()).toEqual([REGIONS, ['billing-hold-line', `${P.holdLine(4)} ${P.updateBilling}`]])
    const button = within(screen.getByTestId('billing-hold-line')).getByRole('button', { name: P.updateBilling })
    expect(button).toHaveAttribute('data-action', 'open-customer-portal')
    fireEvent.click(button)
    await waitFor(() => expect(h.portal).toHaveBeenCalledTimes(1))
  })
  it('MK-4, member: the sentence without the action', async () => {
    h.isAdmin = false
    await renderPage(summary(billing.mk4.proposed, { hold: 'subscription_inactive' }))
    expect(lines()).toEqual([REGIONS, ['billing-hold-line', P.holdLine(4)]])
    expect(updateButtons()).toHaveLength(0)
  })
  it('MK-4, owner without Manage Billing (not billable): no action', async () => {
    await renderPage(summary(billing.mk4.proposed, { hold: 'payment', manage: false }))
    expect(lines()).toEqual([REGIONS, ['billing-hold-line', P.holdLine(4)]])
  })
  it('notCountedBillingHold without entitlementHold: no hold line (never inferred, R22-N2)', async () => {
    await renderPage(summary(billing.mk4.proposed))
    expect(lines()).toEqual([REGIONS])
  })
  it('one held row: singular', async () => {
    await renderPage(summary({ used: 3, limit: 20, notCountedBillingHold: 1 }, { hold: 'payment' }))
    expect(lines()[1][1]).toBe("1 resource isn't updated or counted while your payment needs attention. Update billing")
  })
  it('MK-4b, held and over: hold line without the action, the held over-limit line with it; exactly one "Update billing" (B19), no G-3 (B8), no approaching', async () => {
    await renderPage(summary(billing.mk4b.proposed, { hold: 'payment' }))
    expect(lines()).toEqual([
      REGIONS,
      ['billing-hold-line', P.holdLine(4)],
      ['billing-over-limit-hold', `${P.billingOverLimitHold} ${P.updateBilling}`],
    ])
    expect(updateButtons()).toHaveLength(1)
    expect(within(block()).getByText('25 / 20')).toBeInTheDocument()
  })
  it('held, over, no held rows (undrawn, Q1): the held over-limit line, never the upgrade one', async () => {
    await renderPage(summary({ used: 25, limit: 20 }, { hold: 'subscription_inactive' }))
    expect(lines()).toEqual([REGIONS, ['billing-over-limit-hold', `${P.billingOverLimitHold} ${P.updateBilling}`]])
  })
  it('MK-4b, member: both sentences, no action', async () => {
    h.isAdmin = false
    await renderPage(summary(billing.mk4b.proposed, { hold: 'payment' }))
    expect(lines()).toEqual([REGIONS, ['billing-hold-line', P.holdLine(4)], ['billing-over-limit-hold', P.billingOverLimitHold]])
  })
})

describe('MK-5 and the approaching line', () => {
  it('MK-5, over and not held, upgrade offered: G-3 line, no approaching line', async () => {
    await renderPage(summary(billing.mk5.proposed))
    expect(lines()).toEqual([REGIONS, ['billing-over-limit', P.billingOverLimit]])
  })
  it('MK-5, no upgrade offered: no over-limit line', async () => {
    await renderPage(summary(billing.mk5.proposed, { showUpgrade: false }))
    expect(lines()).toEqual([REGIONS])
  })
  it('85 %: approaching line as today; exactly 100 %: approaching line; 101 %: not', async () => {
    for (const [used, expected] of [[51, [['approaching', APPROACHING]]], [60, [['approaching', APPROACHING]]], [61, [['billing-over-limit', P.billingOverLimit]]]] as const) {
      cleanup()
      await renderPage(summary({ used, limit: 60 }))
      expect(lines()).toEqual([REGIONS, ...expected])
    }
  })
  it('every line at once, in the locked order (render.tsx:106-118)', async () => {
    await renderPage(summary({ used: 25, limit: 20, notCountedFromEarlierScans: 1, notCountedDefaultVpcs: 2, notCountedNotOnPlan: 3, notCountedBillingHold: 4 }, { hold: 'payment' }))
    expect(lines().map(([id]) => id)).toEqual(['billing-regions-line', 'billing-earlier-scan-line', 'billing-default-vpc-line', 'billing-not-on-plan-line', 'billing-hold-line', 'billing-over-limit-hold'])
  })
  it('usage unavailable: no PR-6 line', async () => {
    await renderPage(summary(null as unknown as Aws, { hold: 'payment' }))
    expect(lines()).toEqual([])
  })
})
