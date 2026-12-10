/**
 * Multi-region default-on PR-1, RC-M1 (founder-approved sweep): the legacy /services page
 * (NEXT_PUBLIC_SERVICES_V2 off) lists a resource from an earlier scan of a region not scanned now with the C-5
 * label (REDESIGN_COPY.fromEarlier). Each section's size counts the rows it lists (pagination.total), so it names
 * the part from an earlier scan (the FD-1/FD-3 pattern), from the server's counts.from_earlier_scan over the same
 * set. An in-scope row, and every workspace with nothing from an earlier scan, is unchanged. Synthetic data only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ServicesPage from '../page'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/services',
}))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ tier: 'pro', isPro: true }) }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' } }) }))
vi.mock('../RegisteredServices', () => ({ RegisteredServices: () => <p>OLD REGISTERED SERVICES</p> }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => 'owner' }))

const mockGetServices = vi.fn()
const mockGetStats = vi.fn()
vi.mock('@/lib/services/aws-services.service', () => ({
  default: {
    getServices: (...args: unknown[]) => mockGetServices(...args),
    getStats: () => mockGetStats(),
    getCoverage: vi.fn(),
    discoverServices: vi.fn(),
  },
}))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'acct-1' }], connection: 'connected' }) } }))
vi.mock('@/lib/services/platform-stats.service', () => ({ platformStatsService: { getCostSummary: vi.fn() } }))

const row = (o: Record<string, unknown>) => ({
  type: 'ec2', status: 'healthy', aws_region: 'us-east-1', environment: null, owner: 'owner-a@example.com', team: null, ownership: 'owned',
  needs_attention: false, priority_severity: null, reason: null, last_seen_at: null, attention_cause: null, ...o,
})
const ATTENTION = [
  row({ id: 'r-1', name: 'eu-db', type: 'rds', aws_region: 'eu-west-1', needs_attention: true, priority_severity: 'critical', reason: 'RDS instance is publicly accessible', attention_cause: 'finding', from_earlier_scan: true }),
  row({ id: 'r-2', name: 'home-web', needs_attention: true, priority_severity: 'high', reason: 'Placeholder high finding', attention_cause: 'finding' }),
]
const HEALTHY = [
  row({ id: 'r-3', name: 'eu-web', aws_region: 'eu-west-1', from_earlier_scan: true }),
  row({ id: 'r-4', name: 'home-api' }),
]
const strip = (rows: any[]) => rows.map(({ from_earlier_scan: _, ...r }) => r)

/** The API's answer for ?needs_attention (listServices): counted sizes leave the marked rows out; from_earlier_scan counts the listed set. */
function answer(attention: any[], healthy: any[]) {
  const limited = [...attention, ...healthy].some((r) => r.from_earlier_scan)
  mockGetServices.mockImplementation(async (req: { needs_attention?: boolean }) => {
    const rows = req.needs_attention === true ? attention : req.needs_attention === false ? healthy : [...attention, ...healthy]
    const counted = [...attention, ...healthy].filter((r) => !r.from_earlier_scan)
    return {
      services: rows,
      pagination: { page: 1, limit: 50, total: rows.length, total_pages: 1, has_more: false },
      counts: {
        needs_attention: counted.filter((r) => r.needs_attention).length, no_flagged_issues: counted.filter((r) => !r.needs_attention).length,
        ...(limited ? { from_earlier_scan: rows.filter((r) => r.from_earlier_scan).length } : {}),
      },
    }
  })
}

async function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ServicesPage /></QueryClientProvider>)
  await waitFor(() => expect(screen.getByText(/^Needs Attention · /)).toBeInTheDocument())
}
const rowOf = (name: string) => screen.getByText(name, { exact: true }).parentElement as HTMLElement

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'false')
  mockGetStats.mockResolvedValue({ total: 2, healthy: 1, needs_attention: 1, avg_uptime: null, aws_accounts_connected: 1 })
})
afterEach(() => { vi.unstubAllEnvs() })

describe('RC-M1: legacy Services, a resource from an earlier scan', () => {
  it('OFF state: the earlier-scan rows carry the label, the in-scope rows none; each section names its earlier-scan part', async () => {
    answer(ATTENTION, HEALTHY)
    await show()
    expect(screen.getByText('Needs Attention · 2 · 1 from an earlier scan')).toBeInTheDocument()
    expect(screen.getByText('2 resources with no flagged issues · 1 from an earlier scan')).toBeInTheDocument()
    expect(rowOf('eu-db').querySelector('[data-testid="from-earlier-scan"]')).toHaveTextContent(/^from an earlier scan$/)
    expect(rowOf('home-web').querySelector('[data-testid="from-earlier-scan"]')).toBeNull()
    fireEvent.click(screen.getByText('2 resources with no flagged issues · 1 from an earlier scan'))
    expect(rowOf('eu-web').querySelector('[data-testid="from-earlier-scan"]')).toHaveTextContent('from an earlier scan')
    expect(rowOf('home-api').querySelector('[data-testid="from-earlier-scan"]')).toBeNull()
    expect(screen.getAllByTestId('from-earlier-scan')).toHaveLength(2)
  })

  it('another workspace (nothing from an earlier scan): no label, the section sizes exactly as before', async () => {
    answer(strip(ATTENTION), strip(HEALTHY))
    await show()
    expect(screen.getByText('Needs Attention · 2')).toBeInTheDocument()
    fireEvent.click(screen.getByText('2 resources with no flagged issues'))
    expect(screen.queryAllByTestId('from-earlier-scan')).toHaveLength(0)
    expect(document.body.textContent).not.toContain('from an earlier scan')
  })
})
