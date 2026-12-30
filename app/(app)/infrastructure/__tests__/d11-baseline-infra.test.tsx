/**
 * D11 billing-hold truth, commit 1: Infrastructure V2 and legacy for a workspace that is NOT held, pinned at
 * the base commit (4799ac68) before any D11 change (Stage A §11.1, §12.1; inventory keep-nonheld), owner/admin
 * and member: the resource-limit prompt and its "Upgrade plan", the Starter banner and its "See plans", the
 * scan/sync failure toasts (V2 "Scan failed …", legacy "Sync failed …") on a 402 with or without a
 * resource-limit body and on any other failure, and no billing-summary request.
 *
 * Reused, not duplicated: overview-render.test.tsx PB-1 (Free, Starter, not-held 402; legacy = V2 text and
 * links) and its Sync tests; pr6b-infra-plan.test.tsx (not held, never inferred); pr6b-infra-identity.test.tsx
 * (byte identity and request logs).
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
const NOT_HELD_402 = {
  success: false, error: 'Resource limit reached', code: 'RESOURCE_LIMIT_REACHED',
  details: { resourceType: 'aws_resources', currentUsage: 61, maxLimit: 60, tier: 'starter', message: 'You have reached your AWS resources limit (61/60). Upgrade to add more AWS resources.' },
  upgrade: { cta: 'Upgrade to pro to increase your AWS resources limit.', url: '/settings/billing?upgrade=pro', nextTier: 'pro', currentLimit: 60, nextLimit: 500 },
}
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

const ROLES = ['owner', 'admin', 'member', 'viewer', null] as const

describe('D11 baseline: Infrastructure limit prompt and Starter banner, not held', () => {
  for (const v2 of [true, false]) {
    const page = v2 ? 'V2' : 'legacy'
    for (const role of ROLES) {
      it(`${page}, ${role ?? 'role not read'}, a 402 on load: the not-held sentence and "Upgrade plan"; the Starter banner and "See plans"; no billing summary read`, async () => {
        m.role = role
        m.responses['GET /api/infrastructure'] = reject(402, NOT_HELD_402)
        await show(v2)
        await screen.findByText(P.infraOverLimit)
        expect(box(P.infraOverLimit)).toEqual({ text: `⚠️${P.infraOverLimit}Upgrade plan`, hrefs: ['/settings/billing/upgrade'], buttons: [] })
        expect(box('Cost Control shows all 16 supported resource types.')).toEqual({ text: 'Cost Control shows all 16 supported resource types.See plans', hrefs: ['/settings/billing/upgrade'], buttons: [] })
        expect(screen.queryByText(/updated or counted while your payment needs attention/)).toBeNull()
        expect(m.log).not.toContain('GET /api/stripe/subscription')
      })
    }
    it(`${page}, no 402: the Starter banner only`, async () => {
      await show(v2)
      expect(screen.queryByText(P.infraOverLimit)).toBeNull()
      expect(box('Cost Control shows all 16 supported resource types.').hrefs).toEqual(['/settings/billing/upgrade'])
      expect(m.log).not.toContain('GET /api/stripe/subscription')
    })
  }
})

describe('D11 baseline: scan / sync failure toasts, not held (FD-8 keeps every one of these)', () => {
  const SERVER_TEXT = 'AWS is limiting requests right now. This is temporary. Wait a few minutes, then try again. Reference: DC-BCDFGHJKLMNP.'
  const FAILURES = [
    ['a bare 402', reject(402)],
    ['a 402 with a resource-limit body, no hold reason', reject(402, NOT_HELD_402)],
    ['a 402 with some other body', reject(402, { success: false, code: 'TIER_REQUIRED', details: { requiredTier: 'pro', message: 'This feature is on the Optimization Engine plan.' }, upgrade: { url: '/settings/billing?upgrade=pro' } })],
    ['a 500', reject(500, { success: false, error: SERVER_TEXT })],
  ] as const

  for (const [label, failure] of FAILURES) {
    const text = label === 'a 500' ? SERVER_TEXT : label.includes('resource-limit') ? 'Resource limit reached' : "The scan didn't finish. Try again in a few minutes."
    it(`V2 Scan now, ${label}: the server's text, else T11 (PR-P2b)${label.includes('402') ? '; the limit prompt appears' : ''}`, async () => {
      m.responses['POST /api/services/discover'] = failure
      await show(true)
      fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[0])
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(text))
      expect(toast.error).toHaveBeenCalledTimes(1)
      if (label.includes('402')) expect(box(P.infraOverLimit).text).toBe(`⚠️${P.infraOverLimit}Upgrade plan`)
      else expect(screen.queryByText(P.infraOverLimit)).toBeNull()
    })

    it(`legacy Sync AWS, ${label}: the server's text, else T11 (PR-P2b)`, async () => {
      m.responses['POST /api/services/discover'] = failure
      await show(false)
      fireEvent.click(screen.getAllByRole('button', { name: /Sync AWS|Scan My AWS/ })[0])
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(text))
      expect(toast.error).toHaveBeenCalledTimes(1)
    })
  }
})
