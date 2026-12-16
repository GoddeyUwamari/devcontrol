/**
 * Multi-region PR-6b, byte identity of Infrastructure V2 for workspaces with nothing PR-6 adds (no 402,
 * no retained rows, no hold): Free, Starter, Pro and Enterprise. Written at the PR-6b base (df2bf484)
 * BEFORE any PR-6b change and never regenerated. The legacy page's flag-off renders are pinned by
 * overview-flag-off.test.tsx.
 *
 * Requests: the request log must stay as it was, except a billing-summary read
 * (GET /api/stripe/subscription), which PR-6b adds on stored Free only to read notCountedNotOnPlan
 * for the G-7 sentence (founder Q4). It is left out of the comparison here and pinned on its own by
 * the PR-6b Infrastructure tests (Free only, never on Starter, Pro or Enterprise).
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
import { screen } from '@testing-library/react'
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

describe('PR-6b identity: Infrastructure V2, nothing PR-6 adds', () => {
  for (const name of Object.keys(PLANS)) {
    it(`${name}`, async () => {
      m.plan = PLANS[name]
      const r = renderInfrastructure()
      await screen.findByRole('heading', { level: 1, name: 'Infrastructure Overview' })
      await settled(r.client)
      await expect(r.container.innerHTML).toMatchFileSnapshot(`./__snapshots__/pr6b-identity/infra-v2.${name}.html`)
      const requests = [...new Set(m.log.filter((l) => l !== 'GET /api/stripe/subscription'))].sort().join('\n') + '\n'
      await expect(requests).toMatchFileSnapshot(`./__snapshots__/pr6b-identity/infra-v2.${name}.requests.txt`)
      if (name !== 'free') expect(m.log).not.toContain('GET /api/stripe/subscription')
    })
  }
})
