/**
 * Active Alerts must not turn an empty or failed alert feed into a health
 * verdict. For real organizations the alert feed is currently always empty
 * (the only alert writer stores no organization), so "no alerts" is shown as
 * exactly that, with the reason, and a failed request as unavailable.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AlertsPage from '../page'
import { LIST_KEY } from '@/app/(app)/anomalies/components/AnomaliesView'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const mockGetAlertStats = vi.fn()
const mockGetAlertHistory = vi.fn()
vi.mock('@/lib/services/alert-history.service', () => ({
  alertHistoryService: {
    getAlertStats: () => mockGetAlertStats(),
    getAlertHistory: () => mockGetAlertHistory(),
    acknowledgeAlert: vi.fn(),
    resolveAlert: vi.fn(),
  },
}))

// The organization's plan (usePlan). Default: a known Starter plan, which does not include anomaly detection.
const mockPlan = vi.hoisted(() => ({ current: { isKnown: true, tier: 'starter' as string } }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => mockPlan.current }))

// GET /api/cost-anomalies (the Anomalies page's list): answers while the detector is on.
const mockAnomalyList = vi.hoisted(() => vi.fn())
vi.mock('@/lib/services/cost-anomalies.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/cost-anomalies.service')>()
  const svc = { ...actual.costAnomaliesService, list: () => mockAnomalyList() }
  return { ...actual, costAnomaliesService: svc, default: svc }
})
// GET /api/aws/accounts (the app's shared ['aws-accounts'] connection query). Default: one connected account.
const mockAccounts = vi.hoisted(() => vi.fn())
vi.mock('@/lib/services/aws-accounts.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/aws-accounts.service')>()
  const svc = { ...actual.default, getAccountsAndConnection: () => mockAccounts() }
  return { ...actual, default: svc }
})
const accounts = (connection: 'connected' | 'not_connected' | 'ambiguous') => ({
  accounts: connection === 'not_connected' ? [] : [{ id: 'acct-a', account_id: '000000000000', nickname: 'Sample', status: 'active' }],
  connection,
})
const ANOMALY_LIST = { ruleVersion: 'v1', period: { days: 90, fromDay: '2026-09-01', throughDay: '2026-11-30' }, days: [], truncated: false, coverage: [] }
const httpError = (status: number, code: string) => Object.assign(new Error(code), { response: { status, data: { success: false, code } } })

const HEALTH_CLAIMS = /healthy|all clear|actively monitoring|clean|real[- ]?time|no critical issues/i

function stats(total: number, active: number, criticalCount: number) {
  return { success: true, data: { total, active, criticalCount, avgResolutionTime: 0 } }
}

let client: QueryClient
function renderPage() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><AlertsPage /></QueryClientProvider>)
}

/** Page text with the explanatory note removed, so "not ... healthy" in it doesn't count as a claim. */
function claimsText(): string {
  return (document.body.textContent ?? '').replaceAll(
    "Alert history isn't available here yet, so an empty list doesn't mean your services are healthy. See Operational Health for your active CloudWatch alarms.",
    ''
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetAlertStats.mockResolvedValue(stats(0, 0, 0))
  mockGetAlertHistory.mockResolvedValue({ success: true, data: [] })
  mockPlan.current = { isKnown: true, tier: 'starter' }
  mockAnomalyList.mockResolvedValue(ANOMALY_LIST)
  mockAccounts.mockResolvedValue(accounts('connected'))
})

describe('Active Alerts -- no alerts', () => {
  it('says no alerts are recorded and why, with no health or monitoring claim', async () => {
    renderPage()

    expect((await screen.findAllByText('No alerts recorded')).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/Alert history isn't available here yet/).length).toBeGreaterThan(0)
    expect((await screen.findAllByText('Not available for this organization')).length).toBe(3)
    expect(screen.queryByText('None recorded')).not.toBeInTheDocument()
    expect(claimsText()).not.toMatch(HEALTH_CLAIMS)
    for (const label of ['Total Alerts', 'Active Now', 'Critical']) {
      const kpi = screen.getByText(label, { selector: 'p' }).parentElement as HTMLElement
      expect(kpi.textContent).toContain('—')
      expect(kpi.textContent).not.toMatch(/\b0\b/)
    }
  })

  it('an organization with recorded alerts but none active shows a real zero', async () => {
    mockGetAlertStats.mockResolvedValue(stats(5, 0, 0))
    renderPage()

    expect(await screen.findByText('None active')).toBeInTheDocument()
    expect(screen.getByText('5 recorded')).toBeInTheDocument()
    expect(claimsText()).not.toMatch(HEALTH_CLAIMS)
  })
})

describe('Active Alerts -- failed requests', () => {
  it('failed stats and history are unavailable, not zero and not healthy', async () => {
    mockGetAlertStats.mockRejectedValue(new Error('500'))
    mockGetAlertHistory.mockRejectedValue(new Error('500'))
    renderPage()

    expect(await screen.findByText('Alert data could not be retrieved.')).toBeInTheDocument()
    expect((await screen.findAllByText('Alerts could not be retrieved')).length).toBeGreaterThan(0)
    expect(screen.getAllByText('Could not be retrieved').length).toBe(3)
    expect(screen.queryByText('Not available for this organization')).not.toBeInTheDocument()
    expect(claimsText()).not.toMatch(HEALTH_CLAIMS)
  })
})

describe('Active Alerts -- real alerts are still shown', () => {
  it('active and critical counts render with their call to action', async () => {
    mockGetAlertStats.mockResolvedValue(stats(4, 3, 1))
    mockGetAlertHistory.mockResolvedValue({
      success: true,
      data: [{ id: 'a1', alertName: 'High CPU', description: 'CPU above threshold', severity: 'critical', status: 'firing', serviceName: 'api', startedAt: '2026-09-27T08:00:00.000Z' }],
    })
    renderPage()

    expect(await screen.findByText('Requires immediate attention')).toBeInTheDocument()
    expect(screen.getByText('Immediate action required')).toBeInTheDocument()
    expect(screen.getAllByText('High CPU').length).toBeGreaterThan(0)
    expect(screen.getByText(/1 critical and 2 warning alerts active/)).toBeInTheDocument()
  })
})

describe('Active Alerts -- Summary banner', () => {
  it('is labelled "Summary", with no "AI Insight" label and no Sparkles icon', async () => {
    renderPage()

    const label = await screen.findByText('Summary')
    const banner = label.parentElement!.parentElement as HTMLElement
    expect(banner.textContent).toContain('No active alerts recorded.')
    expect(banner.querySelector('svg')).toBeNull()
    expect(screen.queryByText(/AI Insight/i)).not.toBeInTheDocument()
    expect(document.querySelector('.lucide-sparkles')).toBeNull()
  })
})

/** No section, no substitute: none of the old rows or the section heading under either name. */
async function expectNoSafeguards() {
  await screen.findAllByText('No alerts recorded')
  await waitFor(() => expect(mockGetAlertHistory).toHaveBeenCalled())
  expect(screen.queryByTestId('safeguards-in-place')).not.toBeInTheDocument()
  expect(screen.queryByText(/safeguards/i)).not.toBeInTheDocument()
  expect(screen.queryByText(/Anomaly detection/i)).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: /View anomalies/ })).not.toBeInTheDocument()
}

function expectNoRemovedRows() {
  expect(screen.queryByText('Apply all')).not.toBeInTheDocument()
  expect(screen.queryByText(/cost spike/i)).not.toBeInTheDocument()
  expect(screen.queryByText(/Slack escalation/i)).not.toBeInTheDocument()
  expect(screen.queryByText(/Enable anomaly detection/i)).not.toBeInTheDocument()
}

describe('Active Alerts -- Safeguards in place', () => {
  it('a Pro organization with the detector on (no alerts) sees the anomaly status row linking to /anomalies', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    renderPage()

    const section = await screen.findByTestId('safeguards-in-place')
    expect(within(section).getByText('Safeguards in place')).toBeInTheDocument()
    expect(within(section).getByText('Anomaly detection is on')).toBeInTheDocument()
    expect(within(section).getByText('Unusual daily AWS spend by service')).toBeInTheDocument()
    const link = within(section).getByRole('link', { name: 'View anomalies →' })
    expect(link).toHaveAttribute('href', '/anomalies')
    expect(within(section).queryAllByRole('button')).toHaveLength(0)
    expect(within(section).queryAllByRole('link')).toHaveLength(1)
    expectNoRemovedRows()
    // The Anomalies page's own query and cache entry: no new endpoint, no second request.
    expect(mockAnomalyList).toHaveBeenCalledTimes(1)
    expect(client.getQueryCache().find({ queryKey: LIST_KEY, exact: true })?.state.status).toBe('success')
  })

  it('an Enterprise organization with the detector on sees it too', async () => {
    mockPlan.current = { isKnown: true, tier: 'enterprise' }
    renderPage()

    expect(await screen.findByText('Anomaly detection is on')).toBeInTheDocument()
  })

  it.each(['free', 'starter'])('a %s organization: no section, and no anomaly request', async (tier) => {
    mockPlan.current = { isKnown: true, tier }
    renderPage()

    await expectNoSafeguards()
    expectNoRemovedRows()
    expect(mockAnomalyList).not.toHaveBeenCalled()
  })

  it('a plan that is not known yet (stored tier pro): no section, and no anomaly request', async () => {
    mockPlan.current = { isKnown: false, tier: 'pro' }
    renderPage()

    await expectNoSafeguards()
    expect(mockAnomalyList).not.toHaveBeenCalled()
  })

  it('Pro with the detector off (503 COST_ANOMALIES_NOT_ENABLED): no section', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    mockAnomalyList.mockRejectedValue(httpError(503, 'COST_ANOMALIES_NOT_ENABLED'))
    renderPage()

    await waitFor(() => expect(mockAnomalyList).toHaveBeenCalled())
    await expectNoSafeguards()
    expectNoRemovedRows()
  })

  it('Pro refused by the server (402 TIER_REQUIRED, e.g. a billing hold): no section', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    mockAnomalyList.mockRejectedValue(httpError(402, 'TIER_REQUIRED'))
    renderPage()

    await waitFor(() => expect(mockAnomalyList).toHaveBeenCalled())
    await expectNoSafeguards()
  })

  it('Pro with a failed anomaly request: no section', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    mockAnomalyList.mockRejectedValue(new Error('Network Error'))
    renderPage()

    await waitFor(() => expect(mockAnomalyList).toHaveBeenCalled())
    await expectNoSafeguards()
  })

  it('Pro with the detector on but alerts recorded: no section (it is for the no-alerts view only)', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    mockGetAlertStats.mockResolvedValue(stats(1, 1, 0))
    mockGetAlertHistory.mockResolvedValue({
      success: true,
      data: [{ id: 'a1', alertName: 'High CPU', description: 'CPU above threshold', severity: 'warning', status: 'firing', serviceName: 'api', startedAt: '2026-09-27T08:00:00.000Z' }],
    })
    renderPage()

    expect((await screen.findAllByText('High CPU')).length).toBeGreaterThan(0)
    await waitFor(() => expect(mockAnomalyList).toHaveBeenCalled())
    expect(screen.queryByTestId('safeguards-in-place')).not.toBeInTheDocument()
  })
})

describe('Active Alerts -- Safeguards in place needs a connected AWS account', () => {
  it('Pro + connected account + detector on: the row shows a check icon, no arrow bullet, and one link', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    renderPage()

    const section = await screen.findByTestId('safeguards-in-place')
    const row = within(section).getByText('Anomaly detection is on').closest('div.flex.items-center') as HTMLElement
    const icon = within(row).getByTestId('safeguard-status-icon')
    expect(icon.tagName.toLowerCase()).toBe('svg')
    expect(icon).toHaveClass('lucide-circle-check')
    expect(icon).toHaveAttribute('aria-hidden', 'true')
    expect(icon.getAttribute('class')).not.toMatch(/violet/)
    // The only arrow left is the link's own text; no "→" bullet.
    expect(row.textContent!.match(/→/g)).toHaveLength(1)
    expect(within(row).getByRole('link', { name: 'View anomalies →' })).toHaveAttribute('href', '/anomalies')
    expect(within(section).queryAllByRole('link')).toHaveLength(1)
    // The app's shared connection query and cache entry; one request each.
    expect(mockAccounts).toHaveBeenCalledTimes(1)
    expect(client.getQueryCache().find({ queryKey: ['aws-accounts'], exact: true })?.state.status).toBe('success')
    expect(mockAnomalyList).toHaveBeenCalledTimes(1)
  })

  describe('the latest check was refused for its currency (FD-7)', () => {
    const MESSAGE = "Cost Explorer returned a currency that DevControl can't show here."
    const listWith = (awsAccountId: string, errorCode: string) => ({ ...ANOMALY_LIST, coverage: [{ awsAccountId, lastDetection: { outcome: 'failed', errorCode }, lastSuccessfulDetection: null }] })

    it('the connected account: the row stays, no tick or success colour, with the approved text', async () => {
      mockPlan.current = { isKnown: true, tier: 'pro' }
      mockAnomalyList.mockResolvedValue(listWith('000000000000', 'currency_not_usd'))
      renderPage()

      const section = await screen.findByTestId('safeguards-in-place')
      expect(within(section).getByText('Anomaly detection is on')).toBeInTheDocument()
      expect(within(section).getByText(MESSAGE)).toBeInTheDocument()
      expect(within(section).queryByTestId('safeguard-status-icon')).toBeNull()
      expect(section.querySelector('svg')).toBeNull()
      expect(section.innerHTML).not.toMatch(/green|emerald/)
      expect(within(section).getByRole('link', { name: 'View anomalies →' })).toHaveAttribute('href', '/anomalies')
    })

    it.each([['a former account', '111122223333', 'currency_not_usd'], ['another failure', '000000000000', 'ce_throttled']])('%s: the row as before', async (_name, accountId, code) => {
      mockPlan.current = { isKnown: true, tier: 'pro' }
      mockAnomalyList.mockResolvedValue(listWith(accountId, code))
      renderPage()

      const section = await screen.findByTestId('safeguards-in-place')
      expect(within(section).getByTestId('safeguard-status-icon')).toHaveClass('text-green-600')
      expect(section).not.toHaveTextContent(MESSAGE)
    })
  })

  it('Pro + no connected account: no section, and no anomaly request', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    mockAccounts.mockResolvedValue(accounts('not_connected'))
    renderPage()

    await waitFor(() => expect(mockAccounts).toHaveBeenCalled())
    await waitFor(() => expect(client.getQueryCache().find({ queryKey: ['aws-accounts'], exact: true })?.state.status).toBe('success'))
    await expectNoSafeguards()
    expect(mockAnomalyList).not.toHaveBeenCalled()
  })

  it('Pro + account state still loading: no section, and no anomaly request', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    mockAccounts.mockReturnValue(new Promise(() => {}))
    renderPage()

    await waitFor(() => expect(mockAccounts).toHaveBeenCalled())
    await expectNoSafeguards()
    expect(client.getQueryCache().find({ queryKey: ['aws-accounts'], exact: true })?.state.status).toBe('pending')
    expect(mockAnomalyList).not.toHaveBeenCalled()
  })

  it('Pro + account check failed: no section, and no anomaly request', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    mockAccounts.mockRejectedValue(new Error('Network Error'))
    renderPage()

    await waitFor(() => expect(client.getQueryCache().find({ queryKey: ['aws-accounts'], exact: true })?.state.status).toBe('error'))
    await expectNoSafeguards()
    expect(mockAnomalyList).not.toHaveBeenCalled()
  })

  it('Pro + account state unknown (ambiguous): no section, and no anomaly request', async () => {
    mockPlan.current = { isKnown: true, tier: 'pro' }
    mockAccounts.mockResolvedValue(accounts('ambiguous'))
    renderPage()

    await waitFor(() => expect(client.getQueryCache().find({ queryKey: ['aws-accounts'], exact: true })?.state.status).toBe('success'))
    await expectNoSafeguards()
    expect(mockAnomalyList).not.toHaveBeenCalled()
  })

  it.each(['free', 'starter'])('a %s organization: no account check either', async (tier) => {
    mockPlan.current = { isKnown: true, tier }
    renderPage()

    await expectNoSafeguards()
    expect(mockAccounts).not.toHaveBeenCalled()
    expect(mockAnomalyList).not.toHaveBeenCalled()
  })
})

describe('Active Alerts -- notifications panel', () => {
  it.each(['starter', 'pro'])('%s: three "Coming soon" tiles, no buttons and no /settings links', async (tier) => {
    mockPlan.current = { isKnown: true, tier }
    renderPage()

    const heading = await screen.findByText('Get notified where your team works')
    const panel = heading.parentElement as HTMLElement
    for (const name of ['Slack', 'Email', 'Webhooks']) {
      const tile = within(panel).getByText(name).parentElement as HTMLElement
      expect(tile.textContent).toContain('Coming soon')
    }
    expect(within(panel).getAllByText('Coming soon')).toHaveLength(3)
    expect(within(panel).queryAllByRole('button')).toHaveLength(0)
    expect(within(panel).queryAllByRole('link')).toHaveLength(0)
    for (const text of ['Connect Slack', 'Set up email', 'Add webhook', 'Not connected', 'Configure in settings', 'Not configured']) {
      expect(within(panel).queryByText(text)).not.toBeInTheDocument()
    }
    expect(document.querySelector('a[href*="/settings"]')).toBeNull()
  })
})
