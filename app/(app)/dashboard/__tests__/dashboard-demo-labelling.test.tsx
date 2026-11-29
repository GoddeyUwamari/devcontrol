/**
 * PR A: demo mode is labelled, and never mixed with real data. The header
 * carries "Demo data, sample figures"; every card that shows a number carries a
 * "Demo" tag; and no real tenant request runs (the sample figures are the only
 * figures). Demo mode is permanently off in the product (useDemoMode() returns
 * false), so it is switched on here. All figures are the page's own samples.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => true }))
vi.mock('next/navigation', () => {
  const router = { push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} }
  return { useRouter: () => router, usePathname: () => '/dashboard', useSearchParams: () => new URLSearchParams() }
})
vi.mock('@/lib/hooks/useWebSocket', () => ({ useWebSocket: () => ({ socket: null, isConnected: false }) }))
vi.mock('@/lib/contexts/auth-context', () => ({
  useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }),
}))

import DashboardPage from '../page'
import { platformStatsService } from '@/lib/services/platform-stats.service'
import { costRecommendationsService } from '@/lib/services/cost-recommendations.service'
import { accountSecurityFindingsService } from '@/lib/services/account-security-findings.service'
import { awsResourcesService } from '@/lib/services/aws-resources.service'
import { systemIntelligenceService } from '@/lib/services/system-intelligence.service'
import { complianceFrameworksService } from '@/lib/services/compliance-frameworks.service'
import { DEMO_HEADER_LABEL } from '@/components/dashboard/demo-tag'

let client: QueryClient
const spies: ReturnType<typeof vi.fn>[] = []

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  spies.length = 0
  for (const [service, method] of [
    [platformStatsService, 'getDashboardStats'], [platformStatsService, 'getCostSummary'],
    [costRecommendationsService, 'getAll'], [costRecommendationsService, 'getStats'], [costRecommendationsService, 'getAnalysisRuns'], [costRecommendationsService, 'getOptimizationRules'],
    [accountSecurityFindingsService, 'getStats'], [accountSecurityFindingsService, 'getActive'],
    [awsResourcesService, 'getStats'], [systemIntelligenceService, 'getIntelligence'],
  ] as const) {
    const spyOn = vi.spyOn as unknown as (object: object, name: string) => ReturnType<typeof vi.fn>
    spies.push(spyOn(service, method).mockRejectedValue(new Error('a real request in demo mode')))
  }
  vi.spyOn(complianceFrameworksService, 'getFrameworks').mockResolvedValue([] as never)
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })))
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const renderDashboard = () => render(<QueryClientProvider client={client}><DashboardPage /></QueryClientProvider>)

describe('demo mode (PR A)', () => {
  it('the header carries the persistent "Demo data, sample figures" label', async () => {
    renderDashboard()
    expect(await screen.findByTestId('demo-header-label')).toHaveTextContent(DEMO_HEADER_LABEL)
    expect(DEMO_HEADER_LABEL).toBe('Demo data, sample figures')
  })

  it('every card that shows a number carries a "Demo" tag', async () => {
    renderDashboard()
    await waitFor(() => expect(screen.getAllByTestId('kpi-card')).toHaveLength(3))
    const cards: HTMLElement[] = [
      ...screen.getAllByTestId('kpi-card'),
      screen.getByTestId('cost-opportunities'),
      screen.getByText('AWS cost trend').closest('.rounded-2xl') as HTMLElement,
      screen.getByTestId('security-findings'),
      screen.getByTestId('across-dora'),
      screen.getByTestId('across-compliance'),
    ]
    for (const card of cards) {
      expect(card.textContent, card.textContent!.slice(0, 40)).toMatch(/\d/)
      expect(within(card).getByTestId('demo-tag'), card.textContent!.slice(0, 40)).toHaveTextContent('Demo')
    }
    // The sweep: no section shows a figure without a tag inside it.
    for (const section of document.querySelectorAll('section, [data-testid="kpi-card"]')) {
      if (/\$\d|\d%|\d\/day|\d+ \/ 100/.test(section.textContent ?? '')) expect(section.querySelector('[data-testid="demo-tag"]'), section.textContent!.slice(0, 40)).not.toBeNull()
    }
  })

  it('demo figures never mix with real data: no tenant request runs, and no real-only section is shown', async () => {
    renderDashboard()
    await waitFor(() => expect(screen.getAllByTestId('kpi-card')).toHaveLength(3))
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    // (The accounts request still runs: the connection state is not a figure, and it is unchanged by PR A.)
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).filter((u) => /\/api\/(platform|cloudwatch)/.test(u))).toEqual([])
    for (const id of ['recommended-action', 'scan-coverage', 'data-freshness', 'across-monitoring']) expect(screen.queryByTestId(id)).toBeNull()
  })
})
