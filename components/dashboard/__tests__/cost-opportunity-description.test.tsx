/**
 * match-mock item 3: the opportunity card's description line is the
 * recommendation's own description, and no line at all when it is empty;
 * "View all (n) →" carries the existing active recommendation count.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { CostOpportunitySection } from '../cost-opportunity-card'
import { PRIORITY_BADGE, type CostOpportunityCard } from '@/app/(app)/dashboard/costOpportunity'

const card = (extra: Partial<CostOpportunityCard> = {}): CostOpportunityCard => ({
  resourceType: 'S3', serviceLine: 'S3 · 1 finding', count: 1, severity: 'LOW', priority: PRIORITY_BADGE.LOW,
  title: 'Optimize S3 storage', figure: { kind: 'ceiling', cents: 0.01, text: 'Up to $0.01/mo · Upper bound' }, ...extra,
})

describe('the description line', () => {
  it('shows the description field under the title', () => {
    render(<CostOpportunitySection view={{ state: 'card', card: card({ description: 'Moving qualifying data to Standard-IA.' }) }} notes={[]} />)
    expect(screen.getByTestId('cost-opportunity-description')).toHaveTextContent('Moving qualifying data to Standard-IA.')
  })

  it.each([['null', null], ['absent', undefined]] as const)('%s: no description line at all', (_name, description) => {
    render(<CostOpportunitySection view={{ state: 'card', card: card({ description }) }} notes={[]} />)
    expect(screen.queryByTestId('cost-opportunity-description')).toBeNull()
    // The card is title, figure and button: nothing stands in for the missing text.
    expect(screen.getByTestId('cost-opportunity-card').querySelectorAll('p')).toHaveLength(2)
  })

  it('the figure text is exactly as before ("Up to $X/mo · Upper bound"), only sized like the mock', () => {
    render(<CostOpportunitySection view={{ state: 'card', card: card() }} notes={[]} />)
    expect(screen.getByTestId('cost-opportunity-figure').textContent).toBe('Up to $0.01/mo · Upper bound')
  })
})

describe('"View all (n) →"', () => {
  it('the active recommendation count, linking to /cost-optimization', () => {
    render(<CostOpportunitySection view={{ state: 'card', card: card() }} notes={[]} activeCount={3} />)
    const link = screen.getByTestId('cost-opportunity-view-all')
    expect(link).toHaveTextContent('View all (3) →')
    expect(link).toHaveAttribute('href', '/cost-optimization')
  })

  it('no count known, or no card: no link', () => {
    const { unmount } = render(<CostOpportunitySection view={{ state: 'card', card: card() }} notes={[]} />)
    expect(screen.queryByTestId('cost-opportunity-view-all')).toBeNull()
    unmount()
    render(<CostOpportunitySection view={{ state: 'none', text: 'None found' }} notes={[]} activeCount={0} />)
    expect(screen.queryByTestId('cost-opportunity-view-all')).toBeNull()
  })
})
