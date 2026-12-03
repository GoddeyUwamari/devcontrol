/**
 * Copy bundle item 5 (follow-up N-4 to #407): when the cost summary says Cost Explorer isn't enabled or its data isn't
 * ready yet (costExplorerCode), the Costs, By Team and Efficiency pages show the Connect page's state and copy: its
 * neutral note with STATUS_COST_EXPLORER_NOT_READY and COST_EXPLORER_NOT_READY_HELP (the Connect page's own constants),
 * and the same sentence in place of "could not be retrieved". A genuinely failed or denied read keeps today's wording.
 * Real pages and React Query, mocked services and fetch; placeholder data only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-placeholder', name: 'Org' }, user: { id: 'u' } }) }))
import { render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { CostSummary } from '@/lib/types'
import { COST_EXPLORER_NOT_READY_HELP, STATUS_COST_EXPLORER_NOT_READY } from '../../connect-aws/connectAwsCopy'

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/hooks/use-plan', () => ({
  usePlan: () => ({ status: 'known', isKnown: true, isFree: false, isStarter: true, isPro: true, isEnterprise: false, tier: 'pro', canAccess: () => true }),
}))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector?: (s: { enabled: boolean }) => unknown) => (selector ? selector({ enabled: false }) : { enabled: false }) }))
const summary = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/lib/services/platform-stats.service', () => ({
  platformStatsService: { getCostSummary: () => summary.get(), getDashboardStats: async () => ({ monthlyAwsCost: 0, costSource: 'estimated' }) },
}))
vi.mock('@/lib/services/infrastructure.service', () => ({ infrastructureService: { getAll: async () => [], getCosts: async () => [] } }))
vi.mock('@/lib/services/cost-recommendations.service', () => ({
  costRecommendationsService: {
    getStats: async () => ({ totalRecommendations: 0, activeRecommendations: 0, totalPotentialSavings: 0, potentialSavingsByResourceType: {}, potentialSavingsCeiling: 0, potentialSavingsCeilingByResourceType: {}, bySeverity: { high: 0, medium: 0, low: 0 } }),
    getAll: async () => [],
    getAnalysisRuns: async () => [],
    getOptimizationRules: async () => ({ rules: [], summary: { totalRules: 0, implementedCount: 0, plannedCount: 0, services: [] } }),
  },
}))
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: async () => ({ account: { connected: true, status: 'active', home_region: 'xx-test-1' } }) } }))
vi.mock('@/lib/services/aws-resources.service', () => ({ awsResourcesService: { getDiscoveryJobs: async () => [] } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'acct-placeholder', status: 'active' }], connection: 'connected' }) } }))
vi.mock('@/lib/services/nl-query.service', () => ({ nlQueryService: { executeQuery: vi.fn() } }))
vi.mock('@/lib/services/anomaly.service', () => ({ anomalyService: { getAnomalies: async () => ({ anomalies: [] }) } }))

import CostsPage from '../page'
import CostsByTeamPage from '../by-team/page'
import EfficiencyPage from '../efficiency/page'

const MOM: CostSummary['monthOverMonth'] = { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null }
/** Cost Explorer not ready: no figure, and the summary's code (backend stats.controller getCostSummary). */
const NOT_READY: CostSummary = {
  spend: { state: 'unavailable', source: 'AWS Cost Explorer', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null } as CostSummary['spend'],
  monthOverMonth: MOM,
  costExplorerCode: 'cost_explorer_not_ready',
}
/** Denied (or any other failure): no code. */
const DENIED: CostSummary = { spend: { state: 'error', source: 'AWS Cost Explorer', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null } as CostSummary['spend'], monthOverMonth: MOM }

function renderPage(Page: React.ComponentType) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><Page /></QueryClientProvider>)
}
const CONNECT_STATUS = "Cost Explorer isn't available for this AWS account yet."

beforeEach(() => {
  vi.clearAllMocks()
  // The Cost Explorer trend fails, as it does while Cost Explorer isn't ready (and when it is denied).
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({ success: false }) }))
})
afterEach(() => vi.unstubAllGlobals())

async function expectNote() {
  const note = await screen.findByTestId('cost-explorer-not-ready')
  expect(note).toHaveAttribute('role', 'note')
  expect(note).toHaveTextContent(CONNECT_STATUS)
  expect(within(note).getByTestId('cost-explorer-not-ready-help').textContent).toBe(COST_EXPLORER_NOT_READY_HELP)
}

describe('Copy bundle item 5: Cost Explorer not ready reads as on the Connect page', () => {
  it('the Connect page\'s own constants', () => {
    expect(STATUS_COST_EXPLORER_NOT_READY).toBe(CONNECT_STATUS)
  })

  it('Costs: the note, and the spend tile, spend trend and cost by service say not ready, never "could not be retrieved"', async () => {
    summary.get.mockResolvedValue(NOT_READY)
    renderPage(CostsPage)
    await expectNote()
    await waitFor(() => expect(screen.getAllByText(CONNECT_STATUS)).toHaveLength(4)) // note, spend tile, trend, cost by service
    const spendTile = (await screen.findAllByText('Month-to-Date Spend'))[0].closest('a') as HTMLElement
    expect(within(spendTile).getByText(CONNECT_STATUS)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/could not be retrieved/)
    expect(document.body.textContent).not.toContain('no AWS Cost Explorer data or inventory estimate')
  })

  it('By Team: the note, and the spend card says not ready', async () => {
    summary.get.mockResolvedValue(NOT_READY)
    renderPage(CostsByTeamPage)
    await expectNote()
    await waitFor(() => expect(screen.getByTestId('by-team-spend-card')).toHaveTextContent(CONNECT_STATUS))
    expect(document.body.textContent).not.toContain('no AWS Cost Explorer data or inventory estimate')
  })

  it('Efficiency: the note, and the Total Spend card and spend breakdown say not ready', async () => {
    summary.get.mockResolvedValue(NOT_READY)
    renderPage(EfficiencyPage)
    await expectNote()
    await waitFor(() => expect(screen.getAllByText(CONNECT_STATUS)).toHaveLength(3)) // note, Total Spend, spend breakdown
    expect(document.body.textContent).not.toMatch(/spend trend could not be retrieved/)
  })

  it('a denied or failed read (no not-ready code) keeps today\'s wording on all three pages, and no note', async () => {
    summary.get.mockResolvedValue(DENIED)
    const costs = renderPage(CostsPage)
    expect(await screen.findByText('The spend trend could not be retrieved from AWS Cost Explorer.')).toBeInTheDocument()
    expect(await screen.findByText('Cost by service could not be retrieved from AWS Cost Explorer.')).toBeInTheDocument()
    expect(screen.queryByTestId('cost-explorer-not-ready')).toBeNull()
    expect(screen.queryByText(CONNECT_STATUS)).toBeNull()
    costs.unmount()

    const team = renderPage(CostsByTeamPage)
    await waitFor(() => expect(screen.getByTestId('by-team-spend-card')).toHaveTextContent('Could not be retrieved'))
    expect(screen.queryByTestId('cost-explorer-not-ready')).toBeNull()
    team.unmount()

    renderPage(EfficiencyPage)
    expect(await screen.findByText('The spend trend could not be retrieved from AWS Cost Explorer.')).toBeInTheDocument()
    expect(screen.queryByTestId('cost-explorer-not-ready')).toBeNull()
    expect(screen.queryByText(CONNECT_STATUS)).toBeNull()
  })
})
