/**
 * Fargate spend UI on the Costs page (founder LOCKED v2 rulings, Dec 4; mock fargate-spend/project). The real page
 * is rendered against fixture answers, and every request to GET /api/platform/costs/fargate is counted (through
 * the app's API client, and through fetch in case anything bypasses it).
 *
 *   - one test per state of States.dc.html (A–I) and the opened desktop card (Main.dc.html);
 *   - request counts: page load 0; click 1; collapse + expand 0 more; 503 hidden and 0 more; 502 failed, 0 retries;
 *     no refetch on focus, reconnect or invalidation;
 *   - never "$0" for null totals, not-reported days or hidden rows; Spot folded into Other Fargate charges;
 *   - Other ECS and ECS-not-Fargate never in the Fargate total; nothing joins the rows to the net;
 *   - the capability bit off: no card, no link, 0 requests.
 * All figures, names and IDs are fixtures, not production data.
 */
import { cloneElement } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
// Whole-page renders: the default 5 s is too close on a loaded machine (seen in the mutant runs).
vi.setConfig({ testTimeout: 20_000 })
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
const m = vi.hoisted(() => ({ demo: false, connection: 'connected' as string }))
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return { ...actual, ResponsiveContainer: ({ children }: { children: React.ReactElement<{ width?: number; height?: number }> }) => cloneElement(children, { width: 600, height: 240 }) }
})
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider, focusManager, onlineManager } from '@tanstack/react-query'
import CostsPage from '../page'
import { expectNoMoneyZero } from '@/lib/__tests__/support/no-money-zero'
import { EXTRA_ROWS, MAIN, NO_FARGATE_USAGE, NO_FARGATE_USAGE_EC2_ONLY, NO_FARGATE_USAGE_OTHER_ECS_ONLY, NO_SPEND, NOTHING_REPORTED, SPOT, UPDATING_ONLY_X86, trendWithEcs } from './fargate-fixtures'

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ isPro: true }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => m.demo }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))

const FARGATE_URL = '/api/platform/costs/fargate'
const mockApiGet = vi.fn()
vi.mock('@/lib/api', () => ({ default: { get: (...a: unknown[]) => mockApiGet(...a) }, handleApiResponse: (r: any) => r.data.data }))
const mockGetCostSummary = vi.fn()
vi.mock('@/lib/services/platform-stats.service', () => ({ platformStatsService: { getCostSummary: () => mockGetCostSummary() } }))
vi.mock('@/lib/services/cost-recommendations.service', () => ({
  costRecommendationsService: {
    getStats: async () => ({ totalRecommendations: 0, activeRecommendations: 0, totalPotentialSavings: 0, potentialSavingsByResourceType: {}, potentialSavingsCeiling: 0, potentialSavingsCeilingByResourceType: {}, estimatedFindings: 0, unestimatedFindings: 0, bySeverity: { high: 0, medium: 0, low: 0 } }),
    getAll: async () => [],
    getAnalysisRuns: async () => [],
    getOptimizationRules: async () => ({ rules: [], summary: { totalRules: 0, implementedCount: 0, plannedCount: 0, services: [] } }),
  },
}))
vi.mock('@/lib/services/aws-resources.service', () => ({ awsResourcesService: { getDiscoveryJobs: async () => [] } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'a', status: 'active' }], connection: m.connection }) } }))
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: async () => ({ account: { connected: true, status: 'active', home_region: 'xx-test-1' } }) } }))
vi.mock('@/lib/services/nl-query.service', () => ({ nlQueryService: { executeQuery: vi.fn() } }))

const NOW = new Date('2026-12-04T15:00:00.000Z')

function summary(extra: Record<string, unknown> = { fargateSpendBreakdown: true }) {
  return {
    spend: { state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: '2026-12-04T09:00:00.000Z', coverage: null, reason: null, data: { amount: 612.4, basis: 'billed_month_to_date', lastDayInProgress: true } },
    monthOverMonth: { state: 'unavailable', source: 'DevControl month-over-month comparison', provenance: 'derived', asOf: null, coverage: null, reason: 'placeholder', data: null },
    ...extra,
  }
}

/** The answer GET /costs/fargate gives next: a body (200), an HTTP error status, or a promise to resolve later. */
type Answer = { body: unknown } | { status: number; code?: string } | { pending: Promise<unknown> }
let answers: Answer[] = []
const ok = (data: unknown) => ({ body: { success: true, data } })
const fargateCalls = () => mockApiGet.mock.calls.filter(([url]) => url === FARGATE_URL).length + (vi.mocked(fetch).mock?.calls ?? []).filter(([url]) => String(url).includes('/costs/fargate')).length

function newClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}
function renderPage(client = newClient()) {
  const utils = render(<QueryClientProvider client={client}><CostsPage /></QueryClientProvider>)
  return { client, ...utils }
}
/** The page has settled: the trend, the summary and the connection are in. */
async function settled(loaded: () => Promise<unknown> = () => screen.findByTestId('drivers-total')) {
  await loaded()
  await waitFor(() => expect(screen.getByTestId('header-status-chip')).toBeTruthy())
  await waitFor(() => expect(mockGetCostSummary).toHaveBeenCalled())
  await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
}
const card = () => screen.queryByTestId('fargate-card')
const link = () => screen.queryByTestId('fargate-drivers-link')
async function openCard() {
  fireEvent.click(await screen.findByRole('button', { name: 'Show the Fargate split' }))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  m.demo = false
  m.connection = 'connected'
  answers = []
  mockGetCostSummary.mockResolvedValue(summary())
  mockApiGet.mockImplementation(async (url: string) => {
    if (url !== FARGATE_URL) return new Promise(() => {})
    const next = answers.shift()
    if (!next) throw new Error('unexpected extra request')
    if ('pending' in next) return { data: await next.pending }
    if ('status' in next) throw Object.assign(new Error(`HTTP ${next.status}`), { response: { status: next.status, data: { success: false, ...(next.code ? { code: next.code } : {}) } } })
    return { data: next.body }
  })
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: trendWithEcs() }) }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('A · default: collapsed, 0 extra requests', () => {
  it('shows the title, the ECS figure the page already has, the button and the one-request disclosure; the Cost drivers link; no request', async () => {
    renderPage()
    await settled()
    const c = await screen.findByTestId('fargate-card')
    expect(c.getAttribute('data-state')).toBe('collapsed')
    expect(c.id).toBe('fargate')
    expect(within(c).getByRole('heading', { name: 'Fargate (ECS) this month' })).toBeTruthy()
    expect(within(c).getByText('ECS so far this month: $371.55. See how much of it is Fargate vCPU, memory and storage.')).toBeTruthy()
    expect(within(c).getByRole('button', { name: 'Show the Fargate split' })).toBeTruthy()
    expect(within(c).getByText('Makes 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours.')).toBeTruthy()
    // The one new link in Cost drivers, jumping to the card.
    const a = link()!
    expect(a.textContent).toBe('ECS: see the Fargate split ↓')
    expect(a.getAttribute('href')).toBe('#fargate')
    expect(within(screen.getByTestId('costs-bottom-row')).getByTestId('fargate-drivers-link')).toBe(a)
    // Page load: 0 calls to /costs/fargate.
    expect(fargateCalls()).toBe(0)
  })

  it('the card is under the bottom row, full width, not inside it', async () => {
    renderPage()
    await settled()
    const row = screen.getByTestId('costs-bottom-row')
    const c = await screen.findByTestId('fargate-card')
    expect(row.contains(c)).toBe(false)
    expect(row.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(row.nextElementSibling).toBe(c)
  })

  it('the Cost drivers link only jumps: following it makes no request', async () => {
    renderPage()
    await settled()
    fireEvent.click(link()!)
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(fargateCalls()).toBe(0)
    expect(card()!.getAttribute('data-state')).toBe('collapsed')
  })

  it('7D later in the month: the figure comes from the page\'s own cached 30D entry, still no new request of any kind', async () => {
    renderPage()
    await settled()
    const trendCalls = vi.mocked(fetch).mock.calls.length
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: trendWithEcs().slice(-8) }) } as Response)
    fireEvent.click(screen.getByRole('button', { name: '7D' }))
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBe(trendCalls + 1)) // the page's own 7D read, as before
    await waitFor(() => expect(screen.getByTestId('trend-window').textContent).toMatch(/^7 days/))
    expect(within(card()!).getByText(/ECS so far this month: \$371\.55\./)).toBeTruthy()
    // The 30D entry was read once, at page load; the figure didn't ask for it again.
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes('range=30d'))).toHaveLength(1)
    expect(fargateCalls()).toBe(0)
  })
})

describe('B · loading, then the opened card (Main.dc.html)', () => {
  it('click = exactly 1 request; loading while it runs', async () => {
    let resolve!: (v: unknown) => void
    answers = [{ pending: new Promise((r) => { resolve = r }) }]
    renderPage()
    await settled()
    await openCard()
    const c = await screen.findByTestId('fargate-card')
    expect(c.getAttribute('data-state')).toBe('loading')
    expect(within(c).getByRole('heading', { name: 'Fargate (ECS) this month' })).toBeTruthy()
    expect(within(c).getByText('Loading from AWS Cost Explorer…')).toBeTruthy()
    expect(c.getAttribute('aria-busy')).toBe('true')
    expectNoMoneyZero(c.textContent)
    expect(fargateCalls()).toBe(1)
    await act(async () => { resolve({ success: true, data: MAIN }) })
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    expect(fargateCalls()).toBe(1)
  })

  it('opened desktop data: every string and figure of the mock', async () => {
    answers = [ok(MAIN)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    const c = card()!
    const t = within(c)
    expect(t.getByRole('heading', { name: 'Fargate (ECS) · December 2026' })).toBeTruthy()
    expect(t.getByTestId('fargate-billed-by-aws').textContent).toBe('Billed by AWS')
    expect(t.getByTestId('fargate-freshness').textContent).toBe('AWS data through Dec 2 (final) · Dec 3 still updating · Dec 4 not reported yet')
    expect(t.getByText("From Cost Explorer, this AWS account. Account level: DevControl can't split this by service or task.")).toBeTruthy()
    expect(t.getAllByRole('button', { name: 'Collapse breakdown' }).length).toBeGreaterThan(0)
    expect(t.getByText('Fargate usage breakdown')).toBeTruthy()
    expect(t.getByText('Before credits, refunds and Savings Plans')).toBeTruthy()
    expect(t.getByTestId('fargate-usage-total').textContent).toBe('$412.37')
    expect(t.getAllByText('so far, includes Dec 3')).toHaveLength(2)
    const rows = ['vcpu', 'memory', 'ephemeral_storage', 'other_fargate'].map((k) => t.getByTestId(`fargate-row-${k}`))
    expect(rows.map((r) => within(r).getByTestId('fargate-row-amount').textContent)).toEqual(['$298.14', '$96.02', '$6.40', '$11.81'])
    expect(rows.map((r) => r.textContent!.split('$')[0])).toEqual(['vCPU', 'Memory', 'Extra ephemeral storage', 'Other Fargate charges'])
    // Bars: each row's share of the Fargate usage total (72% · 23% · 2% · 3% in the mock).
    expect(rows.map((r) => Math.round(parseFloat((within(r).getByTestId('fargate-bar') as HTMLElement).style.width)))).toEqual([72, 23, 2, 3])
    const other = t.getByTestId('fargate-other-fargate-names')
    expect(other.querySelector('summary')!.textContent).toBe("2 Fargate usage types DevControl doesn't recognise yet")
    expect(within(other).getAllByTestId('fargate-usage-type-name').map((n) => n.parentElement!.textContent)).toEqual(['USE1-Fargate-Example-A-Hours · $9.20', 'USE1-Fargate-Example-B-Hours · $2.61'])
    expect(t.getByTestId('fargate-architecture').textContent).toBe('vCPU and memory: x86 82% · ARM 18%')
    const net = t.getByTestId('fargate-net')
    expect(within(net).getByText('Total ECS net cost')).toBeTruthy()
    expect(within(net).getByText('After credits, refunds and Savings Plans')).toBeTruthy()
    expect(within(net).getByTestId('fargate-net-total').textContent).toBe('$371.55')
    expect(within(net).getByText("A different basis from the Fargate usage breakdown. The two aren't meant to add up or reconcile.")).toBeTruthy()
    const otherEcs = t.getByTestId('fargate-row-other_ecs')
    expect(within(otherEcs).getByText('Other ECS charges')).toBeTruthy()
    expect(within(otherEcs).getByText('· not recognised yet, not counted as Fargate')).toBeTruthy()
    expect(within(otherEcs).getByText('Not recognised yet, not counted as Fargate')).toBeTruthy() // the phone line (shown below sm)
    expect(within(otherEcs).getByTestId('fargate-row-amount').textContent).toBe('$2.10')
    expect(within(otherEcs).getByTestId('fargate-other-ecs-names').querySelector('summary')!.textContent).toBe("1 ECS usage type DevControl doesn't recognise yet")
    expect(t.queryByTestId('fargate-row-ecs_not_fargate')).toBeNull()
    expect(t.queryByTestId('fargate-row-windows_os_license')).toBeNull()
    expect(t.getByTestId('fargate-footer').textContent).toBe('Both totals include Dec 3, which AWS may still change. No amount is shown for Dec 4.Loaded on request: 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours')
    expectNoMoneyZero(c.textContent)
    expect(fargateCalls()).toBe(1)
  })

  it('nothing joins the rows to the net: no arrow, no "=", no "matches Cost drivers", no "total of"', async () => {
    answers = [ok(MAIN)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    const text = card()!.textContent!
    for (const joiner of ['→', '⇒', '->', '=', '+', 'matches', 'Cost drivers', 'reconciles to', 'adds up to']) expect(text).not.toContain(joiner)
    // The net box is its own element, not inside the usage column.
    expect(screen.getByTestId('fargate-usage').contains(screen.getByTestId('fargate-net'))).toBe(false)
  })
})

describe('request counts', () => {
  it('collapse then expand = 0 more requests; the loaded data is reused', async () => {
    answers = [ok(MAIN)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse breakdown' })[0])
    expect(card()!.getAttribute('data-state')).toBe('collapsed')
    await openCard()
    expect(card()!.getAttribute('data-state')).toBe('opened')
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse breakdown' })[1]) // the phone one
    await openCard()
    expect(screen.getByTestId('fargate-usage-total').textContent).toBe('$412.37')
    expect(fargateCalls()).toBe(1)
  })

  it('no refetch on window focus, reconnect, or an invalidation of every query', async () => {
    answers = [ok(MAIN)]
    const { client } = renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    await act(async () => {
      focusManager.setFocused(false); focusManager.setFocused(true)
      onlineManager.setOnline(false); onlineManager.setOnline(true)
      window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('online'))
      await client.invalidateQueries()
      await client.refetchQueries({ type: 'active' })
      await new Promise((r) => setTimeout(r, 30))
    })
    expect(fargateCalls()).toBe(1)
    expect(card()!.getAttribute('data-state')).toBe('opened')
  })

  it('leaving the page and coming back in the same session: collapsed again, and showing reuses the answer (0 requests)', async () => {
    answers = [ok(MAIN)]
    const { client, unmount } = renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    unmount()
    renderPage(client)
    await settled()
    expect(card()!.getAttribute('data-state')).toBe('collapsed')
    await openCard()
    expect(card()!.getAttribute('data-state')).toBe('opened')
    expect(fargateCalls()).toBe(1)
  })
})

describe('C · nothing reported yet (the 1st)', () => {
  it('totals null: "AWS hasn\'t reported any December days yet.", no figure, never $0', async () => {
    answers = [ok(NOTHING_REPORTED)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('nothing-reported'))
    const c = card()!
    expect(within(c).getByRole('heading', { name: 'Fargate (ECS) this month' })).toBeTruthy()
    expect(within(c).getByText("AWS hasn't reported any December days yet.")).toBeTruthy()
    expect(c.textContent).not.toMatch(/\$/)
    expectNoMoneyZero(c.textContent)
    expect(fargateCalls()).toBe(1)
  })
})

describe('D · no Fargate spend (founder pick: no card)', () => {
  it('lineItems 0 with reported days: the card and the link go away', async () => {
    answers = [ok(NO_SPEND)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()).toBeNull())
    expect(link()).toBeNull()
    expect(fargateCalls()).toBe(1)
  })
})

describe('E · Spot-like names fold into Other Fargate charges', () => {
  it('the unverified buckets\' amount lands in Other Fargate charges; no Spot row, label, share or split renders', async () => {
    answers = [ok(SPOT)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    const c = card()!
    const other = within(c).getByTestId('fargate-row-other_fargate')
    expect(within(other).getByTestId('fargate-row-amount').textContent).toBe('$66.01') // 11.81 + 50.00 + 4.20
    expect(within(other).getByTestId('fargate-other-fargate-names').querySelector('summary')!.textContent).toBe("4 Fargate usage types DevControl doesn't recognise yet")
    // The Fargate total is unchanged by the fold (the API's fargateUsage).
    expect(within(c).getByTestId('fargate-usage-total').textContent).toBe('$466.57')
    // Rows: exactly the four on-screen buckets, never a Spot one.
    expect([...c.querySelectorAll('[data-testid^="fargate-row-"]')].map((r) => r.getAttribute('data-testid')).filter((id) => id !== 'fargate-row-amount'))
      .toEqual(['fargate-row-vcpu', 'fargate-row-memory', 'fargate-row-ephemeral_storage', 'fargate-row-other_fargate'])
    // No "Spot" text anywhere on the card except AWS's own usage-type names inside the disclosure.
    const clone = c.cloneNode(true) as HTMLElement
    clone.querySelectorAll('[data-testid="fargate-usage-type-name"]').forEach((n) => n.remove())
    expect(clone.textContent).not.toMatch(/spot/i)
    expect(screen.getByTestId('costs-bottom-row').textContent).not.toMatch(/spot/i)
    // The architecture note counts confirmed names only: the Spot vCPU/GB rows are not in it.
    expect(within(c).getByTestId('fargate-architecture').textContent).toBe('vCPU and memory: x86 82% · ARM 18%')
  })
})

describe('F · extra rows, shown only when not $0', () => {
  it('Windows OS licence sits with the Fargate rows; ECS-not-Fargate and Other ECS sit with the net, never in the Fargate total', async () => {
    answers = [ok(EXTRA_ROWS)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    const usageCol = screen.getByTestId('fargate-usage')
    const win = within(usageCol).getByTestId('fargate-row-windows_os_license')
    expect(win.textContent!.startsWith('Windows OS licence · Fargate')).toBe(true)
    expect(within(win).getByTestId('fargate-row-amount').textContent).toBe('$18.40')
    const notFargate = screen.getByTestId('fargate-row-ecs_not_fargate')
    expect(usageCol.contains(notFargate)).toBe(false)
    expect(within(notFargate).getByText("ECS charges that aren't Fargate")).toBeTruthy()
    expect(within(notFargate).getByText('· EC2 launch type, ECS Anywhere, Managed Instances')).toBeTruthy()
    expect(within(notFargate).getByTestId('fargate-row-amount').textContent).toBe('$7.30')
    expect(usageCol.contains(screen.getByTestId('fargate-row-other_ecs'))).toBe(false)
    // 412.37 + 18.40 Windows = 430.77; never + 7.30 or + 2.10.
    expect(screen.getByTestId('fargate-usage-total').textContent).toBe('$430.77')
    expect(EXTRA_ROWS.totals!.fargateUsage).toBe(430.77)
  })

  it('hidden rows are never $0.00: zero storage, Windows, ECS-not-Fargate and Other ECS rows don\'t render', async () => {
    answers = [ok(UPDATING_ONLY_X86)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    for (const k of ['ephemeral_storage', 'windows_os_license', 'other_fargate', 'ecs_not_fargate', 'other_ecs']) expect(screen.queryByTestId(`fargate-row-${k}`)).toBeNull()
    expectNoMoneyZero(card()!.textContent)
    // One variant only (x86): no architecture note.
    expect(screen.queryByTestId('fargate-architecture')).toBeNull()
  })
})

describe('G · still updating', () => {
  it('"so far, includes Dec 3" and the trend\'s day wording; no amount, bar or $0 for Dec 4', async () => {
    answers = [ok(UPDATING_ONLY_X86)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    const c = card()!
    expect(within(c).getByTestId('fargate-usage-total').textContent).toBe('$412.37')
    expect(within(c).getAllByText('so far, includes Dec 3')).toHaveLength(2)
    expect(within(c).getByTestId('fargate-freshness').textContent).toBe('AWS data through Dec 2 (final) · Dec 3 still updating · Dec 4 not reported yet')
    expect(within(c).getByTestId('fargate-footer').textContent).toContain('No amount is shown for Dec 4.')
    // Bars only for the two rows with an amount; none for a day.
    expect(c.querySelectorAll('[data-testid="fargate-bar"]')).toHaveLength(2)
    expectNoMoneyZero(c.textContent)
  })

  it('every day final: no "so far", no still-updating or not-reported part, no footer day line', async () => {
    const allFinal = { ...UPDATING_ONLY_X86, days: UPDATING_ONLY_X86.days.map((d) => ({ ...d, reportState: 'final' as const })), dayCounts: { final: 4, updating: 0, notReported: 0 } }
    answers = [ok(allFinal)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    expect(screen.getByTestId('fargate-freshness').textContent).toBe('AWS data through Dec 4 (final)')
    expect(within(card()!).queryByText(/so far/)).toBeNull()
    expect(screen.getByTestId('fargate-footer').textContent).toBe('Loaded on request: 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours')
  })
})

describe('H · couldn\'t load (502, a held failure, 409, anything else)', () => {
  it.each([
    ['502', { status: 502 }],
    ['502 held failure (FARGATE_SPEND_RECENTLY_FAILED is a generic 502 body)', { status: 502 }],
    ['409 more than one eligible account', { status: 409 }],
    ['500', { status: 500 }],
    ['a body that is not the documented shape', { body: { success: true, data: { lineItems: 3 } } }],
  ] as const)('%s: "Couldn\'t load…", no figure, no retry button, 0 retries', async (_name, answer) => {
    answers = [answer as Answer]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('failed'))
    const c = card()!
    expect(within(c).getByRole('heading', { name: 'Fargate (ECS) this month' })).toBeTruthy()
    expect(within(c).getByText("Couldn't load the Fargate breakdown from AWS. Try again later.")).toBeTruthy()
    // Review N-7: announced, as the loading line it replaces was.
    expect(within(c).getByRole('status').textContent).toBe("Couldn't load the Fargate breakdown from AWS. Try again later.")
    expect(c.textContent).not.toMatch(/\$/)
    expect(within(c).queryAllByRole('button')).toHaveLength(0)
    // Longer than any default retry delay (1 s): still exactly one request.
    await act(async () => { await new Promise((r) => setTimeout(r, 1300)) })
    expect(fargateCalls()).toBe(1)
    expect(card()!.getAttribute('data-state')).toBe('failed')
    // The rest of the page is unaffected; the link stays (the card is shown).
    expect(screen.getByTestId('drivers-total')).toBeTruthy()
    expect(link()).not.toBeNull()
  })
})

describe('I · flag off (503) or not connected: no card, no link', () => {
  it('503: hidden for the session and never called again (also after leaving and coming back)', async () => {
    answers = [{ status: 503, code: 'FARGATE_SPEND_NOT_ENABLED' }]
    const { client, unmount } = renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()).toBeNull())
    expect(link()).toBeNull()
    await act(async () => { await new Promise((r) => setTimeout(r, 1300)) })
    expect(fargateCalls()).toBe(1)
    unmount()
    renderPage(client)
    await settled()
    expect(card()).toBeNull()
    expect(link()).toBeNull()
    expect(screen.queryByRole('button', { name: 'Show the Fargate split' })).toBeNull()
    expect(fargateCalls()).toBe(1)
  })

  it('not_connected answer: no card, no link', async () => {
    answers = [{ body: { success: true, data: null, reason: 'not_connected' } }]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()).toBeNull())
    expect(link()).toBeNull()
  })

  it.each([
    ['capability bit absent (flag off)', () => mockGetCostSummary.mockResolvedValue(summary({}))],
    ['capability bit false', () => mockGetCostSummary.mockResolvedValue(summary({ fargateSpendBreakdown: false }))],
    ['capability bit "true" as a string', () => mockGetCostSummary.mockResolvedValue(summary({ fargateSpendBreakdown: 'true' }))],
    ['summary failed', () => mockGetCostSummary.mockRejectedValue(new Error('500'))],
    ['ECS month to date $0', () => vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: trendWithEcs(0) }) } as Response)],
    ['ECS month to date -$0.004 (shows as $0.00)', () => vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: trendWithEcs(-0.004) }) } as Response)],
    ['ECS missing (no byService on the points)', () => vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: trendWithEcs(371.55, { withByService: false }) }) } as Response)],
    ['no ECS line this month', () => vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: trendWithEcs(null) }) } as Response)],
    ['trend failed', () => vi.mocked(fetch).mockResolvedValue({ ok: false, json: async () => ({}) } as Response)],
  ])('%s: no card, no link, 0 requests', async (_name, arrange) => {
    arrange()
    renderPage()
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    await waitFor(() => expect(mockGetCostSummary).toHaveBeenCalled())
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(card()).toBeNull()
    expect(link()).toBeNull()
    expect(screen.queryByText(/Fargate/)).toBeNull()
    expect(fargateCalls()).toBe(0)
  })

  it('no AWS account connected: no card, no link, 0 requests', async () => {
    m.connection = 'not_connected'
    renderPage()
    await act(async () => { await new Promise((r) => setTimeout(r, 80)) })
    expect(card()).toBeNull()
    expect(link()).toBeNull()
    expect(fargateCalls()).toBe(0)
  })

  it('demo mode: no card, no link, 0 requests', async () => {
    m.demo = true
    renderPage()
    await screen.findByTestId('drivers-total')
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(card()).toBeNull()
    expect(link()).toBeNull()
    expect(fargateCalls()).toBe(0)
  })
})

describe('focus', () => {
  it('after Show and after Collapse, focus moves to the card\'s heading (the button that had it is gone)', async () => {
    answers = [ok(MAIN)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Fargate (ECS) · December 2026' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse breakdown' })[0])
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Fargate (ECS) this month' })))
  })
})

describe('Q-5: the one-request line shows only until the breakdown has loaded once in this session', () => {
  const LINE = 'Makes 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours.'

  it('before any successful load: the line shows (first view, and a return visit after a 502, where a click would request)', async () => {
    answers = [{ status: 502 }]
    const { client, unmount } = renderPage()
    await settled()
    expect(within(card()!).getByTestId('fargate-request-disclosure').textContent).toBe(LINE)
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('failed'))
    unmount()
    renderPage(client)
    await settled()
    expect(card()!.getAttribute('data-state')).toBe('collapsed')
    expect(within(card()!).getByText(LINE)).toBeTruthy()
  })

  it('after a successful load: collapsing, and coming back to the page, show no request line (and re-expanding makes no request)', async () => {
    answers = [ok(MAIN)]
    const { client, unmount } = renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    fireEvent.click(screen.getAllByRole('button', { name: 'Collapse breakdown' })[0])
    expect(card()!.getAttribute('data-state')).toBe('collapsed')
    expect(within(card()!).queryByTestId('fargate-request-disclosure')).toBeNull()
    expect(card()!.textContent).not.toContain('Cost Explorer request')
    // The rest of state A stays.
    expect(within(card()!).getByText('ECS so far this month: $371.55. See how much of it is Fargate vCPU, memory and storage.')).toBeTruthy()
    expect(within(card()!).getByRole('button', { name: 'Show the Fargate split' })).toBeTruthy()
    unmount()
    renderPage(client)
    await settled()
    expect(card()!.getAttribute('data-state')).toBe('collapsed')
    expect(within(card()!).queryByTestId('fargate-request-disclosure')).toBeNull()
    await openCard()
    expect(card()!.getAttribute('data-state')).toBe('opened')
    expect(fargateCalls()).toBe(1)
  })

  it('a successful "nothing reported yet" answer counts as loaded too (showing it again makes no request)', async () => {
    answers = [ok(NOTHING_REPORTED)]
    const { client, unmount } = renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('nothing-reported'))
    unmount()
    renderPage(client)
    await settled()
    expect(card()!.getAttribute('data-state')).toBe('collapsed')
    expect(within(card()!).queryByTestId('fargate-request-disclosure')).toBeNull()
    await openCard()
    expect(card()!.getAttribute('data-state')).toBe('nothing-reported')
    expect(fargateCalls()).toBe(1)
  })
})

/** A copy of `data` with the field at `path` removed (or set to `value`). */
function withoutField(data: unknown, path: string, value?: unknown): unknown {
  const body = JSON.parse(JSON.stringify(data)) as Record<string, unknown>
  const keys = path.split('.')
  let parent = body
  for (const k of keys.slice(0, -1)) parent = parent[k] as Record<string, unknown>
  if (!(keys[keys.length - 1] in parent)) throw new Error(`fixture has no ${path}`)
  if (value === undefined) delete parent[keys[keys.length - 1]]
  else parent[keys[keys.length - 1]] = value
  return body
}

describe('L-2 through the page: a body missing a required field is "Couldn\'t load", never a crashed or $0 card', () => {
  it.each([
    ['totals.fargateUsage missing', withoutField(MAIN, 'totals.fargateUsage')],
    ['totals.fargateUsage not finite', withoutField(MAIN, 'totals.fargateUsage', Number.NaN)],
    ['totals.ecsNet missing', withoutField(MAIN, 'totals.ecsNet')],
    ['totals.ecsNotFargate missing', withoutField(MAIN, 'totals.ecsNotFargate')],
    ['totals.otherEcs missing', withoutField(MAIN, 'totals.otherEcs')],
    ['totals.components.vcpu missing', withoutField(MAIN, 'totals.components.vcpu')],
    ['dayCounts.updating missing', withoutField(MAIN, 'dayCounts.updating')],
    ['days missing', withoutField(MAIN, 'days')],
    ['byUsageType[0].amount a string', withoutField(MAIN, 'byUsageType.0.amount', '9.20')],
  ])('%s', async (_name, data) => {
    answers = [ok(data)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('failed'))
    expect(within(card()!).getByRole('status').textContent).toBe("Couldn't load the Fargate breakdown from AWS. Try again later.")
    expect(card()!.textContent).not.toMatch(/\$/)
    expect(fargateCalls()).toBe(1)
  })
})

describe('N-2: only the click ever fetches, also after leaving the page', () => {
  const ENTRY = ['costs-page', 'fargate-spend', 'org-test', '2026-12-04']
  /** Every unscoped refetch and invalidation another part of the app could run. */
  async function refetchEverything(client: QueryClient) {
    await act(async () => {
      await client.refetchQueries()
      await client.refetchQueries({ type: 'all' })
      await client.invalidateQueries()
      await client.invalidateQueries({ refetchType: 'all' })
      await new Promise((r) => setTimeout(r, 30))
    })
  }

  it('a loaded answer: after the page is left, unscoped refetch/invalidate make no request; coming back reuses the answer', async () => {
    answers = [ok(MAIN)]
    const { client, unmount } = renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    unmount()
    await refetchEverything(client)
    expect(fargateCalls()).toBe(1)
    expect(client.getQueryState(ENTRY)?.data).toEqual({ kind: 'data', data: MAIN })
    renderPage(client)
    await settled()
    expect(card()!.getAttribute('data-state')).toBe('collapsed')
    await openCard()
    expect(card()!.getAttribute('data-state')).toBe('opened')
    expect(fargateCalls()).toBe(1)
  })

  it('a 503 stays remembered: after the page is left, unscoped refetch/invalidate make no request, and the card stays hidden', async () => {
    answers = [{ status: 503, code: 'FARGATE_SPEND_NOT_ENABLED' }]
    const { client, unmount } = renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()).toBeNull())
    unmount()
    await refetchEverything(client)
    expect(fargateCalls()).toBe(1)
    expect(client.getQueryState(ENTRY)?.error).toMatchObject({ status: 503 })
    renderPage(client)
    await settled()
    expect(card()).toBeNull()
    expect(link()).toBeNull()
    // And on the page too.
    await refetchEverything(client)
    expect(card()).toBeNull()
    expect(fargateCalls()).toBe(1)
  })

  it('the page left while the request was still running: once it settles, unscoped refetch/invalidate make no request', async () => {
    let resolve!: (v: unknown) => void
    answers = [{ pending: new Promise((r) => { resolve = r }) }]
    const { client, unmount } = renderPage()
    await settled()
    // The click and the unmount in one go, before any re-render of the card: only show() can give the query function back.
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Show the Fargate split' }))
      unmount()
    })
    expect(fargateCalls()).toBe(1)
    await act(async () => { resolve({ success: true, data: MAIN }); await new Promise((r) => setTimeout(r, 20)) })
    expect(client.getQueryState(ENTRY)?.data).toEqual({ kind: 'data', data: MAIN })
    await refetchEverything(client)
    expect(fargateCalls()).toBe(1)
  })
})

describe('N-5: the cached 30D trend read used for the figure never fetches', () => {
  it('on 7D across a UTC midnight: the 7D read moves to the new day, the 30D one is never requested for it', async () => {
    vi.setSystemTime(new Date('2026-12-04T23:59:59.900Z'))
    renderPage()
    await settled()
    const urls = () => vi.mocked(fetch).mock.calls.map(([url]) => String(url))
    const thirty = () => urls().filter((u) => u.includes('range=30d')).length
    const seven = () => urls().filter((u) => u.includes('range=7d')).length
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: trendWithEcs().slice(-8) }) } as Response)
    fireEvent.click(screen.getByRole('button', { name: '7D' }))
    await waitFor(() => expect(seven()).toBe(1))
    expect(thirty()).toBe(1)
    // useUtcDay's timer (real, about 1.1 s) now reads Dec 5: the page's keys move to the new day.
    vi.setSystemTime(new Date('2026-12-05T00:00:01.000Z'))
    await waitFor(() => expect(seven()).toBe(2), { timeout: 5000 })
    await act(async () => { await new Promise((r) => setTimeout(r, 50)) })
    // The new day's 30D entry is not cached, and the observer that reads it never fetches it.
    expect(thirty()).toBe(1)
    expect(fargateCalls()).toBe(0)
  })
})

describe('N-3: an ECS month to date below zero', () => {
  it('reads "ECS so far this month: -$5.00 after credits and refunds." (the page formatter); the button and request line stay', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: trendWithEcs(-5) }) } as Response)
    renderPage()
    await settled()
    const c = await screen.findByTestId('fargate-card')
    expect(within(c).getByTestId('fargate-collapsed-line').textContent).toBe('ECS so far this month: -$5.00 after credits and refunds.')
    expect(c.textContent).not.toContain('See how much of it')
    expect(within(c).getByRole('button', { name: 'Show the Fargate split' })).toBeTruthy()
    expect(within(c).getByTestId('fargate-request-disclosure')).toBeTruthy()
    expect(fargateCalls()).toBe(0)
  })
})

describe('N-4: a successful answer with no Fargate usage in the reported days', () => {
  /** The card body's parts, in document order (the head and the footer aside). */
  const order = (c: HTMLElement) => [...c.querySelectorAll('[data-testid="fargate-no-usage"], [data-testid="fargate-net"], [data-testid^="fargate-row-"]')]
    .map((el) => el.getAttribute('data-testid')).filter((id) => id !== 'fargate-row-amount')

  it('the message, ECS-not-Fargate, the net box, Other ECS, the footer, in that order; no Fargate usage figure, no $0', async () => {
    answers = [ok(NO_FARGATE_USAGE)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('no-fargate-usage'))
    const c = card()!
    const t = within(c)
    expect(t.getByRole('heading', { name: 'Fargate (ECS) · December 2026' })).toBeTruthy()
    expect(t.getByTestId('fargate-billed-by-aws')).toBeTruthy()
    expect(t.getByTestId('fargate-freshness').textContent).toBe('AWS data through Dec 2 (final) · Dec 3 still updating · Dec 4 not reported yet')
    expect(order(c)).toEqual(['fargate-no-usage', 'fargate-row-ecs_not_fargate', 'fargate-net', 'fargate-row-other_ecs'])
    expect(t.getByTestId('fargate-no-usage').textContent).toBe('AWS reported no Fargate usage for December 2026.')
    const notFargate = t.getByTestId('fargate-row-ecs_not_fargate')
    expect(within(notFargate).getByText("ECS charges that aren't Fargate")).toBeTruthy()
    expect(within(notFargate).getByTestId('fargate-row-amount').textContent).toBe('$7.30')
    // The net box, as on the opened card.
    const net = t.getByTestId('fargate-net')
    expect(within(net).getByText('Total ECS net cost')).toBeTruthy()
    expect(within(net).getByText('After credits, refunds and Savings Plans')).toBeTruthy()
    expect(within(net).getByTestId('fargate-net-total').textContent).toBe('$9.40')
    expect(within(net).getByText('so far, includes Dec 3')).toBeTruthy()
    // Founder ruling (Dec 5): no not-reconcile sentence here (there is no breakdown to reconcile with).
    expect(within(net).queryByTestId('fargate-net-not-reconciled')).toBeNull()
    expect(c.textContent).not.toContain('A different basis')
    const otherEcs = t.getByTestId('fargate-row-other_ecs')
    expect(within(otherEcs).getByText('Other ECS charges')).toBeTruthy()
    expect(within(otherEcs).getByTestId('fargate-row-amount').textContent).toBe('$2.10')
    expect(within(otherEcs).getByTestId('fargate-other-ecs-names').querySelector('summary')!.textContent).toBe("1 ECS usage type DevControl doesn't recognise yet")
    // The footer comes last.
    const footer = t.getByTestId('fargate-footer')
    // Founder ruling RC-N1: one total on this card, so the footer is singular.
    expect(footer.textContent).toBe('The total includes Dec 3, which AWS may still change. No amount is shown for Dec 4.Loaded on request: 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours')
    expect(c.textContent).not.toContain('Both totals')
    expect(otherEcs.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // Only the Fargate usage figures are gone: no usage total, rows or bars; and no $0 of any kind.
    for (const id of ['fargate-usage', 'fargate-usage-total', 'fargate-bar', 'fargate-row-vcpu', 'fargate-row-other_fargate', 'fargate-architecture']) expect(t.queryByTestId(id)).toBeNull()
    // The usage column's title is gone, and nothing on the card names the breakdown.
    expect(t.queryByText('Fargate usage breakdown')).toBeNull()
    expect(c.textContent).not.toContain('Fargate usage breakdown')
    expect(t.queryByText('Before credits, refunds and Savings Plans')).toBeNull()
    expectNoMoneyZero(c.textContent)
    // Nothing joins the rows to the net here either.
    for (const joiner of ['→', '⇒', '->', '=', '+', 'matches', 'reconciles to', 'adds up to']) expect(c.textContent).not.toContain(joiner)
    // Collapse works as on the opened card, and showing again makes no request.
    fireEvent.click(t.getAllByRole('button', { name: 'Collapse breakdown' })[0])
    expect(card()!.getAttribute('data-state')).toBe('collapsed')
    await openCard()
    expect(card()!.getAttribute('data-state')).toBe('no-fargate-usage')
    expect(fargateCalls()).toBe(1)
  })

  it('"ECS charges that aren\'t Fargate" at $0: the message, the net box, Other ECS, the footer', async () => {
    answers = [ok(NO_FARGATE_USAGE_OTHER_ECS_ONLY)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('no-fargate-usage'))
    const c = card()!
    expect(order(c)).toEqual(['fargate-no-usage', 'fargate-net', 'fargate-row-other_ecs'])
    expect(within(c).getByTestId('fargate-net-total').textContent).toBe('$2.10')
    expect(within(c).getByTestId('fargate-footer')).toBeTruthy()
    expectNoMoneyZero(c.textContent)
  })

  it('"Other ECS charges" at $0: the message, ECS-not-Fargate, the net box, the footer', async () => {
    answers = [ok(NO_FARGATE_USAGE_EC2_ONLY)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('no-fargate-usage'))
    const c = card()!
    expect(order(c)).toEqual(['fargate-no-usage', 'fargate-row-ecs_not_fargate', 'fargate-net'])
    expect(within(c).getByTestId('fargate-net-total').textContent).toBe('$5.30')
    expect(within(c).getByTestId('fargate-footer')).toBeTruthy()
    expectNoMoneyZero(c.textContent)
  })
})

describe('founder ruling (Dec 5): the net box\'s not-reconcile sentence is on the opened card only', () => {
  const SENTENCE = "A different basis from the Fargate usage breakdown. The two aren't meant to add up or reconcile."

  it('opened card: the net box keeps the sentence word for word, after the label, basis and amount', async () => {
    answers = [ok(MAIN)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('opened'))
    const net = screen.getByTestId('fargate-net')
    expect(within(net).getByTestId('fargate-net-not-reconciled').textContent).toBe(SENTENCE)
    expect(net.textContent).toBe(`Total ECS net costAfter credits, refunds and Savings Plans$371.55so far, includes Dec 3${SENTENCE}`)
  })

  it.each([['both ECS rows', NO_FARGATE_USAGE, '$9.40'], ['EC2 launch type only', NO_FARGATE_USAGE_EC2_ONLY, '$5.30']] as const)(
    'no-usage card (%s): the net box has the label, the basis and the amount, and no sentence', async (_n, data, amount) => {
      answers = [ok(data)]
      renderPage()
      await settled()
      await openCard()
      await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('no-fargate-usage'))
      const net = screen.getByTestId('fargate-net')
      expect(net.textContent).toBe(`Total ECS net costAfter credits, refunds and Savings Plans${amount}so far, includes Dec 3`)
      expect(card()!.textContent).not.toContain(SENTENCE)
    })
})


describe('founder ruling RC-N1: the footer on each card', () => {
  const FOOT_REQUEST = 'Loaded on request: 1 Cost Explorer request (USD 0.01 to your AWS account), reused for up to 4 hours'
  it.each([
    ['opened card (two totals)', MAIN, 'opened', 'Both totals include Dec 3, which AWS may still change. No amount is shown for Dec 4.'],
    ['no-Fargate-usage card (one total)', NO_FARGATE_USAGE, 'no-fargate-usage', 'The total includes Dec 3, which AWS may still change. No amount is shown for Dec 4.'],
  ] as const)('%s', async (_name, data, state, days) => {
    answers = [ok(data)]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe(state))
    expect(within(card()!).getByTestId('fargate-footer').textContent).toBe(days + FOOT_REQUEST)
    if (state === 'no-fargate-usage') expect(card()!.textContent).not.toContain('Both totals')
    else expect(card()!.textContent).not.toContain('The total includes')
  })
})

describe('currency truth (FD-7): amounts not in USD', () => {
  const MESSAGE = "Cost Explorer returned a currency that DevControl can't show here."
  const expectMessageOnly = (c: HTMLElement) => {
    expect(c.getAttribute('data-state')).toBe('currency')
    expect(within(c).getByText(MESSAGE)).toBeTruthy()
    expect(c.textContent).not.toMatch(/[$€\d]/)
    expect(within(c).queryByRole('button')).toBeNull()
  }

  it('the trend this card reads is not in USD: the message, no figure, no button, 0 requests', async () => {
    const points = trendWithEcs().map((p) => (p.date === '2026-12-02' ? { ...p, currencyNotUsd: true } : p))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: points }) }))
    renderPage()
    await settled(() => screen.findAllByText(MESSAGE)) // the trend and the drivers show it too: no drivers total
    expectMessageOnly(await screen.findByTestId('fargate-card'))
    expect(fargateCalls()).toBe(0)
  })

  it('only days of an earlier month are not in USD: this month\'s card is unchanged', async () => {
    const points = trendWithEcs().map((p) => (p.date < '2026-12-01' ? { ...p, currencyNotUsd: true } : p))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: points }) }))
    renderPage()
    await settled(() => screen.findAllByText(MESSAGE)) // the trend and the drivers show it too: no drivers total
    expect((await screen.findByTestId('fargate-card')).getAttribute('data-state')).toBe('collapsed')
  })

  it('the breakdown itself is not in USD: 1 request, then the message', async () => {
    answers = [{ body: { success: true, data: null, reason: 'currency_not_usd' } }]
    renderPage()
    await settled()
    await openCard()
    await waitFor(() => expect(card()!.getAttribute('data-state')).toBe('currency'))
    expectMessageOnly(card()!)
    expect(fargateCalls()).toBe(1)
  })

  it('the Costs headline: the message in place of the amount, never $0', async () => {
    const s = summary()
    mockGetCostSummary.mockResolvedValue({ ...s, spend: { ...s.spend, reason: MESSAGE, data: { ...s.spend.data, amount: null, topServices: [], previousMonth: null, monthState: {
      version: 1, state: 'unavailable', period: { month: '2026-12', start: '2026-12-01', endExclusive: '2026-12-05', calendar: 'UTC' }, amount: null, amountUsable: false,
      costBasis: 'unblended_net_after_credits', lineItems: 0, finishedThrough: '2026-12-02', billedThrough: null, reportDays: null, ceEstimated: null, asOf: null,
      reason: { code: 'currency_not_usd', text: MESSAGE }, previousMonth: null } } } })
    renderPage()
    await settled()
    const tile = screen.getByTestId('kpi-mtd')
    await waitFor(() => expect(within(tile).getByText(MESSAGE)).toBeTruthy())
    expect(screen.getByTestId('kpi-mtd-value').textContent).toBe('—')
    expect(tile.textContent).not.toMatch(/[$€]/)
  })
})
