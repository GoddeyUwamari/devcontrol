/**
 * Focused coverage for the Cost Intelligence IA cleanup, translated to the
 * post-redesign component structure: the dashboard must never render a
 * second, per-item copy of /cost-optimization's own recommendation feed —
 * only a concise summary + single CTA.
 *
 * Dashboard is wired to many hooks/services -- rendering it in a unit test
 * would require mocking all of that, disproportionate to what this fix
 * needs to prove. Instead this reads page/component source directly, a
 * structural regression guard, not a copy/text-wording check.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const pageSource = readFileSync(join(__dirname, '../page.tsx'), 'utf-8')
const opportunitySource = readFileSync(join(__dirname, '../../../../components/dashboard/cost-opportunity-card.tsx'), 'utf-8')

describe('Dashboard recommendation-list duplication removal', () => {
  it('no longer renders individual topRecs entries as a list', () => {
    expect(pageSource).not.toMatch(/topRecs\.map\(/)
  })

  it('no longer defines the now-dead RiskBadge helper', () => {
    expect(pageSource).not.toMatch(/const RiskBadge = /)
  })

  it('retains one concise recommended action (PR A: the banner)', () => {
    expect(pageSource).toMatch(/<RecommendedActionBanner\b/)
  })

  it('PR A: at most one cost opportunity card, no per-category grid and no separate estimated-savings header', () => {
    expect(pageSource).not.toMatch(/<ExecutiveRoiCard\b|<EstimatedSavingsSummary\b|<SavingsOpportunities\b/)
    expect(pageSource).toMatch(/<CostOpportunitySection view=\{opportunityView\}/)
    expect(pageSource).toMatch(/pickCostOpportunity\(costRecsRaw, costRecStats\)/)
  })

  it('retains CTAs to the canonical /cost-optimization action surface', () => {
    expect(opportunitySource).toMatch(/const REVIEW_HREF = '\/cost-optimization'/)
    expect(readFileSync(join(__dirname, '../recommendedAction.ts'), 'utf-8')).toMatch(/COST_OPTIMIZATION_HREF = '\/cost-optimization'/)
  })
})

describe('Dashboard: any resource type can be the opportunity (PR A)', () => {
  it('the card is picked from every active recommendation, not a fixed EC2/EBS/S3 list', () => {
    expect(pageSource).not.toMatch(/OPPORTUNITY_CATEGORIES/)
    expect(pageSource).not.toMatch(/count:\s*null,\s*savingsLabel:\s*null,\s*badge:\s*undefined/)
  })
})
