/**
 * Founder ruling (Dec 1, confirmed Dec 3) on today's Anomalies page (LegacyAnomaliesPage), Custom Detection Rules:
 * "Coming soon" with rule creation disabled on EVERY plan: no New Rule, no Create First Rule, no form that saves.
 * The badge reads "Revenue Protection plan", beside the "Coming soon" chip, so "coming soon" is said once. Rules saved earlier are still listed as before (the
 * database rows are untouched). Through the real page; services mocked; placeholder data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render as rtlRender, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

// The new detection is off (503): today's page, which holds the rules section.
const costList = vi.hoisted(() => vi.fn(async () => {
  throw Object.assign(new Error('not enabled'), { response: { status: 503, data: { success: false, code: 'COST_ANOMALIES_NOT_ENABLED' } } })
}))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-placeholder' } }) }))
vi.mock('@/lib/services/cost-anomalies.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/cost-anomalies.service')>()
  const svc = { ...actual.costAnomaliesService, list: costList }
  return { ...actual, costAnomaliesService: svc, default: svc }
})
const plan = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => plan.value }))
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, status: 'active' }], connection: 'connected' }) },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/services/anomaly.service', () => ({
  anomalyService: {
    getAnomalies: vi.fn(async () => ({ anomalies: [], stats: { active: 0, critical: 0, warning: 0, info: 0 } })),
    getLastScan: vi.fn(async () => null),
    triggerScan: vi.fn(),
  },
}))
const rules = vi.hoisted(() => ({ getRules: vi.fn(), createRule: vi.fn(), toggleRule: vi.fn(), deleteRule: vi.fn() }))
vi.mock('@/lib/services/custom-anomaly-rules.service', () => ({ default: rules }))

import AnomaliesPage from '../page'

const SAVED = [
  { id: 'r1', name: 'Placeholder spend rule', metric: 'cost', condition: 'greater_than', threshold: 500, timeWindow: '1h', severity: 'warning', enabled: true },
  { id: 'r2', name: 'Placeholder error rule', metric: 'error_rate', condition: 'greater_than', threshold: 5, timeWindow: '1h', severity: 'critical', enabled: false },
]
function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return rtlRender(<QueryClientProvider client={client}><AnomaliesPage /></QueryClientProvider>)
}
const section = () => screen.getByRole('heading', { name: 'Custom Detection Rules' }).parentElement!.parentElement!.parentElement as HTMLElement
const known = (tier: 'pro' | 'enterprise') => ({ status: 'known', isKnown: true, isPro: true, isEnterprise: tier === 'enterprise', tier })

beforeEach(() => {
  vi.clearAllMocks()
  rules.getRules.mockResolvedValue([])
})

describe('Custom Detection Rules: coming soon, no rule creation on any plan', () => {
  it.each(['pro', 'enterprise'] as const)('%s: the badge and Coming soon; no New Rule, no Create First Rule, no form', async (tier) => {
    plan.value = known(tier)
    render()
    await screen.findByText('No custom rules yet')
    const s = section()
    expect(within(s).getByTestId('custom-rules-badge').textContent).toBe('Revenue Protection plan')
    expect(within(s).getByText('Coming soon')).toBeInTheDocument()
    // "coming soon" once in the header: the chip, not the badge too.
    const header = screen.getByRole('heading', { name: 'Custom Detection Rules' }).parentElement as HTMLElement
    expect(header.textContent!.match(/coming soon/gi)).toHaveLength(1)
    expect(within(s).queryByRole('button')).toBeNull()
    expect(within(s).queryByRole('textbox')).toBeNull()
    expect(within(s).queryByRole('spinbutton')).toBeNull()
    expect(within(s).queryByRole('combobox')).toBeNull()
    expect(s.textContent).not.toMatch(/New Rule|Create First Rule|Create Detection Rule|Create Rule|Rules you create/)
    expect(s.textContent).toContain("Rules can't be created until they run against your AWS data.")
    expect(rules.createRule).not.toHaveBeenCalled()
  })

  it('enterprise with rules saved earlier: they are still listed, and nothing can add one', async () => {
    plan.value = known('enterprise')
    rules.getRules.mockResolvedValue(SAVED)
    render()
    await screen.findByText('Placeholder spend rule')
    const s = section()
    expect(within(s).getByText('Placeholder error rule')).toBeInTheDocument()
    expect(s.textContent).toContain('2 rules saved · not running yet')
    expect(within(s).getAllByRole('button', { name: /Delete/ })).toHaveLength(2)
    expect(within(s).queryByRole('button', { name: /New Rule|Create/ })).toBeNull()
    expect(rules.createRule).not.toHaveBeenCalled()
  })
})
