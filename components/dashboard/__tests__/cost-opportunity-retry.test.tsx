/**
 * PR A review fix (N-5): the cost-opportunity section's Retry is on its error state only
 * ("Could not be retrieved"), and calls the page's refetch. Never on loading, none or a card.
 * Fixture card, not production data.
 */
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { CostOpportunitySection, type CostOpportunityView } from '../cost-opportunity-card'
import { PRIORITY_BADGE } from '@/app/(app)/dashboard/costOpportunity'

const CARD: CostOpportunityView = {
  state: 'card',
  card: {
    resourceType: 'EC2', serviceLine: 'EC2 · 1 finding', count: 1, severity: 'MEDIUM', title: 'Idle Instance',
    priority: PRIORITY_BADGE.MEDIUM,
    figure: { kind: 'firm', cents: 850, text: '$8.50/mo' },
  },
}

describe('cost-opportunity Retry', () => {
  it('error state: "Could not be retrieved" and a Retry that calls onRetry', () => {
    const onRetry = vi.fn()
    render(<CostOpportunitySection view={{ state: 'unavailable' }} notes={[]} onRetry={onRetry} />)
    expect(screen.getByTestId('cost-opportunity-unavailable')).toHaveTextContent('Could not be retrieved')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it.each<[string, CostOpportunityView]>([
    ['loading', { state: 'loading' }],
    ['none with text', { state: 'none', text: 'None found' }],
    ['none without text', { state: 'none', text: null }],
    ['a card', CARD],
  ])('%s: no Retry', (_, view) => {
    render(<CostOpportunitySection view={view} notes={['2 active cost checks across 1 service category']} onRetry={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByTestId('cost-opportunity-retry')).toBeNull()
  })
})
