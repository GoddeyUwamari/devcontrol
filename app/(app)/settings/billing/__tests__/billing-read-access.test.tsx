/**
 * Founder ruling PR-P3 D7: only workspace owners and admins see invoices,
 * payments and refunds. Everyone else sees the server's text in the state each
 * page already had for "nothing to show" or "failed"; an owner's pages are
 * unchanged. Only the HTTP client is stubbed.
 */
import { Suspense } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ get: vi.fn(), toastError: vi.fn(), isAdmin: true }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn() }), usePathname: () => '/settings/billing', useParams: () => ({ id: 'in_1' }),
}))
vi.mock('@/lib/api', async (original) => {
  const api = { get: h.get, post: vi.fn() }
  return { ...(await original<typeof import('@/lib/api')>()), default: api, api }
})
vi.mock('@/lib/hooks/use-current-role', () => ({ useIsBillingAdmin: () => h.isAdmin }))
vi.mock('sonner', () => ({ toast: { error: h.toastError, success: vi.fn() } }))

import BillingPage from '../page'
import PaymentsPage from '../../../payments/page'
import PaymentPage from '../../../payments/[id]/page'
import RefundsPage from '../../../refunds/page'

const DENIED = 'Only workspace owners and admins can see invoices, payments and refunds. Ask a workspace owner or admin.'
const at = '2026-11-01T00:00:00.000Z'
const payment = {
  id: 'in_1', amount: 4900, currency: 'usd', status: 'succeeded', paymentMethod: 'card', paymentMethodType: 'card', invoiceId: 'in_1',
  customerId: 'cus_1', customerName: 'Acme', transactionId: 'INV-001', createdAt: at, updatedAt: at,
}
const subscription = (source: 'none' | 'managed') => ({
  tier: 'free', status: null, currentPeriodEnd: null, cancelAtPeriodEnd: false, cancelAt: null, billingLifecycleState: 'healthy', isRestricted: false,
  plan: { storedTier: 'free', effectiveTier: 'free', entitlementHold: null, source, isTopPlan: false }, subscription: null,
  trial: { used: false, active: false, endsAt: null, eligible: false }, usage: { awsResources: { used: 7, limit: 20 } },
  actions: { selfServe: 'checkout', showUpgrade: true, manageSubscription: false },
})
const BILLING: Record<string, unknown> = {
  '/api/stripe/invoices': [{ id: 'in_1', number: 'INV-001', status: 'paid', amount_paid: 4900, currency: 'usd', created: 1762000000, pdfUrl: null, hostedUrl: null, amount_refunded: 0, refund_status: null }],
  '/api/payments': [payment],
  '/api/payments/in_1': payment,
  '/api/payments/stats': { totalAmount: 4900, totalCount: 1, successfulCount: 1, failedCount: 0, refundedAmount: 1234 },
  '/api/refunds': [{ id: 're_1', paymentId: 'in_1', amount: 1234, currency: 'usd', status: 'succeeded', createdAt: at }],
  '/api/refunds/stats': { totalAmount: 1234, totalCount: 1 },
}

/** The server for this person: `failure` is how it answers every billing read, null when it allows them. */
function serve(failure: unknown, source: 'none' | 'managed' = 'none') {
  h.get.mockImplementation(async (url: string) => {
    const path = url.split('?')[0]
    if (path === '/api/stripe/subscription') return { data: { success: true, data: subscription(source) } }
    if (!(path in BILLING)) return { data: { data: { requestsThisHour: 12, limit: 500 } } }
    if (failure) throw failure
    return { data: { success: true, data: BILLING[path] } }
  })
}
const httpError = (status: number, error: string) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { success: false, error, code: 'x', reference: 'DC-BCDFGHJKLMNP' } } })
const refused = httpError(403, DENIED)

async function show(page: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let view!: ReturnType<typeof render>
  await act(async () => { view = render(<QueryClientProvider client={client}><Suspense fallback={null}>{page}</Suspense></QueryClientProvider>) })
  return view.container
}

const PAGES: [string, () => React.ReactElement, string][] = [
  ['Billing', () => <BillingPage />, 'INV-001'],
  ['Payments', () => <PaymentsPage />, 'INV-001'],
  ['Payment details', () => <PaymentPage {...({ params: Promise.resolve({ id: 'in_1' }) } as any)} />, 'INV-001'],
  ['Refunds', () => <RefundsPage />, '$12.34'],
]

beforeEach(() => { vi.clearAllMocks(); h.isAdmin = true })

describe.each(PAGES)('%s page', (name, page, shown) => {
  // $0/month is the plan's own price, which everyone still sees.
  it('a member sees the text once, and no amount, ID or made-up number', async () => {
    h.isAdmin = false
    serve(refused)
    const container = await show(page())
    expect(await screen.findAllByText(DENIED)).toHaveLength(1)
    expect(container.textContent).not.toMatch(/\$(?!0\/month)|INV-|in_1|cus_1|re_1|status code|No invoices|first billing cycle|DC-/)
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it('an owner sees the billing data as before', async () => {
    serve(null)
    const container = await show(page())
    await waitFor(() => expect(container.textContent).toContain(shown))
    expect(container.textContent).not.toContain(DENIED)
  })

  it('any other failure still reads as it did', async () => {
    serve(httpError(500, 'boom'))
    const container = await show(page())
    await waitFor(() => expect(container.textContent).toContain(name === 'Billing' ? 'No invoices yet' : 'Request failed with status code 500'))
    expect(container.textContent).not.toContain(DENIED)
  })
})

it('Billing page, member: the plan and usage stay; only the invoices are refused', async () => {
  h.isAdmin = false
  serve(refused)
  const container = await show(<BillingPage />)
  await screen.findByText(DENIED)
  expect(container.textContent).toContain('7 / 20')
})

it('Billing page, a member of a workspace our team bills: the same text, not where its invoices go', async () => {
  serve(refused, 'managed')
  const container = await show(<BillingPage />)
  await screen.findByText(DENIED)
  expect(container.textContent).not.toContain('invoices come by email')
})

it('Billing page, member of a paid plan whose payment failed: the plan and price, no status badge and no payment banner', async () => {
  h.isAdmin = false
  const { status: _status, billingLifecycleState: _state, isRestricted: _restricted, ...plan } = subscription('none')
  const dates = { currentPeriodEnd: 1798761600, cancelAtPeriodEnd: false, cancelAt: null }
  serve(refused)
  const answer = h.get.getMockImplementation()!
  h.get.mockImplementation(async (url: string) => (url !== '/api/stripe/subscription' ? answer(url) : { data: { success: true, data: {
    ...plan, ...dates, tier: 'pro', plan: { ...plan.plan, storedTier: 'pro', effectiveTier: 'pro', source: 'subscription' },
    subscription: { ...dates, price: { amount: 4900, currency: 'usd', interval: 'month' } },
  } } }))
  const container = await show(<BillingPage />)
  await screen.findByText(DENIED)
  expect(container.textContent).toContain('$49/month')
  expect(container.textContent).not.toMatch(/Past Due|process your last payment|Access restricted|undefined|Invalid Date/)
  expect(screen.getByText('Current Plan').parentElement!.children).toHaveLength(1)
})

describe.each([
  ['Payments', () => <PaymentsPage />, 'Failed to load payments', true],
  ['Payment details', PAGES[2][1], 'Failed to load payment', false],
  ['Refunds', () => <RefundsPage />, 'Failed to load refunds', true],
] as [string, () => React.ReactElement, string, boolean][])('%s page: refused is not failed', (_name, page, heading, retries) => {
  /** Everything the state's own box says. */
  const boxOf = (text: string) => screen.getByText(text).closest('.p-12')!

  it('refused: the approved text and nothing else, no heading and no Try Again', async () => {
    serve(refused)
    await show(page())
    await screen.findByText(DENIED)
    expect(boxOf(DENIED).textContent).toBe(DENIED)
    expect(screen.queryByText(/Failed to load/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try Again' })).toBeNull()
  })

  it.each([
    ['a server error', httpError(500, 'boom'), 'Request failed with status code 500'],
    ['no network', new Error('Network Error'), 'Network Error'],
  ])('%s: the heading, the message and Try Again as before', async (_failure, failure, message) => {
    serve(failure)
    await show(page())
    await screen.findByText(heading)
    expect(boxOf(heading).textContent).toBe(`${heading}${message}${retries ? 'Try Again' : ''}`)
    if (!retries) return
    const before = h.get.mock.calls.length
    await act(async () => { screen.getByRole('button', { name: 'Try Again' }).click() })
    expect(h.get.mock.calls.length).toBeGreaterThan(before)
  })
})
