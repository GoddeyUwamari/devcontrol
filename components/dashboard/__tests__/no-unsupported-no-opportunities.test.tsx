/**
 * A completed cost scan does not yet record whether each check succeeded or
 * had enough data, so an empty recommendation list is not evidence that
 * nothing can be saved. These cards must draw no "no opportunities"
 * conclusion from it -- while real findings stay visible and their savings
 * stay labeled as estimates.
 */
import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { RecommendedActionBanner } from '../recommended-action-banner'
import { CostOpportunitySection } from '../cost-opportunity-card'
import { PRIORITY_BADGE } from '@/app/(app)/dashboard/costOpportunity'
import { NONE_FOUND } from '@/lib/savings-basis'

const NO_OPPORTUNITIES_CLAIM = /no (active )?(cost[- ])?(saving|optimi[sz]ation)s? ?(opportunit|found|detected|identified)|no savings|nothing to optimi|no waste/i

describe('dashboard cards with nothing active draw no "no opportunities" conclusion (PR A)', () => {
  it('the recommended action banner renders nothing at all', () => {
    const { container } = render(<RecommendedActionBanner action={null} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('Cost-saving opportunities with nothing open makes no claim: "None found" only, or nothing', () => {
    for (const text of [NONE_FOUND, null]) {
      const { container, unmount } = render(<CostOpportunitySection view={{ state: 'none', text }} notes={[]} />)
      expect(container.textContent).not.toMatch(NO_OPPORTUNITIES_CLAIM)
      unmount()
    }
  })
})

describe('real findings stay visible, with savings labeled as estimates', () => {
  it('the opportunity card shows the group, its estimate and the CTA, never as confirmed savings', () => {
    const { container } = render(<CostOpportunitySection view={{ state: 'card', card: { resourceType: 'EBS', serviceLine: 'EBS · 3 findings', count: 3, severity: 'HIGH', priority: PRIORITY_BADGE.HIGH, title: 'Optimize EBS volumes', figure: { kind: 'firm', cents: 94.5, text: '$94.50/mo' } } }} notes={[]} />)
    expect(container.textContent).toContain('EBS · 3 findings')
    expect(container.textContent).toContain('$94.50/mo')
    expect(container.textContent).toContain('Review recommendation →')
    expect(container.textContent).not.toMatch(/saved|realized|confirmed/i)
  })
})
