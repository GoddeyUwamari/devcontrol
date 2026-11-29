/**
 * Covers the same invariants as before the dashboard redesign, translated to
 * the new component-composition structure:
 *  1. The AWS Cost Trends chart still defaults to 7 Days, not 90 Days.
 *  2. The dateRange/onDateRangeChange pair still flows live from the page,
 *     through CostTrendsCard, into the real CostTrendChart/CostBreakdownBarList.
 *  3. There is exactly ONE "Review savings" CTA on the page (inside
 *     RecommendedActionCard), not a duplicate arrangement, and it's hidden
 *     entirely when there are zero active recommendations rather than
 *     rendering as a dead link.
 *
 * Dashboard is wired to many hooks/services (useAuth, useWebSocket, useRouter,
 * demo mode, activity feed, etc.); rendering it in a unit test would require
 * mocking all of that, disproportionate to what this guards. Following the
 * pre-redesign precedent, this reads page/component source directly rather
 * than mounting the tree.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const pageSource = readFileSync(join(__dirname, '../page.tsx'), 'utf-8')
const costTrendsCardSource = readFileSync(join(__dirname, '../../../../components/dashboard/cost-trends-card.tsx'), 'utf-8')
// PR A: the recommended action banner (one item, ranked in recommendedAction.ts) replaces RecommendedActionCard.
const bannerSource = readFileSync(join(__dirname, '../../../../components/dashboard/recommended-action-banner.tsx'), 'utf-8')

describe('Dashboard: AWS Cost Trends default range', () => {
  it('initializes costDateRange to 7 Days, not 90 Days', () => {
    expect(pageSource).toMatch(/useState<CostRange>\('7d'\)/)
    expect(pageSource).not.toMatch(/useState<CostRange>\('90d'\)/)
  })

  it('page passes the live-controlled dateRange/onDateRangeChange pair to CostTrendsCard', () => {
    expect(pageSource).toMatch(/<CostTrendsCard[^]*?dateRange=\{costDateRange\}/)
    expect(pageSource).toMatch(/<CostTrendsCard[^]*?onDateRangeChange=\{setCostDateRange\}/)
  })

  it('CostTrendsCard forwards the same live pair into the real CostTrendChart and CostBreakdownBarList (no second chart implementation)', () => {
    expect(costTrendsCardSource).toMatch(/<CostTrendChart[^]*?dateRange=\{dateRange\}/)
    expect(costTrendsCardSource).toMatch(/<CostTrendChart[^]*?onDateRangeChange=\{onDateRangeChange\}/)
    expect(costTrendsCardSource).toMatch(/<CostBreakdownBarList[^]*?dateRange=\{dateRange\}/)
    expect(costTrendsCardSource).toMatch(/<CostBreakdownBarList[^]*?onDateRangeChange=\{onDateRangeChange\}/)
  })
})

describe('Dashboard: one recommended action -- single instance, nothing open hidden (PR A banner)', () => {
  it('the page renders the RecommendedActionBanner exactly once (no duplicate CTA arrangement), and no RecommendedActionCard', () => {
    expect(pageSource.match(/<RecommendedActionBanner\b/g) ?? []).toHaveLength(1)
    expect(pageSource).not.toMatch(/<RecommendedActionCard\b/)
  })

  it('the banner renders nothing when there is no action -- no CTA, and no unsupported "no opportunities" claim', () => {
    expect(bannerSource).toMatch(/if \(!action\) return null/)
    expect(bannerSource).not.toMatch(/No active cost-saving opportunities identified/)
  })

  it('the CTA is the item\'s own link ("Review finding →" or "Review recommendation →")', () => {
    expect(bannerSource).toMatch(/href=\{item\.href\}[^]*?\{item\.linkLabel\}/)
  })
})
