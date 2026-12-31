/**
 * /infrastructure with NEXT_PUBLIC_INFRA_OVERVIEW_V2 on (infra-overview-plan.md
 * §14.2, §17.11, §18.3, §19.7): what renders, which requests are made, and
 * which are never made. Every service client and the raw fetch are recorded,
 * so a request to /api/observability/* (the CloudWatch-backed endpoints) would
 * show up in every state.
 *
 * The zone is pinned to UTC and Date is frozen before the page module loads;
 * only Date is faked, so React Query and findBy* keep real timers.
 */
const m = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-23T15:00:00Z') })
  return {
    log: [] as string[],
    /** Each request with its arguments. */
    calls: [] as { endpoint: string; args: unknown[] }[],
    demo: false,
    salesDemo: false,
    plan: { isFree: false, isStarter: true, isPro: true, tier: 'pro', lacksEntitlement: () => false } as Record<string, unknown>,
    replace: vi.fn(),
    responses: {} as Record<string, () => Promise<unknown>>,
  }
})

/** Each client method stands for one endpoint; every call is logged as "METHOD path". */
const call = vi.hoisted(() => (endpoint: string) => (...args: unknown[]) => {
  m.log.push(endpoint)
  m.calls.push({ endpoint, args })
  const respond = m.responses[endpoint]
  if (!respond) return Promise.reject(new Error(`unexpected request: ${endpoint} ${JSON.stringify(args)}`))
  return respond()
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { screen, within, fireEvent, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { focusManager } from '@tanstack/react-query'
import { footerText } from '../../services/regionCoverage'
import { OVERVIEW_COPY } from '../overview/overviewModel'
import { renderInfrastructure, settled } from './overview-harness'
import {
  NOW, hoursAgo, coverage, noAccountCoverage, STATS, QUIET_STATS, service, attentionPage, ACCOUNT_FINDINGS,
  billedSummary, estimatedSummary, SAVINGS, NO_SAVINGS,
} from './overview-fixtures'


vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: m.replace }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/infrastructure',
}))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' } }) }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => m.plan }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => m.demo }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: (s: { enabled: boolean }) => unknown) => selector({ enabled: m.salesDemo }) }))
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
  costRecommendationsService: {
    getStats: call('GET /api/cost-recommendations/stats'),
    getAll: call('GET /api/cost-recommendations'),
    getActiveCount: call('GET /api/cost-recommendations/stats (count)'),
  },
}))
vi.mock('@/lib/services/infrastructure.service', () => ({ infrastructureService: { getAll: call('GET /api/infrastructure') } }))
// Anything that reaches the shared API client directly is logged too.
vi.mock('@/lib/api', () => {
  const via = (method: string) => (url: string) => call(`${method} ${url}`)()
  return { default: { get: via('GET'), post: via('POST'), put: via('PUT'), patch: via('PATCH'), delete: via('DELETE') }, handleApiResponse: (r: unknown) => r }
})
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))

const V2_ENDPOINTS = [
  'GET /api/services/coverage', 'GET /api/services/stats', 'GET /api/services', 'GET /api/security/account-findings',
  'GET /api/platform/costs/summary', 'GET /api/cost-recommendations/stats', 'GET /api/infrastructure',
]

const ok = (data: unknown) => () => Promise.resolve(data)
const fail = (status = 500) => () => Promise.reject(Object.assign(new Error(String(status)), { response: { status } }))
const never = () => new Promise(() => {})

/** The connected organization: findings in both sources, billed spend, savings. */
function connected() {
  m.responses = {
    'GET /api/services/coverage': ok(coverage()),
    'GET /api/services/stats': ok(STATS),
    'GET /api/services': ok(attentionPage()),
    'GET /api/security/account-findings': ok(ACCOUNT_FINDINGS),
    'GET /api/platform/costs/summary': ok(billedSummary()),
    'GET /api/cost-recommendations/stats': ok(SAVINGS),
    'GET /api/infrastructure': ok([{ id: 'SENTINEL-ROW', serviceName: 'SENTINEL-NAME', costPerMonth: 9876.54 }]),
    'POST /api/services/discover': ok({ discovered: 9, updated: 0, errors: [], warnings: [], message: 'ok' }),
  }
}

/** The states with an AWS account connected (RU-3), each as a response set. */
const CONNECTED_STATES: Record<string, () => void> = {
  ready: () => connected(),
  loading: () => { connected(); for (const k of V2_ENDPOINTS) m.responses[k] = never },
  'coverage loading': () => { connected(); m.responses['GET /api/services/coverage'] = never },
  'coverage error': () => { connected(); m.responses['GET /api/services/coverage'] = fail() },
  'savings error': () => { connected(); m.responses['GET /api/cost-recommendations/stats'] = fail() },
  'savings $0': () => { connected(); m.responses['GET /api/cost-recommendations/stats'] = ok(NO_SAVINGS) },
  'no findings': () => {
    connected()
    m.responses['GET /api/services/stats'] = ok(QUIET_STATS)
    m.responses['GET /api/services'] = ok(attentionPage([]))
    m.responses['GET /api/security/account-findings'] = ok([])
  },
  'cost estimate only': () => { connected(); m.responses['GET /api/platform/costs/summary'] = ok(estimatedSummary()) },
  'cost unavailable': () => { connected(); m.responses['GET /api/platform/costs/summary'] = fail() },
  'everything but coverage failed': () => {
    connected()
    for (const k of V2_ENDPOINTS) if (k !== 'GET /api/services/coverage') m.responses[k] = fail()
  },
}

const noAccount = () => {
  connected()
  m.responses['GET /api/services/coverage'] = ok(noAccountCoverage())
}

const fetchSpy = vi.fn()

beforeEach(() => {
  vi.setSystemTime(NOW)
  m.log.length = 0
  m.calls.length = 0
  m.demo = false
  m.salesDemo = false
  m.plan = { isFree: false, isStarter: true, isPro: true, tier: 'pro', lacksEntitlement: () => false }
  m.replace.mockReset()
  vi.mocked(toast.success).mockReset()
  vi.mocked(toast.error).mockReset()
  vi.stubEnv('NEXT_PUBLIC_INFRA_OVERVIEW_V2', 'true')
  connected()
  localStorage.clear()
  localStorage.setItem('accessToken', 'fake-token')
  fetchSpy.mockReset().mockImplementation((url: string) => {
    m.log.push(`fetch ${new URL(url).pathname}`)
    return Promise.resolve({ ok: false } as Response)
  })
  global.fetch = fetchSpy as unknown as typeof fetch
})
afterEach(() => { vi.unstubAllEnvs() })

async function renderSettled(pending = 0) {
  const r = renderInfrastructure()
  await screen.findByRole('heading', { level: 1, name: 'Infrastructure Overview' })
  await settled(r.client, pending)
  return r
}

const observability = () => m.log.filter((l) => /\/api\/observability\//.test(l))

// ── R1 structure ──

describe('R1 / R6 / a11y structure', () => {
  it('one h1, then the sections in the plan order; no chart', async () => {
    await renderSettled()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    const h2 = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    // Redesign (founder mock Nov 24): header, cards, attention, What we checked beside Ownership, cost last.
    expect(h2).toEqual(['Summary', 'What needs attention', 'What we checked', 'Ownership', 'Cost by AWS service'])
    expect(screen.getByTestId('infra-header-status').textContent).toMatch(/^AWS account connectedHome region us-east-11 of 17 regions checkedLast scan finished /)
    // One row of actions: Export inventory (secondary) before Scan now (primary).
    const actions = within(screen.getByTestId('infra-header-actions')).getAllByRole('button').map((b) => b.textContent?.trim())
    expect(actions).toEqual(['Export inventory', 'Scan now', 'Scan now'])
    expect(document.querySelector('main')!.className.split(' ')).toEqual(expect.arrayContaining(['max-w-[1320px]', 'lg:px-14', 'lg:py-10']))
    expect(document.querySelector('svg[class*="recharts"], canvas')).toBeNull()
    for (const section of document.querySelectorAll('main section')) expect(section.getAttribute('aria-labelledby')).toBeTruthy()
  })
  it('R6 a list on a phone, a table from sm up; no horizontal scroll container', async () => {
    const { container } = await renderSettled()
    const attention = screen.getByRole('region', { name: 'What needs attention' })
    expect(attention.querySelector('table')!.className.split(' ')).toEqual(expect.arrayContaining(['hidden', 'sm:table']))
    expect(attention.querySelector('ul')!.className).toMatch(/sm:hidden/)
    expect(container.innerHTML).not.toMatch(/overflow-x-auto/)
    expect(within(attention).getAllByRole('rowheader').length).toBeGreaterThan(0)
  })
  it('O-SB findings use SeverityBadge colours; cost and status rows the grey variant with their label', async () => {
    await renderSettled()
    const table = screen.getByRole('region', { name: 'What needs attention' }).querySelector('table')!
    const badge = (label: string) => within(table).getAllByText(label)[0]
    expect(badge('Critical').className).toMatch(/bg-red-100/)
    expect(badge('High').className).toMatch(/bg-amber-100/)
    for (const label of ['Cost · ≥ $100/mo est.', 'Failed or terminated', 'Stopped or degraded']) expect(badge(label).className).toMatch(/bg-gray-100/)
    expect(within(table).queryByText(/^(Stopped|Failed)$/)).toBeNull()
  })
  it('R5 a scan time can be focused and carries its exact time', async () => {
    await renderSettled()
    const time = document.querySelector('header time')!
    expect(time.getAttribute('tabindex')).toBe('0')
    expect(time.textContent).toBe('today, 1:00 PM (Friday, October 23, 2026 at 1:00:00 PM UTC)')
  })
})

// ── R2 Review is display only ──

describe('R2 Review', () => {
  it('toggles a detail row with aria-expanded / aria-controls, and makes no request', async () => {
    await renderSettled()
    const table = screen.getByRole('region', { name: 'What needs attention' }).querySelector('table')!
    const button = within(table).getByRole('button', { name: 'Review db-prod' })
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button).not.toHaveAttribute('aria-controls')
    const before = m.log.length
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    const detail = document.getElementById(button.getAttribute('aria-controls')!)!
    expect(detail).toHaveTextContent('What we found')
    expect(detail).toHaveTextContent('Found on the scan that finished')
    expect(detail).toHaveTextContent('Before you change anything')
    expect(detail).toHaveTextContent("DevControl only reads your account and won't change anything.")
    expect(within(detail).getByRole('link', { name: 'Review on the Security page →' })).toHaveAttribute('href', '/security')
    expect(detail).not.toHaveTextContent(/Why it matters|Risk of the fix/)
    // The accessible name follows the visible label (WCAG 2.5.3).
    expect(button).toHaveAccessibleName('Hide db-prod')
    expect(button).toHaveTextContent('Hide')
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button).toHaveAccessibleName('Review db-prod')
    expect(button).toHaveTextContent('Review')
    expect(document.getElementById(`${'resource-db-prod'}-detail`)).toBeNull()
    expect(m.log.slice(before)).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it('an account finding shows its recommendation as the next step', async () => {
    await renderSettled()
    const table = screen.getByRole('region', { name: 'What needs attention' }).querySelector('table')!
    fireEvent.click(within(table).getByRole('button', { name: 'Review alice' }))
    expect(table).toHaveTextContent('Enable MFA for alice')
  })
})

// ── R3 polling ──

describe('R3 scan running', () => {
  it('Sync is disabled and says a scan is running; coverage is polled every 60 s only while it runs, never in the background', async () => {
    m.responses['GET /api/services/coverage'] = ok(coverage({ scan_in_progress: { since: hoursAgo(0.25) } }))
    const { client } = await renderSettled()
    const buttons = screen.getAllByRole('button', { name: /Scan running…/ })
    expect(buttons).toHaveLength(2)
    for (const b of buttons) { expect(b).toBeDisabled(); expect(b).toHaveAttribute('aria-describedby', 'infra-scan-running') }
    expect(document.getElementById('infra-scan-running')).toHaveTextContent('A scan is already running for this AWS account.')
    const query = client.getQueryCache().find({ queryKey: ['services-coverage', 'org-test'] })!
    // The observer's options (useQuery's), not the cache entry's QueryOptions type.
    const options = query.options as unknown as { refetchInterval: (q: unknown) => number | false; refetchIntervalInBackground: boolean }
    expect(options.refetchInterval(query)).toBe(60_000)
    expect(options.refetchInterval({ state: { data: coverage() } })).toBe(false)
    expect(options.refetchIntervalInBackground).toBe(false)
  })
})

// ── States ──

describe('R4 states', () => {
  it('S1 no account: the connect card only; no tiles, table, cost or ownership; no Sync', async () => {
    noAccount()
    await renderSettled()
    // PR2: the shared NotConnectedCard (one heading, one filled button) and the outlined header button.
    expect(screen.getByRole('heading', { level: 2, name: 'No AWS account connected' })).toBeInTheDocument()
    expect(screen.getByTestId('not-connected-card-button')).toHaveAttribute('href', '/connect-aws')
    expect(screen.getByTestId('connect-aws-header-button')).toHaveAttribute('href', '/connect-aws')
    expect(screen.getAllByRole('link', { name: 'Connect AWS account' })).toHaveLength(2)
    expect(screen.queryByRole('link', { name: 'Connect AWS →' })).toBeNull()
    for (const name of ['What needs attention', 'Cost by AWS service', 'Ownership gaps', 'What we checked']) expect(screen.queryByRole('heading', { name })).toBeNull()
    // PR2: the KPI row as label and "—" only, above the card.
    for (const [key, label] of [['spend', 'Spend this month'], ['findings', 'Open findings'], ['savings', 'Possible savings'], ['ownership', 'Owned resources']]) {
      expect(screen.getByTestId(`infra-tile-${key}`).textContent).toBe(`${label}—Not measured`)
    }
    expect(screen.getByTestId('infra-tile-ownership').compareDocumentPosition(screen.getByTestId('not-connected-card')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Sync|Scan now|Scanning/ })).toBeNull()
    // PR2: no duplicate bare status line, no empty What we checked card.
    expect(screen.queryByText('No AWS account connected.')).toBeNull()
    expect(screen.queryByText('Nothing has been checked yet.')).toBeNull()
  })
  it.each(Object.keys(CONNECTED_STATES))('renders without throwing (%s)', async (state) => {
    CONNECTED_STATES[state]()
    const pending = state === 'loading' ? 7 : state === 'coverage loading' ? 1 : 0
    await renderSettled(pending)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Infrastructure Overview')
    // O-S9 over the page: only the exact approved S3/CloudFront sentence may say "every region".
    const text = (document.body.textContent ?? '').split(footerText(coverage()) ?? '\u0000').join(' ')
    expect(text).not.toMatch(/healthy|all good|secure\b|no issues|real-time|every region|all regions|complete coverage|zero risk|act now|recoverable|nothing to worry|fully/i)
  })
  it('loading: no zeros are printed', async () => {
    CONNECTED_STATES.loading()
    await renderSettled(7)
    const main = document.querySelector('main')!
    expect(main.textContent).not.toMatch(/\$0|\b0 of\b|: 0\b/)
  })
})

// ── N1 / RU-3: the savings link ──

describe('RU-3 the savings tile\'s "Review recommendations →" link', () => {
  it.each(Object.keys(CONNECTED_STATES))('is in the savings tile with an AWS account connected (%s)', async (state) => {
    CONNECTED_STATES[state]()
    const pending = state === 'loading' ? 7 : state === 'coverage loading' ? 1 : 0
    await renderSettled(pending)
    if (pending) {
      // PR2 loading gate: until coverage says connected or not, grey blocks only (no tiles, no link).
      expect(screen.getByTestId('connection-loading')).toBeInTheDocument()
      expect(screen.queryByTestId('infra-tile-savings')).toBeNull()
      return
    }
    const tile = screen.getByTestId('infra-tile-savings')
    expect(within(tile).getByRole('link', { name: 'Review recommendations →' })).toHaveAttribute('href', '/cost-optimization')
  })
  it('is absent with no AWS account (S1): the savings tile is "—" only, no link (PR2)', async () => {
    noAccount()
    await renderSettled()
    expect(within(screen.getByTestId('infra-tile-savings')).getByTestId('unmeasured-value')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Review recommendations/ })).toBeNull()
  })
})

// ── R7 / R7b / F6: requests ──

describe('R7 / R7b / F6 requests', () => {
  it('a page view makes exactly V1–V7, once each', async () => {
    await renderSettled()
    expect([...m.log].sort()).toEqual([...V2_ENDPOINTS].sort())
  })
  it.each([...Object.keys(CONNECTED_STATES), 'no account'])('never calls /api/observability/* or the legacy-only endpoints (%s)', async (state) => {
    if (state === 'no account') noAccount(); else CONNECTED_STATES[state]()
    const pending = state === 'loading' ? 7 : state === 'coverage loading' ? 1 : 0
    await renderSettled(pending)
    expect(observability()).toEqual([])
    expect(m.log).not.toContain('fetch /api/anomalies')
    expect(m.log).not.toContain('GET /api/platform/stats/dashboard')
    expect(m.log).not.toContain('GET /api/cost-recommendations')
    expect(m.log.filter((l) => l === 'GET /api/cost-recommendations/stats').length).toBeLessThanOrEqual(1)
    expect(fetchSpy).not.toHaveBeenCalled()
  })
  it.each(['demo', 'sales demo'])('%s: the legacy page with its demo data, and no request at all', async (mode) => {
    if (mode === 'demo') m.demo = true; else m.salesDemo = true
    renderInfrastructure()
    await screen.findByText('AWS System Intelligence')
    await waitFor(() => expect(screen.getAllByText(/resources \(demo data\)/).length).toBeGreaterThan(0))
    expect(m.log).toEqual([])
    expect(observability()).toEqual([])
  })
  it('after Sync: still no CloudWatch endpoint (legacy keys are marked stale, not fetched)', async () => {
    await renderSettled()
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[1])
    await screen.findByText('Scan finished')
    expect(observability()).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

// ── R8 / SY-1: Sync ──

describe('R8 / SY-1 Sync', () => {
  it('invalidates the V2 keys and the legacy keys', async () => {
    const { client } = await renderSettled()
    const spy = vi.spyOn(client, 'invalidateQueries')
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[1])
    await screen.findByText('Scan finished')
    const keys = spy.mock.calls.map(([f]) => JSON.stringify((f as { queryKey: unknown }).queryKey))
    for (const key of [
      ['services-coverage', 'org-test'], ['services-stats', 'org-test'], ['infra-overview-attention', 'org-test'], ['account-security-findings', 'org-test'],
      ['cost-recommendations-stats', 'org-test'], ['infra-overview-limit', 'org-test'],
      ['infrastructure'], ['infrastructure-all'], ['services-stats'], ['cost-recommendations-count'], ['system-intelligence'], ['top-actions'],
      ['platform-dashboard-stats'], ['cost-recommendations-stats'], ['risk-score-trend'], ['risk-score-current'], ['account-security-findings'], ['account-security-findings-stats'],
    ]) expect(keys).toContain(JSON.stringify(key))
    expect(keys).not.toContain(JSON.stringify(['platform-cost-summary', 'org-test']))
    expect(toast.success).toHaveBeenCalledWith('Scan finished — 9 new · 0 updated')
  })
  it('success: "Scan finished" (desktop) and "Done" (phone) in green for 3 s, then "Scan now" (3d-2 D2; was Sync)', async () => {
    await renderSettled()
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[0])
    const desktop = (await screen.findByText('Scan finished')).closest('button')!
    const phone = screen.getByText('Done').closest('button')!
    for (const b of [desktop, phone]) expect(b.className).toMatch(/bg-emerald-600/)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Scan now/ })).toHaveLength(2), { timeout: 4500 })
    expect(screen.queryByText('Scan finished')).toBeNull()
  }, 10_000)
  it('failure: no green state, the approved error toast (T11)', async () => {
    m.responses['POST /api/services/discover'] = fail()
    await renderSettled()
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[1])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The scan didn't finish. Try again in a few minutes."))
    expect(screen.queryByText('Scan finished')).toBeNull()
    expect(document.querySelector('.bg-emerald-600')).toBeNull()
  })

  // Multi-region flag-on prep, item 4 (founder ruling Nov 19, every organization): a busy answer, or a request
  // cut while the scan goes on (nginx's timeout → 504), is never "Scan failed"; coverage is re-read and decides.
  const BUSY = 'A scan is already running for this AWS account. Try again in a few minutes.'
  const rejectWith = (status: number, data?: unknown) => () => Promise.reject(Object.assign(new Error(String(status)), { response: { status, data } }))
  it.each([
    ['409 busy', rejectWith(409, { success: false, error: BUSY })],
    ['504 while the scan runs', rejectWith(504)],
    ['no response while the scan runs', () => Promise.reject(Object.assign(new Error('Network Error'), { request: {} }))],
  ] as const)('a %s: the busy message, coverage re-read, Scan now disabled with the running hint', async (_n, route) => {
    vi.mocked(toast.warning).mockReset()
    m.responses['POST /api/services/discover'] = route
    await renderSettled()
    m.responses['GET /api/services/coverage'] = ok(coverage({ scan_in_progress: { since: hoursAgo(0.02) } }))
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[1])
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(BUSY))
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(document.getElementById('infra-scan-running')).toHaveTextContent('A scan is already running for this AWS account.'))
    for (const b of screen.getAllByRole('button', { name: /Scan running…/ })) expect(b).toBeDisabled()
  })
  it('a 504 with no scan running after it: the existing failure toast', async () => {
    vi.mocked(toast.warning).mockReset()
    m.responses['POST /api/services/discover'] = rejectWith(504)
    await renderSettled()
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[1])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The scan didn't finish. Try again in a few minutes."))
    expect(toast.warning).not.toHaveBeenCalled()
  })
  // Review L-1: the server said busy, but the lease was released before the re-read. Still the busy
  // message (never nothing, never "Scan failed"), and no "in progress" state: the coverage says idle.
  it('a 409 busy with no scan running after the re-read: the busy message, the page stays idle', async () => {
    vi.mocked(toast.warning).mockReset()
    m.responses['POST /api/services/discover'] = rejectWith(409, { success: false, error: BUSY })
    await renderSettled()
    const reads = m.log.filter((l) => l === 'GET /api/services/coverage').length
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[1])
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(BUSY))
    expect(toast.error).not.toHaveBeenCalled()
    expect(m.log.filter((l) => l === 'GET /api/services/coverage').length).toBeGreaterThan(reads)
    await waitFor(() => { for (const b of screen.getAllByRole('button', { name: /Scan now/ })) expect(b).toBeEnabled() })
    expect(document.getElementById('infra-scan-running')).toBeNull()
  })
  // Review L-2: network down. The request got no response and the coverage re-read fails too: nothing
  // says a scan is running, so it is the normal failure, never the busy message.
  it('no response and the coverage re-read fails: the existing failure toast, never busy', async () => {
    vi.mocked(toast.warning).mockReset()
    m.responses['POST /api/services/discover'] = () => Promise.reject(Object.assign(new Error('Network Error'), { request: {} }))
    await renderSettled()
    m.responses['GET /api/services/coverage'] = () => Promise.reject(Object.assign(new Error('Network Error'), { request: {} }))
    const reads = m.log.filter((l) => l === 'GET /api/services/coverage').length
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[1])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The scan didn't finish. Try again in a few minutes."))
    expect(m.log.filter((l) => l === 'GET /api/services/coverage').length).toBeGreaterThan(reads)
    expect(toast.warning).not.toHaveBeenCalled()
  })
})

// ── PB-2 / PB-2b: the resource-limit prompt ──

describe('PB-2 / PB-2b the resource-limit prompt', () => {
  it('a 402 from GET /api/infrastructure shows it', async () => {
    m.responses['GET /api/infrastructure'] = fail(402)
    await renderSettled()
    // Multi-region PR-6 (locked P.infraOverLimit): scheduled scans continue; upgrade to scan on demand again.
    expect(screen.getByTestId('infra-limit-prompt')).toHaveTextContent("You've reached your plan's resource limit. Scheduled scans continue; upgrade your plan to scan on demand again.")
  })
  it('a 402 from Sync shows it', async () => {
    m.responses['POST /api/services/discover'] = fail(402)
    await renderSettled()
    expect(screen.queryByTestId('infra-limit-prompt')).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[1])
    expect(await screen.findByTestId('infra-limit-prompt')).toBeInTheDocument()
  })
  it('200: none; GET /api/infrastructure is read once per mount (not polled) and its body never reaches the page', async () => {
    const { container, client } = await renderSettled()
    expect(screen.queryByTestId('infra-limit-prompt')).toBeNull()
    const options = client.getQueryCache().find({ queryKey: ['infra-overview-limit', 'org-test'] })!.options as { refetchInterval?: unknown }
    expect(options.refetchInterval).toBeUndefined()
    await new Promise((r) => setTimeout(r, 300))
    expect(m.log.filter((l) => l === 'GET /api/infrastructure')).toHaveLength(1)
    expect(container.innerHTML).not.toMatch(/SENTINEL|9876/)
  })
})

// ── O-H1: the hidden cost ──

describe('O-H1 the attention order uses the priced cost (PR 2: the rule\'s figure) without showing it', () => {
  it('no cost figure in any text or attribute; the order still follows it', async () => {
    m.responses['GET /api/services'] = ok(attentionPage([
      service('cheap', { priority_severity: 'high', attention_cause: 'finding', reason: 'Issue A', cost: { kind: 'priced', amount: 1234.57, basis: 'us-east-1 list-price estimate', detail: 'x' } }),
      service('dear', { priority_severity: 'high', attention_cause: 'finding', reason: 'Issue B', cost: { kind: 'priced', amount: 4321.98, basis: 'us-east-1 list-price estimate', detail: 'x' } }),
    ]))
    m.responses['GET /api/security/account-findings'] = ok([])
    const { container } = await renderSettled()
    expect(container.innerHTML).not.toMatch(/4321|4,321|1234|1,234/)
    const rows = within(screen.getByRole('region', { name: 'What needs attention' }).querySelector('tbody')!).getAllByRole('rowheader').map((r) => r.textContent)
    expect(rows).toEqual(['Issue B', 'Issue A'])
  })
})

// ── RU-1 / RU-2 / R9: the V2 source ──

describe('RU-1 / RU-2 / R9 V2 source rules', () => {
  const dir = join(process.cwd(), 'app/(app)/infrastructure/overview')
  const sources = readdirSync(dir).filter((f) => /\.tsx?$/.test(f)).map((f) => ({ f, src: readFileSync(join(dir, f), 'utf8') }))
  it('RU-1 no per-resource cost list: not built on, nor re-implementing, largestEstimatedCosts', () => {
    for (const { f, src } of sources) expect(src, f).not.toMatch(/largestEstimatedCosts|barWidth|Largest estimated|costByResource/)
  })
  it('RU-2 no lifecycle rule re-encoded (no raw EBS states, no mapStatus-like switch, no stateLabel copy)', () => {
    for (const { f, src } of sources) {
      expect(src, f).not.toMatch(/'in-use'|'available'|unattached|mapStatus|lifecycleStateLabel|isStoppedOrPendingState|isRunningOrNormalState/)
      expect(src, f).not.toMatch(/case 'stopped'|case 'running'/)
    }
  })
  it('R9 spacing only from the 4/8/12/16/24/32 scale; one violet button per section', () => {
    const spacing = /\b-?(?:p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|gap|gap-x|gap-y|space-x|space-y)-([0-9.]+|\[[^\]]+\])/g
    for (const { f, src } of sources) {
      // Redesign R4 (founder Nov 24): plus Operational Health's container (lg:px-14, sm:py-8, lg:py-10) and the 20 px card gap.
      for (const [, value] of src.matchAll(spacing)) expect(['0', '1', '2', '3', '4', '5', '6', '8', '10', '14'], `${f}: ${value}`).toContain(value)
    }
    const at = (v: string) => sources.flatMap(({ f, src }) => [...src.matchAll(new RegExp(`\\b(?:p|px|py|gap)-${v}\\b`, 'g'))].map(() => f))
    expect(at('14')).toEqual(['InfrastructureOverviewV2.tsx'])
    expect(at('10')).toEqual(['InfrastructureOverviewV2.tsx'])
    const violetButtons = sources.flatMap(({ f, src }) => [...src.matchAll(/bg-violet-700/g)].map(() => f))
    expect(violetButtons.sort()).toEqual(['OverviewHeader.tsx', 'PlanBanners.tsx'])
  })
})

// ── PB-1: the banners match the legacy page's ──

describe('PB-1 plan banners and the limit prompt: the same text and links as the legacy page', () => {
  /** The banner holding `text`: its text and its links. */
  async function banner(text: RegExp) {
    const el = (await screen.findByText(text)).closest('div')!
    const box = el.querySelector('a') ? el : el.parentElement!
    return { text: box.textContent, hrefs: [...box.querySelectorAll('a')].map((a) => a.getAttribute('href')) }
  }
  async function both(text: RegExp) {
    vi.stubEnv('NEXT_PUBLIC_INFRA_OVERVIEW_V2', 'false')
    const legacy = renderInfrastructure()
    const off = await banner(text)
    legacy.unmount()
    vi.stubEnv('NEXT_PUBLIC_INFRA_OVERVIEW_V2', 'true')
    renderInfrastructure()
    await screen.findByRole('heading', { level: 1, name: 'Infrastructure Overview' })
    const on = await banner(text)
    return { off, on }
  }
  it('Free plan', async () => {
    m.plan = { isFree: true, isStarter: false, isPro: false, tier: 'free', lacksEntitlement: () => false }
    const { off, on } = await both(/Visibility shows EC2, EBS, RDS and S3\./)
    expect(on).toEqual(off)
    expect(on.hrefs).toEqual(['/settings/billing/upgrade'])
  })
  it('Starter plan', async () => {
    m.plan = { isFree: false, isStarter: true, isPro: false, tier: 'starter', lacksEntitlement: () => false }
    const { off, on } = await both(/Cost Control shows all 16 supported resource types\./)
    expect(on).toEqual(off)
    // Founder L-5: the button stays, relabelled "See plans", to the in-app upgrade page.
    expect(on.text).toContain('See plans')
    expect(on.text).not.toContain('Upgrade')
    expect(on.hrefs).toEqual(['/settings/billing/upgrade'])
  })
  it('the resource-limit prompt (402)', async () => {
    m.responses['GET /api/infrastructure'] = fail(402)
    const { off, on } = await both(/reached your plan's resource limit/)
    expect(on).toEqual(off)
    expect(on.text).toContain("Scheduled scans continue; upgrade your plan to scan on demand again.")
    expect(on.hrefs).toEqual(['/settings/billing/upgrade'])
  })
  it('the resource-limit prompt (402) on a billing hold: the held sentence on both pages (R21-M1, R22-N1)', async () => {
    m.plan = { ...m.plan, billingHold: true }
    m.responses['GET /api/infrastructure'] = fail(402)
    const { off, on } = await both(/reached your plan's resource limit/)
    expect(on).toEqual(off)
    expect(on.text).toContain("Scheduled scans continue; on-demand scans are paused while your payment needs attention.")
    expect(on.text).not.toMatch(/upgrade your plan/i)
    // D11 (Stage A §10 "will change"; locked mock r2.1 InfraHeld, Q4): while held the prompt offers no upgrade.
    // With no owner/admin role read here, there is no "Update billing" either: the sentence alone, on both pages.
    expect(on.text).toBe(`⚠️${"You've reached your plan's resource limit. Scheduled scans continue; on-demand scans are paused while your payment needs attention."}`)
    expect(on.hrefs).toEqual([])
  })
})

// ── P1-2: never summed, in the page ──

describe('O-K2c never summed, as rendered', () => {
  it('the Open findings tile, the attention severity line and the attention description never add the two sources', async () => {
    // Resource findings 8, open account findings 4 (sum 12); 23 resources and 2 critical/high account findings in the table (sum 25).
    m.responses['GET /api/services'] = ok(attentionPage(undefined, 23))
    await renderSettled()
    const tile = screen.getByTestId('infra-tile-findings')
    // Ruling 2 (keep rule): the big number is findings on resources; account-level findings are their own line.
    expect(within(tile).getByTestId('infra-findings-resources')).toHaveTextContent(/^8$/)
    expect(within(tile).getByTestId('infra-findings-account')).toHaveTextContent('+ 4 account-level findings (1 Critical, 1 High)')
    // Round 2 ruling: the description is the criteria sentence only; the header line carries the counts.
    const description = screen.getByTestId('infra-attention-description')
    expect(description.textContent).toBe(OVERVIEW_COPY.attentionDescription)
    const status = screen.getByTestId('infra-attention-severity')
    expect(status).toHaveTextContent('· 3 critical and high-severity on resources, 2 account-level')
    // Text node by text node, so adjacent elements ("Low 1" + "2 dismissed") don't run together into a false "12".
    const words = (el: Element) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      const parts: string[] = []
      while (walker.nextNode()) parts.push(walker.currentNode.textContent ?? '')
      return parts.join(' ')
    }
    for (const el of [tile, description, status]) {
      expect(words(el)).not.toMatch(/\b(12|25)\b/)
      expect(words(el)).not.toMatch(/total|in all|combined|altogether/i)
    }
    const region = screen.getByRole('region', { name: 'What needs attention' })
    expect(words(region)).not.toMatch(/\b25\b|in all|combined/i)
  })
})

// ── P2-1: the empty state says what is known ──

describe('the attention empty state, per source', () => {
  const none = () => { m.responses['GET /api/services'] = ok(attentionPage([])); m.responses['GET /api/security/account-findings'] = ok([]) }
  it('both loaded, nothing found: "Nothing needs review" with its scope', async () => {
    none()
    await renderSettled()
    expect(screen.getByTestId('infra-attention-empty')).toHaveTextContent('Nothing needs review from the last scan.1 of 17 regions checked · us-east-1.')
  })
  it('account findings failed: never "Nothing needs review"', async () => {
    none()
    m.responses['GET /api/security/account-findings'] = fail()
    await renderSettled()
    const region = screen.getByRole('region', { name: 'What needs attention' })
    expect(screen.getByTestId('infra-attention-empty')).toHaveTextContent(OVERVIEW_COPY.attentionEmptyAccountError)
    expect(region.textContent).not.toMatch(/Nothing needs review/)
    expect(within(region).getByRole('alert')).toHaveTextContent(OVERVIEW_COPY.accountFindingsError)
  })
  it('the resource list failed: never "Nothing needs review"; the account rows still show', async () => {
    m.responses['GET /api/services'] = fail()
    await renderSettled()
    const region = screen.getByRole('region', { name: 'What needs attention' })
    expect(region.textContent).not.toMatch(/Nothing needs review/)
    expect(within(region).getAllByRole('alert')[0]).toHaveTextContent(OVERVIEW_COPY.resourcesError)
    expect(within(region.querySelector('table')!).getAllByRole('rowheader').map((r) => r.textContent)).toEqual(['SSH open to the world', 'Console user without MFA'])
  })
  it('the resource list failed and no account findings: says which side is known', async () => {
    m.responses['GET /api/services'] = fail()
    m.responses['GET /api/security/account-findings'] = ok([])
    await renderSettled()
    expect(screen.getByTestId('infra-attention-empty')).toHaveTextContent(OVERVIEW_COPY.attentionEmptyResourceError)
  })
  it('both failed: the error card, nothing else; Retry reads both lists again', async () => {
    m.responses['GET /api/services'] = fail()
    m.responses['GET /api/security/account-findings'] = fail()
    const { client } = await renderSettled()
    const region = screen.getByRole('region', { name: 'What needs attention' })
    expect(within(region).getByRole('alert')).toHaveTextContent(OVERVIEW_COPY.attentionError)
    expect(region.textContent).not.toMatch(/Nothing needs review/)
    const n = m.log.length
    fireEvent.click(within(region).getByRole('button', { name: /Retry/ }))
    await settled(client)
    expect(m.log.slice(n).sort()).toEqual(['GET /api/security/account-findings', 'GET /api/services'])
  })
})

// ── O-AC in the page ──

describe('O-AC the alarm line, as rendered', () => {
  it('exactly the constant and its link: no count, no percent', async () => {
    await renderSettled()
    const line = screen.getByTestId('infra-checked-alarms')
    expect(line.textContent).toBe(`${OVERVIEW_COPY.alarmsName}${OVERVIEW_COPY.alarmsDetail} · ${OVERVIEW_COPY.alarmsLink}Not shown here`)
    expect((line.textContent ?? '').replace(/\bEC2\b/g, '')).not.toMatch(/[0-9%]/)
    expect(within(line).getByRole('link', { name: OVERVIEW_COPY.alarmsLink })).toHaveAttribute('href', '/observability/alert-history')
  })
})

// ── P2-3: polling, observed ──

describe('polling, observed on a fake clock', () => {
  /** Timers faked from the start (Date included), advancing with real time so the waits still work. */
  async function withFakeClock(run: () => Promise<void>) {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true, now: NOW })
    try { await run() } finally {
      focusManager.setFocused(undefined)
      vi.useRealTimers()
      vi.useFakeTimers({ toFake: ['Date'], now: NOW })
    }
  }
  it('no scan running: nothing is requested again over 5 minutes', async () => {
    await withFakeClock(async () => {
      const { client } = await renderSettled()
      const n = m.log.length
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      await settled(client)
      expect(m.log.slice(n)).toEqual([])
    })
  })
  it('a scan running: only coverage, once a minute; nothing while the tab is hidden', async () => {
    m.responses['GET /api/services/coverage'] = ok(coverage({ scan_in_progress: { since: hoursAgo(0.25) } }))
    await withFakeClock(async () => {
      const { client } = await renderSettled()
      const n = m.log.length
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
      await settled(client)
      expect(m.log.slice(n)).toEqual(Array(5).fill('GET /api/services/coverage'))
      focusManager.setFocused(false)
      const hidden = m.log.length
      await vi.advanceTimersByTimeAsync(3 * 60_000)
      expect(m.log.slice(hidden)).toEqual([])
    })
  })
  it('every V2 query: only coverage has a refetch interval; none refetches on focus', async () => {
    const { client } = await renderSettled()
    const queries = client.getQueryCache().getAll()
    expect(queries.map((q) => q.queryKey[0]).sort()).toEqual([
      'account-security-findings', 'billing-summary', 'cost-recommendations-stats', 'infra-overview-attention', 'infra-overview-limit',
      'platform-cost-summary', 'services-coverage', 'services-stats',
    ])
    // Multi-region PR-6 (G-7): the billing summary is registered but read on stored Free only; this plan is Pro.
    const billing = queries.find((q) => q.queryKey[0] === 'billing-summary')!
    expect(billing.state.dataUpdateCount + billing.state.errorUpdateCount).toBe(0)
    expect(m.calls.some((c) => c.endpoint === 'GET /api/stripe/subscription')).toBe(false)
    for (const q of queries) {
      const o = q.options as { refetchInterval?: unknown; refetchOnWindowFocus?: unknown }
      if (q.queryKey[0] === 'services-coverage') expect(typeof o.refetchInterval).toBe('function')
      else expect(o.refetchInterval, String(q.queryKey[0])).toBeUndefined()
      expect(o.refetchOnWindowFocus, String(q.queryKey[0])).toBe(false)
    }
  })
  it('account findings are read in full: getActive() with no limit', async () => {
    await renderSettled()
    expect(m.calls.filter((c) => c.endpoint === 'GET /api/security/account-findings').map((c) => c.args)).toEqual([[]])
  })
})

// ── P1-1: share, as rendered ──

describe('cost by service share, as rendered', () => {
  it('one decimal for display; the raw ratio never printed', async () => {
    m.responses['GET /api/platform/costs/summary'] = ok(billedSummary({ amount: 300, top: [
      { service: 'EC2', amount: 100, sharePercent: 100 / 3 },
      { service: 'KMS', amount: 0.12, sharePercent: 0.04 },
    ] }))
    await renderSettled()
    const table = screen.getByRole('region', { name: 'Cost by AWS service' }).querySelector('table')!
    const shares = [...table.querySelectorAll('tbody tr')].map((tr) => tr.lastElementChild!.textContent)
    expect(shares).toEqual(['33.3%', '<0.1%', ''])
    expect(table.textContent).not.toMatch(/33\.33/)
  })
})

// ── P2-7: the reason line wraps on a phone ──

describe('the header status line', () => {
  it('wraps on a phone (no truncation); the old status headline and "Top:" line are gone', async () => {
    await renderSettled()
    const classes = screen.getByTestId('infra-header-status').className.split(' ')
    expect(classes).toContain('flex-wrap')
    expect(classes.some((c) => /truncate/.test(c))).toBe(false)
    expect(screen.queryByTestId('infra-status-reason')).toBeNull()
    expect(document.body.textContent).not.toMatch(/Top: |findings need review/)
  })
})

// ── PR 3d-2: wording and links (D1, D2, D4, D5, D7) ──

describe('PR 3d-2 wording and links', () => {
  const linkTo = (name: string) => screen.getAllByRole('link', { name }).map((a) => a.getAttribute('href'))

  it('D1: "See ownership in Services & Ownership →" and "All N resources →" to /services; "Assign owners", the Owned tile and the footer are gone', async () => {
    await renderSettled()
    expect(linkTo('See ownership in Services & Ownership →')).toEqual(['/services'])
    expect(linkTo('All 9 resources →')).toEqual(['/services'])
    expect(document.body.textContent).not.toMatch(/Assign owners|Review ownership|Open Services & Ownership|Owned resources|unowned/i)
    const card = screen.getByRole('region', { name: 'Ownership' })
    expect(within(card).getByTestId('infra-ownership-no-owner-tag')).toHaveTextContent('3No owner tag')
    expect(within(card).getByTestId('infra-ownership-unknown')).toHaveTextContent("0Tags couldn't be read")
  })

  it('D2: the discovery button and toast say "scan" with Services\' counts; no "Sync" anywhere on the page', async () => {
    m.responses['POST /api/services/discover'] = ok({ discovered: 9, updated: 4, errors: [], warnings: [], message: 'ok' })
    await renderSettled()
    expect(screen.getAllByRole('button', { name: /Scan now/ })).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: /Scan now/ })[0])
    await screen.findByText('Scan finished')
    expect(toast.success).toHaveBeenCalledWith('Scan finished — 9 new · 4 updated')
    expect(document.body.textContent).not.toMatch(/sync/i)
  })

  it('D4 + D5: the shared needs-attention sentence, the account-level note under it, and the account rows still listed', async () => {
    await renderSettled()
    expect(screen.getByTestId('infra-attention-description').textContent).toBe(
      'Critical and high findings, cost recommendations estimated at $100/mo or more, and stopped, degraded or failed resources.',
    )
    expect(screen.getByTestId('infra-attention-account-note').textContent).toBe(
      'This list also includes account-level findings (IAM, security groups). The Services count covers resources only.',
    )
    // The account rows stay (D5 a; R10 rejected), next to the resource rows; the row label is unchanged.
    const section = screen.getByRole('region', { name: 'What needs attention' })
    expect(within(section).getAllByText('SSH open to the world').length).toBeGreaterThan(0)
    expect(within(section).getAllByText('Console user without MFA').length).toBeGreaterThan(0)
    expect(OVERVIEW_COPY.costRowLabel).toBe('Cost · ≥ $100/mo est.')
  })

  it('D7: "View all {n}" opens Services with Needs attention selected', async () => {
    m.responses['GET /api/services'] = ok(attentionPage(undefined, 40))
    await renderSettled()
    expect(linkTo('View all 40 in Services & Ownership →')).toEqual(['/services?show=needs_attention'])
  })

  it('FD-1 (multi-region PR-1 follow-up): "View all {n} · {k} from an earlier scan →" when k of the rows it opens are from an earlier scan', async () => {
    const page = attentionPage(undefined, 40)
    m.responses['GET /api/services'] = ok({ ...page, counts: { ...page.counts, from_earlier_scan: 3 } })
    await renderSettled()
    expect(linkTo('View all 40 · 3 from an earlier scan →')).toEqual(['/services?show=needs_attention'])
    expect(screen.queryByRole('link', { name: /^View all 40 in Services & Ownership/ })).toBeNull()
  })

  it('FD-1: k = 0 (the field present and 0, or absent) leaves the link exactly as before', async () => {
    const page = attentionPage(undefined, 40)
    m.responses['GET /api/services'] = ok({ ...page, counts: { ...page.counts, from_earlier_scan: 0 } })
    await renderSettled()
    expect(linkTo('View all 40 in Services & Ownership →')).toEqual(['/services?show=needs_attention'])
    expect(document.body.textContent).not.toContain('from an earlier scan')
  })

  it('FD-1 / review RR10: exactly one row from an earlier scan (k = 1) reads "View all {n} · 1 from an earlier scan →"', async () => {
    const page = attentionPage(undefined, 40)
    m.responses['GET /api/services'] = ok({ ...page, counts: { ...page.counts, from_earlier_scan: 1 } })
    await renderSettled()
    expect(linkTo('View all 40 · 1 from an earlier scan →')).toEqual(['/services?show=needs_attention'])
    expect(screen.queryByRole('link', { name: /^View all 40 in Services & Ownership/ })).toBeNull()
  })

  it('review RR-M1: OFF state, a row from an earlier scan is labelled and its Review shows its own last-seen time, never the latest scan\'s', async () => {
    const lastSeen = '2026-09-01T08:00:00Z'
    m.responses['GET /api/services/coverage'] = ok(coverage({ earlier_regions: [{ region: 'eu-west-1', resources: 1, last_success_at: lastSeen, former_home: false }] }))
    const old = service('old-db', { type: 'rds', aws_region: 'eu-west-1', priority_severity: 'critical', attention_cause: 'finding', reason: 'RDS instance is publicly accessible', last_seen_at: lastSeen, from_earlier_scan: true })
    const page = attentionPage([old, ...attentionPage().services], 7)
    m.responses['GET /api/services'] = ok({ ...page, counts: { ...page.counts, from_earlier_scan: 1 } })
    await renderSettled()
    const table = screen.getByRole('region', { name: 'What needs attention' }).querySelector('table')!
    // The label on exactly that row, as the Services list shows it.
    const labels = within(table).getAllByTestId('from-earlier-scan')
    expect(labels).toHaveLength(1)
    expect(labels[0]).toHaveTextContent('from an earlier scan')
    const oldButton = within(table).getByRole('button', { name: 'Review old-db' })
    expect(oldButton.closest('tr')).toContainElement(labels[0])
    fireEvent.click(oldButton)
    const detail = document.getElementById(oldButton.getAttribute('aria-controls')!)!
    expect(detail).toHaveTextContent('Found on the scan that finished Sep 1')
    expect(detail).toHaveTextContent('September 1, 2026 at 8:00:00 AM UTC')
    expect(detail).not.toHaveTextContent('today')
    expect(detail).not.toHaveTextContent('October 23, 2026')
    // An in-scope row is exactly as before: no label, the latest scan's time.
    fireEvent.click(oldButton)
    const inScope = within(table).getByRole('button', { name: 'Review db-prod' })
    expect(inScope.closest('tr')!.querySelector('[data-testid="from-earlier-scan"]')).toBeNull()
    fireEvent.click(inScope)
    const inScopeDetail = document.getElementById(inScope.getAttribute('aria-controls')!)!
    expect(inScopeDetail).toHaveTextContent('Found on the scan that finished today, 1:00 PM')
  })

  it('RC-M1: OFF state, the critical "RDP open to the world" security-group finding in eu-west-1 from an earlier scan is labelled in What needs attention; the severity line still counts only the current findings; an in-scope finding has no label', async () => {
    const lastSeen = '2026-09-01T08:00:00Z'
    m.responses['GET /api/services/coverage'] = ok(coverage({ earlier_regions: [{ region: 'eu-west-1', resources: 1, last_success_at: lastSeen, former_home: false }] }))
    const rdp = { ...ACCOUNT_FINDINGS[0], id: 'sg-rdp', finding_key: 'sg-rdp', resource_identifier: 'sg-rdp', region: 'eu-west-1', title: 'RDP open to the world', recommendation: 'Restrict port 3389', last_seen_at: lastSeen, from_earlier_scan: true as const }
    m.responses['GET /api/security/account-findings'] = ok([rdp, ...ACCOUNT_FINDINGS])
    await renderSettled()
    const section = screen.getByRole('region', { name: 'What needs attention' })
    const table = section.querySelector('table')!
    const labels = within(table).getAllByTestId('from-earlier-scan')
    expect(labels).toHaveLength(1)
    expect(labels[0]).toHaveTextContent(/^from an earlier scan$/)
    const rdpRow = labels[0].closest('tr')!
    expect(rdpRow).toHaveTextContent('RDP open to the world')
    expect(rdpRow).toHaveTextContent('eu-west-1')
    // The phone list says so too.
    const phone = [...section.querySelectorAll('li')].filter((li) => li.textContent?.includes('RDP open to the world'))
    expect(phone).toHaveLength(1)
    expect(within(phone[0]).getByTestId('from-earlier-scan')).toHaveTextContent('from an earlier scan')
    // The in-scope security-group finding: no label.
    const sshRow = [...table.querySelectorAll('tr')].find((tr) => tr.textContent?.includes('SSH open to the world'))!
    expect(sshRow.querySelector('[data-testid="from-earlier-scan"]')).toBeNull()
    // OD-5: the counts leave it out; they are the ones the same page shows without it.
    expect(screen.getByTestId('infra-attention-severity')).toHaveTextContent('· 3 critical and high-severity on resources, 2 account-level')
    expect(screen.getByTestId('infra-findings-account')).toHaveTextContent('+ 4 account-level findings (1 Critical, 1 High)')
  })

  it('RC-M1: another workspace (nothing from an earlier scan): the same findings show no earlier-scan label anywhere', async () => {
    const rdp = { ...ACCOUNT_FINDINGS[0], id: 'sg-rdp', finding_key: 'sg-rdp', resource_identifier: 'sg-rdp', region: 'eu-west-1', title: 'RDP open to the world' }
    m.responses['GET /api/security/account-findings'] = ok([rdp, ...ACCOUNT_FINDINGS])
    await renderSettled()
    expect(screen.queryAllByTestId('from-earlier-scan')).toHaveLength(0)
    expect(document.body.textContent).not.toContain('from an earlier scan')
    // Counted as before (two critical account findings now).
    expect(screen.getByTestId('infra-attention-severity')).toHaveTextContent('· 3 critical and high-severity on resources, 3 account-level')
  })

  it('D7: the notice\'s one region link reads "Region coverage →" to the card, with the Services V2 and M6 flags on; "View regions" is gone', async () => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
    vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'true')
    const denied = coverage({ region_status: coverage().region_status!.map((r) => (r.home ? { ...r, status: 'denied' } : r)), home_only_coverage: { regions_total: 17, regions_checked: 0 } })
    m.responses['GET /api/services/coverage'] = ok(denied)
    await renderSettled()
    const notice = screen.getByTestId('infra-region-notice')
    expect(notice).toHaveTextContent("us-east-1 couldn't be checked. AWS refused DevControl's read role there. Resources found earlier stay listed until a complete scan.")
    expect(linkTo('Region coverage →')).toEqual(['/services#region-coverage'])
    expect(document.body.textContent).not.toMatch(/View regions/)
  })

  it('every region the scan covers checked: no notice, so no region link', async () => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
    vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'true')
    await renderSettled()
    expect(screen.queryByTestId('infra-region-notice')).toBeNull()
    expect(screen.queryAllByRole('link', { name: 'Region coverage →' })).toHaveLength(0)
  })

  it('D7 negative: with the M6 flag off there is no region link (no card to land on), as before', async () => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
    vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'false')
    await renderSettled()
    expect(screen.queryAllByRole('link', { name: 'Region coverage →' })).toHaveLength(0)
  })
})

// ── PR2: the not-connected (no AWS account) state ──

describe('PR2 not connected', () => {
  const FREE = { isFree: true, isStarter: false, isPro: false, tier: 'free', lacksEntitlement: () => false }

  it('no account: subtitle kept, outlined header button, the shared card; no Upgrade banner, What we checked or bare status line', async () => {
    m.plan = FREE
    noAccount()
    await renderSettled()
    expect(screen.getByText(OVERVIEW_COPY.subtitle)).toBeInTheDocument()
    const header = screen.getByRole('banner')
    expect(within(header).getByRole('link', { name: 'Connect AWS account' })).toHaveAttribute('href', '/connect-aws')
    expect(within(header).getByTestId('connect-aws-header-button')).toBeInTheDocument()
    const card = screen.getByTestId('not-connected-card')
    expect(within(card).getByRole('heading', { level: 2, name: 'No AWS account connected' })).toBeInTheDocument()
    expect(within(card).getAllByRole('link')).toHaveLength(1)
    // The card's only text: its heading and its button.
    expect(card.textContent).toBe('No AWS account connectedConnect AWS account')
    expect(screen.queryByTestId('infra-free-banner')).toBeNull()
    expect(screen.queryByRole('link', { name: /Upgrade/ })).toBeNull()
    expect(screen.queryByRole('heading', { name: 'What we checked' })).toBeNull()
    expect(screen.queryByText('No AWS account connected.')).toBeNull()
    expect(screen.getAllByText('No AWS account connected')).toHaveLength(1)
  })

  it('connected: unchanged (Scan now, the plan banner, What we checked; no card, no Connect button)', async () => {
    m.plan = FREE
    connected()
    await renderSettled()
    expect(screen.getAllByRole('button', { name: /Scan now/ }).length).toBeGreaterThan(0)
    expect(screen.getByTestId('infra-free-banner')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'What we checked' })).toBeInTheDocument()
    expect(screen.queryByTestId('not-connected-card')).toBeNull()
    expect(screen.queryByTestId('connect-aws-header-button')).toBeNull()
    expect(screen.queryByTestId('connection-loading')).toBeNull()
  })

  it('coverage loading: grey blocks only under the title and subtitle (no card, banner, button or claim)', async () => {
    m.plan = FREE
    connected()
    m.responses['GET /api/services/coverage'] = never
    await renderSettled(1)
    expect(screen.getByTestId('connection-loading')).toBeInTheDocument()
    expect(screen.getByTestId('connection-loading-tiles').children).toHaveLength(4)
    expect(screen.getByTestId('header-action-loading')).toBeInTheDocument()
    expect(screen.queryByTestId('infra-free-banner')).toBeNull()
    expect(screen.queryByTestId('not-connected-card')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull()
  })

  it('coverage failed: neither state; today\'s page (no card, no Connect button)', async () => {
    connected()
    m.responses['GET /api/services/coverage'] = fail()
    await renderSettled()
    expect(screen.queryByTestId('not-connected-card')).toBeNull()
    expect(screen.queryByTestId('connect-aws-header-button')).toBeNull()
    expect(screen.queryByTestId('connection-loading')).toBeNull()
  })
})

// ── Redesign item 3: the ⓘ behind the savings card's one line ──

describe('the savings ⓘ', () => {
  it('is a focusable button described by its tooltip; focus opens it, Escape closes it; it holds the moved sentences', async () => {
    await renderSettled()
    const tile = screen.getByTestId('infra-tile-savings')
    const button = within(tile).getByRole('button', { name: 'More about Possible savings' })
    const tip = document.getElementById(button.getAttribute('aria-describedby')!)!
    expect(tip).toHaveAttribute('role', 'tooltip')
    expect(tip.dataset.open).toBe('false')
    button.focus()
    expect(document.activeElement).toBe(button)
    await waitFor(() => expect(tip.dataset.open).toBe('true'))
    expect(tip.textContent).toContain('Estimated savings: $123.45/month.')
    expect(tip.textContent).toContain(OVERVIEW_COPY.savingsSource)
    fireEvent.keyDown(button, { key: 'Escape' })
    await waitFor(() => expect(tip.dataset.open).toBe('false'))
    // The card itself shows the one line.
    expect(within(tile).getByTestId('infra-tile-savings-line')).toHaveTextContent('DevControl estimate · 3 open opportunities')
  })
})

// ── Round 3 (founder, Nov 24): the Ownership links follow the sentence ──

describe('the Ownership links', () => {
  it('sit right after the sentence, never pinned to the card bottom', async () => {
    await renderSettled()
    const card = screen.getByRole('region', { name: 'Ownership' })
    const links = within(card).getByTestId('infra-ownership-all').parentElement!
    expect(links.className.split(' ')).not.toContain('mt-auto')
    expect(links.previousElementSibling).toBe(within(card).getByTestId('infra-ownership-sentence'))
  })
})
