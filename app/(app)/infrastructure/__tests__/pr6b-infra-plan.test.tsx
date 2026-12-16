/**
 * Multi-region PR-6b, Infrastructure V2 (locked boards: G-7 Free banner, MK-5 limit prompt, R21-M1 held
 * prompt): the limit prompt's held and not-held sentences, the Free banner's retained-types sentence
 * from the billing summary (stored Free only; a failed read shows nothing), and the six D11 prompts'
 * buttons unchanged. The legacy page's prompt is pinned by PB-1 (overview-render) and its flag-off
 * snapshot.
 */
const m = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-23T15:00:00Z') })
  return {
    log: [] as string[],
    plan: {} as Record<string, unknown>,
    responses: {} as Record<string, () => Promise<unknown>>,
    subscription: null as unknown,
  }
})

const call = vi.hoisted(() => (endpoint: string) => (..._args: unknown[]) => {
  m.log.push(endpoint)
  const respond = m.responses[endpoint]
  if (!respond) return Promise.reject(new Error(`unexpected request: ${endpoint}`))
  return respond()
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import { PLAN_COUNT_COPY as P } from '@/lib/plan/plan-count-copy'
import { renderInfrastructure, settled } from './overview-harness'
import { NOW, coverage, STATS, attentionPage, ACCOUNT_FINDINGS, billedSummary, SAVINGS } from './overview-fixtures'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/infrastructure',
}))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' } }) }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => m.plan }))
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
vi.mock('@/lib/services/stripe.service', () => ({ getSubscription: call('GET /api/stripe/subscription'), openCustomerPortal: vi.fn() }))
vi.mock('@/lib/api', () => {
  const via = (method: string) => (url: string) => call(`${method} ${url}`)()
  const client = { get: via('GET'), post: via('POST'), put: via('PUT'), patch: via('PATCH'), delete: via('DELETE') }
  return { default: client, api: client, handleApiResponse: (r: unknown) => r }
})
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

const ok = (data: unknown) => () => Promise.resolve(data)

function connected() {
  m.responses = {
    'GET /api/services/coverage': ok(coverage()),
    'GET /api/services/stats': ok(STATS),
    'GET /api/services': ok(attentionPage()),
    'GET /api/security/account-findings': ok(ACCOUNT_FINDINGS),
    'GET /api/platform/costs/summary': ok(billedSummary()),
    'GET /api/cost-recommendations/stats': ok(SAVINGS),
    'GET /api/infrastructure': ok([{ id: 'SENTINEL-ROW', serviceName: 'SENTINEL-NAME', costPerMonth: 9876.54 }]),
    // Free: a billing summary with nothing retained (no notCountedNotOnPlan): no G-7 sentence.
    'GET /api/stripe/subscription': ok({ success: true, data: { tier: 'free', usage: { awsResources: { used: 3, limit: 20 } }, actions: { selfServe: 'checkout', showUpgrade: true, manageSubscription: false } } }),
  }
}

const PLANS: Record<string, Record<string, unknown>> = {
  free: { isFree: true, isStarter: false, isPro: false, isEnterprise: false, tier: 'free', isKnown: true, lacksEntitlement: () => false, hasEntitlement: () => true },
  starter: { isFree: false, isStarter: true, isPro: false, isEnterprise: false, tier: 'starter', isKnown: true, lacksEntitlement: () => false, hasEntitlement: () => true },
  pro: { isFree: false, isStarter: true, isPro: true, isEnterprise: false, tier: 'pro', isKnown: true, lacksEntitlement: () => false, hasEntitlement: () => true },
  enterprise: { isFree: false, isStarter: true, isPro: true, isEnterprise: true, tier: 'enterprise', isKnown: true, lacksEntitlement: () => false, hasEntitlement: () => true },
}

beforeEach(() => {
  vi.setSystemTime(NOW)
  m.log.length = 0
  vi.stubEnv('NEXT_PUBLIC_INFRA_OVERVIEW_V2', 'true')
  connected()
  localStorage.clear()
  localStorage.setItem('accessToken', 'fake-token')
  global.fetch = vi.fn((url: string) => { m.log.push(`fetch ${new URL(url).pathname}`); return Promise.resolve({ ok: false } as Response) }) as unknown as typeof fetch
})
afterEach(() => { vi.unstubAllEnvs() })


const fail = (status: number) => () => Promise.reject(Object.assign(new Error(`status ${status}`), { response: { status } }))
const summaryWith = (aws: Record<string, unknown>) => ok({ success: true, data: { tier: 'free', usage: { awsResources: aws }, actions: { selfServe: 'checkout', showUpgrade: true, manageSubscription: false } } })

async function show(plan: Record<string, unknown>) {
  m.plan = plan
  const r = renderInfrastructure()
  await screen.findByRole('heading', { level: 1, name: 'Infrastructure Overview' })
  await settled(r.client)
  return r
}
const FREE_SENTENCE = 'Visibility shows EC2, EBS, RDS and S3.'
const freeBannerText = () => screen.getByTestId('infra-free-banner').querySelector('p')!.textContent

describe('G-7: the Free banner names rows kept from an earlier plan (V2)', () => {
  it('stored Free with retained rows: the sentence after "Visibility shows EC2, EBS, RDS and S3."', async () => {
    m.responses['GET /api/stripe/subscription'] = summaryWith({ used: 3, limit: 20, notCountedNotOnPlan: 4 })
    await show(PLANS.free)
    await waitFor(() => expect(freeBannerText()).toBe(`${FREE_SENTENCE} ${P.freeBannerRetained}Cost Control adds 12 more types (16 in total).`))
    expect(m.log.filter((l) => l === 'GET /api/stripe/subscription')).toHaveLength(1)
  })
  it('stored Free, nothing retained: the banner as before', async () => {
    await show(PLANS.free)
    expect(freeBannerText()).toBe(`${FREE_SENTENCE}Cost Control adds 12 more types (16 in total).`)
  })
  it.each([
    ['answers success: false', ok({ success: false, error: 'placeholder' })],
    ['fails', fail(500)],
  ])('the billing read %s: no sentence', async (_label, respond) => {
    m.responses['GET /api/stripe/subscription'] = respond
    await show(PLANS.free)
    expect(freeBannerText()).toBe(`${FREE_SENTENCE}Cost Control adds 12 more types (16 in total).`)
  })
  it.each(['starter', 'pro', 'enterprise'])('%s: no billing read', async (name) => {
    await show(PLANS[name])
    expect(m.log).not.toContain('GET /api/stripe/subscription')
  })
})

describe('the limit prompt (402): held and not held (R21-M1, FD-R3)', () => {
  it('not held: scheduled scans continue; upgrade to scan on demand again; the button unchanged', async () => {
    m.responses['GET /api/infrastructure'] = fail(402)
    await show(PLANS.starter)
    const prompt = await screen.findByTestId('infra-limit-prompt')
    expect(prompt.textContent).toBe(`⚠️${P.infraOverLimit}Upgrade plan`)
    expect([...prompt.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['/settings/billing/upgrade'])
  })
  it('held: on-demand scans are paused while the payment needs attention; no upgrade instruction in the sentence', async () => {
    m.responses['GET /api/infrastructure'] = fail(402)
    await show({ ...PLANS.starter, billingHold: true })
    const prompt = await screen.findByTestId('infra-limit-prompt')
    expect(prompt.querySelector('span.font-medium')!.textContent).toBe(P.infraOverLimitHold)
    expect(prompt.querySelector('span.font-medium')!.textContent).not.toMatch(/upgrade/i)
  })
  it('held is usePlan().billingHold only: a held summary on Free without the flag reads as not held (R22-N2)', async () => {
    m.responses['GET /api/infrastructure'] = fail(402)
    m.responses['GET /api/stripe/subscription'] = ok({ success: true, data: { tier: 'free', plan: { entitlementHold: 'payment' }, usage: { awsResources: { used: 25, limit: 20, notCountedBillingHold: 4 } }, actions: { selfServe: 'none', showUpgrade: false, manageSubscription: true } } })
    await show(PLANS.free)
    expect((await screen.findByTestId('infra-limit-prompt')).querySelector('span.font-medium')!.textContent).toBe(P.infraOverLimit)
  })
})
