/**
 * Security findings and compliance error states, end to end through the real
 * DashboardPage (PR A: the findings list is the Security findings card; SOC 2,
 * resource compliance and custom frameworks are the Across DevControl Compliance
 * row): the page's own queries/hooks fail (network doubles reject), and each fact
 * must say "Unavailable" rather than a legitimate-looking empty/zero result. Also pins the
 * genuine-empty states, useComplianceFrameworks' actual error semantics, and demo
 * mode. Component-level state coverage lives in
 * components/dashboard/__tests__/security-compliance-summary-error-states.test.tsx.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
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

const EMPTY_FINDINGS_TEXT = 'No open account-level findings recorded yet.'
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } })
const networkError = () => new Error('Network Error') // axios network failure: no `response`
const UNEVALUATED_SOC2 = Array.from({ length: 6 }, (_, i) => ({
  criterionId: `CC${i}`, name: 'n', evidenceClaim: 'c', limitation: 'l', dispositionClass: 'A_OBSERVABLE', evaluated: false, evidenceSummary: null, computedAt: null,
}))

let client: QueryClient
const spies = {} as Record<'findings' | 'list' | 'resources' | 'soc2' | 'frameworks', ReturnType<typeof vi.fn>>

beforeEach(() => {
  localStorage.clear()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})

  // The rest of the dashboard: connected account with billing data, so the card renders.
  vi.spyOn(platformStatsService, 'getDashboardStats').mockResolvedValue({
    totalServices: 3, servicesChange: 0, activeDeployments: 1, deploymentsChange: 0, monthlyAwsCost: 100, costChange: 0, totalTeams: 1, teamsChange: 0, costSource: 'actual',
  } as never)
  vi.spyOn(monitoringService, 'getSystemHealth').mockResolvedValue({ status: 'operational' } as never)
  vi.spyOn(costRecommendationsService, 'getAll').mockResolvedValue([] as never)
  vi.spyOn(costRecommendationsService, 'getStats').mockResolvedValue({ totalPotentialSavings: 0, activeRecommendations: 0 } as never)
  vi.spyOn(costRecommendationsService, 'getAnalysisRuns').mockResolvedValue([] as never)
  vi.spyOn(aiSummaryService, 'getSummary').mockResolvedValue({ topRisk: null } as never)
  vi.spyOn(systemIntelligenceService, 'getIntelligence').mockResolvedValue(null as never)
  vi.spyOn(activityFeedService, 'getActivity').mockResolvedValue([] as never)
  // aws-accounts and cost-trend call fetch() directly.
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true,
    json: async () => (String(url).includes('/api/aws/accounts') ? { data: [{ id: 'acct', status: 'active' }], connection: { state: 'connected' } } : { data: [] }),
  })))

  // The four Key Findings sources -- genuine-empty successes by default; tests override.
  spies.findings = vi.spyOn(accountSecurityFindingsService, 'getStats').mockResolvedValue({ bySeverity: { critical: 0, high: 0, medium: 0, low: 0 } } as never) as never
  spies.list = vi.spyOn(accountSecurityFindingsService, 'getActive').mockResolvedValue([] as never) as never
  spies.resources = vi.spyOn(awsResourcesService, 'getStats').mockResolvedValue({ compliance_stats: { total_issues: 0, by_severity: { critical: 0, high: 0, medium: 0, low: 0 }, by_category: {} } } as never) as never
  spies.soc2 = vi.spyOn(soc2Service, 'getReadiness').mockResolvedValue(UNEVALUATED_SOC2 as never) as never
  spies.frameworks = vi.spyOn(complianceFrameworksService, 'getFrameworks').mockResolvedValue([] as never) as never
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function renderDashboard() {
  return render(<QueryClientProvider client={client}><DashboardPage /></QueryClientProvider>)
}
/** Resolves once the findings card and the Compliance row have left their loading states. */
async function card() {
  const findings = await screen.findByTestId('security-findings')
  const compliance = await screen.findByTestId('across-compliance')
  await waitFor(() => {
    expect(within(findings).queryByTestId('security-findings-loading')).toBeNull()
    for (const key of ['soc2', 'resource-compliance', 'custom-frameworks']) {
      expect(within(compliance).getByTestId(`across-compliance-${key}`).querySelector('.animate-pulse')).toBeNull()
    }
  })
  return within(document.body)
}
const FACT_KEY: Record<string, string> = { 'SOC 2 readiness': 'soc2', 'Resource compliance': 'resource-compliance', 'Custom frameworks': 'custom-frameworks' }
const subOf = (_c: ReturnType<typeof within>, headline: string) =>
  (screen.getByTestId(`across-compliance-${FACT_KEY[headline]}`).lastElementChild as HTMLElement | null)?.textContent
/** The findings card and the Compliance row: the facts this suite checks (never the rest of the page). */
const facts = () => `${screen.getByTestId('security-findings').textContent} ${screen.getByTestId('across-compliance').textContent}`

describe('failed requests render "Unavailable" through the real page wiring', () => {
  it('every Key Findings request failing -> four "Unavailable" states and none of the empty/zero texts', async () => {
    spies.findings.mockRejectedValue(httpError(500))
    spies.list.mockRejectedValue(httpError(500))
    spies.resources.mockRejectedValue(httpError(500))
    spies.soc2.mockRejectedValue(httpError(500))
    spies.frameworks.mockRejectedValue(httpError(500))
    renderDashboard()
    const c = await card()
    await waitFor(() => expect(c.getByText('Account-level findings: Unavailable')).toBeInTheDocument())
    await waitFor(() => expect(subOf(c, 'Custom frameworks')).toBe('Unavailable'))
    expect(subOf(c, 'Resource compliance')).toBe('Unavailable')
    expect(subOf(c, 'SOC 2 readiness')).toBe('Unavailable')
    for (const emptyText of [EMPTY_FINDINGS_TEXT, 'Not yet evaluated', '0 of 6 criteria evaluated', 'No custom frameworks yet']) {
      expect(facts()).not.toContain(emptyText)
    }
  })

  it('each failure is independent: only the failed fact says "Unavailable"', async () => {
    spies.list.mockRejectedValue(httpError(503))
    renderDashboard()
    const c = await card()
    await waitFor(() => expect(c.getByText('Account-level findings: Unavailable')).toBeInTheDocument())
    expect(subOf(c, 'Resource compliance')).toBe('Not yet evaluated')
    await waitFor(() => expect(subOf(c, 'SOC 2 readiness')).toBe('0 of 6 criteria evaluated'))
    expect(facts().match(/Unavailable/g)).toHaveLength(1)
  })

  it('the open counts failing (the list fine): no summary line and no banner, never a zero count', async () => {
    spies.findings.mockRejectedValue(httpError(503))
    renderDashboard()
    await card()
    await waitFor(() => expect(screen.getByTestId('security-findings-empty')).toBeInTheDocument())
    expect(screen.queryByTestId('security-findings-summary')).toBeNull()
    expect(screen.queryByTestId('recommended-action')).toBeNull()
    expect(facts()).not.toMatch(/\b0 (critical|high)/i)
  })
})

describe('genuine successful results keep their existing states', () => {
  it('all four sources succeed with nothing to report -> the existing empty/zero texts, no "Unavailable"', async () => {
    renderDashboard()
    const c = await card()
    await waitFor(() => expect(c.getByText(EMPTY_FINDINGS_TEXT)).toBeInTheDocument())
    expect(subOf(c, 'Resource compliance')).toBe('Not yet evaluated')
    await waitFor(() => expect(subOf(c, 'SOC 2 readiness')).toBe('0 of 6 criteria evaluated'))
    expect(subOf(c, 'Custom frameworks')).toBe('No custom frameworks yet')
    expect(facts()).not.toMatch(/Unavailable/)
  })
})

describe('custom frameworks follow useComplianceFrameworks\' actual error semantics', () => {
  it('an HTTP error the hook reports (e.g. 500) -> "Unavailable"', async () => {
    spies.frameworks.mockRejectedValue(httpError(500))
    renderDashboard()
    const c = await card()
    await waitFor(() => expect(subOf(c, 'Custom frameworks')).toBe('Unavailable'))
  })

  it('a 404 or a network failure the hook deliberately swallows -> still "No custom frameworks yet" (hook unchanged)', async () => {
    for (const err of [httpError(404), networkError()]) {
      spies.frameworks.mockRejectedValue(err)
      const { unmount } = renderDashboard()
      const c = await card()
      await waitFor(() => expect(spies.frameworks).toHaveBeenCalled())
      await waitFor(() => expect(subOf(c, 'Custom frameworks')).toBe('No custom frameworks yet'))
      unmount()
      spies.frameworks.mockClear()
    }
  })
})

describe('demo mode is off', () => {
  it('with both legacy demo flags set, real requests run and their failures still read "Unavailable", never demo values', async () => {
    localStorage.setItem('devcontrol_demo_mode', 'true')
    localStorage.setItem('sales-demo-mode', JSON.stringify({ state: { enabled: true }, version: 0 }))
    for (const spy of Object.values(spies)) spy.mockRejectedValue(httpError(500))
    renderDashboard()
    const c = await card()
    await waitFor(() => expect(c.getByText('Account-level findings: Unavailable')).toBeInTheDocument())
    await waitFor(() => expect(subOf(c, 'Custom frameworks')).toBe('Unavailable'))
    expect(subOf(c, 'Resource compliance')).toBe('Unavailable')
    expect(subOf(c, 'SOC 2 readiness')).toBe('Unavailable')
    expect(facts()).not.toMatch(/1 critical|CIS AWS · PCI-DSS · NIST 800-53 · Security Hub-backed/)
    expect(screen.queryByTestId('demo-tag')).toBeNull()
    for (const spy of Object.values(spies)) expect(spy).toHaveBeenCalled()
  })
})
