/**
 * /costs/efficiency, rendered against fixture API responses: a failed request
 * is never shown as a successful empty result or as $0.
 *   - Spend breakdown: a failed trend request reads as a failure; a successful
 *     empty one keeps the existing "no data yet" state.
 *   - Total Spend: the evidence-aware month-to-date figure (actual / estimate /
 *     unavailable / error), not /stats/dashboard's fallback value.
 *   - No fabricated "0% vs previous" deltas in real mode.
 *   - Inventory-derived figures say they are estimates; failures read "—".
 *   - Anomalies: no absence claim in real mode (no detector is connected).
 *   - The trend stays cached under ['cost-trend', '6mo'], distinct from the
 *     Costs page's ['costs-page', 'cost-trend', range].
 * All figures are test fixtures, not production data.
 */
import { cloneElement } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
// Charts stay unrendered (jsdom gives ResponsiveContainer no size) unless a
// test opens one: then the container gets a size and the real Recharts
// Tooltip opens on bar `index` (active + defaultIndex), so the page's own
// tooltip content gets the chart's payload for that bar.
const charts = vi.hoisted(() => ({ open: false, index: 0 }))
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return {
    ...actual,
    ResponsiveContainer: (props: React.ComponentProps<typeof actual.ResponsiveContainer>) =>
      charts.open ? cloneElement(props.children as React.ReactElement<{ width?: number; height?: number }>, { width: 600, height: 240 }) : <actual.ResponsiveContainer {...props} />,
    Tooltip: (props: React.ComponentProps<typeof actual.Tooltip>) =>
      charts.open ? <actual.Tooltip {...props} active defaultIndex={charts.index} /> : <actual.Tooltip {...props} />,
    // Unanimated, so an opened chart draws its bars at their height in jsdom.
    Bar: (props: React.ComponentProps<typeof actual.Bar>) => <actual.Bar {...props} isAnimationActive={false} />,
  }
})
// The page reads the organization for its org- and UTC-day-keyed cost caches (DAY1-D10).
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
import { render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { CostSummary } from '@/lib/types'
import EfficiencyPage from '../page'

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ status: 'known', isKnown: true, isPro: true, canAccess: true }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: () => ({ enabled: false }) }))

const mockGetCostSummary = vi.fn()
const mockGetDashboardStats = vi.fn()
vi.mock('@/lib/services/platform-stats.service', () => ({
  platformStatsService: { getCostSummary: () => mockGetCostSummary(), getDashboardStats: () => mockGetDashboardStats() },
}))
const mockGetAllResources = vi.fn()
vi.mock('@/lib/services/infrastructure.service', () => ({ infrastructureService: { getAll: () => mockGetAllResources() } }))
const mockGetStats = vi.fn()
vi.mock('@/lib/services/cost-recommendations.service', () => ({ costRecommendationsService: { getStats: () => mockGetStats() } }))
// Connected (GET /api/aws/accounts: one active row): today's page (PR4b).
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, status: 'active' }], connection: 'connected' }) },
}))
const mockGetAnomalies = vi.fn()
vi.mock('@/lib/services/anomaly.service', () => ({ anomalyService: { getAnomalies: () => mockGetAnomalies() } }))

const actual = (amount: number): CostSummary => ({
  spend: {
    state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: null, coverage: null, reason: null,
    data: { amount, basis: 'billed_month_to_date', lastDayInProgress: false },
  },
  monthOverMonth: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null },
})

function trendFetch(ok: boolean, data: unknown[] = []) {
  return vi.fn().mockResolvedValue({ ok, json: async () => (ok ? { success: true, data } : { success: false }) })
}

let client: QueryClient
function renderPage() {
  return render(<QueryClientProvider client={client}><EfficiencyPage /></QueryClientProvider>)
}
/** The KPI card whose label is `label`. */
async function kpi(label: string) {
  const el = await screen.findByText(label)
  return el.parentElement as HTMLElement
}

beforeEach(() => {
  vi.clearAllMocks()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  mockGetCostSummary.mockResolvedValue(actual(0))
  mockGetDashboardStats.mockResolvedValue({ monthlyAwsCost: 100, costSource: 'estimated' })
  // Each row's cost is the backend pricing rule's result (placeholder-costs PR 2): a priced
  // us-east-1 volume and Lambda function, an EC2 with no price, a stopped EC2 not running.
  mockGetAllResources.mockResolvedValue([
    { id: 'r1', resourceType: 'ebs', status: 'in-use', cost: { kind: 'priced', amount: 10, basis: 'us-east-1 list-price estimate', detail: 'volume storage only' }, awsRegion: 'us-east-1' },
    { id: 'r2', resourceType: 'ec2', status: 'stopped', cost: { kind: 'not_running' }, awsRegion: 'us-east-1' },
    { id: 'r3', resourceType: 'ec2', status: 'running', cost: { kind: 'no_price' }, awsRegion: 'us-east-1' },
    { id: 'r4', resourceType: 'lambda', status: 'running', cost: { kind: 'priced', amount: 0.5, basis: 'us-east-1 list price, before free tier', detail: 'requests and duration' }, awsRegion: 'us-east-1' },
  ])
  mockGetStats.mockResolvedValue({ totalPotentialSavings: 0.96, activeRecommendations: 1 })
  mockGetAnomalies.mockResolvedValue({ anomalies: [] })
  vi.stubGlobal('fetch', trendFetch(true, [
    { date: '2026-08-01', compute: 0.21, storage: 0.1, database: 0, network: 0, other: 0, total: 0.31 },
    { date: '2026-09-01', compute: 0.3, storage: 0.1, database: 0, network: 0, other: 0, total: 0.4 },
  ]))
})
afterEach(() => { vi.unstubAllGlobals(); charts.open = false; charts.index = 0 })

describe('spend breakdown: a failure is not "no data"', () => {
  it('says its totals are after credits and refunds, floored at $0', async () => {
    renderPage()
    expect(await screen.findByText('Monthly cost by service · Last 6 months · After credits and refunds; amounts below $0 count as $0')).toBeInTheDocument()
  })

  it('a failed trend request reads as a failure', async () => {
    vi.stubGlobal('fetch', trendFetch(false))
    renderPage()

    expect(await screen.findByText('The spend trend could not be retrieved from AWS Cost Explorer.')).toBeInTheDocument()
    expect(screen.queryByText('No cost trend data available yet')).not.toBeInTheDocument()
  })

  it('a successful empty trend keeps the existing empty state', async () => {
    vi.stubGlobal('fetch', trendFetch(true, []))
    renderPage()

    expect(await screen.findByText('No cost trend data available yet')).toBeInTheDocument()
    expect(screen.queryByText(/could not be retrieved from AWS Cost Explorer/)).not.toBeInTheDocument()
  })

  it("stays under ['cost-trend', '6mo', org, UTC day], never the Costs page's key", async () => {
    renderPage()

    await waitFor(() => expect(client.getQueryCache().findAll({ queryKey: ['cost-trend', '6mo'] }).map((q) => q.queryKey)).toEqual([['cost-trend', '6mo', 'org-test', new Date().toISOString().slice(0, 10)]]))
    expect(client.getQueryCache().findAll({ queryKey: ['costs-page'] })).toEqual([])
  })
})

describe('Total Spend keeps its provenance', () => {
  it('actual $0 is $0.00 from AWS Cost Explorer -- not the legacy fallback figure', async () => {
    renderPage()

    const card = await kpi('Month-to-Date Spend')
    await waitFor(() => expect(card.textContent).toContain('$0.00'))
    expect(card.textContent).toMatch(/Actual · AWS Cost Explorer/)
    expect(document.body.textContent).not.toContain('$100')
    expect(mockGetDashboardStats).not.toHaveBeenCalled()
  })

  it('a net credit stays negative', async () => {
    mockGetCostSummary.mockResolvedValue(actual(-12.34))
    renderPage()

    const card = await kpi('Month-to-Date Spend')
    await waitFor(() => expect(card.textContent).toContain('-$12.34'))
  })

  it('an inventory estimate is labeled estimated', async () => {
    mockGetCostSummary.mockResolvedValue({
      ...actual(0),
      spend: {
        state: 'available', source: 'DevControl inventory cost estimate', provenance: 'estimated', asOf: null, coverage: null, reason: null,
        data: { amount: 42.5, basis: 'estimated_monthly_run_rate', lastDayInProgress: false, estimateCoverage: { pricedResources: 3, totalResources: 4 } },
      },
    })
    renderPage()

    const card = await kpi('Estimated Monthly Run-Rate')
    expect(card.textContent).toContain('$42.50/mo')
    expect(card.textContent).toMatch(/not AWS billed spend/)
  })

  it('a failed summary request is "—", never $0', async () => {
    mockGetCostSummary.mockRejectedValue(new Error('HTTP 500'))
    renderPage()

    const card = await kpi('Month-to-Date Spend')
    await waitFor(() => expect(card.textContent).toMatch(/Could not be retrieved/))
    expect(card.textContent).toContain('—')
    expect(card.textContent).not.toMatch(/\$0/)
  })
})

describe('other KPI cards', () => {
  it('no fabricated "0% vs previous" deltas in real mode', async () => {
    renderPage()

    await kpi('Month-to-Date Spend')
    expect(screen.queryByText('vs previous')).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/0% vs previous/)
  })

  it('inventory-derived figures are priced-only averages with their basis and K of N, keeping cents (PR 2, D4)', async () => {
    renderPage()

    // (10 + 0.5) / 2 priced resources -- never divided by the unpriced or stopped ones, never $0 for them.
    const perResource = await kpi('Cost Per Resource')
    await waitFor(() => expect(perResource.textContent).toContain('$5.25'))
    expect(perResource.textContent).toContain('Average of the priced resources · us-east-1 list-price estimates; Lambda before free tier · 2 of 3 priced · 1 not running, with no direct charge, or with no billable usage')
    // F-6: a stopped instance is a genuine zero in words, never a running-rate figure or $0.
    const idle = await kpi('Stopped or Starting Resources')
    expect(idle.textContent).toContain('Not running: no instance-hour charge')
    expect(idle.textContent).not.toMatch(/\$/)
    expect(idle.textContent).not.toMatch(/Estimated at running rates/)
    expect(idle.textContent).not.toMatch(/idle/i)
  })

  it('review N-1: all resources running, the Stopped or Starting tile says none is, never "No discovered resources"', async () => {
    mockGetAllResources.mockResolvedValue([
      { id: 'r1', resourceType: 'rds', status: 'running', cost: { kind: 'priced', amount: 124.83, basis: 'us-east-1 list-price estimate', detail: 'x' }, awsRegion: 'us-east-1' },
      { id: 'r2', resourceType: 'ec2', status: 'running', cost: { kind: 'no_price' }, awsRegion: 'us-east-1' },
      { id: 'r3', resourceType: 'vpc', status: null, cost: { kind: 'no_direct_charge' }, awsRegion: 'us-east-1' },
    ])
    renderPage()
    const idle = await kpi('Stopped or Starting Resources')
    await waitFor(() => expect(idle.textContent).toContain('None stopped or starting of 3'))
    expect(idle.textContent).not.toMatch(/No discovered resources|\$/)
  })

  it('nothing priced: Cost Per Resource reads "No price" with K of N, never $0.00', async () => {
    mockGetAllResources.mockResolvedValue([
      { id: 'r3', resourceType: 'ec2', status: 'running', cost: { kind: 'no_price' }, awsRegion: 'us-east-1' },
      { id: 'r5', resourceType: 'eks', status: 'running', cost: { kind: 'no_price' }, awsRegion: 'us-east-1' },
    ])
    renderPage()
    const perResource = await kpi('Cost Per Resource')
    await waitFor(() => expect(perResource.textContent).toContain('No price'))
    expect(perResource.textContent).toContain('0 of 2 priced')
    expect(perResource.textContent).not.toMatch(/\$0/)
  })

  it('an old payload with a stored figure and no rule result is "No price", never that figure', async () => {
    mockGetAllResources.mockResolvedValue([{ id: 'old', resourceType: 'eks', status: 'running', costPerMonth: 73, awsRegion: 'us-east-1' }])
    renderPage()
    const perResource = await kpi('Cost Per Resource')
    await waitFor(() => expect(perResource.textContent).toContain('No price'))
    expect(document.body.textContent).not.toMatch(/\$73/)
  })

  it('failed resource and savings requests read "—" and "Could not be retrieved", never $0', async () => {
    mockGetAllResources.mockRejectedValue(new Error('HTTP 500'))
    mockGetStats.mockRejectedValue(new Error('HTTP 500'))
    renderPage()

    for (const label of ['Cost Per Resource', 'Stopped or Starting Resources', 'Est. Savings Opportunity']) {
      const card = await kpi(label)
      await waitFor(() => expect(card.textContent).toMatch(/Could not be retrieved/))
      expect(card.textContent).not.toMatch(/\$0/)
    }
  })

  it('a successful empty anomalies response makes no absence claim', async () => {
    mockGetAnomalies.mockResolvedValue({ anomalies: [] })
    renderPage()

    // O-12: the section reads the legacy API; it points to the page that has the results.
    const line = await screen.findByText(/^Spend anomalies aren't listed here/)
    expect(line.textContent).toBe("Spend anomalies aren't listed here. See the Anomalies page.")
    expect(within(line).getByRole('link', { name: 'Anomalies page' })).toHaveAttribute('href', '/anomalies')
    expect(screen.queryByText('No cost anomalies detected')).not.toBeInTheDocument()
    expect(screen.queryByText('Anomalies could not be retrieved.')).not.toBeInTheDocument()
  })

  it('a failed anomalies request is not "No cost anomalies detected"', async () => {
    mockGetAnomalies.mockRejectedValue(new Error('HTTP 500'))
    renderPage()

    expect(await screen.findByText('Anomalies could not be retrieved.')).toBeInTheDocument()
    expect(screen.queryByText('No cost anomalies detected')).not.toBeInTheDocument()
  })
})

describe('the current month before Cost Explorer reports it (DAY1-D14)', () => {
  it('Dec 1 (UTC): "December: no billed days yet", no $0 December bar', async () => {
    vi.stubGlobal('fetch', trendFetch(true, [
      { date: '2026-11-01', compute: 300, storage: 50, database: 40, network: 5, other: 4, total: 399, lineItems: 2, provisional: true },
      { date: '2026-12-01', compute: 0, storage: 0, database: 0, network: 0, other: 0, total: 0, lineItems: 0, provisional: true },
    ]))
    renderPage()
    expect(await screen.findByTestId('bars-not-reported')).toHaveTextContent('December: no billed days yet')
  })

  it('the December bar\'s tooltip says "No billed days yet" (approved string), with no amounts', async () => {
    vi.stubGlobal('fetch', trendFetch(true, [
      { date: '2026-11-01', compute: 300, storage: 50, database: 40, network: 5, other: 4, total: 399, lineItems: 2, provisional: true },
      { date: '2026-12-01', compute: 0, storage: 0, database: 0, network: 0, other: 0, total: 0, lineItems: 0, provisional: true },
    ]))
    charts.open = true
    charts.index = 1
    renderPage()
    const tip = await screen.findByText('No billed days yet')
    expect(tip.parentElement!.textContent).toBe('DecNo billed days yet')
  })

  it('a reported month\'s bar tooltip lists its amounts, not the unreported string', async () => {
    vi.stubGlobal('fetch', trendFetch(true, [
      { date: '2026-11-01', compute: 300, storage: 50, database: 40, network: 5, other: 4, total: 399, lineItems: 2, provisional: true },
      { date: '2026-12-01', compute: 0, storage: 0, database: 0, network: 0, other: 0, total: 0, lineItems: 0, provisional: true },
    ]))
    charts.open = true
    charts.index = 0
    renderPage()
    expect(await screen.findByText('Total: $399')).toBeInTheDocument()
    expect(screen.queryByText('No billed days yet')).toBeNull()
  })

  it('a reported month gets no note', async () => {
    vi.stubGlobal('fetch', trendFetch(true, [
      { date: '2026-12-01', compute: 20, storage: 3, database: 2, network: 1, other: 0.6, total: 26.6, lineItems: 2, provisional: true },
    ]))
    renderPage()
    await screen.findByText('Spend breakdown')
    await waitFor(() => expect(screen.queryByText('No cost trend data available yet')).not.toBeInTheDocument())
    expect(screen.queryByTestId('bars-not-reported')).toBeNull()
  })
})

describe('a month AWS Cost Explorer is still updating (trend-lag-build.md)', () => {
  const months = [
    { date: '2026-10-01', compute: 8, storage: 3, database: 0, network: 3.6, other: 2, total: 16.6, lineItems: 8, reportState: 'final', estimated: null, provisional: false },
    { date: '2026-11-01', compute: 3.4, storage: 1.1, database: 0, network: 1.5, other: 1.3, total: 7.3, lineItems: 8, reportState: 'updating', estimated: null, provisional: true },
  ]

  it('the updating month\'s tooltip: "Still updating · $7.30 so far. AWS Cost Explorer may still add charges.", no list', async () => {
    vi.stubGlobal('fetch', trendFetch(true, months))
    charts.open = true
    charts.index = 1
    renderPage()
    const tip = await screen.findByText('Still updating · $7.30 so far. AWS Cost Explorer may still add charges.')
    expect(tip.parentElement!.textContent).toBe('NovStill updating · $7.30 so far. AWS Cost Explorer may still add charges.')
  })

  it('a final month keeps its amounts', async () => {
    vi.stubGlobal('fetch', trendFetch(true, months))
    charts.open = true
    charts.index = 0
    renderPage()
    expect(await screen.findByText('Total: $16.6')).toBeInTheDocument()
    expect(screen.queryByText(/Still updating/)).toBeNull()
  })

  it('legend "Latest days still updating"; the updating month\'s bars are lighter, the final month\'s are not', async () => {
    vi.stubGlobal('fetch', trendFetch(true, months))
    charts.open = true
    charts.index = 0
    const { container } = renderPage()
    expect(await screen.findByTestId('bars-updating-legend')).toHaveTextContent('Latest days still updating')
    await waitFor(() => expect(container.querySelectorAll('.recharts-bar-rectangle path').length).toBeGreaterThan(0))
    const opacities = [...container.querySelectorAll('.recharts-bar-rectangle path')].map((p) => p.getAttribute('fill-opacity'))
    expect(opacities).toContain('0.45')
    expect(opacities).toContain('1')
  })

  it('a not_reported month (reportState) keeps the Day-1 tooltip "No billed days yet"', async () => {
    vi.stubGlobal('fetch', trendFetch(true, [
      { ...months[1], reportState: 'updating' },
      { date: '2026-12-01', compute: 0, storage: 0, database: 0, network: 0, other: 0, total: 0, lineItems: 0, reportState: 'not_reported', estimated: null, provisional: true },
    ]))
    charts.open = true
    charts.index = 1
    renderPage()
    const tip = await screen.findByText('No billed days yet')
    expect(tip.parentElement!.textContent).toBe('DecNo billed days yet')
  })

  it('no updating month: no legend entry', async () => {
    renderPage()
    await screen.findByText('Spend breakdown')
    expect(screen.queryByTestId('bars-updating-legend')).toBeNull()
  })
})

describe('currency truth (FD-7): a month not all in USD', () => {
  const MESSAGE = "Cost Explorer returned a currency that DevControl can't show here."
  const months = (flag: boolean) => [
    { date: '2026-08-01', compute: 0.21, storage: 0.1, database: 0, network: 0, other: 0, total: 0.31, ...(flag ? { currencyNotUsd: true } : {}) },
    { date: '2026-09-01', compute: 0.3, storage: 0.1, database: 0, network: 0, other: 0, total: 0.4 },
  ]
  const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
  afterEach(() => { URL.createObjectURL = original.create; URL.revokeObjectURL = original.revoke })

  async function exported(): Promise<string[]> {
    let blob: Blob | null = null
    URL.createObjectURL = (b: Blob) => { blob = b; return 'blob:test' }
    URL.revokeObjectURL = () => {}
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    screen.getByRole('button', { name: 'Export' }).click()
    return new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result).split('\n'))
      reader.readAsText(blob as unknown as Blob)
    })
  }

  it('the message in place of the chart; the export leaves that month out and says why first', async () => {
    vi.stubGlobal('fetch', trendFetch(true, months(true)))
    renderPage()
    expect(await screen.findByText(MESSAGE)).toBeInTheDocument()
    expect(screen.queryByText('No cost trend data available yet')).toBeNull()
    const rows = await exported()
    expect(rows[0]).toBe(MESSAGE)
    expect(rows[1]).toMatch(/^Month,/)
    expect(rows.slice(2).map((r) => r.split(',')[0])).toEqual(['Sep'])
    expect(rows.join('\n')).not.toContain('$')
  })

  it('USD: no message, both months exported', async () => {
    vi.stubGlobal('fetch', trendFetch(true, months(false)))
    renderPage()
    await waitFor(() => expect(client.getQueryCache().findAll({ queryKey: ['cost-trend', '6mo'] })[0]?.state.data).toHaveLength(2))
    expect(screen.queryByText(MESSAGE)).toBeNull()
    expect((await exported()).map((r) => r.split(',')[0])).toEqual(['Month', 'Aug', 'Sep'])
  })
})
