/**
 * /anomalies/rules (Anomalies PR-2, mock-v3 Rules): custom rules are "Coming
 * soon" on every plan, because nothing evaluates a rule today. No rule can be
 * created or switched on, there is no rule count and no plan lock. These
 * replace the earlier tests that pinned the create form, the counts and the
 * Enterprise lock (plan-states, rules-not-connected, tier-required).
 *
 * Kept (founder item in pr2-build.md): an Enterprise organization that has
 * saved rules sees them as "Saved rules · not run", with Delete only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render as rtlRender, screen, within, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const plan = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => plan.value }))

const svc = vi.hoisted(() => ({ getRules: vi.fn(), deleteRule: vi.fn(), createRule: vi.fn(), toggleRule: vi.fn() }))
vi.mock('@/lib/services/custom-anomaly-rules.service', () => ({ default: svc }))
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))

import AnomalyRulesPage from '../page'

const SAVED = { id: 'r1', name: 'Spend over $500', metric: 'total_cost', condition: 'greater_than', threshold: 500, timeWindow: '24h', severity: 'warning', enabled: true }

function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return rtlRender(<QueryClientProvider client={client}><AnomalyRulesPage /></QueryClientProvider>)
}

const known = (tier: string) => ({ status: 'known', isKnown: true, isPro: tier === 'pro' || tier === 'enterprise', isEnterprise: tier === 'enterprise', tier })

beforeEach(() => {
  vi.clearAllMocks()
  svc.getRules.mockResolvedValue([])
  svc.deleteRule.mockResolvedValue(undefined)
})

describe('/anomalies/rules: Coming soon', () => {
  it.each(['free', 'starter', 'pro', 'enterprise'])('%s: the mock page, nothing to create or switch on, no plan lock', async (tier) => {
    plan.value = known(tier)
    render()
    expect(screen.getByRole('heading', { level: 1, name: 'Custom Anomaly Rules' })).toBeTruthy()
    expect(screen.getByText('Coming soon')).toBeTruthy()
    expect(screen.getByText('Your own spend thresholds, checked against measured AWS data. Not available yet.')).toBeTruthy()
    expect(screen.getByTestId('rules-coming-soon').textContent).toBe(
      "Custom rules aren't available yetRules can't be created until they run against your AWS data. When they do, you'll set your own spend thresholds here.")
    expect(screen.getByRole('link', { name: '← View Anomalies' }).getAttribute('href')).toBe('/anomalies')
    expect(screen.queryByRole('button', { name: /New Rule|Create|Enable|Disable/ })).toBeNull()
    expect(document.body.textContent).not.toMatch(/Active Rules|Total Rules|This feature is on|Revenue Protection feature|See plans/)
    if (tier === 'enterprise') await waitFor(() => expect(svc.getRules).toHaveBeenCalledTimes(1))
    else expect(svc.getRules).not.toHaveBeenCalled()
    expect(screen.queryByTestId('saved-rules')).toBeNull()
  })

  it('plan still loading: the page, and no rules request', () => {
    plan.value = { status: 'loading', isKnown: false, isPro: false, isEnterprise: false, tier: 'free' }
    render()
    expect(screen.getByTestId('rules-coming-soon')).toBeTruthy()
    expect(svc.getRules).not.toHaveBeenCalled()
  })

  it('a failed rules read leaves the mock page as it is', async () => {
    plan.value = known('enterprise')
    svc.getRules.mockRejectedValue(Object.assign(new Error('x'), { response: { status: 500 } }))
    render()
    await waitFor(() => expect(svc.getRules).toHaveBeenCalled())
    expect(screen.queryByTestId('saved-rules')).toBeNull()
    expect(screen.getByTestId('rules-coming-soon')).toBeTruthy()
  })
})

describe('/anomalies/rules: rules saved earlier (Enterprise)', () => {
  beforeEach(() => {
    plan.value = known('enterprise')
  })

  it('are listed as not run, with Delete only', async () => {
    svc.getRules.mockResolvedValue([SAVED])
    render()
    const saved = await screen.findByTestId('saved-rules')
    expect(saved.textContent).toContain('Saved rules · not run')
    expect(saved.textContent).toContain('Spend over $500')
    expect(saved.textContent).toContain('Total AWS Cost greater than 500 over 24h · not run')
    expect(within(saved).getAllByRole('button').map((b) => b.textContent)).toEqual(['Delete'])
  })

  it('Delete removes one and says so; the list is read again', async () => {
    svc.getRules.mockResolvedValueOnce([SAVED]).mockResolvedValue([])
    render()
    fireEvent.click(within(await screen.findByTestId('saved-rules')).getByRole('button', { name: 'Delete' }))
    expect((await screen.findByRole('status')).textContent).toBe('Deleted “Spend over $500”.')
    expect(svc.deleteRule).toHaveBeenCalledWith('r1')
    await waitFor(() => expect(screen.queryByTestId('saved-rules')).toBeNull())
  })

  it('a refused Delete says why and keeps the rule', async () => {
    svc.getRules.mockResolvedValue([SAVED])
    svc.deleteRule.mockRejectedValue(Object.assign(new Error('x'), { response: { status: 403 } }))
    render()
    fireEvent.click(within(await screen.findByTestId('saved-rules')).getByRole('button', { name: 'Delete' }))
    expect((await screen.findByRole('alert')).textContent).toBe("“Spend over $500” wasn't deleted: only admins can delete rules.")
    expect(screen.getByTestId('saved-rules').textContent).toContain('Spend over $500')
  })
})
