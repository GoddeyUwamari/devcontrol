/**
 * Copy bundle item 1 (pre-launch): on the Cost Optimization page
 *   (a) a resource whose name equals its ID (an S3 bucket) is shown once, on the card and in Resolved and dismissed;
 *   (b) the finding text's " -- " reads as the page's dash "—", never a literal "--";
 *   (c) the Last analysis line's gap is one space wide (4px), not a 6px "double space";
 *   (d) "N resources couldn't be fully checked" names the types, from the run's own per-check counts.
 * Real page and real React Query, mocked services, placeholder data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CostOptimizationPage from '../page'
import type { CostRecommendation } from '@/lib/types'
import type { CostAnalysisCheck, HiddenFinding, HiddenFindings } from '@/lib/services/cost-recommendations.service'
import { run, waitForLastAnalysis } from './fixtures'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() } }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: <T,>(selector: (state: { enabled: boolean }) => T) => selector({ enabled: false }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => 'member' }))

const svc = vi.hoisted(() => ({ getAll: vi.fn(), getStats: vi.fn(), getAnalysisRuns: vi.fn(), getHidden: vi.fn(), getOptimizationRules: vi.fn() }))
vi.mock('@/lib/services/cost-recommendations.service', () => ({
  costRecommendationsService: {
    getMyRunResult: async () => null,
    acknowledgeRunResult: async () => undefined,
    getAll: () => svc.getAll(),
    getStats: () => svc.getStats(),
    getOptimizationRules: () => svc.getOptimizationRules(),
    getAnalysisRuns: () => svc.getAnalysisRuns(),
    getHidden: () => svc.getHidden(),
  },
}))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'account-placeholder' }], connection: 'connected' }) } }))
vi.mock('@/lib/services/aws-resources.service', () => ({ awsResourcesService: { getDiscoveryJobs: async () => [] } }))
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: async () => ({}) } }))

const stats = (active: number) => ({
  totalRecommendations: active, activeRecommendations: active, totalPotentialSavings: active ? 4 : 0, potentialSavingsByResourceType: {},
  potentialSavingsCeiling: 0, potentialSavingsCeilingByResourceType: {}, estimatedFindings: active, unestimatedFindings: 0,
  bySeverity: { high: 0, medium: 0, low: active },
})

const rule = (id: string, service: string, name: string, issue: string) => ({ id, service, name, issue, detail: `${name}.`, status: 'implemented', configurable: false, parameters: [] })
const RULES = {
  rules: [
    rule('ebs_unattached', 'EBS', 'Unattached volumes', 'Unattached EBS Volume'),
    rule('s3_lifecycle', 'S3', 'Lifecycle optimization', 'S3 Lifecycle Optimization'),
    rule('rds_idle', 'RDS', 'Idle RDS instances', 'Idle RDS Instance'),
  ],
  summary: { totalRules: 3, implementedCount: 3, plannedCount: 0, services: [
    { service: 'EBS', displayName: 'EBS', implementedCount: 1, plannedCount: 0 },
    { service: 'S3', displayName: 'S3', implementedCount: 1, plannedCount: 0 },
    { service: 'RDS', displayName: 'RDS', implementedCount: 1, plannedCount: 0 },
  ] },
}
const check = (rule_id: string, issue: string, unknown: number): CostAnalysisCheck => ({ rule_id, issue, outcome: 'complete', detected: 0, unknown })
const CHECKS = [check('ebs_unattached', 'Unattached EBS Volume', 0), check('s3_lifecycle', 'S3 Lifecycle Optimization', 2), check('rds_idle', 'Idle RDS Instance', 1)]

const S3_TEXT = 'This bucket has no lifecycle configuration. The maximum possible saving is the price difference on that storage -- actual savings depend on how much of this data is infrequently accessed.'
function rec(overrides: Partial<CostRecommendation>): CostRecommendation {
  return {
    id: 'rec-placeholder', resourceId: 'placeholder-logs-bucket', resourceName: 'placeholder-logs-bucket', resourceType: 'S3', issue: 'S3 Lifecycle Optimization',
    description: S3_TEXT, potentialSavings: 4, severity: 'LOW', status: 'ACTIVE', awsRegion: 'us-east-1', metadata: { savings_basis: 'estimated:list_price' },
    createdAt: '2026-11-18T06:00:00.000Z', updatedAt: '2026-11-18T06:00:00.000Z', resolvedAt: null, ...overrides,
  } as unknown as CostRecommendation
}

function hiddenOf(items: HiddenFinding[]): HiddenFindings {
  return {
    latestRun: { id: 'run-placeholder', runState: 'completed', completedAt: '2026-11-18T06:00:00.000Z' },
    summary: { resolved: 0, dismissed: items.length, stillDetected: { count: 0, estimatedMonthlySavings: 0, ceilingMonthlySavings: 0, ceilingByResourceType: {} }, notConfirmed: 0 },
    items,
  }
}
const dismissed = (id: string, resourceId: string, resourceName: string | null): HiddenFinding => ({
  id, decision: 'DISMISSED', decidedAt: '2026-11-10T10:00:00.000Z', decidedBy: null, decisionCount: 1, issue: 'S3 Lifecycle Optimization',
  resourceId, resourceName, resourceType: 'S3', awsRegion: 'eu-west-1',
  detection: { state: 'not_confirmed', reason: 'not_checked_since', lastDetectedAt: null, potentialSavings: null, savingsBasis: null, severity: null, description: null },
})

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><CostOptimizationPage /></QueryClientProvider>)
}

beforeEach(() => {
  vi.clearAllMocks()
  svc.getAll.mockResolvedValue([])
  svc.getStats.mockResolvedValue(stats(0))
  svc.getAnalysisRuns.mockResolvedValue([run({ source: 'discovery' })])
  svc.getHidden.mockResolvedValue(hiddenOf([]))
  svc.getOptimizationRules.mockResolvedValue(RULES)
})

describe('Copy bundle item 1: Cost Optimization copy fixes', () => {
  it('(a) a bucket whose name is its ID is shown once, on the card and in Resolved and dismissed; a named resource keeps both', async () => {
    svc.getAll.mockResolvedValue([
      rec({}),
      rec({ id: 'rec-named', resourceId: 'vol-0placeholder', resourceName: 'build-cache', resourceType: 'EBS', issue: 'Unattached EBS Volume', description: 'Not attached.' }),
    ])
    svc.getStats.mockResolvedValue(stats(2))
    svc.getHidden.mockResolvedValue(hiddenOf([dismissed('h-bucket', 'placeholder-archive-bucket', 'placeholder-archive-bucket'), dismissed('h-named', 'vol-0placeholder2', 'scratch')]))
    renderPage()
    const lines = (await screen.findAllByTestId('resource-region')).map((n) => n.textContent)
    expect(lines).toContain('placeholder-logs-bucket · us-east-1')
    expect(lines).toContain('build-cache · vol-0placeholder · us-east-1')

    fireEvent.click(await screen.findByRole('button', { name: /Show/ }))
    const items = await screen.findAllByTestId('hidden-item')
    const bucket = items.find((li) => li.getAttribute('data-item-id') === 'h-bucket')!
    expect(within(bucket).getAllByText('placeholder-archive-bucket')).toHaveLength(1)
    const named = items.find((li) => li.getAttribute('data-item-id') === 'h-named')!
    expect(within(named).getByText('vol-0placeholder2')).toBeInTheDocument()
    expect(within(named).getByText('scratch')).toBeInTheDocument()
  })

  it('(b) the finding text never shows "--": it reads with the page\'s dash', async () => {
    svc.getAll.mockResolvedValue([rec({})])
    svc.getStats.mockResolvedValue(stats(1))
    renderPage()
    const card = await screen.findByTestId('opportunity-card')
    expect(card).toHaveTextContent('on that storage — actual savings depend')
    expect(document.body.textContent).not.toContain('--')
  })

  it('(c) the Last analysis line is spaced by one space width, not two', async () => {
    renderPage()
    await waitForLastAnalysis()
    const line = screen.getByTestId('last-analysis')
    expect(line).toHaveClass('gap-x-1')
    expect(line).not.toHaveClass('gap-x-1.5')
  })

  it('(d) "couldn\'t be fully checked" names the types, from the run\'s own per-check counts', async () => {
    svc.getAnalysisRuns.mockResolvedValue([run({ source: 'discovery', unknown_resource_count: 3, checks: CHECKS })])
    renderPage()
    await waitFor(() => expect(screen.getByTestId('last-analysis-problem')).toHaveTextContent("· 3 resources couldn't be fully checked (S3: 2, RDS: 1)"))
    expect(await screen.findByTestId('empty-all-checks-body')).toHaveTextContent(
      "No opportunities found in the resources DevControl could check. 3 resources couldn't be fully checked (S3: 2, RDS: 1). DevControl runs the checks again on a schedule and lists anything new here.",
    )
  })

  it('(d) one type reads "(S3)"; counts that don\'t add up to the run\'s total leave the line as it was', async () => {
    svc.getAnalysisRuns.mockResolvedValue([run({ source: 'discovery', unknown_resource_count: 2, checks: [check('s3_lifecycle', 'S3 Lifecycle Optimization', 2)] })])
    const first = renderPage()
    await waitFor(() => expect(screen.getByTestId('last-analysis-problem')).toHaveTextContent(/· 2 resources couldn't be fully checked \(S3\)$/))
    first.unmount()

    svc.getAnalysisRuns.mockResolvedValue([run({ source: 'discovery', unknown_resource_count: 5, checks: CHECKS })])
    renderPage()
    await waitFor(() => expect(screen.getByTestId('last-analysis-problem')).toHaveTextContent(/· 5 resources couldn't be fully checked$/))
  })
})
