/**
 * Currency truth (FD-7; founder ruling on 0ae6769e) on the Costs page: a trend day that is not
 * all in USD (the backend's currencyNotUsd, set alike for EUR and for no currency) gives the
 * approved message in place of the chart, its total, average and drivers; the month-over-month
 * tile shows the backend's reason; Export CSV leaves the day's rows out and says why in its first
 * line. USD is unchanged. The message is written out here. Figures are test fixtures.
 */
import { cloneElement } from 'react'
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
const charts = vi.hoisted(() => ({ index: -1 }))
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactElement<{ width?: number; height?: number }> }) =>
      cloneElement(children, { width: 600, height: 240 }),
    Tooltip: (props: React.ComponentProps<typeof actual.Tooltip>) =>
      charts.index >= 0 ? <actual.Tooltip {...props} active defaultIndex={charts.index} /> : <actual.Tooltip {...props} />,
  }
})
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CostsPage from '../page'

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children?: React.ReactNode } & Record<string, unknown>) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ isPro: true }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: (s: { enabled: boolean }) => unknown) => selector({ enabled: false }) }))
const mockGetCostSummary = vi.fn()
vi.mock('@/lib/services/platform-stats.service', () => ({ platformStatsService: { getCostSummary: () => mockGetCostSummary() } }))
vi.mock('@/lib/services/cost-recommendations.service', () => ({
  costRecommendationsService: { getStats: async () => ({ totalRecommendations: 0, activeRecommendations: 0, totalPotentialSavings: 0, potentialSavingsByResourceType: {}, potentialSavingsCeiling: 0, potentialSavingsCeilingByResourceType: {}, bySeverity: { high: 0, medium: 0, low: 0 } }), getAll: async () => [], getAnalysisRuns: async () => [], getOptimizationRules: async () => ({ rules: [], summary: { totalRules: 0, implementedCount: 0, plannedCount: 0, services: [] } }) },
}))
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: async () => ({ account: { connected: true, status: 'active', home_region: null } }) } }))
vi.mock('@/lib/services/aws-resources.service', () => ({ awsResourcesService: { getDiscoveryJobs: async () => [] } }))
// PR2: the page asks whether an AWS account is connected; these suites are the connected page.
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'a', status: 'active' }], connection: 'connected' }) } }))
vi.mock('@/lib/services/nl-query.service', () => ({ nlQueryService: { executeQuery: vi.fn() } }))

const FIXTURES = path.resolve(__dirname, '../../../../backend/src/controllers/__tests__/__fixtures__/trend-lag')
const TREND = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'trend-7d-2026-11-16.new.json'), 'utf8')).data as Array<{ date: string }>
const SUMMARY = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'summary-2026-11-16.new.json'), 'utf8')).data

const MESSAGE = "Cost Explorer returned a currency that DevControl can't show here."
const FLAGGED_DAY = '2026-11-12'
const flagged = () => TREND.map((p) => (p.date === FLAGGED_DAY ? { ...p, currencyNotUsd: true } : p))

function renderPage(trend: unknown[]) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: trend }) }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><CostsPage /></QueryClientProvider>)
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetCostSummary.mockResolvedValue(SUMMARY)
})
afterEach(() => { vi.unstubAllGlobals(); charts.index = -1 })

describe('Spend Trend and cost drivers', () => {
  it('a flagged day: the message in both, no chart, total, average or service amount', async () => {
    const { container } = renderPage(flagged())
    await waitFor(() => expect(screen.getAllByText(MESSAGE).length).toBeGreaterThanOrEqual(2))
    for (const id of ['trend-summary', 'trend-total', 'trend-daily-average', 'trend-top-drivers']) expect(screen.queryByTestId(id)).toBeNull()
    expect(container.querySelector('.recharts-surface')).toBeNull()
    // The flagged day's own amount and its services' are nowhere.
    expect(container.textContent).not.toMatch(/\$0\.83|€/)
  })

  it('USD: the chart, and no message', async () => {
    const { container } = renderPage(TREND)
    expect(await screen.findByTestId('trend-total')).toBeInTheDocument()
    expect(container.querySelector('.recharts-surface')).not.toBeNull()
    expect(screen.queryByText(MESSAGE)).toBeNull()
  })
})

describe('Month-over-Month tile', () => {
  it('shows the backend reason word for word, no percentage', async () => {
    mockGetCostSummary.mockResolvedValue({ ...SUMMARY, monthOverMonth: { ...SUMMARY.monthOverMonth, state: 'unavailable', reason: MESSAGE, data: null } })
    renderPage(TREND)
    const line = await screen.findByText(MESSAGE)
    const tile = line.closest('div')!.parentElement!
    expect(tile.textContent).toContain('Month-over-Month Change')
    expect(tile.textContent).not.toMatch(/%|\$/)
  })
})

describe('Export CSV', () => {
  const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL }
  afterEach(() => { URL.createObjectURL = original.create; URL.revokeObjectURL = original.revoke })

  async function exportCsv(trend: unknown[], loaded: () => Promise<unknown>): Promise<string[]> {
    let blob: Blob | null = null
    URL.createObjectURL = (b: Blob) => { blob = b; return 'blob:test' }
    URL.revokeObjectURL = () => {}
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    renderPage(trend)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }))
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result).split('\n'))
      reader.onerror = () => reject(reader.error)
      reader.readAsText(blob as unknown as Blob)
    })
  }

  it("a flagged day's rows are left out, the first line says why, the other days are unchanged, no $", async () => {
    const usd = await exportCsv(TREND, () => screen.findByTestId('trend-total'))
    cleanup()
    const blocked = await exportCsv(flagged(), () => screen.findAllByText(MESSAGE))
    expect(usd.join('\n')).not.toContain(MESSAGE)
    expect(usd.some((r) => r.includes(FLAGGED_DAY))).toBe(true)
    expect(blocked[0]).toContain(MESSAGE)
    expect(blocked.slice(1)).toEqual(usd.slice(1).filter((r) => !r.includes(FLAGGED_DAY)))
    expect(blocked.slice(1).join('\n')).not.toContain('$')
  })
})
