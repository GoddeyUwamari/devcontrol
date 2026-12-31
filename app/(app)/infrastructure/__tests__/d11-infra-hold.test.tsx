/**
 * D11 billing-hold truth, Infrastructure V2 and legacy while held (locked mock r2.1 InfraHeld and the
 * scan toast; inventory r21m1, holdline, upd-billing, rm-infra-upgrade, rm-starter, scan-toast-held,
 * rm-scan-toast), by viewer, on the rendered page:
 *  - the limit prompt: r21m1; "Update billing" (Customer Portal) only for an owner/admin with a Stripe
 *    subscription; nothing for anyone else; never "Upgrade plan";
 *  - the Starter banner: the locked hold line when rows are held (k > 0), its Update billing only when
 *    the amber prompt isn't shown; hidden at k = 0 or when the count can't be read; never "See plans";
 *  - "Update billing" at most once per view;
 *  - FD-8: a Scan now / Sync AWS 402 carrying details.reason gets the server's details.message as the
 *    toast; every other failure keeps today's toast (d11-baseline-infra.test.tsx).
 * Held = the server's entitlementHold (usePlan().billingHold) or a 402's own details.reason.
 */
const m = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-23T15:00:00Z') })
  return { log: [] as string[], plan: {} as Record<string, unknown>, responses: {} as Record<string, () => Promise<unknown>>, role: 'owner' as string | null }
})

const call = vi.hoisted(() => (endpoint: string) => () => {
  m.log.push(endpoint)
  const respond = m.responses[endpoint]
  if (!respond) return Promise.reject(new Error(`unexpected request: ${endpoint}`))
  return respond()
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, fireEvent, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { PLAN_COUNT_COPY as P } from '@/lib/plan/plan-count-copy'
import { renderInfrastructure, settled } from './overview-harness'
import { NOW, coverage, STATS, attentionPage, ACCOUNT_FINDINGS, billedSummary, SAVINGS } from './overview-fixtures'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/infrastructure',
}))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' } }) }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => m.plan }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => m.role, useIsBillingAdmin: () => m.role === 'owner' || m.role === 'admin' }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: (s: { enabled: boolean }) => unknown) => selector({ enabled: false }) }))
vi.mock('@/lib/services/aws-services.service', () => ({
  default: {
    getCoverage: call('GET /api/services/coverage'),
    getStats: call('GET /api/services/stats'),
    getServices: call('GET /api/services'),
    discoverServices: call('POST /api/services/discover'),
    getResource: call('GET /api/services/:id'),
  },
}))
vi.mock('@/lib/services/account-security-findings.service', () => ({
  accountSecurityFindingsService: { getActive: call('GET /api/security/account-findings'), getStats: call('GET /api/security/account-findings/stats') },
}))
vi.mock('@/lib/services/platform-stats.service', () => ({
  platformStatsService: { getCostSummary: call('GET /api/platform/costs/summary'), getDashboardStats: call('GET /api/platform/stats/dashboard') },
}))
vi.mock('@/lib/services/cost-recommendations.service', () => ({
  costRecommendationsService: { getStats: call('GET /api/cost-recommendations/stats'), getAll: call('GET /api/cost-recommendations'), getActiveCount: call('GET /api/cost-recommendations/stats (count)') },
}))
vi.mock('@/lib/services/infrastructure.service', () => ({ infrastructureService: { getAll: call('GET /api/infrastructure') } }))
vi.mock('@/lib/services/stripe.service', () => ({ getSubscription: call('GET /api/stripe/subscription'), openCustomerPortal: call('POST /api/stripe/customer-portal') }))
vi.mock('@/lib/api', () => {
  const via = (method: string) => (url: string) => call(`${method} ${url}`)()
  const client = { get: via('GET'), post: via('POST'), put: via('PUT'), patch: via('PATCH'), delete: via('DELETE') }
  return { default: client, api: client, handleApiResponse: (r: unknown) => r }
})
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

const ok = (data: unknown) => () => Promise.resolve(data)
const reject = (status: number, data?: unknown) => () => Promise.reject(Object.assign(new Error(`status ${status}`), { response: { status, data } }))
const STARTER = { isFree: false, isStarter: true, isPro: false, isEnterprise: false, tier: 'starter', isKnown: true, billingHold: false, lacksEntitlement: () => false, hasEntitlement: () => true }

function connected() {
  m.responses = {
    'GET /api/services/coverage': ok(coverage()),
    'GET /api/services/stats': ok(STATS),
    'GET /api/services': ok(attentionPage()),
    'GET /api/security/account-findings': ok(ACCOUNT_FINDINGS),
    'GET /api/platform/costs/summary': ok(billedSummary()),
    'GET /api/cost-recommendations/stats': ok(SAVINGS),
    'GET /api/infrastructure': ok([{ id: 'SENTINEL-ROW', serviceName: 'SENTINEL-NAME', costPerMonth: 9876.54, resourceType: 'ec2' }]),
    'POST /api/services/discover': ok({ discovered: 9, updated: 0, errors: [], warnings: [], message: 'ok' }),
  }
}

beforeEach(() => {
  vi.setSystemTime(NOW)
  m.log.length = 0
  m.plan = STARTER
  connected()
  vi.mocked(toast.error).mockReset()
  localStorage.clear()
  localStorage.setItem('accessToken', 'fake-token')
  global.fetch = vi.fn((url: string) => { m.log.push(`fetch ${new URL(url).pathname}`); return Promise.resolve({ ok: false } as Response) }) as unknown as typeof fetch
})
afterEach(() => { vi.unstubAllEnvs() })

/** The box around `text`, with its links (PB-1's reading). */
function box(text: RegExp | string) {
  const el = screen.getByText(text).closest('div')!
  const b = el.querySelector('a') ? el : el.parentElement!
  return { text: b.textContent, hrefs: [...b.querySelectorAll('a')].map((a) => a.getAttribute('href')), buttons: [...b.querySelectorAll('button')].map((x) => x.textContent) }
}

async function show(v2: boolean) {
  vi.stubEnv('NEXT_PUBLIC_INFRA_OVERVIEW_V2', v2 ? 'true' : 'false')
  const r = renderInfrastructure()
  if (v2) await screen.findByRole('heading', { level: 1, name: 'Infrastructure Overview' })
  await settled(r.client)
  return r
}


const HELD_PLAN = { ...STARTER, billingHold: true }
const Q9 = "You've reached your AWS resources limit (25/20). Your payment needs attention, so the Visibility plan's limits apply until it's resolved."
const heldBody = (reason = 'BILLING_RESTRICTED') => ({
  success: false, error: 'Resource limit reached', code: 'RESOURCE_LIMIT_REACHED',
  details: { resourceType: 'aws_resources', currentUsage: 25, maxLimit: 20, tier: 'free', reason, message: Q9 },
})
const summary = (manage: boolean, held: number | undefined) => ok({
  success: true,
  data: { tier: 'starter', plan: { entitlementHold: 'payment' }, usage: { awsResources: { used: 18, limit: 20, ...(held !== undefined ? { notCountedBillingHold: held } : {}) } }, actions: { selfServe: manage ? 'change_plan' : 'none', showUpgrade: false, manageSubscription: manage } },
})
const R21M1 = P.infraOverLimitHold

type Viewer = 'owner' | 'managed' | 'member'
/** `k` = the summary's notCountedBillingHold; pass null for a summary without the field. */
function asViewer(v: Viewer, k: number | null = 4) {
  m.role = v === 'member' ? 'member' : 'admin'
  m.responses['GET /api/stripe/subscription'] = summary(v !== 'managed', k === null ? undefined : k)
  m.responses['POST /api/stripe/customer-portal'] = ok({ success: true, data: { url: null } })
}

const updateButtons = () => screen.queryAllByRole('button', { name: 'Update billing' })
const noUpgradeOffers = () => {
  expect(screen.queryByRole('link', { name: 'Upgrade plan' })).toBeNull()
  expect(screen.queryByRole('link', { name: 'See plans' })).toBeNull()
  expect(screen.queryByText('Cost Control shows all 16 supported resource types.')).toBeNull()
}
async function settledSummary() {
  await waitFor(() => expect(m.log).toContain('GET /api/stripe/subscription'))
  await new Promise((r) => setTimeout(r, 0))
}

describe('D11 Infrastructure while held', () => {
  for (const v2 of [true, false]) {
    const page = v2 ? 'V2' : 'legacy'

    for (const [source, plan, body] of [
      ['entitlementHold', HELD_PLAN, undefined],
      ['the 402 reason only (SUBSCRIPTION_INACTIVE)', STARTER, heldBody('SUBSCRIPTION_INACTIVE')],
    ] as const) {
      heldIt(`${page}, ${source}, over the limit, owner: r21m1 + Update billing (opens the portal) once; the hold line without its own action`, async () => {
        m.plan = plan
        asViewer('owner')
        m.responses['GET /api/infrastructure'] = reject(402, body)
        await show(v2)
        await settledSummary()
        const prompt = box(R21M1)
        await waitFor(() => expect(updateButtons()).toHaveLength(1))
        expect(box(R21M1)).toEqual({ text: `⚠️${R21M1}Update billing`, hrefs: [], buttons: ['Update billing'] })
        expect(prompt.hrefs).toEqual([])
        const line = screen.getByTestId('infra-hold-line')
        expect(line.textContent).toBe(P.holdLine(4))
        expect(line.querySelector('button, a')).toBeNull()
        noUpgradeOffers()
        fireEvent.click(updateButtons()[0])
        await waitFor(() => expect(m.log).toContain('POST /api/stripe/customer-portal'))
      })
    }

    for (const v of ['member', 'managed'] as const) {
      heldIt(`${page}, over the limit, ${v === 'member' ? 'member' : 'managed owner/admin'}: r21m1 alone; the hold line alone; no action at all`, async () => {
        m.plan = HELD_PLAN
        asViewer(v)
        m.responses['GET /api/infrastructure'] = reject(402, heldBody())
        await show(v2)
        await settledSummary()
        expect(box(R21M1)).toEqual({ text: `⚠️${R21M1}`, hrefs: [], buttons: [] })
        await waitFor(() => expect(screen.getByTestId('infra-hold-line').textContent).toBe(P.holdLine(4)))
        expect(updateButtons()).toHaveLength(0)
        noUpgradeOffers()
      })
    }

    heldIt(`${page}, under the limit, owner: no prompt; the hold line ends with Update billing (once)`, async () => {
      m.plan = HELD_PLAN
      asViewer('owner', 3)
      await show(v2)
      await settledSummary()
      expect(screen.queryByText(R21M1)).toBeNull()
      await waitFor(() => expect(screen.getByTestId('infra-hold-line').textContent).toBe(`${P.holdLine(3)} Update billing`))
      expect(updateButtons()).toHaveLength(1)
      noUpgradeOffers()
    })

    heldIt(`${page}, under the limit, member: the hold line alone`, async () => {
      m.plan = HELD_PLAN
      asViewer('member', 1)
      await show(v2)
      await settledSummary()
      await waitFor(() => expect(screen.getByTestId('infra-hold-line').textContent).toBe(P.holdLine(1)))
      expect(updateButtons()).toHaveLength(0)
    })

    for (const [label, k] of [['no rows held (k = 0)', 0], ['the count absent', null]] as const) {
      heldIt(`${page}, ${label}: the Starter banner is hidden, no hold line`, async () => {
        m.plan = HELD_PLAN
        asViewer('owner', k)
        await show(v2)
        await settledSummary()
        expect(screen.queryByTestId('infra-hold-line')).toBeNull()
        noUpgradeOffers()
      })
    }

    heldIt(`${page}, the billing summary unreadable: no hold line, no Starter banner, no action`, async () => {
      m.plan = HELD_PLAN
      m.role = 'owner'
      m.responses['GET /api/stripe/subscription'] = reject(500)
      m.responses['GET /api/infrastructure'] = reject(402, heldBody())
      await show(v2)
      await settledSummary()
      expect(box(R21M1)).toEqual({ text: `⚠️${R21M1}`, hrefs: [], buttons: [] })
      expect(screen.queryByTestId('infra-hold-line')).toBeNull()
      noUpgradeOffers()
    })
  }

  describe('FD-8: the scan toast on a held 402', () => {
    for (const reason of ['BILLING_RESTRICTED', 'SUBSCRIPTION_INACTIVE']) {
      heldIt(`V2 Scan now, a 402 with ${reason}: toast.error(details.message), once; never "Scan failed …"`, async () => {
        m.role = 'member'
        m.responses['GET /api/stripe/subscription'] = summary(true, 0)
        m.responses['POST /api/services/discover'] = reject(402, heldBody(reason))
        await show(true)
        fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[0])
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith(Q9))
        expect(toast.error).toHaveBeenCalledTimes(1)
        expect(toast.error).not.toHaveBeenCalledWith("The scan didn't finish. Try again in a few minutes.")
        expect(box(R21M1).text).toBe(`⚠️${R21M1}`)
      })

      heldIt(`legacy Sync AWS, a 402 with ${reason}: toast.error(details.message), once; never "Sync failed …"`, async () => {
        m.role = 'member'
        m.responses['GET /api/stripe/subscription'] = summary(true, 0)
        m.responses['POST /api/services/discover'] = reject(402, heldBody(reason))
        await show(false)
        fireEvent.click(screen.getAllByRole('button', { name: /Sync AWS|Scan My AWS/ })[0])
        await waitFor(() => expect(toast.error).toHaveBeenCalledWith(Q9))
        expect(toast.error).toHaveBeenCalledTimes(1)
        expect(toast.error).not.toHaveBeenCalledWith("The scan didn't finish. Try again in a few minutes.")
      })
    }

    it('a 402 whose details.reason is something else: the server\'s own text (PR-P2b)', async () => {
      m.responses['POST /api/services/discover'] = reject(402, { ...heldBody(), details: { ...heldBody().details, reason: 'TIER_REQUIRED' } })
      await show(true)
      fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[0])
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Resource limit reached'))
      expect(toast.error).not.toHaveBeenCalledWith(Q9)
    })
  })
})
