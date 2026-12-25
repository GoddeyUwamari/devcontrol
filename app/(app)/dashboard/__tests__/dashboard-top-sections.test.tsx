/**
 * Dashboard sections (PR A layout), through the real DashboardPage: section
 * order, tile faces (evidence state as badges plus at most one basis caption,
 * each derived from loaded data and omitted when that data is missing), the
 * info panels (accessible buttons, Escape, focus return, desktop anchoring),
 * and the content rules -- partial never becomes available, a missing score is
 * "—" never 0, an estimate stays labeled as one, the change line is neutral grey,
 * the banner's severity is the finding's own, the Monitoring row loads lazily,
 * and the DevControl service line says it is not the customer's AWS. All
 * figures are fixtures, not production data.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import DashboardPage from '../page'
import type { CostSummary } from '@/lib/types'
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
import awsServicesService from '@/lib/services/aws-services.service'
import costAnomaliesService from '@/lib/services/cost-anomalies.service'
import { ACCOUNT_A, coverage as anomalyCoverageFixture, list as anomalyListFixture, mainDays } from '../../anomalies/__tests__/anomalies-fixtures'
import { SERVICE_LIMIT_CONTACT_HREF } from '@/lib/service-limit/copy'
import { DAY2_CHARGE } from '../../costs/__tests__/month-state-fixtures'
import { liveMultiRegionCoverage } from './__fixtures__/multi-region-partial'

vi.mock('next/navigation', () => {
  const router = { push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} }
  return { useRouter: () => router, usePathname: () => '/dashboard', useSearchParams: () => new URLSearchParams() }
})
vi.mock('@/lib/hooks/useWebSocket', () => ({ useWebSocket: () => ({ socket: null, isConnected: false }) }))
// The organization the page sees; launch fixes items 1-3 set a known plan (`extra` + `status`). Default: as before (plan not known).
const auth = vi.hoisted(() => ({ extra: {} as Record<string, unknown>, status: undefined as string | undefined }))
vi.mock('@/lib/contexts/auth-context', () => ({
  useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test', ...auth.extra }, organizationStatus: auth.status, user: { id: 'u' } }),
}))

const COST_REASON = 'Based on monthly run-rate estimate from resource inventory. Anomaly checks not yet active.'
const OBS_REASON = 'Measures EC2 alert coverage only (0 of 1 in-scope resources covered); monitoring coverage, signal freshness, response setup, and ALB/Lambda alert coverage are not supported yet.'

const component = (label: string, score: number, status: 'good' | 'warning' | 'risk', extra: Record<string, unknown> = {}) =>
  ({ score, label, detail: '', severity: 'healthy', delta: null, status, ready: true, state: 'available', reason: null, ...extra })
const PARTIAL_INTELLIGENCE = {
  system_score: 52, status: 'Degraded', composite_state: 'partial', composite_reason: `Cost: ${COST_REASON} Alert Coverage: ${OBS_REASON}`,
  computed_at: '2026-10-01T00:00:00Z', top_action: null, top_drivers: [],
  components: {
    cost: component('Cost Efficiency', 97, 'good', { state: 'partial', reason: COST_REASON, costSource: 'estimated' }),
    security: component('Security Posture', 57, 'risk'),
    observability: component('Observability', 0, 'risk', { state: 'partial', reason: OBS_REASON }),
  },
}
const AVAILABLE_INTELLIGENCE = {
  ...PARTIAL_INTELLIGENCE, composite_state: 'available', composite_reason: null,
  components: { cost: component('Cost Efficiency', 95, 'good'), security: component('Security Posture', 57, 'risk'), observability: component('Observability', 80, 'good') },
}

const actualSpend = (amount: number, lastDayInProgress = true, period: CostSummary['spend']['period'] = { kind: 'range', start: '2026-10-01', endExclusive: '2026-10-15' }): CostSummary['spend'] => ({
  state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: null, period, coverage: null, reason: null,
  data: { amount, basis: 'billed_month_to_date', lastDayInProgress },
})
const estimatedSpend = (amount: number): CostSummary['spend'] => ({
  state: 'available', source: 'DevControl inventory cost estimate', provenance: 'estimated', asOf: null, coverage: null, reason: null,
  data: { amount, basis: 'estimated_monthly_run_rate', lastDayInProgress: false, estimateCoverage: { pricedResources: 3, totalResources: 4 } },
})
const mom = (changePercent: number, changeAmount: number, includesToday: boolean): CostSummary['monthOverMonth'] => ({
  state: 'available', source: 'DevControl month-over-month comparison', provenance: 'derived', asOf: null, coverage: null, reason: null,
  data: {
    currentWindow: { start: '2026-10-01', end: '2026-10-01' }, previousWindow: { start: '2026-09-01', end: '2026-09-01' },
    currentWindowTotal: 10 + changeAmount, previousWindowTotal: 10, changeAmount, changePercent, currentWindowIncludesToday: includesToday,
  },
})
const noMom = (state: 'unavailable' | 'error'): CostSummary['monthOverMonth'] =>
  ({ state, source: 'DevControl month-over-month comparison', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null })

// A finished home-region scan (What this scan covers, the header scan line).
const COVERAGE = {
  account: { connected: true, status: 'active', home_region: 'us-east-1' },
  scope: { home_region: { region: 'us-east-1', count: 4 }, s3: { in_last_scan: true, regions: [] }, cloudfront: { in_last_scan: false, count: 0 }, enabled_regions: { known: true, count: 1, stale: false } },
  region_status: [{ region: 'us-east-1', home: true, status: 'ok', last_scan_finished_at: '2026-10-14T11:00:00Z', last_success_at: '2026-10-14T11:00:00Z', last_error_code: null, consecutive_failures: 0, stale: false }],
  scan_in_progress: null,
  last_completed_scan: { started_at: '2026-10-14T10:58:00Z', completed_at: '2026-10-14T11:00:00Z', resource_types: ['ec2'], warnings: [] },
  last_successful_scan_at: '2026-10-14T11:00:00Z',
  last_scan: { status: 'completed', started_at: '2026-10-14T10:58:00Z', completed_at: '2026-10-14T11:00:00Z', warnings: [] },
  resource_types: ['ec2'], tags_unknown_by_type: {}, regions: [{ region: 'us-east-1', count: 4 }], total: 4,
  home_only_coverage: { regions_total: 1, regions_checked: 1 },
}

let client: QueryClient
let intelligenceSpy: ReturnType<typeof vi.fn>
let costSummarySpy: ReturnType<typeof vi.fn>
let aiSummarySpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  auth.extra = {}
  auth.status = undefined
  localStorage.clear()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(platformStatsService, 'getDashboardStats').mockResolvedValue({
    totalServices: 3, servicesChange: 0, activeDeployments: 1, deploymentsChange: 0, monthlyAwsCost: 100, costChange: 0, totalTeams: 1, teamsChange: 0, costSource: 'actual',
  } as never)
  costSummarySpy = vi.spyOn(platformStatsService, 'getCostSummary').mockResolvedValue({ spend: actualSpend(123.45), monthOverMonth: mom(-7, -0.7, true) }) as never
  vi.spyOn(monitoringService, 'getSystemHealth').mockResolvedValue({ status: 'operational' } as never)
  vi.spyOn(costRecommendationsService, 'getAll').mockResolvedValue([] as never)
  vi.spyOn(costRecommendationsService, 'getStats').mockResolvedValue({ totalPotentialSavings: 0, activeRecommendations: 0 } as never)
  vi.spyOn(costRecommendationsService, 'getAnalysisRuns').mockResolvedValue([] as never)
  vi.spyOn(accountSecurityFindingsService, 'getStats').mockResolvedValue({ bySeverity: { critical: 1, high: 3, medium: 0, low: 1 } } as never)
  // The open findings list behind the banner and Security findings (the Security page's cache).
  vi.spyOn(accountSecurityFindingsService, 'getActive').mockResolvedValue([
    { id: 'c1', severity: 'critical', title: 'Root account has no MFA', is_open: true },
    { id: 'h1', severity: 'high', title: 'Security group allows SSH from anywhere', is_open: true },
    { id: 'h2', severity: 'high', title: 'Access key older than 90 days', is_open: true },
    { id: 'h3', severity: 'high', title: 'IAM user without MFA', is_open: true },
    { id: 'l1', severity: 'low', title: 'Default VPC in use', is_open: true },
  ] as never)
  vi.spyOn(costRecommendationsService, 'getOptimizationRules').mockResolvedValue({ rules: [], summary: { totalRules: 1, implementedCount: 1, plannedCount: 0, services: [] } } as never)
  vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: null } as never)
  aiSummarySpy = vi.spyOn(aiSummaryService, 'getSummary').mockResolvedValue({ topRisk: 'Root account has no MFA (critical severity)', topRiskStatus: 'identified' } as never) as never
  vi.spyOn(activityFeedService, 'getActivity').mockResolvedValue([] as never)
  vi.spyOn(soc2Service, 'getReadiness').mockResolvedValue([] as never)
  vi.spyOn(complianceFrameworksService, 'getFrameworks').mockResolvedValue([] as never)
  intelligenceSpy = vi.spyOn(systemIntelligenceService, 'getIntelligence').mockResolvedValue(PARTIAL_INTELLIGENCE as never) as never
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
const precedes = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
const kpi = (href: string) => screen.getAllByTestId('kpi-card').find((c) => c.querySelector(`a[href="${href}"]`)) as HTMLElement
const settled = async () => {
  await waitFor(() => {
    expect(within(kpi('/infrastructure').querySelector('.text-kpi') as HTMLElement).getByText(/^\d+$|^—$/)).toBeInTheDocument()
    expect(within(kpi('/costs')).queryByText('—')).toBeNull()
    expect(screen.queryByTestId('recommended-action-loading')).toBeNull()
    expect(screen.getByTestId('recommended-action')).toBeInTheDocument()
  })
}
const openInfo = (card: HTMLElement, name: string) => {
  fireEvent.click(within(card).getByRole('button', { name }))
  return screen.getByRole('dialog')
}

describe('1. section order (PR A, design §1–10)', () => {
  it('header → recommended action → score tiles → cost opportunities → evidence row → Across DevControl → What this scan covers → Recent activity → Data freshness → footer', async () => {
    vi.spyOn(awsServicesService, 'getCoverage').mockResolvedValue(COVERAGE as never)
    vi.spyOn(monitoringService, 'getSystemHealth').mockResolvedValue({ status: 'operational', lastUpdate: '2026-10-14T12:00:00.000Z' } as never)
    renderDashboard()
    await settled()
    await waitFor(() => expect(screen.getByTestId('scan-coverage')).toBeInTheDocument())
    const kpiRow = screen.getByTestId('kpi-row')
    expect(within(kpiRow).getAllByTestId('kpi-card')).toHaveLength(3)
    expect(within(kpiRow).getAllByTestId('kpi-card').map((c) => within(c).getByTestId('kpi-title').textContent)).toEqual(['Month-to-date spend', 'Security posture', 'Infrastructure posture'])
    expect(kpiRow.className).toContain('lg:grid-cols-3')
    const evidence = screen.getByTestId('evidence-row')
    expect(evidence.className).toContain('lg:grid-cols-5')
    expect((evidence.children[0] as HTMLElement).className).toContain('lg:col-span-3')
    expect(within(evidence.children[0] as HTMLElement).getByText('AWS cost trend')).toBeInTheDocument()
    expect(within(evidence.children[1] as HTMLElement).getByTestId('security-findings')).toBeInTheDocument()
    const order = [
      screen.getByRole('heading', { level: 1, name: 'Your AWS environment' }),
      screen.getByTestId('recommended-action'),
      kpiRow,
      screen.getByTestId('cost-opportunities'),
      evidence,
      screen.getByTestId('across-devcontrol'),
      screen.getByTestId('scan-coverage'),
      // match-mock: the phone file's order (one column, DOM order).
      screen.getByTestId('recent-activity'),
      screen.getByTestId('data-freshness'),
      screen.getByTestId('dashboard-footer'),
    ]
    for (let i = 1; i < order.length; i++) expect(precedes(order[i - 1], order[i]), `#${i}`).toBe(true)
    // Launch fix 4, desktop: What this scan covers and Recent activity side by side, then Data freshness
    // as its own full-width card below them (outside their two-column row); phone: DOM order, freshness last.
    const row = screen.getByTestId('coverage-activity-row')
    expect(row.className.split(/\s+/)).toEqual(expect.arrayContaining(['lg:grid-cols-2']))
    expect(within(screen.getByTestId('coverage-column')).getByTestId('scan-coverage')).toBeInTheDocument()
    for (const child of [screen.getByTestId('coverage-column'), screen.getByTestId('activity-column')]) expect(child.parentElement).toBe(row)
    const freshnessCard = screen.getByTestId('data-freshness')
    expect(row.contains(freshnessCard)).toBe(false)
    expect(freshnessCard.parentElement).toBe(row.parentElement)
    expect(row.nextElementSibling).toBe(freshnessCard)
    // Approved removals: no Top risk card, no separate posture or resource checks sections, no service status card.
    for (const id of ['top-risk-card', 'risk-status-row', 'posture-section', 'resource-checks-section', 'system-health-card']) expect(screen.queryByTestId(id)).toBeNull()
    expect(screen.queryByText('Engineering Health')).not.toBeInTheDocument()
  })

  it('the billing-sync banner sits above the recommended action when active', async () => {
    vi.spyOn(platformStatsService, 'getDashboardStats').mockResolvedValue({ totalServices: 3, servicesChange: 0, activeDeployments: 1, deploymentsChange: 0, monthlyAwsCost: 0, costChange: 0, totalTeams: 1, teamsChange: 0, costSource: 'estimated' } as never)
    renderDashboard()
    const syncing = await screen.findByTestId('billing-sync-banner')
    await waitFor(() => expect(screen.getByTestId('recommended-action')).toBeInTheDocument())
    expect(precedes(syncing, screen.getByTestId('recommended-action'))).toBe(true)
  })

  it('the footer: Docs · Changelog · Status · Contact support · the support address from the existing constant', async () => {
    renderDashboard()
    await settled()
    const footer = screen.getByTestId('dashboard-footer')
    expect(within(footer).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['Docs', '/docs'], ['Changelog', '/changelog'], ['Status', '/status'], ['Contact support', '/contact'],
      [SERVICE_LIMIT_CONTACT_HREF.replace(/^mailto:/, ''), SERVICE_LIMIT_CONTACT_HREF],
    ])
    expect(fs.readFileSync(path.resolve(__dirname, '../../../../components/dashboard/dashboard-footer.tsx'), 'utf8')).not.toMatch(/@getdevcontrol/)
  })
})

describe('2. the Monitoring row (Across DevControl), and no reference demo content', () => {
  it('requests resource checks only once the row is scrolled into view, once, at the monitoring range', async () => {
    const observers: Array<() => void> = []
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private cb: IntersectionObserverCallback) { observers.push(() => this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)) }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
    })
    renderDashboard()
    await settled()
    const metricsCalls = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/api/cloudwatch/metrics'))
    expect(metricsCalls()).toHaveLength(0)
    expect(screen.getByTestId('across-monitoring-status')).toHaveTextContent('Loading…')
    act(() => observers.forEach((enter) => enter()))
    await waitFor(() => expect(metricsCalls()).toHaveLength(1))
    const url = new URL(metricsCalls()[0])
    expect(url.searchParams.get('range')).toBe('1h')
    expect(url.searchParams.has('refresh')).toBe(false)
  })

  it('does not watch for the row while the sections above it are still loading', async () => {
    let observed = 0
    vi.stubGlobal('IntersectionObserver', class {
      observe() { observed += 1 }
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
    })
    intelligenceSpy.mockReturnValue(new Promise(() => {}))
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('across-monitoring')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByTestId('recommended-action')).toBeInTheDocument())
    expect(observed).toBe(0)
  })

  it('renders none of the mock\'s values, labels, or links', async () => {
    renderDashboard()
    await settled()
    const text = document.body.textContent ?? ''
    for (const banned of [
      'Resource Checks', 'All monitored resources are healthy', 'within expected ranges', '3 / 3', '$11,648', '12%', 'Platform Health Index', 'Security Posture Index', 'Critical Risk Alert',
      'All API & database services live', 'Security scan status and computation may be delayed',
      'View full evidence & methodology', 'Data Source & Evidence', 'Health Component Breakdown',
      'FinOps Efficiency', 'Alert & Telemetry Coverage', 'Healthy', 'AI Reports', 'GCP', 'Azure', 'Last login',
    ]) expect(text).not.toContain(banned)
    expect(screen.getAllByTestId('kpi-card')).toHaveLength(3)
  })
})

describe('3. one derived caption per face; long evidence stays in the panels', () => {
  it('renders exactly these captions for the fixture data', async () => {
    vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: null, scan_completed: false } as never)
    renderDashboard()
    await settled()
    await waitFor(() => expect(within(kpi('/security')).getByTestId('kpi-caption')).toHaveTextContent('compliance scan pending'))
    expect(within(kpi('/costs')).getByTestId('kpi-caption')).toHaveTextContent(/^Oct 1–14 \(UTC\) · AWS Cost Explorer · today still billing$/)
    // Critical and High are in the "1 Critical · 3 High open" badge, so the caption has the rest (review K-1).
    expect(within(kpi('/security')).getByTestId('kpi-caption')).toHaveTextContent(/^1 low account finding · compliance scan pending$/)
    expect(within(kpi('/infrastructure')).queryByTestId('kpi-caption')).toBeNull()
  })

  it('every tile has at most one caption line, and no long evidence on its face', async () => {
    renderDashboard()
    await settled()
    for (const card of screen.getAllByTestId('kpi-card')) {
      expect(within(card).queryAllByTestId('kpi-caption').length).toBeLessThanOrEqual(1)
      for (const evidence of ['not the selected range', 'still being billed', COST_REASON, OBS_REASON, 'Anomaly checks not yet active.', 'A posture score', 'health check']) {
        expect(card.textContent).not.toContain(evidence)
      }
    }
    // "today still billing" is said once on the spend face, not repeated by the comparison.
    expect(kpi('/costs').textContent!.match(/still bill/g)).toHaveLength(1)
  })

  it('missing data omits the caption instead of inventing one', async () => {
    costSummarySpy.mockReturnValue(new Promise(() => {}))
    vi.spyOn(accountSecurityFindingsService, 'getStats').mockRejectedValue(new Error('HTTP 500'))
    vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: null } as never) // no scan_completed field
    intelligenceSpy.mockRejectedValue(new Error('HTTP 500'))
    renderDashboard()
    await waitFor(() => expect(within(kpi('/infrastructure')).getByText('—')).toBeInTheDocument())
    await waitFor(() => expect(within(kpi('/security')).getByText('—')).toBeInTheDocument())
    for (const href of ['/costs', '/security', '/infrastructure']) expect(within(kpi(href)).queryByTestId('kpi-caption')).toBeNull()
    expect(document.body.textContent).not.toMatch(/compliance scan pending|Composite ·|0 findings/)
  })

  it('day 1 with no billed days: the caption says so and no percentage is shown', async () => {
    costSummarySpy.mockResolvedValue({ spend: actualSpend(0, true, { kind: 'range', start: '2026-10-01', endExclusive: '2026-10-02' }), monthOverMonth: mom(-80, -8, true) })
    renderDashboard()
    await waitFor(() => expect(within(kpi('/costs')).getByTestId('kpi-caption')).toHaveTextContent('AWS Cost Explorer · no billed days yet this month'))
    expect(within(kpi('/costs')).getByText('—')).toBeInTheDocument()
    expect(within(kpi('/costs')).queryByTestId('spend-change')).toBeNull()
    expect(kpi('/costs').textContent).not.toMatch(/\d%/)
    expect(openInfo(kpi('/costs'), 'About Month-to-date spend')).toHaveTextContent('No comparison until a day of this month has finished billing')
  })
})

describe('4. info buttons', () => {
  const BUTTONS: Array<[string, () => HTMLElement, string]> = [
    ['About Month-to-date spend', () => kpi('/costs'), 'Month-to-date spend'],
    ['About Security posture', () => kpi('/security'), 'Security posture'],
    ['About Infrastructure posture', () => kpi('/infrastructure'), 'Infrastructure posture'],
  ]

  it.each(BUTTONS)('%s: a native button with aria-label / aria-expanded / aria-controls; click opens, Escape closes, focus returns', async (name, container, subject) => {
    renderDashboard()
    await settled()
    const button = within(container()).getByRole('button', { name })
    expect(button.tagName).toBe('BUTTON')
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(button.className).toMatch(/\bw-11\b/)
    expect(button.className).toMatch(/\bh-11\b/)

    fireEvent.click(button)
    const dialog = screen.getByRole('dialog', { name: 'How this is calculated' })
    expect(within(dialog).getByTestId('evidence-info-subject')).toHaveTextContent(subject)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(button.getAttribute('aria-controls')).toBe(dialog.id)

    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(button).toHaveAttribute('aria-expanded', 'false')
    await waitFor(() => expect(document.activeElement).toBe(button))
  })

  it('the close button closes the panel too', async () => {
    renderDashboard()
    await settled()
    openInfo(kpi('/security'), 'About Security posture')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('desktop: the panel is non-modal and anchored inside its card, left-aligned under the ⓘ beside the title', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(min-width: 1024px)', media: query, addEventListener: () => {}, removeEventListener: () => {} }))
    renderDashboard()
    await settled()
    const posture = kpi('/infrastructure')
    const dialog = openInfo(posture, 'About Infrastructure posture')
    expect(posture.contains(dialog)).toBe(true)
    expect(dialog.className).toContain('left-0')
    expect(dialog.className).toContain('max-w-[calc(100vw-2rem)]')
    expect(document.querySelector('[data-state="open"].fixed.inset-0')).toBeNull()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    const spend = kpi('/costs')
    const spendDialog = openInfo(spend, 'About Month-to-date spend')
    expect(spend.contains(spendDialog)).toBe(true)
    expect(spendDialog.className).toContain('left-0')
  })

  it('mobile: the panel is a modal dialog with an overlay, above the floating assistant (z-50)', async () => {
    renderDashboard()
    await settled()
    const posture = kpi('/infrastructure')
    const dialog = openInfo(posture, 'About Infrastructure posture')
    expect(posture.contains(dialog)).toBe(false)
    expect(dialog.className).toContain('z-[60]')
    expect(dialog.className).toContain('max-h-[85vh]')
  })
})

describe('5. Partial follows composite_state', () => {
  it('partial: "Partial" alone on the posture tile (match-mock fix round item 12); no per-row Partial chips in the breakdown', async () => {
    renderDashboard()
    await settled()
    expect(within(kpi('/infrastructure')).getByTestId('posture-partial')).toHaveTextContent('Partial')
    expect(within(kpi('/infrastructure')).queryByTestId('posture-status')).toBeNull()
    const breakdown = within(kpi('/infrastructure')).getByTestId('posture-breakdown')
    for (const key of ['cost', 'security', 'observability']) expect(within(within(breakdown).getByTestId(`posture-breakdown-${key}`)).queryByText('Partial')).toBeNull()
  })

  it('never both: the tier badge only when the composite is not partial, and never run together with "Partial"', async () => {
    intelligenceSpy.mockResolvedValue(AVAILABLE_INTELLIGENCE as never)
    renderDashboard()
    await settled()
    const status = await within(kpi('/infrastructure')).findByTestId('posture-status')
    expect(status.textContent).toBe('Needs attention')
    expect(within(kpi('/infrastructure')).queryByTestId('posture-partial')).toBeNull()
    expect(kpi('/infrastructure').textContent).not.toMatch(/Needs attentionPartial|PartialNeeds attention/)
  })

  it('the Posture status badge uses StatusLabel, with no trend arrow; Partial is the mock\'s amber pill with no icon', async () => {
    intelligenceSpy.mockResolvedValue(AVAILABLE_INTELLIGENCE as never)
    const view = renderDashboard()
    await settled()
    const badge = await within(kpi('/infrastructure')).findByTestId('posture-status')
    expect(badge.textContent).toBe('Needs attention')
    const icon = badge.querySelector('svg')!
    expect(icon.getAttribute('data-status-kind')).toBe('warning')
    expect(icon.getAttribute('aria-hidden')).toBe('true')
    expect(badge.querySelector('.lucide-trending-up, .lucide-trending-down, .lucide-minus')).toBeNull()
    view.unmount()
    client.clear()
    intelligenceSpy.mockResolvedValue(PARTIAL_INTELLIGENCE as never)
    renderDashboard()
    await settled()
    const partial = within(kpi('/infrastructure')).getByTestId('posture-partial')
    expect(partial.querySelector('svg')).toBeNull()
    expect(partial.className.split(/\s+/)).toEqual(expect.arrayContaining(['bg-[var(--bg-warning)]', 'text-ink-warning-strong', 'rounded-md']))
  })

  it('available: no composite Partial badge', async () => {
    intelligenceSpy.mockResolvedValue(AVAILABLE_INTELLIGENCE as never)
    renderDashboard()
    await settled()
    expect(screen.queryByTestId('posture-partial')).not.toBeInTheDocument()
  })
})

describe('Security posture tile: "N Critical · N High open" from the open counts (PR A)', () => {
  it('while any are open, the open counts replace the tier badge; the score and its bar are unchanged', async () => {
    renderDashboard()
    await settled()
    const tile = kpi('/security')
    expect(within(tile).getByTestId('security-open-counts')).toHaveTextContent('1 Critical · 3 High open')
    expect(within(tile).queryByTestId('security-status')).toBeNull()
    expect(within(tile).getByText('57')).toBeInTheDocument()
    expect(within(tile).getByRole('progressbar')).toHaveAttribute('aria-valuetext', '57 of 100, At risk')
    // Never worded as if the score came from the counts.
    expect(tile.textContent).not.toMatch(/because|based on|from \d|score of/i)
  })

  it('each open count appears exactly once on the tile: Critical and High in the badge, the rest in the caption', async () => {
    vi.spyOn(accountSecurityFindingsService, 'getStats').mockResolvedValue({ bySeverity: { critical: 1, high: 2, medium: 2, low: 1 } } as never)
    vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: { by_severity: { critical: 0, high: 1, medium: 1, low: 1 } }, scan_completed: true } as never)
    renderDashboard()
    await settled()
    await waitFor(() => expect(within(kpi('/security')).getByTestId('kpi-caption')).toHaveTextContent(/^2 medium · 1 low account findings · 3 resource issues$/))
    const tile = kpi('/security')
    expect(within(tile).getByTestId('security-open-counts')).toHaveTextContent(/^1 Critical · 2 High open$/)
    // The tile's text nodes, one per piece (textContent would run "/ 100" into "1 Critical").
    const walker = document.createTreeWalker(tile, NodeFilter.SHOW_TEXT)
    const pieces: string[] = []
    for (let n = walker.nextNode(); n; n = walker.nextNode()) pieces.push(n.textContent ?? '')
    const face = pieces.join(' | ')
    expect(face.match(/\b1 critical\b/gi)).toHaveLength(1)
    expect(face.match(/\b2 high\b/gi)).toHaveLength(1)
    expect(face.match(/\b2 medium\b/gi)).toHaveLength(1)
    expect(face.match(/\b1 low\b/gi)).toHaveLength(1)
  })

  it('High only: "3 High open"; none Critical or High open: the existing tier badge', async () => {
    vi.spyOn(accountSecurityFindingsService, 'getStats').mockResolvedValue({ bySeverity: { critical: 0, high: 3, medium: 2, low: 1 } } as never)
    const { unmount } = renderDashboard()
    await settled()
    await waitFor(() => expect(within(kpi('/security')).getByTestId('security-open-counts')).toHaveTextContent(/^3 High open$/))
    unmount()
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    vi.spyOn(accountSecurityFindingsService, 'getStats').mockResolvedValue({ bySeverity: { critical: 0, high: 0, medium: 2, low: 1 } } as never)
    renderDashboard()
    await settled()
    await waitFor(() => expect(within(kpi('/security')).getByTestId('security-status')).toHaveTextContent('At risk'))
    expect(within(kpi('/security')).queryByTestId('security-open-counts')).toBeNull()
  })

  it('the open counts failed: no counts badge (never "0 Critical")', async () => {
    vi.spyOn(accountSecurityFindingsService, 'getStats').mockRejectedValue(new Error('HTTP 500'))
    renderDashboard()
    await waitFor(() => expect(within(kpi('/security')).getByText('57')).toBeInTheDocument())
    expect(within(kpi('/security')).queryByTestId('security-open-counts')).toBeNull()
    expect(kpi('/security').textContent).not.toMatch(/0 Critical|0 High/)
  })
})

describe('6–7. component evidence in the posture panel', () => {
  it('Cost shows its score · tier, Partial, and every one of its reasons', async () => {
    renderDashboard()
    await settled()
    const row = within(openInfo(kpi('/infrastructure'), 'About Infrastructure posture')).getByTestId('posture-evidence-cost')
    expect(within(row).getByText('97 · Strong')).toBeInTheDocument()
    expect(within(row).getByText('Partial')).toBeInTheDocument()
    for (const reason of ['Based on monthly run-rate estimate from resource inventory.', 'Anomaly checks not yet active.']) {
      expect(row.textContent).toContain(reason)
    }
  })

  it('Alert Coverage stays Partial with its scope text, on the /100 scale with no tier; the breakdown has no reason paragraph', async () => {
    renderDashboard()
    await settled()
    const row = within(openInfo(kpi('/infrastructure'), 'About Infrastructure posture')).getByTestId('posture-evidence-observability')
    expect(within(row).getByText('0 /100')).toBeInTheDocument()
    expect(row.textContent).not.toContain('%')
    expect(within(row).getByText('Partial')).toBeInTheDocument()
    expect(row).toHaveTextContent(OBS_REASON)
    for (const tier of ['Strong', 'Needs attention', 'At risk']) expect(row.textContent).not.toContain(tier)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    const alerts = within(kpi('/infrastructure')).getByTestId('posture-breakdown-observability')
    // match-mock fix round item 12: the plain value, no "/100" and no per-row chip (the panel keeps the evidence).
    expect(alerts.lastElementChild!.textContent).toBe('0')
    expect(alerts.textContent).not.toMatch(/\/100|Partial|%|At risk|Strong|Needs attention/)
    expect(kpi('/infrastructure').textContent).not.toContain(OBS_REASON)
  })
})

describe('8. a missing score is "—", never 0', () => {
  it('failed System Intelligence: posture tile "—" with no bar and no breakdown; security tile "—"', async () => {
    intelligenceSpy.mockRejectedValue(new Error('HTTP 500'))
    renderDashboard()
    await waitFor(() => expect(within(kpi('/infrastructure')).getByText('—')).toBeInTheDocument())
    expect(kpi('/infrastructure').querySelector('[role="progressbar"]')).toBeNull()
    expect(within(kpi('/infrastructure')).queryByText('0')).toBeNull()
    expect(within(kpi('/infrastructure')).queryByTestId('posture-breakdown')).toBeNull()
    expect(within(kpi('/security')).getByText('—')).toBeInTheDocument()
    expect(kpi('/security').querySelector('[role="progressbar"]')).toBeNull()
  })

  it('a null composite score with components: tile "—", never 0, no composite caption', async () => {
    intelligenceSpy.mockResolvedValue({ ...PARTIAL_INTELLIGENCE, system_score: null, composite_state: null, status: 'Pending' } as never)
    renderDashboard()
    await waitFor(() => expect(within(kpi('/infrastructure')).getByTestId('posture-breakdown')).toBeInTheDocument())
    expect(within(kpi('/infrastructure')).getByText('—')).toBeInTheDocument()
    expect(within(kpi('/infrastructure')).queryByTestId('kpi-caption')).toBeNull()
    expect(screen.queryByTestId('posture-partial')).not.toBeInTheDocument()
  })

  it('a component error reads "Could not be retrieved" in the breakdown and "—" in its panel row, never its placeholder 0', async () => {
    intelligenceSpy.mockResolvedValue({
      ...PARTIAL_INTELLIGENCE,
      components: { ...PARTIAL_INTELLIGENCE.components, cost: component('Cost Efficiency', 0, 'risk', { ready: false, state: 'error', reason: 'The cost score could not be computed.' }) },
    } as never)
    renderDashboard()
    await settled()
    const cost = within(kpi('/infrastructure')).getByTestId('posture-breakdown-cost')
    expect(cost).toHaveTextContent('Could not be retrieved')
    expect(cost.textContent).not.toMatch(/\d/)
    const row = within(openInfo(kpi('/infrastructure'), 'About Infrastructure posture')).getByTestId('posture-evidence-cost')
    expect(within(row).getByText('—')).toBeInTheDocument()
  })

  it('a spend error is "—", never $0', async () => {
    costSummarySpy.mockRejectedValue(new Error('HTTP 500'))
    renderDashboard()
    await waitFor(() => expect(within(kpi('/costs')).getByText('—')).toBeInTheDocument())
    expect(kpi('/costs').textContent).not.toContain('$0')
  })
})

describe('What this scan covers: the Costs row words the spend basis exactly as the tile does (review N-3)', () => {
  const costsRow = () => screen.getByTestId('scan-coverage-costs').querySelector('dd') as HTMLElement

  it('billed spend: "<range> (UTC) · AWS Cost Explorer · today still billing", the tile\'s caption', async () => {
    renderDashboard()
    await settled()
    await waitFor(() => expect(screen.getByTestId('scan-coverage-costs')).toBeInTheDocument())
    expect(costsRow().textContent).toBe('Oct 1–14 (UTC) · AWS Cost Explorer · today still billing')
    expect(costsRow().textContent).toBe(within(kpi('/costs')).getByTestId('kpi-caption').textContent)
    expect(costsRow().textContent).not.toMatch(/Actual|today's spend still being billed/)
  })

  it('latest days still updating: the same words in both places', async () => {
    costSummarySpy.mockResolvedValue(DAY2_CHARGE)
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('scan-coverage-costs')).toBeInTheDocument())
    expect(costsRow().textContent).toBe('Dec 1–2 (UTC) · AWS Cost Explorer · latest days still updating')
    expect(costsRow().textContent).toBe(within(kpi('/costs')).getByTestId('kpi-caption').textContent)
  })

  it('an inventory estimate: "Estimated from K of N priced · not AWS billed spend" in both places', async () => {
    costSummarySpy.mockResolvedValue({ spend: estimatedSpend(42.5), monthOverMonth: mom(-7, -0.7, false) })
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('scan-coverage-costs')).toBeInTheDocument())
    expect(costsRow().textContent).toBe('Estimated from 3 of 4 priced · not AWS billed spend')
    expect(costsRow().textContent).toBe(within(kpi('/costs')).getByTestId('kpi-caption').textContent)
  })
})

describe('9. estimated spend is labeled as an estimate', () => {
  it('the value with "K of N priced · not AWS billed", no change line; the panel says inventory estimate', async () => {
    costSummarySpy.mockResolvedValue({ spend: estimatedSpend(42.5), monthOverMonth: mom(-7, -0.7, false) })
    renderDashboard()
    await waitFor(() => expect(within(kpi('/costs')).getByText('$42.50/mo')).toBeInTheDocument())
    const card = kpi('/costs')
    expect(within(card).getByTestId('kpi-title').textContent).toBe('Estimated monthly run-rate')
    expect(within(card).getByTestId('kpi-caption')).toHaveTextContent('Estimated from 3 of 4 priced · not AWS billed spend')
    expect(within(card).queryByTestId('spend-change')).toBeNull()
    expect(card.textContent).not.toMatch(/%|UTC/)
    const dialog = openInfo(card, 'About Estimated monthly run-rate')
    expect(dialog).toHaveTextContent('Estimated from 3 of 4 priced · not AWS billed spend')
    expect(dialog.textContent).not.toContain('Actual · AWS Cost Explorer')
  })

  it('actual spend: the panel gives provenance and the comparison basis with the still-billing note', async () => {
    renderDashboard()
    await settled()
    const dialog = openInfo(kpi('/costs'), 'About Month-to-date spend')
    expect(dialog).toHaveTextContent("Actual · AWS Cost Explorer · today's spend still being billed")
    expect(dialog).toHaveTextContent('Finished days this month vs same days last month · not the selected range · Oct 1 vs Sep 1 · the current window ends today, which is still being billed')
  })
})

describe('9b. no forecast line (PR A: the AWS forecast needs ce:GetCostForecast, which the customer role lacks)', () => {
  it.each([
    ['billed', () => ({ spend: actualSpend(123.45, false), monthOverMonth: mom(-7, -0.7, false) })],
    ['estimated', () => ({ spend: estimatedSpend(42.5), monthOverMonth: noMom('unavailable') })],
  ] as const)('%s spend: no projected month-end, no forecast wording on the tile', async (_name, summary) => {
    costSummarySpy.mockResolvedValue(summary())
    renderDashboard()
    await waitFor(() => expect(within(kpi('/costs')).queryByText('—')).toBeNull())
    expect(kpi('/costs').textContent).not.toMatch(/projected|forecast|month-end/i)
    expect(within(kpi('/costs')).queryAllByTestId(/forecast/)).toHaveLength(0)
  })
})

describe('10. the change is the mock\'s grey pill, neutral in every direction (PR A, match-mock)', () => {
  it.each([
    ['a decrease that includes today', mom(-7, -0.7, true), '-7% vs same days last month', 'down'],
    ['a fully billed decrease', mom(-7, -0.7, false), '-7% vs same days last month', 'down'],
    ['a fully billed increase', mom(25, 2.5, false), '+25% vs same days last month', 'up'],
  ] as const)('%s: grey text on the grey pill beside the value, never red, amber or green', async (_name, comparison, text, direction) => {
    costSummarySpy.mockResolvedValue({ spend: actualSpend(123.45, false), monthOverMonth: comparison })
    renderDashboard()
    await settled()
    const line = within(kpi('/costs')).getByTestId('spend-change')
    expect(line.textContent).toBe(text)
    expect(line.style.color).toBe('var(--text-secondary)')
    expect(line.outerHTML).not.toMatch(/success|warning|danger/)
    // The mock's pill: the neutral tint, beside the value (same row as the figure), no icon of any kind.
    expect(line.className.split(/\s+/)).toEqual(expect.arrayContaining(['bg-slate-100', 'rounded-md', 'text-label']))
    expect(line.parentElement).toBe(within(kpi('/costs')).getByText('$123.45').parentElement)
    expect(line.getAttribute('data-direction')).toBe(direction)
    expect(line.querySelector('svg')).toBeNull()
  })

  it('an unavailable comparison renders no change line at all', async () => {
    costSummarySpy.mockResolvedValue({ spend: actualSpend(123.45), monthOverMonth: noMom('unavailable') })
    renderDashboard()
    await settled()
    expect(within(kpi('/costs')).queryByTestId('spend-change')).toBeNull()
  })
})

describe('11. the recommended action banner (replaces Top risk)', () => {
  it('the most severe open finding, with its own severity tag, what else is open, and its link', async () => {
    renderDashboard()
    await settled()
    const banner = screen.getByTestId('recommended-action')
    expect(within(banner).getByTestId('recommended-action-tag')).toHaveTextContent('Critical · Security')
    expect(within(banner).getByTestId('recommended-action-title')).toHaveTextContent('Root account has no MFA')
    expect(within(banner).getByTestId('recommended-action-also-open')).toHaveTextContent('Also open: 3 High · 1 Low')
    expect(within(banner).getByRole('link', { name: 'Review finding →' })).toHaveAttribute('href', '/security')
    expect(aiSummarySpy).not.toHaveBeenCalled()
  })

  it('the findings list failed: no banner (a cost item never stands in for a hidden High)', async () => {
    vi.spyOn(accountSecurityFindingsService, 'getActive').mockRejectedValue(new Error('HTTP 500'))
    vi.spyOn(costRecommendationsService, 'getAll').mockResolvedValue([{ id: 'r', resourceId: 'vol-1', resourceType: 'EBS', issue: 'Unattached volume', potentialSavings: 30, severity: 'HIGH', status: 'ACTIVE', metadata: { savings_basis: 'estimated: x' }, createdAt: '', updatedAt: '' }] as never)
    renderDashboard()
    await waitFor(() => expect(screen.getByTestId('security-findings-unavailable')).toBeInTheDocument())
    expect(screen.queryByTestId('recommended-action')).toBeNull()
    expect(screen.queryByTestId('recommended-action-loading')).toBeNull()
  })

  it('loading: a skeleton of the banner\'s own height', async () => {
    vi.spyOn(accountSecurityFindingsService, 'getActive').mockReturnValue(new Promise(() => {}))
    renderDashboard()
    const skeleton = await screen.findByTestId('recommended-action-loading')
    expect(skeleton.className).toContain('min-h-[5.25rem]')
    expect(skeleton).toHaveAttribute('aria-busy', 'true')
  })
})

describe('12. Security findings: the top open findings by severity', () => {
  it('the first four open findings in the repository\'s severity order, with pills, the summary line and "View all →"', async () => {
    renderDashboard()
    await settled()
    const card = screen.getByTestId('security-findings')
    expect(within(card).getAllByTestId('security-finding-row').map((r) => [r.getAttribute('data-severity'), within(r).getByTestId('security-finding-title').textContent])).toEqual([
      ['critical', 'Root account has no MFA'], ['high', 'Security group allows SSH from anywhere'], ['high', 'Access key older than 90 days'], ['high', 'IAM user without MFA'],
    ])
    expect(within(card).getAllByTestId('security-finding-row').map((r) => r.firstElementChild!.textContent)).toEqual(['Critical', 'High', 'High', 'High'])
    expect(within(card).getByTestId('security-findings-summary')).toHaveTextContent('1 critical · 3 high · 1 low account findings')
    expect(within(card).getByRole('link', { name: 'View all →' })).toHaveAttribute('href', '/security#findings')
  })

  it('never ?limit: the full list is requested (the Security page\'s own cache entry)', async () => {
    const getActive = vi.mocked(accountSecurityFindingsService.getActive)
    renderDashboard()
    await settled()
    expect(getActive).toHaveBeenCalled()
    for (const call of getActive.mock.calls) expect(call[0]?.limit).toBeUndefined()
    expect(client.getQueryData(['account-security-findings', undefined])).toBeDefined()
  })

  it('a dismissed or accepted-risk finding (is_open false) is never listed', async () => {
    vi.spyOn(accountSecurityFindingsService, 'getActive').mockResolvedValue([
      { id: 'd', severity: 'critical', title: 'Dismissed one', is_open: false, disposition: 'dismissed' },
      { id: 'a', severity: 'critical', title: 'Accepted one', is_open: false, disposition: 'accepted_risk' },
      { id: 'h', severity: 'high', title: 'Open high', is_open: true },
    ] as never)
    renderDashboard()
    await waitFor(() => expect(screen.getAllByTestId('security-finding-row')).toHaveLength(1))
    expect(screen.getByTestId('security-findings').textContent).not.toMatch(/Dismissed one|Accepted one/)
  })
})

describe('13. the DevControl service status line (PR A: in Data freshness)', () => {
  it.each([
    ['operational', 'Operational'],
    ['degraded', 'Degraded'],
    ['disrupted', 'Unavailable'],
  ] as const)('%s: "DevControl service: %s · Checked <time>"', async (status, value) => {
    vi.spyOn(monitoringService, 'getSystemHealth').mockResolvedValue({ status, lastUpdate: '2026-10-14T12:00:00.000Z' } as never)
    renderDashboard()
    await settled()
    const line = await screen.findByTestId('freshness-service')
    await waitFor(() => expect(line.textContent).toMatch(new RegExp(`^DevControl service: ${value} · Checked `)))
    // "Live health" is What this scan covers' row label (launch fix 8), not a live-channel status.
    // The one live-channel status is the header's phone-only inline one (Option B, Dec 7), set aside here.
    const body = document.body.cloneNode(true) as HTMLElement
    body.querySelectorAll('[data-testid="inline-live-status"]').forEach((el) => el.remove())
    expect(body.textContent).not.toMatch(/Live(?! health)|Platform API/)
  })

  it('still checking: "Checking…", with no time', async () => {
    vi.spyOn(monitoringService, 'getSystemHealth').mockReturnValue(new Promise(() => {}))
    renderDashboard()
    await settled()
    expect(screen.getByTestId('freshness-service').textContent).toBe('DevControl service: Checking…')
  })
})

describe('Security posture face and panel agree on the compliance scan', () => {
  it('scan_completed false: "compliance scan pending" on the face and "Compliance scan pending" in the panel', async () => {
    vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: null, scan_completed: false } as never)
    renderDashboard()
    await settled()
    await waitFor(() => expect(within(kpi('/security')).getByTestId('kpi-caption')).toHaveTextContent('compliance scan pending'))
    expect(openInfo(kpi('/security'), 'About Security posture')).toHaveTextContent('Resource compliance: Compliance scan pending')
  })

  it('scan_completed true with zero counts: no "pending" on the face, and the panel does not say "Not yet evaluated"', async () => {
    vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: { total_issues: 0, by_severity: { critical: 0, high: 0, medium: 0, low: 0 }, by_category: {} }, scan_completed: true } as never)
    renderDashboard()
    await settled()
    // Critical and High are in the open-counts badge; the caption has the rest.
    await waitFor(() => expect(within(kpi('/security')).getByTestId('kpi-caption')).toHaveTextContent(/^1 low account finding$/))
    const dialog = openInfo(kpi('/security'), 'About Security posture')
    expect(dialog).toHaveTextContent('Resource compliance: No open issues in the completed compliance scan')
    expect(dialog.textContent).not.toMatch(/pending|Not yet evaluated/)
  })
})

describe('Security posture panel', () => {
  it('active finding counts by severity (zero omitted, singular/plural), and resource compliance state', async () => {
    renderDashboard()
    await settled()
    const dialog = openInfo(kpi('/security'), 'About Security posture')
    expect(dialog).toHaveTextContent('1 critical finding')
    expect(dialog).toHaveTextContent('3 high findings')
    expect(dialog).toHaveTextContent('1 low finding')
    expect(dialog.textContent).not.toMatch(/medium/)
    expect(dialog).toHaveTextContent('Resource compliance: Not yet evaluated')
  })
})

describe('UI polish: tile arrows, info buttons', () => {
  it('each tile has exactly one arrow button (its href and label); titles are not links; the breakdown has none', async () => {
    renderDashboard()
    await settled()
    const cards: Array<[HTMLElement, string, string, string]> = [
      [kpi('/costs'), 'Month-to-date spend', '/costs', 'Open costs'],
      [kpi('/security'), 'Security posture', '/security', 'Open security findings'],
      [kpi('/infrastructure'), 'Infrastructure posture', '/infrastructure', 'Open infrastructure'],
    ]
    for (const [card, title, href, label] of cards) {
      const links = within(card).getAllByRole('link')
      expect(links).toHaveLength(1)
      expect(links[0]).toHaveAccessibleName(label)
      expect(links[0]).toHaveAttribute('href', href)
      expect(links[0]).toHaveAttribute('data-testid', 'card-arrow')
      expect(within(card).getByText(title).closest('a')).toBeNull()
      expect(card.closest('a')).toBeNull()
    }
    expect(within(within(kpi('/infrastructure')).getByTestId('posture-breakdown')).queryAllByRole('link')).toHaveLength(0)
  })

  it('every info button on the page has a unique "About …" label, sits beside its title, and never navigates', async () => {
    renderDashboard()
    await settled()
    const buttons = screen.getAllByTestId('evidence-info-button')
    const labels = buttons.map((b) => b.getAttribute('aria-label'))
    expect(new Set(labels).size).toBe(labels.length)
    expect(labels).toEqual(expect.arrayContaining(['About Month-to-date spend', 'About Security posture', 'About Infrastructure posture']))
    for (const b of buttons) {
      expect(b.getAttribute('aria-label')).toMatch(/^About /)
      expect(b.tagName).toBe('BUTTON')
      expect(b.closest('a')).toBeNull()
      expect(b.parentElement!.querySelector('[data-testid="card-arrow"]')).toBeNull()
    }
  })

  it('the Security posture face names both scopes from the already-loaded counts', async () => {
    vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: { total_issues: 3, by_severity: { critical: 0, high: 2, medium: 0, low: 1 }, by_category: {} }, scan_completed: true } as never)
    renderDashboard()
    await settled()
    // The tile leaves out the Critical and High counts its badge shows; the findings card keeps them all.
    await waitFor(() => expect(within(kpi('/security')).getByTestId('kpi-caption')).toHaveTextContent(/^1 low account finding · 3 resource issues$/))
    expect(screen.getByTestId('security-findings-summary')).toHaveTextContent(/^1 critical · 3 high · 1 low account findings · 3 resource issues$/)
  })
})

describe('the data freshness row', () => {
  it('only sources with a time (the service line always), in the meta role and secondary ink, with no connection status', async () => {
    vi.spyOn(monitoringService, 'getSystemHealth').mockResolvedValue({ status: 'operational', lastUpdate: '2026-10-14T12:00:00.000Z' } as never)
    renderDashboard()
    await settled()
    const row = await screen.findByTestId('data-freshness')
    expect(document.body.textContent).not.toContain('Each data source refreshes on its own schedule.')
    // No Cost Explorer time, no coverage and no Resource checks result here: only the service line.
    expect(within(row).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual(['freshness-service'])
    expect(row.className.split(/\s+/)).toEqual(expect.arrayContaining(['text-meta']))
    expect(row.querySelector('ul')!.style.color).toBe('var(--text-secondary)')
    expect(row.querySelector('svg')).toBeNull()
    expect(document.body.textContent).not.toMatch(/Live update channel|reconnecting/i)
  })
})

describe('the spend sparkline (launch fix 9: the last 14 complete days)', () => {
  const NOV = (amount = 17.88) => actualSpend(amount, true, { kind: 'range', start: '2026-11-01', endExclusive: '2026-11-30' })
  const withMonthState = (spend: CostSummary['spend']) => ({ ...spend, data: { ...spend.data!, monthState: { state: 'month_to_date', amount: spend.data!.amount, amountUsable: true, period: { month: '2026-11', start: '2026-11-01', endExclusive: '2026-12-01', calendar: 'UTC' } } } }) as CostSummary['spend']
  const point = (date: string, netTotal: number | null, extra: Record<string, unknown> = {}) =>
    ({ date, compute: Math.max(0, netTotal ?? 0), storage: 0, database: 0, network: 0, other: 0, total: Math.max(0, netTotal ?? 0), netTotal, reportState: 'final', lineItems: 5, ...extra })
  // The page keys on the real UTC day (useUtcDay), so the series is laid out around it.
  const utcDaysAgo = (n: number) => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - n)).toISOString().slice(0, 10) }
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const label = (iso: string) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}`
  const trendFetch = (byRange: Record<string, unknown[]>) => vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true,
    json: async () => {
      if (String(url).includes('/api/aws/accounts')) return { data: [{ id: 'acct', status: 'active' }], connection: { state: 'connected' } }
      const range = String(url).match(/range=(\w+)/)?.[1]
      return String(url).includes('/api/platform/costs/trend') ? { success: true, data: byRange[range ?? ''] ?? [], otherServices: [] } : { data: [] }
    },
  })))
  const trendRanges = () => (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/api/platform/costs/trend')).map((u) => u.match(/range=(\w+)/)?.[1])

  it("the chart's own 30D request: 14 complete days' nets, the updating day and today left out, the dated caption, a $0 baseline, no forecast", async () => {
    costSummarySpy.mockResolvedValue({ spend: withMonthState(NOV()), monthOverMonth: mom(2.9, 0.5, true) })
    // today-20 .. today-2 final (19 days, today-2 a $4 day), today-1 updating ($50 so far), today not reported.
    const finals = Array.from({ length: 19 }, (_, i) => point(utcDaysAgo(20 - i), i === 18 ? 4 : 1))
    trendFetch({
      '7d': [point(utcDaysAgo(1), 1)],
      '30d': [...finals, point(utcDaysAgo(1), 50, { reportState: 'updating' }), point(utcDaysAgo(0), 0, { reportState: 'not_reported', lineItems: 0 })],
    })
    renderDashboard()
    await settled()
    const svg = await within(kpi('/costs')).findByTestId('kpi-sparkline')
    const d = svg.querySelector('path')!.getAttribute('d')!
    // 14 points, today-15 .. today-2; scaled from $0, so the $1 days sit at three quarters down, the $4 day at the top.
    expect(d.split(/[ML]/).filter(Boolean)).toHaveLength(14)
    expect(d.startsWith('M0.0 29.0 ')).toBe(true)
    expect(d.endsWith('L300.0 2.0')).toBe(true)
    expect(svg.querySelector('[data-testid="kpi-sparkline-baseline"]')).not.toBeNull()
    expect(svg.querySelector('path')!.getAttribute('stroke')).toBe('var(--text-accent)')
    expect(within(kpi('/costs')).getByTestId('kpi-sparkline-caption')).toHaveTextContent(`Daily spend · last 14 complete days (${label(utcDaysAgo(15))} – ${label(utcDaysAgo(2))})`)
    expect(kpi('/costs').textContent).not.toMatch(/forecast|projected/i)
    expect(trendRanges()).toEqual(expect.arrayContaining(['7d', '30d']))
  })

  it('currency truth (FD-7): a day not all in USD: no line and no note', async () => {
    costSummarySpy.mockResolvedValue({ spend: withMonthState(NOV()), monthOverMonth: mom(2.9, 0.5, true) })
    trendFetch({ '30d': Array.from({ length: 19 }, (_, i) => point(utcDaysAgo(20 - i), 1, i === 10 ? { currencyNotUsd: true } : {})) })
    renderDashboard()
    await settled()
    await waitFor(() => expect(trendRanges()).toContain('30d'))
    await act(async () => {})
    expect(within(kpi('/costs')).queryByTestId('kpi-sparkline-block')).toBeNull()
  })

  it('fewer than 7 complete days: no line, the note, never $0 padding', async () => {
    costSummarySpy.mockResolvedValue({ spend: withMonthState(NOV()), monthOverMonth: mom(2.9, 0.5, true) })
    trendFetch({ '30d': [
      ...Array.from({ length: 10 }, (_, i) => point(utcDaysAgo(20 - i), 0, { lineItems: 0 })),
      ...Array.from({ length: 6 }, (_, i) => point(utcDaysAgo(7 - i), 2)),
    ] })
    renderDashboard()
    await settled()
    expect(await within(kpi('/costs')).findByTestId('kpi-sparkline-note')).toHaveTextContent('Daily trend shows once AWS has 7 complete days of costs')
    expect(within(kpi('/costs')).queryByTestId('kpi-sparkline')).toBeNull()
  })

  it('an inventory estimate: no sparkline or note, and no 30D request for it', async () => {
    costSummarySpy.mockResolvedValue({ spend: estimatedSpend(42.5), monthOverMonth: mom(-7, -0.7, false) })
    trendFetch({ '30d': [point('2026-11-01', 1), point('2026-11-02', 2)] })
    renderDashboard()
    await waitFor(() => expect(within(kpi('/costs')).getByText('$42.50/mo')).toBeInTheDocument())
    await act(async () => {})
    expect(within(kpi('/costs')).queryByTestId('kpi-sparkline-block')).toBeNull()
    expect(trendRanges()).not.toContain('30d')
  })
})

describe('the live multi-region shape (17 checked · 5 with resources · 12 partly checked)', () => {
  it('bug (a): the meta line links "Some regions partly checked" and the Resources row has the partly-checked sentence and "See regions"', async () => {
    vi.spyOn(awsServicesService, 'getCoverage').mockResolvedValue(liveMultiRegionCoverage() as never)
    renderDashboard()
    await settled()
    const link = await screen.findByRole('link', { name: /Some regions partly checked/ })
    expect(link).toHaveAttribute('href', '/services#region-coverage')
    const resources = screen.getByTestId('scan-coverage-resources')
    expect(resources.getAttribute('data-status')).toBe('partial')
    // Fix round item 9: the sentence alone, no organising count line.
    expect(resources.querySelector('dd')!.textContent).toMatch(/^Some regions were partly checked\. Resource Explorer doesn't have a default view in 12 of 17 regions, .* See regions$/)
    expect(resources.textContent).not.toMatch(/regions checked|with resources/)
    expect(within(resources).getByRole('link', { name: 'See regions' })).toHaveAttribute('href', '/services#region-coverage')
  })

  it('bug (a), warnings incomplete: the link and the sentence without numbers', async () => {
    vi.spyOn(awsServicesService, 'getCoverage').mockResolvedValue(liveMultiRegionCoverage({ warningsComplete: false }) as never)
    renderDashboard()
    await settled()
    await screen.findByRole('link', { name: /Some regions partly checked/ })
    const resources = screen.getByTestId('scan-coverage-resources')
    expect(resources.textContent).toContain("Resource Explorer doesn't have a default view in some regions,")
    expect(resources.textContent).not.toMatch(/\d+ of \d+ regions,/)
  })

  it('bug (b): the Security row shows when the security component has no reason and the compliance scan finished', async () => {
    vi.spyOn(awsServicesService, 'getCoverage').mockResolvedValue(liveMultiRegionCoverage() as never)
    vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: null, scan_completed: true } as never)
    intelligenceSpy.mockResolvedValue(AVAILABLE_INTELLIGENCE as never)
    renderDashboard()
    await settled()
    const security = await screen.findByTestId('scan-coverage-security')
    // Fix round item 10: the existing last-scan time (the same one Data freshness states).
    expect(security.querySelector('dd')!.textContent).toMatch(/^Account and resource checks · \S.*\d:\d\d\s?[AP]M$/)
    expect(screen.getByTestId('freshness-resources').textContent).toContain(security.querySelector('dd')!.textContent!.replace('Account and resource checks · ', ''))
    expect(within(security).getByTestId('scan-coverage-security-status')).toHaveTextContent('Checked')
    expect([...screen.getByTestId('scan-coverage').querySelectorAll('dl > div')].map((r) => r.getAttribute('data-testid'))).toEqual([
      'scan-coverage-costs', 'scan-coverage-resources', 'scan-coverage-security', 'scan-coverage-alerts', 'scan-coverage-not-checked',
    ])
  })
})

describe('match-mock fix round', () => {
  const HIGH_ONLY = () => {
    vi.spyOn(accountSecurityFindingsService, 'getStats').mockResolvedValue({ bySeverity: { critical: 0, high: 2, medium: 1, low: 0 } } as never)
    vi.spyOn(accountSecurityFindingsService, 'getActive').mockResolvedValue([
      { id: 'h1', severity: 'high', title: 'Security group allows SSH from anywhere', is_open: true },
      { id: 'h2', severity: 'high', title: 'IAM user without MFA', is_open: true },
      { id: 'm1', severity: 'medium', title: 'Access key older than 90 days', is_open: true },
    ] as never)
  }
  const classes = (el: Element) => el.className.split(/\s+/)

  it('item 1: High is the mock\'s red pill (bg-red-100 / text-red-700) on the banner tag, the Security tile and the findings; Medium stays amber', async () => {
    HIGH_ONLY()
    renderDashboard()
    await settled()
    const tag = screen.getByTestId('recommended-action-tag')
    expect(tag).toHaveTextContent('High · Security')
    expect(classes(tag)).toEqual(expect.arrayContaining(['bg-red-100', 'text-red-700']))
    expect(tag.getAttribute('style')).toBeNull()
    const tile = await within(kpi('/security')).findByTestId('security-open-counts')
    expect(tile).toHaveTextContent('2 High open')
    expect(classes(tile)).toEqual(expect.arrayContaining(['bg-red-100', 'text-red-700', 'rounded-md']))
    const pills = within(screen.getByTestId('security-findings')).getAllByTestId('security-finding-pill')
    expect(pills.map((p) => p.textContent)).toEqual(['High', 'High', 'Medium'])
    for (const p of pills.slice(0, 2)) expect(classes(p)).toEqual(expect.arrayContaining(['bg-red-100', 'text-red-700']))
    expect(classes(pills[2])).not.toContain('bg-red-100')
    expect(pills[2].style.background).toBe('var(--bg-warning)')
  })

  it('item 2 (launch fix 10): the Security tile bar on a light slate track, coloured by the Security page bands (57: below 70, red)', async () => {
    renderDashboard()
    await settled()
    const bar = within(kpi('/security')).getByRole('progressbar')
    expect(classes(bar)).toEqual(expect.arrayContaining(['bg-slate-100', 'h-1.5']))
    expect(classes(bar.firstElementChild as HTMLElement)).toContain('bg-[var(--fill-danger)]')
    expect(bar.querySelector('.bg-slate-700')).toBeNull()
  })

  it('item 12: a partial composite shows "Partial" alone, never with the tier badge; no progress bar; plain values with no "/100" and no per-row chips', async () => {
    renderDashboard()
    await settled()
    const tile = kpi('/infrastructure')
    expect(within(tile).getByTestId('posture-partial')).toHaveTextContent('Partial')
    expect(within(tile).queryByTestId('posture-status')).toBeNull()
    expect(within(tile).queryByRole('progressbar')).toBeNull()
    for (const key of ['cost', 'security', 'observability']) {
      const row = screen.getByTestId(`posture-breakdown-${key}`)
      expect(row.textContent).not.toMatch(/\/100|Partial|%/)
    }
    expect(screen.getByTestId('posture-breakdown-security').lastElementChild!.textContent).toBe('57')
  })

  it('item 12: a composite that is not partial shows the tier badge alone', async () => {
    intelligenceSpy.mockResolvedValue(AVAILABLE_INTELLIGENCE as never)
    renderDashboard()
    await settled()
    const tile = kpi('/infrastructure')
    await waitFor(() => expect(within(tile).getByTestId('posture-status')).toBeInTheDocument())
    expect(within(tile).queryByTestId('posture-partial')).toBeNull()
    expect(within(tile).queryByRole('progressbar')).toBeNull()
  })

  it('item 7: the title is "Recent activity" (sentence case)', async () => {
    renderDashboard()
    await settled()
    expect(screen.getByTestId('recent-activity-title').textContent).toBe('Recent activity')
    expect(screen.queryByText('Recent Activity')).toBeNull()
  })
})

describe('launch fixes items 1–3 through the page (founder rulings Dec 3)', () => {
  const ALERT_REASON = 'Measures EC2 alert coverage only (1 of 1 in-scope resources covered); monitoring coverage, signal freshness, response setup, and ALB/Lambda alert coverage are not supported yet.'
  const TRUTH_INTELLIGENCE = {
    ...PARTIAL_INTELLIGENCE, system_score: 95, status: 'Healthy', composite_reason: `Alert Coverage: ${ALERT_REASON}`,
    components: {
      cost: component('Cost Efficiency', 100, 'good', { state: 'available', reason: null, costSource: 'actual', anomalyDetection: 'on' }),
      security: component('Security Posture', 88, 'good'),
      observability: component('Observability', 100, 'good', {
        state: 'partial', reason: ALERT_REASON,
        measured: { types: ['EC2'], covered: 1, inScope: 1, notMeasured: ['monitoring coverage', 'signal freshness', 'response setup', 'ALB/Lambda alert coverage'] },
      }),
    },
  }
  const onPlan = (tier: 'free' | 'starter' | 'pro') => {
    auth.extra = { subscriptionTier: tier, effectiveTier: tier }
    auth.status = 'ready'
  }
  const connectedAccount = () => vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true,
    json: async () => (String(url).includes('/api/aws/accounts') ? { data: [{ id: 'acct', account_id: ACCOUNT_A, status: 'active' }], connection: { state: 'connected' } } : { data: [] }),
  })))
  const freshnessText = () => screen.queryByTestId('data-freshness-list')?.textContent ?? ''

  it('items 1–2: "Cost · anomaly detection on" and "Alert coverage · EC2 alarms, 1 of 1 resource" beside the unchanged scores; Alerts row without "100/100 · Partial"', async () => {
    intelligenceSpy.mockResolvedValue(TRUTH_INTELLIGENCE as never)
    renderDashboard()
    await settled()
    const tile = kpi('/infrastructure')
    await waitFor(() => expect(within(tile).getByTestId('posture-breakdown-cost').firstElementChild!.textContent).toBe('Cost · anomaly detection on'))
    const alerts = within(tile).getByTestId('posture-breakdown-observability')
    expect(alerts.firstElementChild!.textContent).toBe('Alert coverage · EC2 alarms, 1 of 1 resource')
    expect(alerts.lastElementChild!.textContent).toBe('100')
    expect(within(tile).getByTestId('posture-breakdown-cost').lastElementChild!.textContent).toBe('100')
    // The composite stays Partial: alert coverage's scope is a real remaining reason.
    expect(within(tile).getByTestId('posture-partial')).toBeInTheDocument()
    const row = await screen.findByTestId('scan-coverage-alerts')
    expect(row.textContent).not.toMatch(/100\/100|Partial ·/)
    expect(row).toHaveTextContent("EC2 alarms only: 1 of 1 in-scope resource covered. Monitoring coverage, signal freshness, response setup and ALB/Lambda alert coverage aren't measured yet.")
  })

  it('item 3, on the plan: the Anomalies row after Costs and its freshness line, from the Anomalies page\'s request under an organization-keyed key', async () => {
    onPlan('pro')
    connectedAccount()
    const listSpy = vi.spyOn(costAnomaliesService, 'list').mockResolvedValue(anomalyListFixture(mainDays(), [anomalyCoverageFixture()]))
    renderDashboard()
    await settled()
    const row = await screen.findByTestId('scan-coverage-anomalies')
    await waitFor(() => expect(within(row).getByTestId('scan-coverage-anomalies-status')).toHaveTextContent('Checked'))
    expect(row).toHaveTextContent('Unusual daily AWS spend by service · 14 services checked, 2 open · daily')
    const keys = [...screen.getByTestId('scan-coverage').querySelectorAll('dl > div')].map((el) => el.getAttribute('data-testid'))
    expect(keys.indexOf('scan-coverage-anomalies')).toBe(keys.indexOf('scan-coverage-costs') + 1)
    expect(listSpy).toHaveBeenCalledTimes(1)
    expect(client.getQueryCache().find({ queryKey: ['cost-anomalies', 'list', 'org-test'], exact: true })).toBeDefined()
    expect(client.getQueryCache().find({ queryKey: ['cost-anomalies', 'list'], exact: true })).toBeUndefined()
    await waitFor(() => expect(freshnessText()).toMatch(/Anomalies: checked daily · last run /))
  })

  it('item 3, below the plan: "Not on your plan", "Unusual daily spend by service", no link or button, no request, no freshness line', async () => {
    onPlan('starter')
    connectedAccount()
    const listSpy = vi.spyOn(costAnomaliesService, 'list')
    renderDashboard()
    await settled()
    const row = await screen.findByTestId('scan-coverage-anomalies')
    expect(within(row).getByTestId('scan-coverage-anomalies-status')).toHaveTextContent(/^Not on your plan$/)
    expect(row).toHaveTextContent('Unusual daily spend by service')
    expect(within(row).queryByRole('link')).toBeNull()
    expect(within(row).queryByRole('button')).toBeNull()
    expect(listSpy).not.toHaveBeenCalled()
    expect(freshnessText()).not.toMatch(/Anomalies/)
  })

  it('review finding: below the plan the tile and the row agree ("anomaly detection not on your plan" / "Not on your plan"), never "on"', async () => {
    onPlan('starter')
    connectedAccount()
    const NOT_ON_PLAN = `Based on AWS Cost Explorer billed spend for the last 30 days. Anomaly detection is not on your plan.`
    intelligenceSpy.mockResolvedValue({
      ...TRUTH_INTELLIGENCE, composite_reason: `Cost: ${NOT_ON_PLAN} Alert Coverage: ${ALERT_REASON}`,
      components: { ...TRUTH_INTELLIGENCE.components, cost: component('Cost Efficiency', 100, 'good', { state: 'partial', reason: NOT_ON_PLAN, costSource: 'actual', anomalyDetection: 'not_on_plan' }) },
    } as never)
    renderDashboard()
    await settled()
    const cost = within(kpi('/infrastructure')).getByTestId('posture-breakdown-cost')
    await waitFor(() => expect(cost.firstElementChild!.textContent).toBe('Cost · anomaly detection not on your plan'))
    expect(cost.lastElementChild!.textContent).toBe('100')
    const row = await screen.findByTestId('scan-coverage-anomalies')
    expect(within(row).getByTestId('scan-coverage-anomalies-status')).toHaveTextContent(/^Not on your plan$/)
    expect(document.body.textContent).not.toMatch(/anomaly detection on(?! your)/)
  })

  it('item 3, detector off (503 not enabled): no Anomalies row and no freshness line', async () => {
    onPlan('pro')
    connectedAccount()
    const listSpy = vi.spyOn(costAnomaliesService, 'list').mockRejectedValue({ response: { status: 503, data: { code: 'COST_ANOMALIES_NOT_ENABLED' } } })
    renderDashboard()
    await settled()
    await waitFor(() => expect(listSpy).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByTestId('scan-coverage')).toBeInTheDocument())
    expect(screen.queryByTestId('scan-coverage-anomalies')).toBeNull()
    expect(freshnessText()).not.toMatch(/Anomalies/)
  })
})
