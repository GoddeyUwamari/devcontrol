/**
 * Placeholder-costs PR 2 (D5): the command palette shows a resource row's cost exactly as the
 * backend pricing rule words it ("$124.83/mo (us-east-1 list-price estimate)", "No price",
 * "No direct charge. ..."). It never formats a number itself, so an old payload's stored
 * estimated_monthly_cost (a flat placeholder) is never shown as "est. $X/mo".
 */
import { describe, it, expect, vi, beforeAll } from 'vitest'
import { render, screen, act, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/services/services.service', () => ({ servicesService: { getAll: vi.fn().mockResolvedValue([]) } }))
vi.mock('@/lib/services/deployments.service', () => ({ deploymentsService: { getAll: vi.fn().mockResolvedValue([]) } }))
vi.mock('@/lib/services/infrastructure.service', () => ({ infrastructureService: { getAll: vi.fn().mockResolvedValue([]) } }))
const rows = vi.hoisted(() => [
  { id: 'r1', resource_name: 'orders-db', resource_type: 'rds', region: 'us-east-1', status: 'available', cost: '$124.83/mo (us-east-1 list-price estimate)', cost_kind: 'priced' },
  { id: 'r2', resource_name: 'web-vm', resource_type: 'ec2', region: 'us-east-1', status: 'running', cost: 'No price', cost_kind: 'no_price' },
  { id: 'r3', resource_name: 'main-vpc', resource_type: 'vpc', region: 'us-east-1', status: 'not_applicable', cost: 'No direct charge. NAT gateways, endpoints and data transfer are charged separately.', cost_kind: 'no_direct_charge' },
  // An old backend's row: a stored placeholder figure and no rule text. Never shown as a price.
  { id: 'r4', resource_name: 'legacy-eks', resource_type: 'eks', region: 'us-west-2', status: 'active', estimated_monthly_cost: '73.00' },
])
vi.mock('@/lib/services/nl-query.service', () => ({
  nlQueryService: {
    executeQuery: vi.fn().mockResolvedValue({
      intent: { target: 'infrastructure', filters: {}, explanation: 'Resources' },
      data: { type: 'resources', outcome: 'answered', rows, summary: 'Found 4 matching resources.', columns: [], evidence: { state: 'available', source: 'x', provenance: 'actual', period: null, asOf: null, reason: null } },
      executedAt: '2026-11-28T12:00:00Z', rowCount: 4, executionMs: 5,
    }),
  },
}))

import { CommandPalette } from '../command-palette'

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
  }
})

describe('command palette resource rows (PR 2, D5)', () => {
  it('shows the rule\'s cost text as-is and never formats a stored figure', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><CommandPalette /></QueryClientProvider>)
    await act(async () => { fireEvent.keyDown(document, { key: 'k', metaKey: true }) })
    const dialog = await screen.findByRole('dialog')
    const input = dialog.querySelector('input')!
    await act(async () => { fireEvent.change(input, { target: { value: 'show all my resources' } }) })
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }) })
    await screen.findByText('AI Results')

    // Each row's secondary line is "<type> · <cost>".
    expect(screen.getByText('rds · $124.83/mo (us-east-1 list-price estimate)')).toBeInTheDocument()
    expect(screen.getByText('ec2 · No price')).toBeInTheDocument()
    expect(screen.getByText('vpc · No direct charge. NAT gateways, endpoints and data transfer are charged separately.')).toBeInTheDocument()
    // The old row: no rule text, so its region, never its stored figure.
    expect(screen.getByText('eks · us-west-2')).toBeInTheDocument()
    const text = dialog.textContent ?? ''
    expect(text).not.toMatch(/est\. \$/)
    expect(text).not.toMatch(/\$73/)
    expect(text).not.toMatch(/\$0(\.00)?\b/)
  })
})
