/**
 * CAT-3 (CAT-D13, C3-D2): while anomaly detection is inactive the KPI tiles
 * say "Not active" instead of a number, there is no Run Scan, the page and the
 * custom-rules header carry "Coming soon", and the rules count says the rules
 * are saved but not running. Nothing changes about who sees what: the rules
 * section and its Enterprise badge stay for every plan that sees the page
 * today. Founder ruling (Dec 1, confirmed Dec 3): no plan can create a rule
 * (New Rule removed; see anomalies-custom-rules-coming-soon.test.tsx).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render as rtlRender, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

// Anomalies PR-2: /anomalies asks /api/cost-anomalies first. With the backend switch off (503
// COST_ANOMALIES_NOT_ENABLED) it shows today's page unchanged, which is what this file tests.
const costList = vi.hoisted(() => vi.fn(async () => {
  throw Object.assign(new Error('not enabled'), { response: { status: 503, data: { success: false, code: 'COST_ANOMALIES_NOT_ENABLED' } } })
}))
// Copy bundle item 4: the page keys its organization-scoped queries by the organization's id.
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-placeholder' } }) }))
vi.mock('@/lib/services/cost-anomalies.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/cost-anomalies.service')>()
  const svc = { ...actual.costAnomaliesService, list: costList }
  return { ...actual, costAnomaliesService: svc, default: svc }
})

// The page reads the AWS connection state with react-query (PR4c), so it renders inside a client.
function render(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  // The connection check already answered (connected), as the mock below says: today's page from the first render.
  client.setQueryData(['aws-accounts'], { accounts: [{ id: 1, status: 'active' }], connection: 'connected' })
  return rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

const plan = vi.hoisted(() => ({ value: { status: 'known', isKnown: true, isPro: true, isEnterprise: false } as Record<string, unknown> }))
// Connected (GET /api/aws/accounts: one active row, as the service parses it): today's page (PR4c).
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, status: 'active' }], connection: 'connected' }) },
}))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => plan.value }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/services/anomaly.service', () => ({
  anomalyService: {
    getAnomalies: vi.fn(async () => ({ anomalies: [], stats: { active: 0, critical: 0, warning: 0, info: 0 } })),
    getLastScan: vi.fn(async () => new Date('2026-11-10T12:00:00Z')),
    triggerScan: vi.fn(async () => ({ success: true, anomalies: [], count: 0, message: 'x' })),
  },
}))
const RULES = [
  { id: 'r1', name: 'EC2 cost', metric: 'cost', condition: 'greater_than', threshold: 500, timeWindow: '1h', severity: 'warning', enabled: true },
  { id: 'r2', name: 'Lambda errors', metric: 'error_rate', condition: 'greater_than', threshold: 5, timeWindow: '1h', severity: 'critical', enabled: false },
]
vi.mock('@/lib/services/custom-anomaly-rules.service', () => ({
  default: { getRules: vi.fn(async () => RULES) },
}))

import AnomaliesPage from '../page'
import { anomalyService } from '@/lib/services/anomaly.service'

const rulesHeader = () => screen.getByRole('heading', { name: 'Custom Detection Rules' }).parentElement as HTMLElement

beforeEach(() => {
  vi.clearAllMocks()
  plan.value = { status: 'known', isKnown: true, isPro: true, isEnterprise: false }
})

describe('/anomalies while detection is inactive', () => {
  it('the four KPI tiles show "—" and "Not active", never a number', async () => {
    render(<AnomaliesPage />)
    await screen.findByText('No anomalies recorded')

    const tiles = screen.getAllByTestId('anomaly-kpi')
    expect(tiles).toHaveLength(4)
    expect(tiles.map((t) => t.querySelector('p')!.textContent)).toEqual(['Active Issues', 'Critical Issues', 'Systems Impacted', 'Estimated Impact'])
    for (const tile of tiles) {
      expect(within(tile).getByText('—')).toBeInTheDocument()
      expect(within(tile).getByText('Not active')).toBeInTheDocument()
      expect(tile.textContent).not.toMatch(/\d/)
    }
    expect(document.body.textContent).not.toMatch(/Requiring immediate attention|Highest severity · action needed|Active resources affected|Not assessed/)
  })

  it('has no Run Scan button and never starts a scan', async () => {
    render(<AnomaliesPage />)
    await screen.findByText('No anomalies recorded')

    expect(screen.queryByRole('button', { name: /Run Scan|Scanning/ })).toBeNull()
    expect(anomalyService.triggerScan).not.toHaveBeenCalled()
  })

  it('the title carries "Coming soon" and the subtitle says so', async () => {
    render(<AnomaliesPage />)
    await screen.findByText('No anomalies recorded')

    const title = screen.getByRole('heading', { level: 1, name: 'Anomaly Detection' })
    expect(title.parentElement!.textContent).toContain('Coming soon')
    expect(document.body.textContent).toContain('Anomaly detection on measured AWS data is coming soon. Nothing is being monitored here yet.')
  })

  it('Revenue Protection: the rules header says the saved rules are not running', async () => {
    plan.value = { status: 'known', isKnown: true, isPro: true, isEnterprise: true }
    render(<AnomaliesPage />)
    await screen.findByText('EC2 cost')

    expect(rulesHeader().textContent).toContain('2 rules saved · not running yet')
    expect(rulesHeader().textContent).toContain('Coming soon')
    expect(rulesHeader().textContent).toContain('Revenue Protection plan')
    expect(document.body.textContent).not.toMatch(/rules active/)
  })

  it('Optimization Engine: the section, its badge and the count are all still there; no New Rule (founder ruling)', async () => {
    render(<AnomaliesPage />)
    await screen.findByText('No anomalies recorded')

    expect(rulesHeader().textContent).toContain('Revenue Protection plan')
    expect(rulesHeader().textContent).toContain('Coming soon')
    expect(rulesHeader().textContent).toContain('0 rules saved · not running yet')
    expect(within(rulesHeader().parentElement!.parentElement!).queryByRole('button', { name: /New Rule/ })).toBeNull()
  })
})
