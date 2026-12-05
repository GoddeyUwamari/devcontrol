/**
 * Fargate spend UI (founder ruling 1): the Costs page's bottom row (Cost drivers · Optimization opportunities ·
 * What this page covers) is unchanged by the Fargate card, except for the one new Cost drivers link.
 *
 * The file snapshot was recorded on the page BEFORE the Fargate UI (base 5c6fec68), and is never re-recorded:
 *   - card absent (no capability bit): the bottom row's HTML is exactly the recorded one;
 *   - card shown (capability on, connected, ECS month to date not $0): the bottom row minus the one
 *     "ECS: see the Fargate split ↓" link is exactly the recorded one.
 * All figures, names and IDs are test fixtures, not production data.
 */
import { cloneElement } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
// Whole-page renders: the default 5 s is too close on a loaded machine (seen in the mutant runs).
vi.setConfig({ testTimeout: 20_000 })
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: React.ReactElement<{ width?: number; height?: number }> }) => cloneElement(children, { width: 600, height: 240 }),
  }
})
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CostsPage from '../page'

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ isPro: true }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))

const mockGetCostSummary = vi.fn()
vi.mock('@/lib/services/platform-stats.service', () => ({ platformStatsService: { getCostSummary: () => mockGetCostSummary() } }))
vi.mock('@/lib/services/cost-recommendations.service', () => ({
  costRecommendationsService: {
    getStats: async () => ({ totalRecommendations: 0, activeRecommendations: 0, totalPotentialSavings: 0, potentialSavingsByResourceType: {}, potentialSavingsCeiling: 0, potentialSavingsCeilingByResourceType: {}, estimatedFindings: 0, unestimatedFindings: 0, bySeverity: { high: 0, medium: 0, low: 0 } }),
    getAll: async () => [],
    getAnalysisRuns: async () => [{
      id: 'run-1', status: 'completed', run_state: 'completed', source: 'discovery', recommendations_found: 0, total_potential_savings: null,
      started_at: '2026-12-02T06:00:00.000Z', completed_at: '2026-12-02T06:05:00.000Z', created_at: '2026-12-02T06:00:00.000Z', error_message: null,
      unknown_resource_count: 0, checks: [{ rule_id: 'EC2-0', issue: 'EC2 0', outcome: 'complete', detected: 0, unknown: 0 }],
    }],
    getOptimizationRules: async () => ({
      rules: [{ id: 'EC2-0', service: 'EC2', name: '', detail: '', status: 'implemented', issue: 'EC2 0', configurable: false, parameters: [] }],
      summary: { totalRules: 1, implementedCount: 1, plannedCount: 0, services: [{ service: 'EC2', displayName: 'EC2', implementedCount: 1, plannedCount: 0, totalCount: 1 }] },
    }),
  },
}))
vi.mock('@/lib/services/aws-resources.service', () => ({ awsResourcesService: { getDiscoveryJobs: async () => [] } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'a', status: 'active' }], connection: 'connected' }) } }))
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: async () => ({ account: { connected: true, status: 'active', home_region: 'xx-test-1' } }) } }))
vi.mock('@/lib/services/nl-query.service', () => ({ nlQueryService: { executeQuery: vi.fn() } }))

const NOW = new Date('2026-12-04T15:00:00.000Z')
const ECS = 'Amazon Elastic Container Service'

/** 31 points, Nov 3 .. Dec 4 (the 30d response); Dec 3 updating, Dec 4 not reported. ECS on every reported day. */
const TREND = Array.from({ length: 31 }, (_, i) => {
  const date = new Date(Date.UTC(2026, 10, 4 + i)).toISOString().slice(0, 10)
  const reportState = i === 30 ? 'not_reported' : i === 29 ? 'updating' : 'final'
  const reported = reportState !== 'not_reported'
  const display = reported ? [{ service: 'EC2', amount: 3.5, color: '#202020' }, { service: 'ECS', amount: 1.25, color: '#303030' }] : []
  const byService = reported ? [{ service: 'Amazon Elastic Compute Cloud - Compute', amount: 3.5 }, { service: ECS, amount: 1.25 }] : []
  const total = display.reduce((s, x) => s + x.amount, 0)
  return { date, compute: total, storage: 0, database: 0, network: 0, other: 0, total, lineItems: display.length, reportState, byServiceDisplay: display, byService }
})

function summary(extra: Record<string, unknown> = {}) {
  return {
    spend: { state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: '2026-12-04T09:00:00.000Z', coverage: null, reason: null, data: { amount: 40.1, basis: 'billed_month_to_date', lastDayInProgress: true } },
    monthOverMonth: { state: 'unavailable', source: 'DevControl month-over-month comparison', provenance: 'derived', asOf: null, coverage: null, reason: 'placeholder', data: null },
    ...extra,
  }
}

/** `card`: whether the Fargate card (and so the one link) must be on the page before the row is read (review L-1). */
async function bottomRowHtml({ card }: { card: boolean }): Promise<string> {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><CostsPage /></QueryClientProvider>)
  await screen.findByTestId('drivers-total')
  await waitFor(() => expect(screen.getByTestId('coverage-spend').getAttribute('data-status')).not.toBe('loading'))
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull())
  await waitFor(() => expect(mockGetCostSummary).toHaveBeenCalled())
  if (card) {
    // The case is only worth its name if the card and its link really rendered.
    expect(await screen.findByTestId('fargate-card')).toBeTruthy()
    expect(within(screen.getByTestId('costs-bottom-row')).getByTestId('fargate-drivers-link').textContent).toBe('ECS: see the Fargate split ↓')
  } else {
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    expect(screen.queryByTestId('fargate-card')).toBeNull()
    expect(screen.queryByTestId('fargate-drivers-link')).toBeNull()
  }
  const row = screen.getByTestId('costs-bottom-row').cloneNode(true) as HTMLElement
  // The one new element the rulings allow in this row.
  row.querySelectorAll('[data-testid="fargate-drivers-link"]').forEach((el) => el.remove())
  // React's and Recharts' generated ids are counters that depend on render order across the file, not on the
  // markup: normalised.
  return row.outerHTML.replace(/_r_[0-9a-z]+_/g, '_r_id_').replace(/recharts\d+-clip/g, 'rechartsN-clip')
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: TREND }) }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

describe('the bottom row is the live one (recorded before the Fargate UI)', () => {
  it('card absent (no capability bit): the bottom row is exactly the recorded HTML', async () => {
    mockGetCostSummary.mockResolvedValue(summary())
    await expect(await bottomRowHtml({ card: false })).toMatchFileSnapshot('./__snapshots__/costs-bottom-row.before-fargate.html')
  })

  it('card shown: the bottom row minus the one Fargate link is exactly the recorded HTML', async () => {
    mockGetCostSummary.mockResolvedValue(summary({ fargateSpendBreakdown: true }))
    await expect(await bottomRowHtml({ card: true })).toMatchFileSnapshot('./__snapshots__/costs-bottom-row.before-fargate.html')
  })
})
