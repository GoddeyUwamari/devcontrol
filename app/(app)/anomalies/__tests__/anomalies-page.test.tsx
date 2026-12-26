/**
 * /anomalies with detection on (Anomalies PR-2, mock-v3). The page through its
 * real services: @/lib/api is answered per URL, so every figure below comes
 * from a synthetic /api/cost-anomalies answer (anomalies-fixtures.ts) and the
 * existing 90-day cost trend. Covers grouping, group totals and %, tabs and
 * counts, filters, states A–E, flag off (503), the plan states, the detail
 * panel, group actions (one call per day, partial failure) and organization
 * isolation (the API scopes by token; a 404 is shown as not loaded).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render as rtlRender, screen, within, fireEvent, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AnomalyDay } from '@/lib/services/cost-anomalies.service'
import { costSummaryKey, utcDayOf } from '@/lib/hooks/useCostSummary'
import { axiosError, tierRequiredBody } from '@/lib/plan/__tests__/tier-required-fixture'
import {
  ACCOUNT_A, ACCOUNT_B, EC2, RDS, S3, coverage, day, detailFor, list, mainDays, run, LAMBDA, VPC,
} from './anomalies-fixtures'

// ─── The API, per URL ─────────────────────────────────────────────────────
type Handler = (url: string, config?: unknown) => Promise<unknown>
const http = vi.hoisted(() => ({
  get: vi.fn() as unknown as ReturnType<typeof vi.fn>,
  post: vi.fn() as unknown as ReturnType<typeof vi.fn>,
}))
vi.mock('@/lib/api', () => ({
  default: http,
  api: http,
  // lib/api's own unwrap (the cost summary service uses it): data on success, a throw otherwise.
  handleApiResponse: (response: { data: { success: boolean; data: unknown } }) => {
    if (!response.data.success) throw new Error('API request failed')
    return response.data.data
  },
}))

const plan = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => plan.value }))

const ORG_ID = 'org-under-test'
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-under-test' } }) }))
vi.mock('@/lib/services/organizations.service', () => ({
  organizationsService: { getMembers: vi.fn(async () => [{ id: 'user-1', fullName: 'Test Member' }]) },
}))

const accounts = vi.hoisted(() => ({ value: {} as unknown }))
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => { if (accounts.value instanceof Error) throw accounts.value; return accounts.value } },
}))

// Today's page (LegacyAnomaliesPage) when the switch is off or the plan is below Pro.
vi.mock('@/lib/services/anomaly.service', () => ({
  anomalyService: {
    getAnomalies: vi.fn(async () => ({ anomalies: [], stats: { active: 0, critical: 0, warning: 0, info: 0 } })),
    getLastScan: vi.fn(async () => null),
    triggerScan: vi.fn(),
  },
}))
vi.mock('@/lib/services/custom-anomaly-rules.service', () => ({ default: { getRules: vi.fn(async () => []) } }))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }) }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/anomalies',
  useSearchParams: () => new URLSearchParams(),
}))

import AnomaliesPage from '../page'

const ok = (data: unknown) => ({ data: { success: true, data } })
const notEnabled = () => axiosError(503, { success: false, code: 'COST_ANOMALIES_NOT_ENABLED' })
const LEGACY_TEXT = 'Anomaly detection on measured AWS data is coming soon. Nothing is being monitored here yet.'

/** The cost trend: EC2 $400/day (Nov 27 $322), S3 $38.90/day (Nov 27 $56.00): all final. */
function trend() {
  return Array.from({ length: 8 }, (_, i) => {
    const date = `2026-11-${20 + i}`
    const last = i === 7
    return { date, reportState: 'final', byService: [{ service: EC2, amount: last ? 322 : 400 }, { service: S3, amount: last ? 56 : 38.9 }] }
  })
}

/**
 * The cost summary (GET /api/platform/costs/summary) with a spend section whose Cost Explorer scope
 * is `scope` (billing-scope truth fix): undefined = no scope field at all (today's payload).
 */
function costSummary(scope: Record<string, unknown> | null | undefined) {
  const spend: Record<string, unknown> = {
    state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: '2026-12-01T14:00:00.000Z', coverage: null, reason: null,
    period: { kind: 'range', start: '2026-12-01', endExclusive: '2026-12-02' },
    data: { amount: 10, basis: 'billed_month_to_date', lastDayInProgress: true },
  }
  if (scope !== undefined) spend.scope = scope
  return { spend, monthOverMonth: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: null, data: null } }
}
const CE_SCOPE = { kind: 'cost_explorer', connectedAccountId: '123456789012', linkedAccountFilter: 'none', regions: 'all' }

interface Api {
  list?: () => Promise<unknown>
  detail?: (id: string) => Promise<unknown>
  trend?: () => Promise<unknown>
  summary?: () => Promise<unknown>
  act?: (id: string, action: string) => Promise<unknown>
}

function serve(api: Api, days: AnomalyDay[]) {
  const get: Handler = async (url) => {
    if (url === '/api/cost-anomalies') return (api.list ?? (async () => ok(list(days))))()
    if (url === '/api/platform/costs/trend') return (api.trend ?? (async () => ok(trend())))()
    if (url === '/api/platform/costs/summary') return (api.summary ?? (async () => ok(costSummary(undefined))))()
    const m = /^\/api\/cost-anomalies\/([^/]+)$/.exec(url)
    if (m) {
      const id = decodeURIComponent(m[1])
      if (api.detail) return api.detail(id)
      const d = days.find((x) => x.id === id)
      if (!d) throw axiosError(404, { success: false, error: 'Not found' })
      const group = days.filter((x) => x.awsAccountId === d.awsAccountId && x.service === d.service && x.status === d.status)
      return ok(detailFor(group))
    }
    throw new Error(`unexpected GET ${url}`)
  }
  http.get.mockImplementation(get)
  http.post.mockImplementation(async (url: string) => {
    const m = /^\/api\/cost-anomalies\/([^/]+)\/([a-z-]+)$/.exec(url)
    if (!m) throw new Error(`unexpected POST ${url}`)
    if (api.act) return api.act(decodeURIComponent(m[1]), m[2])
    return ok({ day: days.find((d) => d.id === m[1]) })
  })
}

function render(ui: React.ReactElement, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

const listCalls = () => http.get.mock.calls.filter(([u]) => u === '/api/cost-anomalies')
const table = () => screen.getByTestId('anomalies-table')
const groupRows = () => within(table()).queryAllByTestId('anomaly-group-row')
const rowFor = (label: string) => groupRows().find((r) => r.textContent!.includes(label))!
const cell = (row: HTMLElement, testId: string) => within(row).getByTestId(testId).textContent

beforeEach(() => {
  vi.clearAllMocks()
  // Only Date is faked: "Checked today" and the history times read the clock; timers stay real.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-01T15:00:00.000Z'))
  plan.value = { status: 'known', isKnown: true, isPro: true, isEnterprise: false, tier: 'pro', retry: vi.fn() }
  accounts.value = {
    accounts: [
      { id: 1, account_id: ACCOUNT_A, nickname: 'Production', status: 'active' },
      { id: 2, account_id: ACCOUNT_B, nickname: 'Staging', status: 'active' },
    ],
    connection: 'connected',
  }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function renderMain(days: AnomalyDay[] = mainDays(), api: Api = {}) {
  serve(api, days)
  render(<AnomaliesPage />)
  await screen.findByTestId('anomalies-page')
}

// ─── Main board ────────────────────────────────────────────────────────────

describe('/anomalies: the main board', () => {
  it('header: finished-through day, Checked today, account filter with both accounts', async () => {
    await renderMain()
    expect(screen.getByTestId('finished-through').textContent).toBe('Finished days through Nov 27 (UTC); later days aren\'t finished or checked yet.')
    expect(screen.getByTestId('checked-at').textContent).toMatch(/^Checked today, /)
    const options = within(screen.getByTestId('account-filter')).getAllByRole('option').map((o) => o.textContent)
    expect(options).toEqual(['All accounts (2)', 'Production', 'Staging'])
  })

  it('summary cards come from the open days of the last 30 finished days', async () => {
    await renderMain()
    expect(screen.getByTestId('card-open').textContent).toContain('3')
    expect(screen.getByTestId('card-open').textContent).toContain('5 flagged days · up to the last 30 finished days')
    expect(screen.getByTestId('card-severity').textContent).toContain('1 high · 1 medium · 1 low')
    expect(screen.getByTestId('card-above').textContent).toContain('$3,283.00')
    expect(screen.getByTestId('card-services').textContent).toContain('EC2 · RDS · S3 · in 2 accounts')
  })

  it('groups consecutive days: one EC2 row for Nov 24–26 with totals, baseline per day and group %', async () => {
    await renderMain()
    const labels = groupRows().map((r) => r.textContent)
    expect(labels).toHaveLength(3)
    const ec2 = rowFor('EC2')
    expect(ec2.textContent).toContain('Nov 24–26 · 3 days')
    expect(cell(ec2, 'group-spend')).toBe('$4,080.00')
    expect(cell(ec2, 'group-baseline')).toBe('$310.00')
    expect(cell(ec2, 'group-above')).toBe('+$3,150.00')
    // above ÷ (baseline × days) = 3150 ÷ 930
    expect(cell(ec2, 'group-pct')).toBe('+339%')
    const rds = rowFor('RDS')
    expect(rds.textContent).toContain('Staging')
    expect(cell(rds, 'group-pct')).toBe('+105%')
    expect(cell(rowFor('S3'), 'group-above')).toBe('+$20.00')
    // Highest severity first.
    expect(labels[0]).toContain('EC2')
  })

  it('the first multi-day group starts expanded; its chevron collapses and expands the day rows', async () => {
    await renderMain()
    const dayRows = () => within(table()).queryAllByTestId('anomaly-day-row')
    expect(dayRows().map((r) => r.textContent)).toEqual([
      expect.stringContaining('Nov 24'), expect.stringContaining('Nov 25'), expect.stringContaining('Nov 26'),
    ])
    expect(dayRows()[0].textContent).toContain('$1,410.00')
    expect(dayRows()[0].textContent).toContain('+355%')
    fireEvent.click(within(table()).getByRole('button', { name: 'Collapse EC2 days' }))
    expect(dayRows()).toHaveLength(0)
    fireEvent.click(within(table()).getByRole('button', { name: 'Expand EC2 days' }))
    expect(dayRows()).toHaveLength(3)
  })

  it('tabs carry group counts and show their rows; withdrawn rows say what AWS revised', async () => {
    await renderMain()
    expect(screen.getByTestId('tab-open').textContent).toBe('Open (3)')
    expect(screen.getByTestId('tab-acknowledged').textContent).toBe('Acknowledged (0)')
    expect(screen.getByTestId('tab-resolved').textContent).toBe('Resolved (2)')
    expect(screen.getByTestId('tab-withdrawn').textContent).toBe('Withdrawn (1)')
    expect(screen.getByTestId('tab-all').textContent).toBe('All')

    fireEvent.click(screen.getByTestId('tab-resolved'))
    expect(groupRows().map((r) => r.textContent)).toEqual([expect.stringContaining('S3'), expect.stringContaining('Lambda')])

    fireEvent.click(screen.getByTestId('tab-withdrawn'))
    expect(groupRows()).toHaveLength(1)
    expect(within(groupRows()[0]).getByTestId('withdrawn-sentence').textContent)
      .toBe("AWS revised this day from $64.00 to $31.00, below the rule's threshold. Kept for your records.")
    expect(within(groupRows()[0]).queryByTestId('group-spend')).toBeNull()

    fireEvent.click(screen.getByTestId('tab-acknowledged'))
    expect(screen.getByTestId('anomalies-table-empty').textContent).toBe('No acknowledged anomalies for these filters.')

    fireEvent.click(screen.getByTestId('tab-all'))
    expect(groupRows()).toHaveLength(6)
  })

  // Review N-1: the period is an upper limit, as in the other coverage texts (L-4).
  it('no open anomaly matches the filters: the message says "up to" the chosen period', async () => {
    await renderMain(mainDays().filter((d) => d.severity === 'high'))
    fireEvent.change(screen.getByTestId('severity-filter'), { target: { value: 'low' } })
    expect(screen.getByTestId('anomalies-table-empty').textContent).toBe('No open anomalies for these filters in up to the last 30 finished days.')
    fireEvent.change(screen.getByTestId('period-filter'), { target: { value: '7' } })
    expect(screen.getByTestId('anomalies-table-empty').textContent).toBe('No open anomalies for these filters in up to the last 7 finished days.')
  })

  it('filters: severity, service, period and account narrow the rows and the counts', async () => {
    await renderMain()
    fireEvent.change(screen.getByTestId('severity-filter'), { target: { value: 'high' } })
    expect(groupRows().map((r) => r.textContent)).toEqual([expect.stringContaining('EC2')])
    expect(screen.getByTestId('tab-open').textContent).toBe('Open (1)')
    fireEvent.change(screen.getByTestId('severity-filter'), { target: { value: 'all' } })

    fireEvent.change(screen.getByTestId('service-filter'), { target: { value: S3 } })
    expect(groupRows()).toHaveLength(1)
    expect(screen.getByTestId('tab-resolved').textContent).toBe('Resolved (1)')
    fireEvent.change(screen.getByTestId('service-filter'), { target: { value: 'all' } })

    // Last 7 days through Nov 27: from Nov 21; the resolved and withdrawn days are older.
    fireEvent.change(screen.getByTestId('period-filter'), { target: { value: '7' } })
    expect(screen.getByTestId('tab-resolved').textContent).toBe('Resolved (0)')
    expect(screen.getByTestId('tab-withdrawn').textContent).toBe('Withdrawn (0)')
    expect(screen.getByTestId('tab-open').textContent).toBe('Open (3)')
    fireEvent.change(screen.getByTestId('period-filter'), { target: { value: '30' } })

    fireEvent.change(screen.getByTestId('account-filter'), { target: { value: ACCOUNT_B } })
    expect(groupRows().map((r) => r.textContent)).toEqual([expect.stringContaining('RDS')])
    expect(screen.getByTestId('card-above').textContent).toContain('$113.00')
    expect(screen.getByTestId('card-services').textContent).toContain('RDS · in 1 account')
  })

  it('"Spend changes by service" from the existing cost trend: latest finished day vs its 7-day average', async () => {
    await renderMain()
    const rows = await screen.findAllByTestId('spend-change-row')
    expect(rows[0].textContent).toContain('S3')
    expect(rows[0].textContent).toContain('+$17.10 · +44%')
    expect(rows[1].textContent).toContain('EC2')
    expect(rows[1].textContent).toContain('−$78.00 · −20%')
    expect(screen.getByTestId('spend-changes-caption').textContent).toContain('Production')
    expect(http.get).toHaveBeenCalledWith('/api/platform/costs/trend', { params: { range: '90d' } })
  })

  // Ruling Q6 (billing-scope truth fix): the caption follows the CURRENT scope; anomaly rows keep their account (MA-D11).
  // Review M-1: the page never requests the cost summary. It only reads the entry Dashboard or Costs already
  // cached under costSummaryKey for today (UTC); without one, the caption keeps today's account wording.
  const summaryCalls = () => http.get.mock.calls.filter(([u]) => u === '/api/platform/costs/summary')
  const PRODUCTION_CAPTION = "Nov 27 against each service's 7-day average · Production · largest increases first"
  /** A query client holding the cost summary another page fetched today (UTC), as Dashboard / Costs leave it. */
  function warmClient(scope: Record<string, unknown> | undefined, day = utcDayOf(Date.now())) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    client.setQueryData(costSummaryKey(ORG_ID, day), costSummary(scope))
    return client
  }

  it('M-1 cold cache: no cost summary request, the same GETs as main, and today\'s account wording', async () => {
    // A summary handler that WOULD answer consolidated: if the page asked for it, the caption would change.
    serve({ summary: async () => ok(costSummary({ ...CE_SCOPE, consolidatedBilling: true, linkedAccountCount: 4 })) }, mainDays())
    render(<AnomaliesPage />)
    await screen.findAllByTestId('spend-change-row')
    await new Promise((r) => setTimeout(r, 50))
    expect(summaryCalls()).toHaveLength(0)
    // Main's anomalies page reads only these two (plus per-row detail): nothing that fills month to date.
    const urls = new Set(http.get.mock.calls.map(([u]) => u as string).filter((u) => !/^\/api\/cost-anomalies\/[^/]+$/.test(u)))
    expect([...urls].sort()).toEqual(['/api/cost-anomalies', '/api/platform/costs/trend'])
    expect(screen.getByTestId('spend-changes-caption').textContent).toBe(PRODUCTION_CAPTION)
  })

  it.each([
    ['consolidated N = 2', { ...CE_SCOPE, consolidatedBilling: true, linkedAccountCount: 1 }, 'Consolidated bill (2 accounts)'],
    ['consolidated N = 5', { ...CE_SCOPE, consolidatedBilling: true, linkedAccountCount: 4 }, 'Consolidated bill (5 accounts)'],
  ])('Q6 warm cache, %s: the caption names the consolidated bill, rows unchanged, still no summary request', async (_name, scope, label) => {
    serve({}, mainDays())
    render(<AnomaliesPage />, warmClient(scope))
    await screen.findAllByTestId('spend-change-row')
    const caption = screen.getByTestId('spend-changes-caption').textContent!
    expect(caption).toBe(`Nov 27 against each service's 7-day average · ${label} · largest increases first`)
    expect(caption).not.toContain('Production')
    // The rows still name their account (no per-row scope yet).
    expect(groupRows().some((r) => r.textContent!.includes('Production'))).toBe(true)
    await new Promise((r) => setTimeout(r, 50))
    expect(summaryCalls()).toHaveLength(0)
  })

  it.each([
    ['single account', { ...CE_SCOPE, consolidatedBilling: false }],
    ['unknown', { ...CE_SCOPE, consolidatedBilling: 'unknown' }],
    ['no scope field', undefined],
    ['true with 0 linked', { ...CE_SCOPE, consolidatedBilling: true, linkedAccountCount: 0 }],
  ])('Q6 warm cache, %s: the caption keeps the connected account\'s name', async (_name, scope) => {
    serve({}, mainDays())
    render(<AnomaliesPage />, warmClient(scope as Record<string, unknown> | undefined))
    await screen.findAllByTestId('spend-change-row')
    expect(screen.getByTestId('spend-changes-caption').textContent).toBe(PRODUCTION_CAPTION)
    expect(summaryCalls()).toHaveLength(0)
  })

  // Founder addendum (review N-3 follow-up): a cached summary whose billing-scope read is pending: no account part.
  const NEUTRAL_CAPTION = "Nov 27 against each service's 7-day average · largest increases first"
  function pendingClient(scope: Record<string, unknown> | undefined) {
    const client = warmClient(scope)
    const key = costSummaryKey(ORG_ID, utcDayOf(Date.now()))
    client.setQueryData(key, { ...(client.getQueryData(key) as object), billingScopePending: true })
    return client
  }

  it.each([
    ['unknown', { ...CE_SCOPE, consolidatedBilling: 'unknown' }],
    ['single account', { ...CE_SCOPE, consolidatedBilling: false }],
    ['consolidated N = 5', { ...CE_SCOPE, consolidatedBilling: true, linkedAccountCount: 4 }],
  ])('pending, %s scope in the cached summary: the caption names no account (neither "Production" nor a consolidated bill)', async (_name, scope) => {
    serve({}, mainDays())
    render(<AnomaliesPage />, pendingClient(scope))
    await screen.findAllByTestId('spend-change-row')
    expect(screen.getByTestId('spend-changes-caption').textContent).toBe(NEUTRAL_CAPTION)
    // The rows still name their account (MA-D11), and this page still requests no summary.
    expect(groupRows().some((r) => r.textContent!.includes('Production'))).toBe(true)
    expect(summaryCalls()).toHaveLength(0)
  })

  it('pending clears (another page cached the follow-up answer): the real scope caption', async () => {
    serve({}, mainDays())
    const client = pendingClient({ ...CE_SCOPE, consolidatedBilling: 'unknown' })
    render(<AnomaliesPage />, client)
    await screen.findAllByTestId('spend-change-row')
    expect(screen.getByTestId('spend-changes-caption').textContent).toBe(NEUTRAL_CAPTION)
    act(() => { client.setQueryData(costSummaryKey(ORG_ID, utcDayOf(Date.now())), costSummary({ ...CE_SCOPE, consolidatedBilling: true, linkedAccountCount: 4 })) })
    await waitFor(() => expect(screen.getByTestId('spend-changes-caption').textContent).toContain('Consolidated bill (5 accounts)'))
  })

  it('Q6: yesterday\'s cached summary is not read (the key is today\'s UTC day)', async () => {
    serve({}, mainDays())
    const yesterday = utcDayOf(Date.now() - 24 * 60 * 60 * 1000)
    render(<AnomaliesPage />, warmClient({ ...CE_SCOPE, consolidatedBilling: true, linkedAccountCount: 4 }, yesterday))
    await screen.findAllByTestId('spend-change-row')
    expect(screen.getByTestId('spend-changes-caption').textContent).toBe(PRODUCTION_CAPTION)
    expect(summaryCalls()).toHaveLength(0)
  })

  it('Q6: a summary another page caches while this page is open updates the caption, without a request from here', async () => {
    serve({}, mainDays())
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<AnomaliesPage />, client)
    await screen.findAllByTestId('spend-change-row')
    expect(screen.getByTestId('spend-changes-caption').textContent).toBe(PRODUCTION_CAPTION)
    act(() => { client.setQueryData(costSummaryKey(ORG_ID, utcDayOf(Date.now())), costSummary({ ...CE_SCOPE, consolidatedBilling: true, linkedAccountCount: 2 })) })
    await waitFor(() => expect(screen.getByTestId('spend-changes-caption').textContent).toContain('Consolidated bill (3 accounts)'))
    // An invalidation (e.g. a cost refresh elsewhere) does not make this page fetch either.
    await act(async () => { await client.invalidateQueries({ queryKey: ['platform-cost-summary'] }) })
    await new Promise((r) => setTimeout(r, 50))
    expect(summaryCalls()).toHaveLength(0)
  })

  it('never shows "-$0.00" or a raw float', async () => {
    const days = [day({ service: EC2, usageDay: '2026-11-27', spend: 40.004, baseline: 12.3333333, severity: 'low' })]
    await renderMain(days)
    const text = document.body.textContent!
    expect(text).not.toMatch(/-\$0\.00|−\$0\.00/)
    expect(text).not.toMatch(/\d\.\d{3,}/)
    expect(cell(rowFor('EC2'), 'group-spend')).toBe('$40.00')
    expect(cell(rowFor('EC2'), 'group-baseline')).toBe('$12.33')
  })

  it('the footnote says detection is a fixed rule and AI decides nothing', async () => {
    await renderMain()
    expect(screen.getByTestId('footnote').textContent).toContain("Detection is a fixed rule; AI doesn't decide what is flagged")
    expect(document.body.textContent).not.toMatch(/AI (detected|found|flagged)|machine learning/i)
  })

  // F-7 (founder-approved wording): one sentence after the existing text, outside the desktop-only span, so it shows on phone too.
  // O-4 (founder-approved wording) replaced the comparison: our dollar floor is lower than AWS's default, our percent floor isn't.
  it('the footnote ends with the AWS Cost Anomaly Detection sentence on desktop and phone', async () => {
    await renderMain()
    const footnote = screen.getByTestId('footnote')
    const sentence = "You can use this alongside AWS Cost Anomaly Detection; DevControl doesn't read its results. DevControl flags from $5 above a service's usual day; AWS's default alerts start at $100."
    expect(footnote.textContent!.endsWith(`or how severe it is. ${sentence}`)).toBe(true)
    const desktopOnly = footnote.querySelector('.hidden.md\\:inline')
    expect(desktopOnly?.textContent).toBe(' or how severe it is')
    expect(footnote.textContent).not.toMatch(/lower thresholds|credits may have ended/)
  })

  // O-1 (founder-approved wording).
  it('the footnote says a usage increase is not shown while credits cover a service in full, on desktop and phone', async () => {
    await renderMain()
    const sentence = "While credits cover a service in full, its net spend is $0.00, so a usage increase doesn't appear here and may not be flagged when those credits end."
    expect(screen.getByTestId('footnote').firstChild!.textContent).toContain(
      `Credits AWS records without a service aren't included in any service's figures. ${sentence} Detection is a fixed rule`)
  })

  // Fix round 1, F-12 (founder-approved wording): the sentence names all five of PR-1's checks: the $5 and 50% floors,
  // the noise check ("usual day-to-day swings"), the same-weekday guard and the 1st-of-month guard.
  it('desktop rule sentence: the floors, the noise check, weekday and start-of-month patterns, and the severity thresholds', async () => {
    await renderMain()
    const desktop = screen.getByTestId('rule-sentence-desktop')
    expect(desktop.textContent).toBe("A day is flagged when a service's spend is at least $5 and 50% above the median of its 14 finished days before, and stands out from its usual day-to-day swings and its normal weekday and start-of-month patterns. Medium: $25 and 100% above. High: $100 and 200% above.")
    expect(desktop.className.split(/\s+/)).toEqual(expect.arrayContaining(['hidden', 'md:inline']))
  })

  it('phone rule sentence: the compact version names the same checks', async () => {
    await renderMain()
    const phone = screen.getByTestId('rule-sentence-phone')
    expect(phone.textContent).toBe("Flagged when a service's day is at least $5 and 50% above the median of its 14 finished days before, and stands out from its usual day-to-day swings, weekday and start-of-month patterns.")
    expect(phone.className.split(/\s+/)).toContain('md:hidden')
    // Both live in the board's header paragraph, one per breakpoint.
    expect(phone.parentElement).toBe(screen.getByTestId('rule-sentence-desktop').parentElement)
  })
})

// ─── States A–E ────────────────────────────────────────────────────────────

describe('/anomalies: states A–E', () => {
  it('not checked yet (no finished check; not a mock board): no figures, "Not checked yet"', async () => {
    const cov = [coverage({ lastDetection: null, lastSuccessfulDetection: null })]
    await renderMain([], { list: async () => ok(list([], cov)) })
    expect(screen.getByTestId('checked-at').textContent).toBe('Not checked yet')
    expect(screen.queryByTestId('finished-through')).toBeNull()
    expect(screen.getByTestId('state-panel').textContent).toContain('Not checked yet')
    expect(screen.getByTestId('card-open').textContent).toContain('—')
    expect(screen.queryByTestId('anomalies-table')).toBeNull()
  })

  it('B: collecting history — progress and when checks start; no cards or table', async () => {
    const r = run({ accountHistoryDays: 9 })
    const cov = [coverage({ lastDetection: r, lastSuccessfulDetection: r, collectingHistory: { historyDays: 9, requiredDays: 14 } })]
    await renderMain([], { list: async () => ok(list([], cov)) })
    const panel = screen.getByTestId('collecting-history')
    expect(panel.textContent).toContain('Collecting history: 9 of 14 finished days')
    expect(panel.textContent).toContain('Checks start around Dec 6.')
    expect(screen.queryByTestId('summary-cards')).toBeNull()
    expect(screen.queryByTestId('anomalies-table')).toBeNull()
    expect(screen.getByTestId('spend-changes')).toBeTruthy()
  })

  // O-1 case D: with no finished day with spend (credits cover everything), the date would move forward every day.
  it('B with 0 finished days of spend: still "Collecting history", and no date', async () => {
    const r = run({ accountHistoryDays: 0 })
    const cov = [coverage({ lastDetection: r, lastSuccessfulDetection: r, collectingHistory: { historyDays: 0, requiredDays: 14 } })]
    await renderMain([], { list: async () => ok(list([], cov)) })
    expect(screen.getByTestId('collecting-history').textContent).toBe(
      'Collecting history: no finished days with spend yet.A service needs 14 finished days of spend before its days can be compared with a baseline.')
    expect(document.body.textContent).not.toMatch(/Checks start around|0 of 14/)
  })

  it('A: enough history, nothing unusual: the green panel and the quiet cards', async () => {
    await renderMain([], { list: async () => ok(list([], [coverage()])) })
    expect(screen.getByTestId('nothing-unusual').textContent).toBe(
      'No unusual daily spend in up to the last 30 finished daysNo day met the rule. Spend changes by service are still shown below.')
    expect(screen.getByTestId('card-open').textContent).toContain('0')
    expect(screen.getByTestId('card-open').textContent).toContain('Checked up to the last 30 finished days')
    expect(screen.getByTestId('card-severity').textContent).toContain('NoneNo day flagged')
    expect(screen.getByTestId('card-above').textContent).toContain('Nothing flaggedShown when a day is flagged')
    expect(screen.getByTestId('card-services').textContent).toContain('14')
    expect(screen.getByTestId('card-services').textContent).toContain('All with 14+ finished days')
    expect(screen.queryByTestId('too-new')).toBeNull()
    expect(screen.queryByTestId('anomalies-table')).toBeNull()
  })

  it('C: some services too new to check: named, and counted on the services card', async () => {
    const tooNew = [
      { service: 'Amazon Simple Queue Service', historyDays: 6, firstEvaluableDay: '2026-12-05' },
      { service: 'Amazon Bedrock', historyDays: 3, firstEvaluableDay: '2026-12-08' },
    ]
    await renderMain([], { list: async () => ok(list([], [coverage({ servicesTooNew: tooNew })])) })
    expect(screen.getByTestId('too-new').textContent).toBe("2 services have fewer than 14 finished days and aren't checked yet: Bedrock, SQS.")
    expect(screen.getByTestId('card-services').textContent).toContain('With 14+ finished days; 2 too new')
  })

  // Fix round 2, S-4: with services too new to check, State A claims only the services that were checked.
  // O-7: the number of days actually evaluated (each needs 14 finished days before it), not a fixed 30.
  it.each([
    [16, 'No unusual daily spend in up to the last 2 finished days', 'Checked up to the last 2 finished days', 'No day met the rule.'],
    [15, 'No unusual daily spend on the latest finished day', 'Checked the latest finished day', 'No day met the rule.'],
    [14, 'No finished day checked yet', 'No finished day checked yet', 'No finished day is eligible for comparison yet.'],
  ])('A with %i finished days of history: the panel and the card say how many days were evaluated', async (accountHistoryDays, title, card, body) => {
    const r = run({ accountHistoryDays })
    await renderMain([], { list: async () => ok(list([], [coverage({ lastDetection: r, lastSuccessfulDetection: r })])) })
    expect(screen.getByTestId('nothing-unusual').textContent).toBe(`${title}${body} Spend changes by service are still shown below.`)
    expect(screen.getByTestId('card-open').textContent).toContain(card)
    expect(screen.getByTestId('card-open').textContent).not.toContain('30')
  })

  it('A with services too new to check: the rule is claimed only for the services checked, and the note naming them is shown', async () => {
    const tooNew = [{ service: 'Amazon Simple Queue Service', historyDays: 6, firstEvaluableDay: '2026-12-05' }]
    await renderMain([], { list: async () => ok(list([], [coverage({ servicesTooNew: tooNew })])) })
    expect(screen.getByTestId('nothing-unusual').textContent).toBe(
      'No unusual daily spend in up to the last 30 finished daysNo day met the rule for the services checked. Spend changes by service are still shown below.')
    expect(screen.getByTestId('too-new').textContent).toBe("1 service has fewer than 14 finished days and isn't checked yet: SQS.")
  })

  const zeroBaseline = () => [EC2, RDS, S3].map((service, i) => day({
    id: `00000000-0000-4000-8000-00000000f0${i}`, service, usageDay: '2026-06-01', spend: 120, baseline: 0, above: 120, severity: 'high',
  }))

  it('D: three services rising together from $0.00 with credits recorded against each → the credits banner', async () => {
    vi.setSystemTime(new Date('2026-06-03T15:00:00.000Z'))
    const days = zeroBaseline()
    const cov = [coverage({ lastSuccessfulDetection: run({ finishedThrough: '2026-06-01', finishedAt: '2026-06-03T12:00:00.000Z', ceFetchedAt: '2026-06-03T12:00:00.000Z' }) })]
    const detail = async (id: string) => {
      const d = days.find((x) => x.id === id)!
      return ok(detailFor([d], { creditEvidence: { state: 'recorded', lastCreditMonth: '2026-05-01', checkedAt: '2026-06-03T12:00:00.000Z' } }))
    }
    await renderMain(days, { list: async () => ({ data: { success: true, data: { ...list(days, cov), period: { days: 90, fromDay: '2026-03-04', throughDay: '2026-06-01' } } } }), detail })
    const banner = await screen.findByTestId('credit-banner')
    expect(banner.textContent).toContain('3 services rose together on Jun 1: EC2, RDS and S3 (Production)')
    expect(banner.textContent).toContain('Credits were last recorded against each of these services in May.')
    // Group % is not shown against a $0.00 baseline.
    expect(cell(rowFor('EC2'), 'group-pct')).toBe('—')
  })

  it('D: no banner when credits were not recorded against every one of them', async () => {
    vi.setSystemTime(new Date('2026-06-03T15:00:00.000Z'))
    const days = zeroBaseline()
    const detail = async (id: string) => {
      const d = days.find((x) => x.id === id)!
      return ok(detailFor([d], d.service === S3 ? { creditEvidence: { state: 'not_recorded', checkedAt: '2026-06-03T12:00:00.000Z' } }
        : { creditEvidence: { state: 'recorded', lastCreditMonth: '2026-05-01', checkedAt: '2026-06-03T12:00:00.000Z' } }))
    }
    await renderMain(days, { list: async () => ({ data: { success: true, data: { ...list(days), period: { days: 90, fromDay: '2026-03-04', throughDay: '2026-06-01' } } } }), detail })
    await waitFor(() => expect(http.get.mock.calls.filter(([u]) => String(u).startsWith('/api/cost-anomalies/')).length).toBe(3))
    await new Promise((r) => setTimeout(r, 20))
    expect(screen.queryByTestId('credit-banner')).toBeNull()
  })

  it('E: a withdrawn day is struck through, says what AWS revised it to, and offers no action', async () => {
    const days = mainDays().filter((d) => d.status === 'withdrawn')
    await renderMain(days)
    fireEvent.click(screen.getByTestId('tab-withdrawn'))
    expect(within(groupRows()[0]).getByTestId('withdrawn-sentence').textContent).toContain('from $64.00 to $31.00')
    expect(groupRows()[0].textContent).toContain('Withdrawn Nov 24 · was Open')
    fireEvent.click(within(groupRows()[0]).getByRole('button', { name: /View details/ }))
    const panel = await screen.findByTestId('anomaly-detail')
    expect(within(panel).getByTestId('detail-withdrawn').textContent).toBe('AWS revised this day and it no longer meets the rule. Kept for your records.')
    expect(within(panel).queryByTestId('detail-actions')).toBeNull()
  })

  // O-10: the status it had, in the table, the phone list and the panel.
  it('E: a withdrawn row says which status it had before', async () => {
    const days = mainDays().filter((d) => d.status === 'withdrawn').map((d) => ({ ...d, statusBeforeWithdrawal: 'acknowledged' as const }))
    await renderMain(days)
    fireEvent.click(screen.getByTestId('tab-withdrawn'))
    // Table and phone list: "Withdrawn" above a smaller, muted date and status. The panel's header line keeps one line.
    for (const el of [groupRows()[0], screen.getByTestId('anomalies-list')]) {
      const label = within(el).getByTestId('status-label')
      expect(label.textContent).toBe('Withdrawn Nov 24 · was Acknowledged')
      const second = within(label).getByTestId('status-before')
      expect(second.textContent).toBe('Nov 24 · was Acknowledged')
      expect(within(label).queryByTestId('earlier-statuses')).toBeNull()
      expect(second.className.split(' ')).toEqual(expect.arrayContaining(['block', 'text-label', 'text-ink-muted']))
    }
    fireEvent.click(within(groupRows()[0]).getByRole('button', { name: /View details/ }))
    expect(within(await screen.findByTestId('anomaly-detail')).getByTestId('status-label').textContent).toBe('Withdrawn Nov 24 · was Acknowledged')
  })

  // Founder ruling, fix round 2: every combination of earlier statuses. With several, the line gives their number, and
  // the screen-reader text and the tooltip give all of them.
  const EARLIER = [['open', 'Open'], ['acknowledged', 'Acknowledged'], ['resolved', 'Resolved'], ['not_anomaly', 'Not an anomaly']] as const
  const combinations = Array.from({ length: 15 }, (_, i) => EARLIER.filter((_s, bit) => (i + 1) & (1 << bit)))
  const withdrawnRun = (statuses: typeof combinations[number]) => statuses.map(([statusBeforeWithdrawal], i) => day({
    id: `00000000-0000-4000-8000-00000000e0${i}0`, service: S3, usageDay: `2026-11-${20 + i}`, spend: 64, baseline: 24, above: 40, severity: 'medium',
    status: 'withdrawn', withdrawnAt: '2026-11-24T08:00:00.000Z', revisedSpend: 31, statusBeforeWithdrawal,
  }))
  const phrase = (names: string[]) => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

  it.each(combinations.map((c) => [phrase(c.map(([, name]) => name)), c] as const))('E: earlier statuses in full, table and phone list: %s', async (full, statuses) => {
    await renderMain(withdrawnRun(statuses))
    fireEvent.click(screen.getByTestId('tab-withdrawn'))
    expect(groupRows()).toHaveLength(1)
    for (const el of [groupRows()[0], screen.getByTestId('anomalies-list')]) {
      const label = within(el).getByTestId('status-label')
      if (statuses.length === 1) {
        expect(label.textContent).toBe(`Withdrawn Nov 24 · was ${full}`)
        continue
      }
      const trigger = within(label).getByRole('button', { name: `${statuses.length} earlier statuses: ${full}` })
      expect(trigger.querySelector('.sr-only')!.textContent).toBe(`: ${full}`)
      // Never a button inside the card's button.
      expect(trigger.parentElement!.closest('button')).toBeNull()
      const tip = `Statuses before it was withdrawn: ${full}`
      expect(screen.queryByRole('tooltip')).toBeNull()
      fireEvent.focus(trigger)
      expect((await screen.findByRole('tooltip')).textContent).toBe(tip)
      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
      fireEvent.pointerDown(trigger, { pointerType: 'touch' })
      fireEvent.click(trigger)
      expect((await screen.findByRole('tooltip')).textContent).toBe(tip)
      // The tap is the tooltip's, not the card's.
      expect(screen.queryByTestId('anomaly-detail')).toBeNull()
      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
    }
  })

  // Review L-1, the reviewer's case, through the panel: the API's `first` figures and each entry's own spend decide.
  it('a day withdrawn by a baseline change that meets the rule again: History never says AWS revised it', async () => {
    const d = { ...mainDays().find((x) => x.status === 'withdrawn')!, status: 'open' as const, spend: 64, revisedSpend: null, withdrawnAt: null, statusBeforeWithdrawal: null, first: { spend: 64 } }
    const entry = (reason: string, to: 'open' | 'withdrawn', at: string) => ({ dayId: d.id, actor: 'system', from: null, to, reason, note: null, details: { spend: 64, baseline: 50 }, at })
    await renderMain([d], { detail: async () => ok(detailFor([d], { history: [
      entry('no_longer_qualifies', 'withdrawn', '2026-11-24T08:00:00.000Z'), entry('requalified', 'open', '2026-11-25T08:00:00.000Z'),
    ] })) })
    fireEvent.click(within(groupRows()[0]).getByRole('button', { name: /View details/ }))
    const history = (await within(await screen.findByTestId('anomaly-detail')).findByTestId('detail-history'))
    await waitFor(() => expect(history.textContent).toContain('After a later check, Nov 19 meets the rule again.'))
    expect(history.textContent).toContain('After a later check, Nov 19 no longer meets the rule (withdrawn)')
    expect(history.textContent).not.toContain('AWS revised')
  })

  it('the same day, with AWS having revised its spend down and back up: both History lines say so', async () => {
    const d = { ...mainDays().find((x) => x.status === 'withdrawn')!, status: 'open' as const, spend: 64, revisedSpend: null, withdrawnAt: null, statusBeforeWithdrawal: null, first: { spend: 64 } }
    const entry = (reason: string, to: 'open' | 'withdrawn', spend: number, at: string) => ({ dayId: d.id, actor: 'system', from: null, to, reason, note: null, details: { spend }, at })
    await renderMain([d], { detail: async () => ok(detailFor([d], { history: [
      entry('no_longer_qualifies', 'withdrawn', 31, '2026-11-24T08:00:00.000Z'), entry('requalified', 'open', 64, '2026-11-25T08:00:00.000Z'),
    ] })) })
    fireEvent.click(within(groupRows()[0]).getByRole('button', { name: /View details/ }))
    const history = (await within(await screen.findByTestId('anomaly-detail')).findByTestId('detail-history'))
    // Both lists say it: desktop and phone.
    await waitFor(() => expect(history.textContent!.split('AWS revised Nov 19; it meets the rule again')).toHaveLength(3))
    expect(history.textContent!.split('AWS revised Nov 19; it no longer meets the rule (withdrawn)')).toHaveLength(3)
  })

  // O-8: withdrawn because its baseline moved. Nothing on the row or in the panel may say AWS revised the day.
  it('E: a withdrawn day whose spend did not change: no "AWS revised" in the row, the phone list or the panel', async () => {
    const days = mainDays().filter((d) => d.status === 'withdrawn').map((d) => ({ ...d, revisedSpend: 64.002 }))
    const withdrawal = { dayId: days[0].id, actor: 'system', from: 'open' as const, to: 'withdrawn' as const, reason: 'no_longer_qualifies', note: null, details: null, at: '2026-11-24T08:00:00.000Z' }
    await renderMain(days, { detail: async () => ok(detailFor(days, { history: [withdrawal] })) })
    fireEvent.click(screen.getByTestId('tab-withdrawn'))
    const sentence = 'After a later check, this day no longer meets the rule. Kept for your records.'
    expect(within(groupRows()[0]).getByTestId('withdrawn-sentence').textContent).toBe(sentence)
    expect(screen.getByTestId('anomalies-list').textContent).toContain(sentence)
    fireEvent.click(within(groupRows()[0]).getByRole('button', { name: /View details/ }))
    const panel = await screen.findByTestId('anomaly-detail')
    await within(panel).findByTestId('detail-chart-desktop')
    expect(within(panel).getByTestId('detail-withdrawn').textContent).toBe(sentence)
    expect(within(panel).getByTestId('detail-figures').textContent).toBe('Spend that day$64.00Baseline$24.00/day')
    expect(within(panel).getByTestId('detail-history').textContent).toContain('After a later check, Nov 19 no longer meets the rule (withdrawn)')
    expect(document.body.textContent).not.toMatch(/AWS (later )?revised/)
    for (const variant of ['desktop', 'phone'] as const) {
      expect(within(panel).getByTestId(`detail-chart-${variant}`).getAttribute('aria-label')).toMatch(/, Nov 19 no longer flagged$/)
    }
  })

  it('a failed latest check is said, with the last good one still shown', async () => {
    const cov = [coverage({ lastDetection: run({ outcome: 'failed', finishedAt: '2026-12-01T14:00:00.000Z', errorCode: 'CE_THROTTLED' }) })]
    await renderMain(mainDays().filter((d) => d.awsAccountId === ACCOUNT_A), { list: async () => ok(list(mainDays().filter((d) => d.awsAccountId === ACCOUNT_A), cov)) })
    expect(screen.getByTestId('check-failed').textContent).toMatch(/^The last check didn't finish \(today, .*\); showing the one above\.$/)
  })
})

// ─── Flag off, plan and load states ───────────────────────────────────────

describe('/anomalies: flag off, plan and load states', () => {
  it('flag off (503 COST_ANOMALIES_NOT_ENABLED): today\'s page, unchanged', async () => {
    serve({ list: async () => { throw notEnabled() } }, [])
    render(<AnomaliesPage />)
    expect(await screen.findByText(LEGACY_TEXT)).toBeTruthy()
    expect(screen.queryByTestId('anomalies-page')).toBeNull()
    expect(screen.queryByTestId('anomalies-error')).toBeNull()
    expect(listCalls()).toHaveLength(1)
  })

  it('another 503 is an error with Try again, not today\'s page', async () => {
    let calls = 0
    serve({ list: async () => { calls += 1; if (calls === 1) throw axiosError(503, { success: false, code: 'SERVICE_UNAVAILABLE' }); return ok(list(mainDays())) } }, mainDays())
    render(<AnomaliesPage />)
    const error = await screen.findByTestId('anomalies-error')
    expect(error.textContent).toContain("Couldn't load anomalies")
    expect(screen.queryByText(LEGACY_TEXT)).toBeNull()
    fireEvent.click(within(error).getByRole('button', { name: 'Try again' }))
    expect(await screen.findByTestId('anomalies-page')).toBeTruthy()
  })

  it('402 TIER_REQUIRED: today\'s plan lock with the server\'s plan', async () => {
    serve({ list: async () => { throw axiosError(402, tierRequiredBody('pro')) } }, [])
    render(<AnomaliesPage />)
    expect(await screen.findByText('This feature is on the Optimization Engine plan.')).toBeTruthy()
    expect(screen.queryByTestId('anomalies-page')).toBeNull()
  })

  it('below Pro: today\'s page and no /api/cost-anomalies request', async () => {
    plan.value = { status: 'known', isKnown: true, isPro: false, isEnterprise: false, tier: 'starter', retry: vi.fn() }
    serve({}, mainDays())
    render(<AnomaliesPage />)
    await waitFor(() => expect(screen.queryByTestId('plan-loading')).toBeNull())
    expect(screen.queryByTestId('anomalies-page')).toBeNull()
    expect(listCalls()).toHaveLength(0)
  })

  it('plan loading: the loading state and no request', async () => {
    plan.value = { status: 'loading', isKnown: false, isPro: false, isEnterprise: false, tier: 'free', retry: vi.fn() }
    serve({}, mainDays())
    render(<AnomaliesPage />)
    expect(screen.getByTestId('plan-loading')).toBeTruthy()
    expect(listCalls()).toHaveLength(0)
  })

  it('while the list loads: the loading state', async () => {
    serve({ list: () => new Promise(() => {}) }, [])
    render(<AnomaliesPage />)
    expect(screen.getByTestId('plan-loading')).toBeTruthy()
    await waitFor(() => expect(listCalls()).toHaveLength(1))
    expect(screen.getByTestId('plan-loading')).toBeTruthy()
  })

  it('no AWS account connected: the header and the shared not-connected card', async () => {
    accounts.value = { accounts: [], connection: 'not_connected' }
    serve({ list: async () => ok(list([], [])) }, [])
    render(<AnomaliesPage />)
    expect(await screen.findByRole('heading', { name: 'Anomaly Detection' })).toBeTruthy()
    expect(screen.queryByTestId('anomalies-page')).toBeNull()
    expect(screen.queryByTestId('anomalies-table')).toBeNull()
    expect(document.body.textContent).toMatch(/Connect/i)
  })
})

// ─── Detail panel and actions ─────────────────────────────────────────────

async function openEc2() {
  fireEvent.click(within(rowFor('EC2')).getByRole('button', { name: /View details/ }))
  const panel = await screen.findByTestId('anomaly-detail')
  await within(panel).findByTestId('detail-chart-desktop')
  return panel
}

describe('/anomalies: the detail panel', () => {
  it('figures, chart with the flagged days, how it was found, source and history, from the stored numbers', async () => {
    await renderMain()
    const panel = await openEc2()
    expect(within(panel).getByRole('heading', { name: 'EC2 spend, Nov 24–26 (3 days)' })).toBeTruthy()
    const figures = within(panel).getByTestId('detail-figures').textContent!
    expect(figures).toContain('$4,080.00')
    expect(figures).toContain('$310.00/day')
    expect(figures).toContain('+$3,150.00')
    expect(within(within(panel).getByTestId('detail-chart-desktop')).getAllByTestId('chart-flagged')).toHaveLength(3)
    expect(within(panel).getByTestId('how-found').textContent).toBe(
      'Each day was compared with the median of the 14 finished days before it ($310.00). '
      + 'Nov 24 was $1,100.00 (355%) above, Nov 25 $1,070.00 (345%) and Nov 26 $980.00 (316%), each at least $100 and 200% above, so each is High. '
      + 'They are grouped because they are consecutive. Nov 27 was $322.00 and was not flagged.')
    expect(within(panel).getByTestId('detail-source').textContent).toBe(
      `Source: AWS Cost Explorer, daily spend for ${EC2} in the Production account. No credits were recorded against EC2 since Aug 1.`)
    const history = within(panel).getByTestId('detail-history').textContent!
    expect(history).toContain('Flagged once Nov 24 was finished')
    expect(history).toContain('No one has acknowledged or resolved it yet.')
    expect(within(panel).getByTestId('detail-actions').textContent).toBe('AcknowledgeMark resolvedNot an anomaly')
  })

  it('on top of the app\'s floating widgets (they are z-50), and the phone has the compact sentence', async () => {
    await renderMain()
    const panel = await openEc2()
    expect(panel.parentElement!.className).toContain('z-[60]')
    expect(within(panel).getByTestId('how-found-phone').textContent).toBe(
      'Each day was compared with the median of the 14 finished days before it ($310.00). '
      + 'All three were at least $100 and 200% above, so each is High. Nov 27 was $322.00 and was not flagged.')
  })

  it('Escape and Close close it', async () => {
    await renderMain()
    await openEc2()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('anomaly-detail')).toBeNull()
    await openEc2()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByTestId('anomaly-detail')).toBeNull()
  })

  it('a group action is one call per day; success names every day', async () => {
    await renderMain()
    const panel = await openEc2()
    fireEvent.click(within(within(panel).getByTestId('detail-actions')).getByRole('button', { name: 'Acknowledge' }))
    const result = await within(panel).findByTestId('action-result')
    expect(result.getAttribute('role')).toBe('status')
    expect(result.textContent).toBe('Acknowledged: Nov 24, Nov 25 and Nov 26.')
    expect(http.post.mock.calls.map(([u, body]) => [u, body])).toEqual([
      ['/api/cost-anomalies/00000000-0000-4000-8000-0000000000e1/acknowledge', {}],
      ['/api/cost-anomalies/00000000-0000-4000-8000-0000000000e2/acknowledge', {}],
      ['/api/cost-anomalies/00000000-0000-4000-8000-0000000000e3/acknowledge', {}],
    ])
    // The list is read again after the change.
    await waitFor(() => expect(listCalls().length).toBeGreaterThanOrEqual(2))
  })

  it('partial failure: names the days that changed and the one that did not; never a success; the panel moves to the failed day', async () => {
    await renderMain(mainDays(), {
      act: async (id) => {
        if (id.endsWith('e2')) throw axiosError(409, { success: false, error: 'Conflict', status: 'acknowledged' })
        return ok({ day: null })
      },
    })
    const panel = await openEc2()
    fireEvent.click(within(within(panel).getByTestId('detail-actions')).getByRole('button', { name: 'Acknowledge' }))
    const result = await screen.findByTestId('action-result')
    expect(result.getAttribute('role')).toBe('alert')
    expect(result.textContent).toBe('Acknowledged: Nov 24 and Nov 26. Not changed: Nov 25 (it is already acknowledged). Nothing else was changed.')
    expect(screen.queryByRole('status', { name: /Acknowledged: Nov 24, Nov 25/ })).toBeNull()
    expect(http.post).toHaveBeenCalledTimes(3)
    await waitFor(() => expect(screen.getByRole('heading', { name: 'EC2 spend, Nov 25' })).toBeTruthy())
  })

  it('every day failing: an alert, no success text', async () => {
    await renderMain(mainDays(), { act: async () => { throw axiosError(403, { success: false }) } })
    const panel = await openEc2()
    fireEvent.click(within(within(panel).getByTestId('detail-actions')).getByRole('button', { name: 'Mark resolved' }))
    const result = await within(panel).findByTestId('action-result')
    expect(result.getAttribute('role')).toBe('alert')
    expect(result.textContent).toBe("Not changed: Nov 24 (your role can't change statuses), Nov 25 (your role can't change statuses) and Nov 26 (your role can't change statuses). Nothing else was changed; try again.")
    expect(result.textContent).not.toMatch(/^Marked resolved/)
  })
})

// ─── Fix round 1, F-8: the chart through the latest finished day ──────────

/** 60 finished days through Nov 27 for the connected account (A): EC2 ~$310 with Nov 24–26 flagged and $322 on Nov 27; RDS and S3 alongside. */
function longTrend() {
  const out: Array<{ date: string; reportState: string; byService?: Array<{ service: string; amount: number }> }> = []
  for (let i = 59; i >= 0; i--) {
    const date = new Date(Date.UTC(2026, 10, 27 - i)).toISOString().slice(0, 10)
    const ec2 = ({ '2026-11-24': 1410, '2026-11-25': 1380, '2026-11-26': 1290, '2026-11-27': 322 } as Record<string, number>)[date] ?? 300 + ((i * 7) % 23)
    out.push({ date, reportState: 'final', byService: [{ service: EC2, amount: ec2 }, { service: RDS, amount: 2000 }, { service: S3, amount: 38.9 }] })
  }
  out.push({ date: '2026-11-28', reportState: 'updating', byService: [{ service: EC2, amount: 5000 }] })
  return out
}

async function openRow(label: string) {
  fireEvent.click(within(rowFor(label)).getByRole('button', { name: /View details/ }))
  const panel = await screen.findByTestId('anomaly-detail')
  await within(panel).findByTestId('detail-chart-desktop')
  return panel
}

describe('/anomalies: detail chart through the latest finished day (F-8)', () => {
  it('desktop and phone charts run to the latest finished day, flagged days marked, baseline line kept', async () => {
    await renderMain(mainDays(), { trend: async () => ok(longTrend()) })
    const panel = await openRow('EC2')
    for (const variant of ['desktop', 'phone'] as const) {
      const chart = within(panel).getByTestId(`detail-chart-${variant}`)
      expect(chart.getAttribute('aria-label')).toBe('EC2 daily spend over 31 finished days, Oct 28 to Nov 27, flagged on Nov 24–26, highest $1,410.00')
      expect(within(chart).getAllByTestId('chart-flagged')).toHaveLength(3)
      const baselines = within(chart).getAllByTestId('chart-baseline')
      // One dashed run across all 31 days: the latest finished day has its baseline too.
      expect(baselines).toHaveLength(1)
      expect(baselines[0].getAttribute('points')!.trim().split(/\s+/)).toHaveLength(31)
    }
    expect(panel.textContent).toContain('$ per day · last 31 finished days · dashed line = baseline (14-day median)')
    expect(panel.textContent).toContain('Last 31 finished days · dashed = baseline')
    // No request was added: the trend is read once, by the page, with the existing range.
    expect(http.get.mock.calls.filter(([u]) => u === '/api/platform/costs/trend')).toEqual([['/api/platform/costs/trend', { params: { range: '90d' } }]])
  })

  it('a finding on another AWS account keeps its stored chart (the trend is the connected account\'s)', async () => {
    await renderMain(mainDays(), { trend: async () => ok(longTrend()) })
    const panel = await openRow('RDS')
    for (const variant of ['desktop', 'phone'] as const) {
      const chart = within(panel).getByTestId(`detail-chart-${variant}`)
      expect(chart.getAttribute('aria-label')).toBe('RDS daily spend over 29 finished days, Oct 28 to Nov 25, flagged on Nov 25, highest $221.00')
    }
  })
})

describe('/anomalies: organization isolation', () => {
  it('no request names an organization: the API scopes every read and action by the signed-in token', async () => {
    await renderMain()
    const panel = await openEc2()
    fireEvent.click(within(within(panel).getByTestId('detail-actions')).getByRole('button', { name: 'Acknowledge' }))
    await within(panel).findByTestId('action-result')
    const requests = [...http.get.mock.calls, ...http.post.mock.calls].map((c) => JSON.stringify(c))
    expect(requests.length).toBeGreaterThan(4)
    for (const r of requests) {
      expect(r).not.toContain(ORG_ID)
      expect(r).not.toMatch(/organi[sz]ation/i)
    }
  })

  it("another organization's finding (404) is never shown: the panel says it couldn't load the details", async () => {
    await renderMain(mainDays(), { detail: async () => { throw axiosError(404, { success: false, error: 'Not found' }) } })
    fireEvent.click(within(rowFor('EC2')).getByRole('button', { name: /View details/ }))
    const panel = await screen.findByTestId('anomaly-detail')
    expect((await within(panel).findAllByText(/Couldn't load the details\./)).length).toBeGreaterThan(0)
    expect(within(panel).queryByTestId('detail-chart-desktop')).toBeNull()
  })
})


// ─── Fix round 2 ───────────────────────────────────────────────────────────

/**
 * B-1, the reviewer's reproduction: today (Dec 2) already has line items, so the trend says 'final' for Nov 29..Dec 1
 * although Cost Explorer has reported only part of them (EC2 $120 against its usual $300, S3 not at all). The connected
 * account's latest run (PR-1) finished through Nov 28: the header's day, and the last day anything on the page treats as
 * finished.
 */
function laggedTrend() {
  const out: Array<{ date: string; reportState: string; byService: Array<{ service: string; amount: number }> }> = []
  for (let i = 60; i >= 0; i--) {
    const date = new Date(Date.UTC(2026, 11, 2 - i)).toISOString().slice(0, 10)
    const ec2 = ({ '2026-11-24': 1410, '2026-11-25': 1380, '2026-11-26': 1290 } as Record<string, number>)[date] ?? 300
    out.push(date >= '2026-11-29'
      ? { date, reportState: date === '2026-12-02' ? 'updating' : 'final', byService: [{ service: EC2, amount: 120 }] }
      : { date, reportState: 'final', byService: [{ service: EC2, amount: ec2 }, { service: S3, amount: 38.9 }] })
  }
  return out
}

describe('fix round 2, B-1: nothing after the finished-through day is treated as finished', () => {
  const laggedDays = () => [
    ...mainDays().filter((d) => d.service === EC2),
    day({ id: '00000000-0000-4000-8000-0000000000a8', service: S3, usageDay: '2026-11-28', spend: 56, baseline: 36, severity: 'low' }),
  ]
  async function renderLagged() {
    vi.setSystemTime(new Date('2026-12-02T10:00:00.000Z'))
    const days = laggedDays()
    const cov = [coverage({ lastDetection: run({ finishedThrough: '2026-11-28' }), lastSuccessfulDetection: run({ finishedThrough: '2026-11-28' }) })]
    const answer = { ...list(days, cov), period: { days: 90, fromDay: '2026-08-31', throughDay: '2026-11-28' } }
    await renderMain(days, { list: async () => ok(answer), trend: async () => ok(laggedTrend()) })
  }
  const partlyReported = /Nov 29|Nov 30|Dec 1\b/
  /** What the panel draws and says about the days (the history's own timestamps are when things happened, not usage days). */
  const drawnAndSaid = (panel: HTMLElement) => ['detail-chart-desktop', 'detail-chart-phone', 'how-found', 'how-found-phone']
    .map((id) => { const el = within(panel).getByTestId(id); return `${el.getAttribute('aria-label') ?? ''} ${el.textContent}` }).join(' ')

  it('header, detail chart, next-day sentence: through Nov 28, never Nov 29..Dec 1', async () => {
    await renderLagged()
    expect(screen.getByTestId('finished-through').textContent).toBe('Finished days through Nov 28 (UTC); later days aren\'t finished or checked yet.')
    const panel = await openRow('EC2')
    for (const variant of ['desktop', 'phone'] as const) {
      const aria = within(panel).getByTestId(`detail-chart-${variant}`).getAttribute('aria-label')!
      expect(aria).toBe('EC2 daily spend over 32 finished days, Oct 28 to Nov 28, flagged on Nov 24–26, highest $1,410.00')
    }
    expect(panel.textContent).toContain('last 32 finished days')
    expect(within(panel).getByTestId('how-found').textContent).toMatch(/Nov 27 was \$300\.00 and was not flagged\.$/)
    expect(within(panel).getByTestId('how-found-phone').textContent).toMatch(/Nov 27 was \$300\.00 and was not flagged\.$/)
    expect(drawnAndSaid(panel)).not.toMatch(partlyReported)
    expect(drawnAndSaid(panel)).not.toContain('$120.00')
  })

  it('a group ending on the finished-through day: no "next day … was not flagged" (PR-1 never evaluated Nov 29)', async () => {
    await renderLagged()
    const panel = await openRow('S3')
    expect(within(panel).getByTestId('how-found').textContent).not.toMatch(/was not flagged/)
    expect(within(panel).getByTestId('how-found-phone').textContent).not.toMatch(/was not flagged/)
    expect(drawnAndSaid(panel)).not.toMatch(partlyReported)
  })

  it('"Spend changes by service" compares Nov 28, not Dec 1\'s partial day', async () => {
    await renderLagged()
    const rows = await screen.findAllByTestId('spend-change-row')
    expect(screen.getByTestId('spend-changes-caption').textContent).toMatch(/^Nov 28 against each service's 7-day average/)
    const section = screen.getByTestId('spend-changes')
    expect(section.textContent).not.toMatch(partlyReported)
    expect(section.textContent).not.toContain('−$128.57')
    // S3 isn't reported at all on Nov 29..Dec 1; on Nov 28 it is its usual $38.90, not a fall to $0.00.
    expect(rows.find((r) => r.textContent!.includes('S3'))!.textContent).toContain('No change')
  })
})

describe('fix round 2, S-1: the header reads only the connected account\'s runs', () => {
  /** The organization reconnected a different AWS account: B's rows stay in coverage (PR-1 keeps its latest runs). */
  const oldCoverage = () => coverage({
    awsAccountId: ACCOUNT_B,
    lastDetection: run({ awsAccountId: ACCOUNT_B, outcome: 'failed', finishedAt: '2026-11-01T03:00:00.000Z', ceFetchedAt: null, finishedThrough: null }),
    lastSuccessfulDetection: run({ awsAccountId: ACCOUNT_B, finishedAt: '2026-10-31T03:00:00.000Z', ceFetchedAt: '2026-10-31T03:00:00.000Z', finishedThrough: '2026-10-28' }),
  })
  beforeEach(() => {
    // aws_accounts is UNIQUE per organization: after the reconnect only the new account (A) is listed.
    accounts.value = { accounts: [{ id: 3, account_id: ACCOUNT_A, nickname: 'Production', status: 'active' }], connection: 'connected' }
  })

  it('after a reconnect to a different account: "Checked" and "Finished days through" are the connected account\'s, whatever is selected', async () => {
    const days = mainDays()
    await renderMain(days, { list: async () => ok(list(days, [oldCoverage(), coverage()])) })
    const header = () => [screen.getByTestId('finished-through').textContent, screen.getByTestId('checked-at').textContent]
    expect(header()).toEqual(['Finished days through Nov 27 (UTC); later days aren\'t finished or checked yet.', expect.stringMatching(/^Checked today, /)])
    // The old account's failed run is not this account's check.
    expect(screen.queryByTestId('check-failed')).toBeNull()
    expect(document.body.textContent).not.toMatch(/Oct 28|Oct 31/)
    // Choosing the old account in the select never brings its runs into the header.
    fireEvent.change(screen.getByTestId('account-filter'), { target: { value: ACCOUNT_B } })
    expect(header()).toEqual(['Finished days through Nov 27 (UTC); later days aren\'t finished or checked yet.', expect.stringMatching(/^Checked today, /)])
    expect(document.body.textContent).not.toMatch(/Oct 28|Oct 31/)
  })

  it('the connected account has no successful run yet: "Not checked yet", never the old account\'s dates', async () => {
    const fresh = coverage({ lastDetection: null, lastSuccessfulDetection: null })
    await renderMain([], { list: async () => ok(list([], [oldCoverage(), fresh])) })
    expect(screen.getByTestId('checked-at').textContent).toBe('Not checked yet')
    expect(screen.queryByTestId('finished-through')).toBeNull()
    expect(document.body.textContent).not.toMatch(/Oct 28|Oct 31/)
  })

  it('the accounts list did not load: no account is known to be connected, so no run dates at all', async () => {
    accounts.value = new Error('accounts failed')
    await renderMain(mainDays())
    expect(screen.queryByTestId('finished-through')).toBeNull()
    expect(screen.queryByTestId('checked-at')).toBeNull()
  })
})

describe('fix round 2, S-2: a withdrawn day\'s panel shows the revised spend; the flagged figures are history only', () => {
  async function openWithdrawn(days: AnomalyDay[]) {
    await renderMain(days)
    fireEvent.click(screen.getByTestId('tab-withdrawn'))
    fireEvent.click(within(groupRows()[0]).getByRole('button', { name: /View details/ }))
    const panel = await screen.findByTestId('anomaly-detail')
    await within(panel).findByTestId('detail-chart-desktop')
    return panel
  }
  /** The panel's text outside its History section. */
  const outsideHistory = (panel: HTMLElement) => {
    const copy = panel.cloneNode(true) as HTMLElement
    copy.querySelector('[data-testid="detail-history"]')!.remove()
    return copy.textContent!
  }

  it('desktop and phone: "Revised spend $31.00" is the main figure, it no longer meets the rule, and "was $64.00, Medium" is history', async () => {
    const panel = await openWithdrawn(mainDays().filter((d) => d.status === 'withdrawn'))
    const figures = within(panel).getByTestId('detail-figures').textContent!
    expect(figures).toBe('Revised spend$31.00Baseline$24.00/day')
    expect(within(panel).getByTestId('detail-withdrawn').textContent).toContain('it no longer meets the rule')
    const how = 'When it was flagged, Nov 19 was compared with the median of the 14 finished days before it ($24.00). AWS later revised it to $31.00, and it no longer meets the rule.'
    expect(within(panel).getByTestId('how-found').textContent).toMatch(new RegExp(`^${how.replace(/[.$()]/g, '\\$&')}`))
    expect(within(panel).getByTestId('how-found-phone').textContent).toMatch(new RegExp(`^${how.replace(/[.$()]/g, '\\$&')}`))
    // Never the flagged figures or severity as current: not in the figures, the sentences, the chart or a pill.
    expect(outsideHistory(panel)).not.toMatch(/\$64\.00|\+\$40\.00|167%|Medium|so it is/)
    expect(within(panel).queryByTestId('severity-pill')).toBeNull()
    for (const variant of ['desktop', 'phone'] as const) {
      const chart = within(panel).getByTestId(`detail-chart-${variant}`)
      expect(within(chart).queryAllByTestId('chart-flagged')).toHaveLength(0)
      expect(within(chart).getAllByTestId('chart-withdrawn')).toHaveLength(1)
      expect(chart.getAttribute('aria-label')).toMatch(/, Nov 19 revised by AWS and no longer flagged$/)
    }
    // History, desktop and phone: the figures from when it was flagged, as history.
    const history = within(panel).getByTestId('detail-history').textContent!
    expect(history.match(/Flagged once Nov 19 was finished · was \$64\.00, Medium/g)).toHaveLength(2)
  })

  it('phone Days list of a withdrawn group: revised amounts only', async () => {
    const days = [
      day({ id: '00000000-0000-4000-8000-0000000000c1', service: EC2, usageDay: '2026-11-19', spend: 640, baseline: 200, severity: 'high', status: 'withdrawn', withdrawnAt: '2026-11-24T08:00:00.000Z', revisedSpend: 210, statusBeforeWithdrawal: 'open' }),
      day({ id: '00000000-0000-4000-8000-0000000000c2', service: EC2, usageDay: '2026-11-20', spend: 650, baseline: 200, severity: 'high', status: 'withdrawn', withdrawnAt: '2026-11-24T08:00:00.000Z', revisedSpend: 220, statusBeforeWithdrawal: 'open' }),
    ]
    const panel = await openWithdrawn(days)
    expect(within(panel).getByTestId('detail-figures').textContent).toBe('Revised spend, 2 days$430.00Baseline$200.00/day')
    expect(outsideHistory(panel)).toContain('Nov 19Revised $210.00')
    expect(outsideHistory(panel)).toContain('Nov 20Revised $220.00')
    expect(outsideHistory(panel)).not.toMatch(/\$640\.00|\$650\.00|\$1,290\.00|High|so each is/)
    expect(within(panel).getByTestId('detail-history').textContent).toContain('Nov 20 added to this anomaly · was $650.00, High')
  })
})

describe('fix round 2, S-3: the detail panel keeps and returns focus', () => {
  const desktopWidth = (matches: boolean) => vi.stubGlobal('matchMedia', (query: string) => ({
    matches: matches && query === '(min-width: 768px)', media: query, addEventListener: () => {}, removeEventListener: () => {},
  }))
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  async function openFromViewDetails() {
    const opener = within(rowFor('EC2')).getByRole('button', { name: /View details/ })
    opener.focus()
    fireEvent.click(opener)
    const panel = await screen.findByTestId('anomaly-detail')
    await within(panel).findByTestId('detail-chart-desktop')
    return { opener, panel }
  }

  it('desktop: focus starts on Close; Tab and Shift+Tab wrap inside; Escape closes and returns focus to "View details"', async () => {
    desktopWidth(true)
    await renderMain()
    const { opener, panel } = await openFromViewDetails()
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'Close' }))
    const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)]
    const first = items[0]
    const last = items[items.length - 1]
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    // Focus somehow behind the backdrop: the next Tab brings it back into the panel.
    screen.getByTestId('account-filter').focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(panel.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByTestId('anomaly-detail')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('desktop: Close returns focus to "View details" too', async () => {
    desktopWidth(true)
    await renderMain()
    const { opener, panel } = await openFromViewDetails()
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }))
    expect(screen.queryByTestId('anomaly-detail')).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('phone: focus starts on the back control', async () => {
    desktopWidth(false)
    await renderMain()
    const { opener, panel } = await openFromViewDetails()
    expect(document.activeElement).toBe(within(panel).getByRole('button', { name: 'Back to anomalies' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Back to anomalies' }))
    expect(document.activeElement).toBe(opener)
  })
})

describe('fix round 2, nits', () => {
  it('N-2: when a re-read leaves the open panel\'s days with different statuses, it shows one status only', async () => {
    let reads = 0
    const days = mainDays()
    const acknowledgedElsewhere = days.map((d) => (d.id.endsWith('e1') ? { ...d, status: 'acknowledged' as const } : d))
    await renderMain(days, {
      list: async () => { reads += 1; return ok(list(reads === 1 ? days : acknowledgedElsewhere)) },
      act: async () => { throw axiosError(500, { success: false }) },
    })
    const panel = await openEc2()
    fireEvent.click(within(within(panel).getByTestId('detail-actions')).getByRole('button', { name: 'Mark resolved' }))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'EC2 spend, Nov 24' })).toBeTruthy())
    expect(within(screen.getByTestId('anomaly-detail')).getByTestId('status-label').textContent).toBe('Acknowledged')
    expect(within(screen.getByTestId('anomaly-detail')).getByTestId('detail-actions').textContent).toBe('Mark resolvedNot an anomaly')
  })

  it('N-5: the expand chevron is drawn at 16 px with a 24 px hit area', async () => {
    await renderMain()
    const toggle = within(rowFor('EC2')).getByTestId('group-toggle')
    expect(toggle.className.split(/\s+/)).toEqual(expect.arrayContaining(['h-4', 'w-4', 'relative', 'before:absolute', 'before:-inset-1']))
  })

  it('N-7: a group with unequal baselines shows above ÷ (baseline per day × days), not the mean of the daily %', async () => {
    const days = [
      day({ service: EC2, usageDay: '2026-11-24', spend: 400, baseline: 100, severity: 'high' }),
      day({ service: EC2, usageDay: '2026-11-25', spend: 500, baseline: 200, severity: 'high' }),
    ]
    await renderMain(days)
    const ec2 = rowFor('EC2')
    expect(cell(ec2, 'group-spend')).toBe('$900.00')
    expect(cell(ec2, 'group-baseline')).toBe('$150.00')
    expect(cell(ec2, 'group-above')).toBe('+$600.00')
    // 600 ÷ (150 × 2) = +200%; the mean of +300% and +150% would be +225%.
    expect(cell(ec2, 'group-pct')).toBe('+200%')
  })
})

// ─── O-6: today's check on the first visit of the day ─────────────────────

describe('O-6: the saved list is re-read after the trend, never the trend itself', () => {
  const TODAY = '2026-12-01T15:00:05.000Z'
  const answer = (at: string, finishedThrough: string) => {
    const r = run({ finishedAt: at, ceFetchedAt: at, finishedThrough })
    return ok(list([], [coverage({ lastDetection: r, lastSuccessfulDetection: r })]))
  }
  const yesterdays = () => answer('2026-11-30T20:00:00.000Z', '2026-11-26')
  const todays = () => answer(TODAY, '2026-11-27')
  const trendCalls = () => http.get.mock.calls.filter(([u]) => u === '/api/platform/costs/trend')
  const checkedText = () => screen.getByTestId('checked-at').textContent
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

  beforeEach(() => {
    vi.useRealTimers()
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date('2026-12-01T15:00:00.000Z'))
  })

  /** Serves `reads[i]` for the i-th list request (the last one repeats) and renders until the trend has answered. */
  async function open(reads: Array<() => unknown>, trendAnswer: () => Promise<unknown> = async () => ok(trend())) {
    let n = 0
    serve({ list: async () => reads[Math.min(n++, reads.length - 1)](), trend: trendAnswer }, [])
    render(<AnomaliesPage />)
    await screen.findByTestId('anomalies-page')
    await waitFor(() => expect(trendCalls()).toHaveLength(1))
    await pass(0)
  }
  /** Every request the page made, by endpoint. */
  const requests = () => ({ list: listCalls().length, trend: trendCalls().length, all: http.get.mock.calls.length + http.post.mock.calls.length })

  it('call counts: 3 extra list reads at most, 0 extra trend reads, nothing else; then it stops', async () => {
    await open([yesterdays])
    expect(requests()).toEqual({ list: 1, trend: 1, all: 2 })
    await pass(4_000)
    expect(requests()).toEqual({ list: 2, trend: 1, all: 3 })
    await pass(4_000)
    expect(requests()).toEqual({ list: 3, trend: 1, all: 4 })
    await pass(4_000)
    expect(requests()).toEqual({ list: 4, trend: 1, all: 5 })
    await pass(10 * 60_000)
    expect(requests()).toEqual({ list: 4, trend: 1, all: 5 })
    // No newer check came: the previous one, with its own time, and no longer said to be updating.
    expect(checkedText()).toMatch(/^Checked yesterday, |^Checked Nov 30, /)
    expect(screen.queryByTestId('check-updating')).toBeNull()
  })

  it('stops as soon as the check is from today; until then the previous result and its real time stay, labelled', async () => {
    await open([yesterdays, yesterdays, todays])
    const before = checkedText()
    expect(before).not.toContain('today')
    expect(screen.getByTestId('check-updating').textContent).toBe("Updating: looking for today's check")
    await pass(4_000)
    expect(checkedText()).toBe(before)
    expect(screen.getByTestId('finished-through').textContent).toContain('Nov 26')
    expect(screen.getByTestId('check-updating')).toBeTruthy()
    await pass(4_000)
    expect(checkedText()).toMatch(/^Checked today, /)
    expect(screen.getByTestId('finished-through').textContent).toContain('Nov 27')
    expect(screen.queryByTestId('check-updating')).toBeNull()
    await pass(60_000)
    expect(requests()).toEqual({ list: 3, trend: 1, all: 4 })
  })

  it('a check from today: no re-read and no label', async () => {
    await open([todays])
    expect(screen.queryByTestId('check-updating')).toBeNull()
    await pass(60_000)
    expect(requests()).toEqual({ list: 1, trend: 1, all: 2 })
  })

  it('waits for the trend to answer; a trend that fails starts no check, so nothing is re-read', async () => {
    let fail: (e: unknown) => void = () => {}
    await open([yesterdays], () => new Promise((_, reject) => { fail = reject }))
    await pass(20_000)
    expect(requests()).toEqual({ list: 1, trend: 1, all: 2 })
    expect(screen.getByTestId('check-updating')).toBeTruthy()
    fail(axiosError(500, { success: false }))
    await pass(60_000)
    expect(requests()).toEqual({ list: 1, trend: 1, all: 2 })
    expect(screen.queryByTestId('check-updating')).toBeNull()
  })

  it('a failed re-read keeps the page (never the error state) and counts as one of the 3', async () => {
    await open([yesterdays, () => { throw axiosError(500, { success: false }) }])
    const before = checkedText()
    await pass(60_000)
    expect(screen.getByTestId('anomalies-page')).toBeTruthy()
    expect(screen.queryByTestId('anomalies-error')).toBeNull()
    expect(checkedText()).toBe(before)
    expect(requests()).toEqual({ list: 4, trend: 1, all: 5 })
  })

  it('no successful check yet: "Not checked yet" until the first one is saved', async () => {
    await open([() => ok(list([], [])), todays])
    expect(checkedText()).toBe('Not checked yet')
    await pass(4_000)
    expect(checkedText()).toMatch(/^Checked today, /)
  })

  it('a re-read that started before a status change never puts the old status back', async () => {
    const r = run({ finishedAt: '2026-11-30T20:00:00.000Z', ceFetchedAt: '2026-11-30T20:00:00.000Z' })
    const cov = [coverage({ lastDetection: r, lastSuccessfulDetection: r })]
    const before = mainDays()
    const after = before.map((d) => (d.service === EC2 ? { ...d, status: 'acknowledged' as const } : d))
    let reads = 0
    let late: (v: unknown) => void = () => {}
    serve({
      list: () => {
        reads += 1
        if (reads === 1) return Promise.resolve(ok(list(before, cov)))
        if (reads === 2) return new Promise((resolve) => { late = resolve }) // the re-read, answered last
        return Promise.resolve(ok(list(after, cov)))
      },
    }, before)
    render(<AnomaliesPage />)
    await screen.findByTestId('anomalies-page')
    await pass(0)
    await pass(4_000)
    expect(reads).toBe(2)
    const panel = await openEc2()
    fireEvent.click(within(within(panel).getByTestId('detail-actions')).getByRole('button', { name: 'Acknowledge' }))
    await waitFor(() => expect(screen.getByTestId('tab-acknowledged').textContent).toBe('Acknowledged (1)'))
    late(ok(list(before, cov)))
    await pass(0)
    expect(screen.getByTestId('tab-acknowledged').textContent).toBe('Acknowledged (1)')
  })
})

describe('currency truth (FD-7): Cost Explorer amounts not all in USD', () => {
  const MESSAGE = "Cost Explorer returned a currency that DevControl can't show here."
  const refusedRun = () => coverage({ lastDetection: run({ outcome: 'failed', errorCode: 'currency_not_usd' }) })
  const flaggedTrend = () => trend().map((p, i) => (i === 3 ? { ...p, currencyNotUsd: true } : p))

  it('the latest check was refused: the message replaces every stored figure', async () => {
    const days = mainDays()
    serve({ list: async () => ok(list(days, [refusedRun(), coverage({ awsAccountId: ACCOUNT_B })])) }, days)
    render(<AnomaliesPage />)
    expect(await screen.findByTestId('currency-not-usd')).toHaveTextContent(MESSAGE)
    expect(screen.queryByTestId('check-failed')).toBeNull()
    // The earlier successful run's green stamp and its finished-through line are left out, with nothing in their place.
    expect(screen.queryByTestId('checked-at')).toBeNull()
    expect(screen.queryByTestId('finished-through')).toBeNull()
    expect(document.body.textContent).not.toMatch(/\$1,410|\$1,380|\$310/)
  })

  // R4-1: the customer connected an account billed in EUR (refused daily), then a USD account instead. The former
  // account's rows were stored before the refusals, and its refusal stays its latest run for good.
  describe('a former account was refused, the connected account is in USD', () => {
    const FORMER = 'Account ending 3333'
    const formerDay = (p: Partial<AnomalyDay> = {}) => day({ awsAccountId: ACCOUNT_B, service: LAMBDA, usageDay: '2026-11-26', spend: 7777, baseline: 1111, severity: 'high', ...p })
    const formerRefused = () => coverage({
      awsAccountId: ACCOUNT_B, servicesTooNew: [{ service: VPC, historyDays: 3 } as never],
      lastDetection: run({ awsAccountId: ACCOUNT_B, outcome: 'failed', errorCode: 'currency_not_usd', finishedAt: '2026-11-30T12:00:00.000Z' }),
    })
    const connectedDays = () => mainDays().filter((d) => d.awsAccountId === ACCOUNT_A)
    const formerDays = () => [formerDay(), formerDay({ usageDay: '2026-11-25', status: 'resolved' })]
    const open = async (days: AnomalyDay[], cov: ReturnType<typeof coverage>[]) => {
      accounts.value = { accounts: [{ id: 1, account_id: ACCOUNT_A, nickname: 'Production', status: 'active' }], connection: 'connected' }
      serve({ list: async () => ok(list(days, cov)) }, days)
      const view = render(<AnomaliesPage />)
      await screen.findByTestId('spend-changes-table')
      return view
    }
    const select = (account: string) => fireEvent.change(screen.getByTestId('account-filter'), { target: { value: account } })
    const figures = () => ['summary-cards', 'anomalies-table', 'checked-at', 'finished-through', 'tab-open', 'tab-resolved', 'service-filter'].map((id) => screen.getByTestId(id).textContent)

    it('"All accounts": exactly the connected account\'s page, and none of the former account\'s rows, counts or amounts', async () => {
      const control = await open(connectedDays(), [coverage()])
      const expected = figures()
      control.unmount()

      await open([...connectedDays(), ...formerDays()], [formerRefused(), coverage()])
      expect(screen.queryByTestId('currency-not-usd')).toBeNull()
      expect(screen.getByTestId('checked-at')).toHaveTextContent(/^Checked today/)
      expect(figures()).toEqual(expected)
      expect(screen.queryByTestId('too-new')).toBeNull()
      expect(document.body.textContent).toContain('$1,410')
      expect(document.body.textContent).not.toMatch(/7,777|6,666|1,111/)
      expect(document.body.textContent).not.toContain(MESSAGE)
    })

    it('the former account selected: the approved text, no figures; back to "All accounts": the figures again', async () => {
      await open([...connectedDays(), ...formerDays()], [formerRefused(), coverage()])
      expect(screen.getByRole('option', { name: FORMER })).toBeInTheDocument()
      select(ACCOUNT_B)
      expect(screen.getByTestId('currency-not-usd')).toHaveTextContent(MESSAGE)
      expect(screen.queryByTestId('summary-cards')).toBeNull()
      expect(document.body.textContent).not.toMatch(/7,777|6,666|1,111/)
      select('all')
      expect(screen.queryByTestId('currency-not-usd')).toBeNull()
      expect(screen.getByTestId('summary-cards')).toBeInTheDocument()
    })

    it('a former account that was not refused stays in "All accounts"', async () => {
      await open([...connectedDays(), ...formerDays()], [coverage({ awsAccountId: ACCOUNT_B }), coverage()])
      expect(document.body.textContent).toContain('7,777')
    })

    it('no connected account known: a refused account still gives the message, never an empty page', async () => {
      accounts.value = new Error('accounts failed')
      const days = formerDays()
      serve({ list: async () => ok(list(days, [formerRefused()])) }, days)
      render(<AnomaliesPage />)
      expect(await screen.findByTestId('currency-not-usd')).toHaveTextContent(MESSAGE)
      expect(document.body.textContent).not.toMatch(/7,777|6,666|1,111/)
    })
  })

  it('N-6: another account selected while the connected account\'s check was refused: its figures, but no stamp or finished-through line', async () => {
    const days = mainDays()
    serve({ list: async () => ok(list(days, [refusedRun(), coverage({ awsAccountId: ACCOUNT_B })])) }, days)
    render(<AnomaliesPage />)
    await screen.findByTestId('currency-not-usd')
    fireEvent.change(screen.getByTestId('account-filter'), { target: { value: ACCOUNT_B } })
    expect(screen.queryByTestId('currency-not-usd')).toBeNull()
    expect(screen.getByTestId('summary-cards')).toBeInTheDocument()
    expect(screen.queryByTestId('checked-at')).toBeNull()
    expect(screen.queryByTestId('finished-through')).toBeNull()
  })

  it('the trend is flagged: the message there and in Spend changes, no amount anywhere', async () => {
    const days = mainDays()
    serve({ trend: async () => ok(flaggedTrend()) }, days)
    render(<AnomaliesPage />)
    expect(await screen.findByTestId('currency-not-usd')).toHaveTextContent(MESSAGE)
    expect(screen.getByTestId('spend-changes-status')).toHaveTextContent(MESSAGE)
    // The page's fixed rule text names $5 and $100; no finding's or service's amount is left.
    expect(document.body.textContent).not.toMatch(/\$(1,|3\d|4\d\d|5\d|221|108)/)
  })

  it('USD: the findings and Spend changes as before, no message', async () => {
    const days = mainDays()
    serve({}, days)
    render(<AnomaliesPage />)
    expect(await screen.findByTestId('spend-changes-table')).toBeInTheDocument()
    expect(document.body.textContent).toMatch(/\$/)
    expect(screen.getByTestId('checked-at')).toHaveTextContent(/^Checked /)
    expect(screen.getByTestId('finished-through')).toHaveTextContent(/^Finished days through /)
    expect(document.body.textContent).not.toContain(MESSAGE)
  })
})
