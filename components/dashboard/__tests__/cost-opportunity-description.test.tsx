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
  title: 'Optimize S3 storage', figure: { kind: 'ceiling', cents: 0.01, text: 'Up to $0.01/mo' }, ...extra,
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

  it('fix round items 3-4: the figure "Up to $X/mo" (22 px, 700; "/mo" 13 px, 500, slate-500), "Upper bound" its own purple tag, Low priority the grey pill', () => {
    render(<CostOpportunitySection view={{ state: 'card', card: card() }} notes={[]} />)
    const figure = screen.getByTestId('cost-opportunity-figure')
    expect(figure.textContent).toBe('Up to $0.01/mo')
    expect(figure.className.split(/\s+/)).toEqual(expect.arrayContaining(['text-[22px]', 'font-bold']))
    expect(screen.getByTestId('cost-opportunity-per-month').className.split(/\s+/)).toEqual(expect.arrayContaining(['text-[13px]', 'font-medium', 'text-slate-500']))
    const tag = screen.getByTestId('cost-opportunity-upper-bound')
    expect(tag.textContent).toBe('Upper bound')
    expect(tag.className.split(/\s+/)).toEqual(expect.arrayContaining(['bg-[var(--bg-accent)]', 'text-ink-accent']))
    expect(screen.getByTestId('cost-opportunity-priority').className.split(/\s+/)).toEqual(expect.arrayContaining(['bg-slate-100', 'text-ink-muted']))
  })

  it('a firm figure has no "Upper bound" tag', () => {
    render(<CostOpportunitySection view={{ state: 'card', card: card({ figure: { kind: 'firm', cents: 5.17, text: '$5.17/mo' } }) }} notes={[]} />)
    expect(screen.queryByTestId('cost-opportunity-upper-bound')).toBeNull()
  })

  it.each([
    ['firm', { kind: 'firm', cents: 5.17, text: '$5.17/mo' }],
    ['upper bound', { kind: 'ceiling', cents: 0.01, text: 'Up to $0.01/mo' }],
  ] as const)('final round item 1: the %s figure is the mock\'s near-black (text-ink, #0F172A), with no inline tone; "/mo" stays slate-500', (_name, figure) => {
    render(<CostOpportunitySection view={{ state: 'card', card: card({ figure }) }} notes={[]} />)
    const el = screen.getByTestId('cost-opportunity-figure')
    expect(el.className.split(/\s+/)).toContain('text-ink')
    expect(el.getAttribute('style')).toBeNull()
    expect(screen.getByTestId('cost-opportunity-per-month').className.split(/\s+/)).toEqual(expect.arrayContaining(['text-[13px]', 'font-medium', 'text-slate-500']))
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
