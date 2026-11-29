/**
 * Dashboard reconciliation, through the real DashboardPage (PR A): the recommended
 * action banner, the one cost opportunity card and the analysis notes read the same
 * canonical sources (the open findings list, the active recommendations, the
 * cost-recommendations stats, and deriveCostScanState over the 'all' runs list), so
 * they can't contradict each other; a failed request is never a count, a zero, or an
 * empty state; figures are cent-rounded server totals; the AI summary is no longer
 * requested; and the Compliance row and the Security posture caption share one
 * compliance-scan rule. Fixtures, not production data.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import DashboardPage from '../page'
import { platformStatsService } from '@/lib/services/platform-stats.service'
import { monitoringService } from '@/lib/services/monitoring.service'
import { costRecommendationsService } from '@/lib/services/cost-recommendations.service'
import { accountSecurityFindingsService } from '@/lib/services/account-security-findings.service'
import { awsResourcesService } from '@/lib/services/aws-resources.service'
import { aiSummaryService } from '@/lib/services/ai-summary.service'
import { systemIntelligenceService } from '@/lib/services/system-intelligence.service'
import { activityFeedService } from '@/lib/services/activity-feed.service'
import { soc2Service } from '@/lib/services/soc2.service'
import { complianceFrameworksService } from '@/lib/services/compliance-frameworks.service'

vi.mock('next/navigation', () => {
  const router = { push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} }
  return { useRouter: () => router, usePathname: () => '/dashboard', useSearchParams: () => new URLSearchParams() }
})
vi.mock('@/lib/hooks/useWebSocket', () => ({ useWebSocket: () => ({ socket: null, isConnected: false }) }))
vi.mock('@/lib/contexts/auth-context', () => ({
  useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }),
}))

const ACTIVE_EC2 = {
  id: 'rec-1', resourceId: 'i-0abc', resourceType: 'EC2', issue: 'Idle Instance', potentialSavings: 8.5,
  severity: 'MEDIUM', status: 'ACTIVE', createdAt: '2026-08-09T11:15:00Z', updatedAt: '2026-08-09T11:15:00Z',
}
const stats = (savings: number, active = 1) => ({
  totalRecommendations: active, activeRecommendations: active, totalPotentialSavings: savings,
  potentialSavingsByResourceType: active > 0 ? { EC2: savings } : {},
  potentialSavingsCeiling: 0, potentialSavingsCeilingByResourceType: {},
})
const job = (status: 'completed' | 'failed' | 'running', createdAt: string, costAnalysisCompleted = true) => ({
  id: `job-${createdAt}`, organization_id: 'org-test', status, resources_discovered: 3, resources_updated: 1, resources_deleted: 0,
  regions: ['us-east-1'], resource_types: ['ec2'], error_message: null, started_at: createdAt,
  completed_at: status === 'completed' ? createdAt : null, created_at: createdAt,
  compliance_scan_completed: true, cost_analysis_completed: costAnalysisCompleted,
})

let client: QueryClient
let getAll: ReturnType<typeof vi.fn>
let getStats: ReturnType<typeof vi.fn>
let getRuns: ReturnType<typeof vi.fn>
let getJobs: ReturnType<typeof vi.fn>
let getSummary: ReturnType<typeof vi.fn>
let getResourceStats: ReturnType<typeof vi.fn>
let getActive: ReturnType<typeof vi.fn>
const finding = (severity: string, title: string, is_open = true) => ({ id: `f-${title}`, severity, title, is_open, status: 'active' })

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(platformStatsService, 'getDashboardStats').mockResolvedValue({
    totalServices: 3, servicesChange: 0, activeDeployments: 1, deploymentsChange: 0, monthlyAwsCost: 100, costChange: 0, totalTeams: 1, teamsChange: 0, costSource: 'actual',
  } as never)
  vi.spyOn(platformStatsService, 'getCostSummary').mockResolvedValue({
    spend: { state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: null, coverage: null, reason: null, data: { amount: 20, basis: 'billed_month_to_date', lastDayInProgress: false } },
    monthOverMonth: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null },
  } as never)
  vi.spyOn(monitoringService, 'getSystemHealth').mockResolvedValue({ status: 'operational' } as never)
  getAll = vi.spyOn(costRecommendationsService, 'getAll').mockResolvedValue([ACTIVE_EC2] as never) as never
  getStats = vi.spyOn(costRecommendationsService, 'getStats').mockResolvedValue(stats(8.5) as never) as never
  // The local repro: scheduled analyses completed, no manual run ever.
  getRuns = vi.spyOn(costRecommendationsService, 'getAnalysisRuns').mockResolvedValue([] as never) as never
  getJobs = vi.spyOn(awsResourcesService, 'getDiscoveryJobs').mockResolvedValue([job('completed', '2026-08-09T11:15:27Z')] as never) as never
  vi.spyOn(accountSecurityFindingsService, 'getStats').mockResolvedValue({ bySeverity: { critical: 1, high: 5, medium: 0, low: 0 } } as never)
  // The open findings list (the Security page's cache): one Critical, five High, and a dismissed Critical.
  getActive = vi.spyOn(accountSecurityFindingsService, 'getActive').mockResolvedValue([
    finding('critical', 'Dismissed root key', false), finding('critical', 'Root account has no MFA'),
    ...[1, 2, 3, 4, 5].map((i) => finding('high', `Open SSH ${i}`)),
  ] as never) as never
  vi.spyOn(costRecommendationsService, 'getOptimizationRules').mockResolvedValue({ rules: [], summary: { totalRules: 2, implementedCount: 2, plannedCount: 0, services: [{ service: 'ec2', displayName: 'EC2', implementedCount: 2, plannedCount: 0, totalCount: 2 }] } } as never)
  getResourceStats = vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: null, scan_completed: false } as never) as never
  getSummary = vi.spyOn(aiSummaryService, 'getSummary').mockResolvedValue({ topRisk: 'Open SSH (high severity)', topRiskStatus: 'identified' } as never) as never
  vi.spyOn(systemIntelligenceService, 'getIntelligence').mockRejectedValue(new Error('not under test'))
  vi.spyOn(activityFeedService, 'getActivity').mockResolvedValue([] as never)
  vi.spyOn(soc2Service, 'getReadiness').mockResolvedValue([] as never)
  vi.spyOn(complianceFrameworksService, 'getFrameworks').mockResolvedValue([] as never)
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true,
    json: async () => (String(url).includes('/api/aws/accounts') ? { data: [{ id: 'acct', status: 'active' }], connection: { state: 'connected' } } : { data: [] }),
  })))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const renderDashboard = () => render(<QueryClientProvider client={client}><DashboardPage /></QueryClientProvider>)
const opportunities = () => screen.getByTestId('cost-opportunities')
const opportunityCard = () => screen.getByTestId('cost-opportunity-card')
const banner = () => screen.getByTestId('recommended-action')
const noFindings = () => { getActive.mockResolvedValue([]); vi.spyOn(accountSecurityFindingsService, 'getStats').mockResolvedValue({ bySeverity: { critical: 0, high: 0, medium: 0, low: 0 } } as never) }

describe('the recommended action, the opportunity card and the stats agree (PR A)', () => {
  it('scheduled-only analysis (the local repro): the active EC2 recommendation is the card and is counted in the banner\'s "Also open"', async () => {
    renderDashboard()
    await waitFor(() => expect(within(opportunityCard()).getByTestId('cost-opportunity-figure')).toHaveTextContent('$8.50/mo'))
    expect(within(opportunityCard()).getByTestId('cost-opportunity-service')).toHaveTextContent('EC2 · 1 finding')
    expect(within(opportunityCard()).getByTestId('cost-opportunity-priority')).toHaveTextContent('Medium priority')
    // The Critical finding outranks any cost figure; the dismissed Critical is never shown or counted.
    await waitFor(() => expect(within(banner()).getByTestId('recommended-action-title')).toHaveTextContent('Root account has no MFA'))
    expect(within(banner()).getByTestId('recommended-action-tag')).toHaveTextContent('Critical · Security')
    expect(within(banner()).getByTestId('recommended-action-also-open')).toHaveTextContent('Also open: 5 High · 1 cost opportunity')
    expect(banner().textContent).not.toMatch(/Dismissed root key/)
    expect(screen.getByTestId('analysis-notes')).toHaveTextContent('(scheduled)')
    expect(getJobs).toHaveBeenCalledWith(5)
    expect(getRuns).toHaveBeenCalledWith(5, 'all')
  })

  it('no open finding: the cost recommendation is the banner\'s item, with its own severity and link', async () => {
    noFindings()
    renderDashboard()
    await waitFor(() => expect(banner()).toHaveAttribute('data-kind', 'cost'))
    expect(within(banner()).getByTestId('recommended-action-tag')).toHaveTextContent('Medium · Cost')
    expect(within(banner()).getByTestId('recommended-action-title')).toHaveTextContent('Idle Instance')
    expect(within(banner()).getByTestId('recommended-action-cta')).toHaveAttribute('href', '/cost-optimization')
    expect(within(banner()).getByTestId('recommended-action-cta')).toHaveTextContent('Review recommendation →')
    expect(within(banner()).queryByTestId('recommended-action-also-open')).toBeNull()
  })

  it('nothing open after a completed analysis: "None found", and no banner', async () => {
    noFindings()
    getAll.mockResolvedValue([])
    getStats.mockResolvedValue(stats(0, 0))
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('cost-opportunity-none')).toHaveTextContent('None found'))
    expect(screen.queryByTestId('recommended-action')).toBeNull()
    expect(screen.queryByTestId('recommended-action-loading')).toBeNull()
  })

  it('a scheduled job whose cost analysis did not complete never says "None found"; the notes say it didn\'t finish', async () => {
    noFindings()
    getAll.mockResolvedValue([])
    getStats.mockResolvedValue(stats(0, 0))
    getJobs.mockResolvedValue([job('completed', '2026-09-29T10:00:00Z', false)])
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('analysis-notes')).toHaveTextContent("didn't finish"))
    expect(screen.queryByTestId('cost-opportunity-none')).toBeNull()
    expect(opportunities().textContent).not.toMatch(/None found|0 detected/)
  })

  it('a failed analysis-history request: no last-analysis part and no "None found", never a zero', async () => {
    getAll.mockResolvedValue([])
    getStats.mockResolvedValue(stats(0, 0))
    getJobs.mockRejectedValue(new Error('HTTP 500'))
    getRuns.mockRejectedValue(new Error('HTTP 500'))
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('analysis-notes')).toHaveTextContent('2 active cost checks across 1 service category'))
    expect(opportunities().textContent).not.toMatch(/Last analysis|None found|0 detected|Not currently evaluated/)
  })

  it('a failed stats request fabricates no count and no savings: the card is "Could not be retrieved" and there is no banner', async () => {
    getStats.mockRejectedValue(new Error('HTTP 500'))
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('cost-opportunity-unavailable')).toHaveTextContent('Could not be retrieved'))
    expect(screen.queryByTestId('recommended-action')).toBeNull()
    expect(opportunities().textContent).not.toMatch(/\$\d/)
  })

  it('the error state has a Retry that refetches the same queries (the former savings header\'s), and the card then loads', async () => {
    getStats.mockRejectedValueOnce(new Error('HTTP 500'))
    renderDashboard()
    const retry = await screen.findByTestId('cost-opportunity-retry')
    expect(retry).toHaveTextContent(/^Retry$/)
    expect(within(screen.getByTestId('cost-opportunity-unavailable')).getByRole('button', { name: 'Retry' })).toBe(retry)
    const before = [getStats, getAll, getRuns, getJobs].map((fn) => fn.mock.calls.length)
    await act(async () => { fireEvent.click(retry) })
    await waitFor(() => expect([getStats, getAll, getRuns, getJobs].map((fn) => fn.mock.calls.length)).toEqual(before.map((n) => n + 1)))
    await waitFor(() => expect(within(opportunityCard()).getByTestId('cost-opportunity-figure')).toHaveTextContent('$8.50/mo'))
    expect(screen.queryByTestId('cost-opportunity-retry')).toBeNull()
  })

  it('a failed recommendations-list request also shows Retry', async () => {
    getAll.mockRejectedValue(new Error('HTTP 500'))
    renderDashboard()
    await waitFor(() => expect(within(screen.getByTestId('cost-opportunity-unavailable')).getByRole('button', { name: 'Retry' })).toBeInTheDocument())
  })

  it('no Retry outside the error state: a card, or nothing open', async () => {
    const { unmount } = renderDashboard()
    await waitFor(() => expect(opportunityCard()).toBeInTheDocument())
    expect(screen.queryByTestId('cost-opportunity-retry')).toBeNull()
    expect(within(opportunities()).queryByRole('button', { name: 'Retry' })).toBeNull()
    unmount()
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    getAll.mockResolvedValue([])
    getStats.mockResolvedValue(stats(0, 0))
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('analysis-notes')).toBeInTheDocument())
    expect(screen.queryByTestId('cost-opportunity-card')).toBeNull()
    expect(screen.queryByTestId('cost-opportunity-retry')).toBeNull()
  })

  it('a failed recommendations-list request: "Could not be retrieved", never an empty state, and no banner', async () => {
    getAll.mockRejectedValue(new Error('HTTP 500'))
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('cost-opportunity-unavailable')).toBeInTheDocument())
    expect(opportunities().textContent).not.toMatch(/None found|0 detected|Not currently evaluated/)
    expect(screen.queryByTestId('recommended-action')).toBeNull()
  })

  it('cents everywhere: the card\'s figure is the cent-rounded server total', async () => {
    getStats.mockResolvedValue(stats(5.1666))
    renderDashboard()
    await waitFor(() => expect(within(opportunityCard()).getByTestId('cost-opportunity-figure')).toHaveTextContent('$5.17/mo'))
  })
})

describe('the opportunity card: savings basis and severity', () => {
  const ACTIVE_S3 = {
    id: 'rec-s3', resourceId: 'example-bucket', resourceType: 'S3', issue: 'S3 Lifecycle Optimization', potentialSavings: 41.27,
    severity: 'LOW', status: 'ACTIVE', metadata: { savings_basis: 'ceiling: assumes 100% transitions' }, createdAt: '2026-08-09T11:15:00Z', updatedAt: '2026-08-09T11:15:00Z',
  }
  const LEGACY_RDS = {
    id: 'rec-rds', resourceId: 'dev-db', resourceType: 'RDS', issue: 'Oversized Instance', potentialSavings: 98,
    severity: 'MEDIUM', status: 'ACTIVE', metadata: {}, createdAt: '2026-08-09T11:15:00Z', updatedAt: '2026-08-09T11:15:00Z',
  }

  it('an upper bound only reads "Up to $X/mo" with its own "Upper bound" tag, never as confirmed savings', async () => {
    getAll.mockResolvedValue([ACTIVE_S3])
    getStats.mockResolvedValue({ ...stats(0, 1), potentialSavingsByResourceType: {}, potentialSavingsCeiling: 41.27, potentialSavingsCeilingByResourceType: { S3: 41.27 } })
    renderDashboard()
    await waitFor(() => expect(within(opportunityCard()).getByTestId('cost-opportunity-figure').textContent).toBe('Up to $41.27/mo'))
    expect(within(opportunityCard()).getByTestId('cost-opportunity-figure')).toHaveAttribute('data-kind', 'ceiling')
    expect(within(opportunityCard()).getByTestId('cost-opportunity-upper-bound')).toHaveTextContent('Upper bound')
  })

  it('severity first: a Medium EC2 group beats a Low S3 group with a larger upper bound', async () => {
    getAll.mockResolvedValue([ACTIVE_S3, ACTIVE_EC2])
    getStats.mockResolvedValue({ ...stats(8.5, 2), potentialSavingsCeiling: 41.27, potentialSavingsCeilingByResourceType: { S3: 41.27 } })
    renderDashboard()
    await waitFor(() => expect(opportunityCard()).toHaveAttribute('data-type', 'EC2'))
    expect(opportunities().textContent).not.toMatch(/49\.77/)
  })

  it('a legacy RDS row with no figure never outranks the priced EC2 group of the same severity', async () => {
    getAll.mockResolvedValue([LEGACY_RDS, ACTIVE_EC2])
    getStats.mockResolvedValue(stats(8.5, 2))
    renderDashboard()
    await waitFor(() => expect(opportunityCard()).toHaveAttribute('data-type', 'EC2'))
    expect(opportunities().textContent).not.toMatch(/RDS|\$98/)
  })

  it('a group whose active rows have no savings basis reads "No dollar estimate", not $0.00/mo', async () => {
    getAll.mockResolvedValue([{ ...ACTIVE_EC2, id: 'rec-ri', resourceId: 'ri-opportunity-m5.large', issue: 'Reserved Instance Opportunity', potentialSavings: 0, metadata: {} }])
    getStats.mockResolvedValue({ ...stats(0, 1), potentialSavingsByResourceType: {} })
    renderDashboard()
    await waitFor(() => expect(within(opportunityCard()).getByTestId('cost-opportunity-figure')).toHaveTextContent('No dollar estimate'))
    expect(opportunityCard().textContent).not.toMatch(/\$0\.00/)
  })
})

describe('the AI summary (PR A: the Top risk card is merged into the banner)', () => {
  it('is never requested, with or without billing data', async () => {
    renderDashboard()
    await waitFor(() => expect(banner()).toBeInTheDocument())
    expect(getSummary).not.toHaveBeenCalled()
    expect(screen.queryByTestId('top-risk-card')).toBeNull()
    expect(client.getQueryCache().findAll({ queryKey: ['ai-summary'] })).toHaveLength(0)
  })
})

describe('the Security posture caption and the Compliance row share the compliance-scan rule', () => {
  const resourceCompliance = () => screen.getByTestId('across-compliance-resource-compliance')

  it('scan_completed false: both say compliance scan pending', async () => {
    renderDashboard()
    await waitFor(() => expect(resourceCompliance()).toHaveTextContent('Compliance scan pending'))
    const securityKpi = screen.getAllByTestId('kpi-card').find((c) => c.querySelector('a[href="/security"]'))!
    expect(within(securityKpi).getByTestId('kpi-caption')).toHaveTextContent('compliance scan pending')
  })

  it('a completed scan with zero reported counts is never "Not yet evaluated" in the Compliance row', async () => {
    getResourceStats.mockResolvedValue({ compliance_stats: { total_issues: 0, by_severity: { critical: 0, high: 0, medium: 0, low: 0 }, by_category: {} }, scan_completed: true })
    renderDashboard()
    await waitFor(() => expect(resourceCompliance()).toHaveTextContent('No open issues in the completed compliance scan'))
    expect(resourceCompliance().textContent).not.toMatch(/Not yet evaluated|pending/)
  })
})
