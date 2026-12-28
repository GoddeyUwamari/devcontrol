/**
 * Multi-region PR-6b, byte identity of the Billing page for summaries with nothing PR-6 adds (no
 * notCounted* field, not over 100 %): written at the PR-6b base (df2bf484) BEFORE any PR-6b change and
 * never regenerated. Covers the locked boards MK-1b, MK-6, MK-7, MK-8, today's earlier-scan line (C-9),
 * the 80–100 % "approaching" line (kept: D11), a hold with nothing held under the limit, and an
 * unreadable usage. Owner/admin and member.
 *
 * D11 (Stage A §10 "will change"; locked mock r2.1 ActionsCard, Usage): the four held snapshots
 * (held-under-limit-nothing-held, held-approaching-nothing-held × owner/admin, member) were regenerated
 * once in the D11 Billing commit. Their only differences: no "Upgrade Plan" button while held (Q2), and
 * the 80–100 % line reads "You're approaching your resource limit." with no upgrade instruction (Q6).
 * Every non-held snapshot is unchanged.
 *
 * L7 (founder rulings F1, F2, 2026-12-27): the snapshots of plans with a limit were regenerated once. Their only
 * difference is the added Region line (billing-regions-line) under the usage bar; mk1b-enterprise (unlimited) and
 * usage-unavailable are unchanged.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import type { Subscription } from '@/types/billing'

const h = vi.hoisted(() => ({ subscription: null as unknown, apiGet: vi.fn(), isAdmin: true }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/settings/billing' }))
vi.mock('@/lib/services/stripe.service', () => ({
  getSubscription: vi.fn(async () => ({ success: true, data: h.subscription })),
  getInvoices: vi.fn(async () => ({ success: true, data: [] })),
  openCustomerPortal: vi.fn(),
  resumeSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
}))
vi.mock('@/lib/api', () => ({ api: { get: (...args: unknown[]) => h.apiGet(...args) } }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useIsBillingAdmin: () => h.isAdmin }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import BillingPage from '../page'

type Tier = 'free' | 'starter' | 'pro' | 'enterprise'
function summary(o: { stored: Tier; effective?: Tier; hold?: 'payment' | 'subscription_inactive' | null; aws: Subscription['usage'] extends infer U ? U extends { awsResources: infer A } ? A : never : never; showUpgrade: boolean; manage: boolean; source?: 'subscription' | 'managed' | 'none' }): Subscription {
  return {
    tier: o.stored,
    status: o.manage ? 'active' : null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    cancelAt: null,
    billingLifecycleState: 'healthy',
    isRestricted: false,
    plan: { storedTier: o.stored, effectiveTier: o.effective ?? o.stored, entitlementHold: o.hold ?? null, source: o.source ?? (o.manage ? 'subscription' : 'none'), isTopPlan: o.stored === 'enterprise' },
    subscription: null,
    trial: { used: false, active: false, endsAt: null, eligible: false },
    usage: { awsResources: o.aws },
    actions: { selfServe: o.showUpgrade ? 'change_plan' : 'none', showUpgrade: o.showUpgrade, manageSubscription: o.manage },
  }
}

const STATES: Record<string, Subscription> = {
  'mk1b-enterprise': summary({ stored: 'enterprise', aws: { used: 12, limit: null }, showUpgrade: false, manage: false, source: 'managed' }),
  'mk6-starter-restored': summary({ stored: 'starter', aws: { used: 7, limit: 60 }, showUpgrade: true, manage: true }),
  'mk7-free': summary({ stored: 'free', aws: { used: 3, limit: 20 }, showUpgrade: true, manage: false }),
  'mk8-starter-no-proof': summary({ stored: 'starter', aws: { used: 9, limit: 60 }, showUpgrade: true, manage: true }),
  'earlier-scan-c9': summary({ stored: 'starter', aws: { used: 2, limit: 60, notCountedFromEarlierScans: 2 }, showUpgrade: true, manage: true }),
  'approaching-85': summary({ stored: 'starter', aws: { used: 51, limit: 60 }, showUpgrade: true, manage: true }),
  'approaching-85-no-upgrade': summary({ stored: 'pro', aws: { used: 51, limit: 60 }, showUpgrade: false, manage: true }),
  'exactly-100': summary({ stored: 'free', aws: { used: 20, limit: 20 }, showUpgrade: true, manage: false }),
  'held-under-limit-nothing-held': summary({ stored: 'starter', effective: 'free', hold: 'payment', aws: { used: 3, limit: 20 }, showUpgrade: true, manage: true }),
  'held-approaching-nothing-held': summary({ stored: 'starter', effective: 'free', hold: 'subscription_inactive', aws: { used: 18, limit: 20 }, showUpgrade: true, manage: true }),
  'usage-unavailable': summary({ stored: 'starter', aws: null, showUpgrade: true, manage: true }),
}

async function renderPage(data: Subscription) {
  h.subscription = data
  const view = render(<BillingPage />)
  await waitFor(() => expect(screen.queryByText('Loading billing information...')).not.toBeInTheDocument())
  await waitFor(() => expect(h.apiGet).toHaveBeenCalled())
  await waitFor(() => expect(screen.getByText('API Requests This Hour')).toBeInTheDocument())
  return view
}

beforeEach(() => {
  vi.clearAllMocks()
  h.apiGet.mockResolvedValue({ data: { data: { requestsThisHour: 12, limit: 500 } } })
})

describe('PR-6b identity: Billing, nothing PR-6 adds', () => {
  for (const [name, data] of Object.entries(STATES)) {
    for (const admin of [true, false]) {
      it(`${name} (${admin ? 'owner or admin' : 'member'})`, async () => {
        h.isAdmin = admin
        const { container } = await renderPage(data)
        await expect(container.innerHTML).toMatchFileSnapshot(`./__snapshots__/pr6b-identity/billing.${name}.${admin ? 'admin' : 'member'}.html`)
      })
    }
  }
})
