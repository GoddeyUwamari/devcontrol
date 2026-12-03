/**
 * The Dashboard on the app type scale (typography plan T2c, PR 2; founder decisions D2, D3). Source-level, like
 * the sibling dashboard tests: the cards are wired to many hooks, and typography-strict already bans every raw
 * size, so this only pins which role each heading and figure uses.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = (file: string) => readFileSync(join(process.cwd(), 'components/dashboard', file), 'utf-8')

describe('D2: every panel heading is the section role (18 px); the mock\'s eyebrow labels the label role', () => {
  it.each([
    ['resource-checks-section.tsx', '<h3 className="text-section text-ink m-0">{RESOURCE_CHECKS_TITLE}</h3>'],
    ['engineering-health-card.tsx', '<h3 className="text-section text-ink">Engineering Health</h3>'],

    ['cost-trend-chart.tsx', '<CardTitle className="text-section">{COST_TREND_TITLE}</CardTitle>'],
    ['cost-trends-card.tsx', '<h3 className="text-section text-ink">{COST_TREND_TITLE}</h3>'],
    // PR A's sections.
    // match-mock: these two are the mock's small eyebrow labels (the label role), not panel headings.
    ['cost-opportunity-card.tsx', '<h2 id="cost-opportunities-title" className="text-label uppercase tracking-[0.06em] text-ink-accent m-0">{COST_OPPORTUNITIES_TITLE}</h2>'],
    ['security-findings-card.tsx', '<h2 id="security-findings-title" className="text-section text-ink m-0">{SECURITY_FINDINGS_TITLE}</h2>'],
    ['across-devcontrol-card.tsx', '<h2 id="across-devcontrol-title" className="text-label uppercase tracking-[0.08em] text-ink-muted m-0">{ACROSS_DEVCONTROL_TITLE}</h2>'],
    ['scan-coverage-card.tsx', '<h2 id="scan-coverage-title" className="text-section text-ink m-0 mb-2">{SCAN_COVERAGE_TITLE}</h2>'],
  ])('%s', (file, heading) => {
    expect(src(file)).toContain(heading)
  })
})

describe('not-connected preview: the "What DevControl covers" heading is the heading role (20 px, 22 px from lg; mock v3)', () => {
  it('dashboard-unconnected-preview.tsx', () => {
    const preview = src('dashboard-unconnected-preview.tsx')
    expect(preview).toContain('<h2 id="preview-covers-title" className="text-heading text-ink mt-0 mb-1.5">What DevControl covers</h2>')
    // The only use of the role in the file.
    expect(preview.match(/\btext-heading\b/g)).toHaveLength(1)
  })
})

describe('match-mock final round: the Recent activity title is the mock\'s 16 px (a typography-strict exception, approved Nov 29)', () => {
  it('recent-activity-card.tsx', () => {
    expect(src('recent-activity-card.tsx')).toContain('<h3 className="text-[16px] font-semibold text-ink m-0 mb-2" data-testid="recent-activity-title">{RECENT_ACTIVITY_TITLE}</h3>')
  })
})

describe('D3: figures', () => {
  it('the 18-24 px figures are the section role with tabular figures (Num)', () => {
    expect(src('engineering-health-card.tsx').match(/<div className="text-section text-ink leading-none mb-1\.5"><Num>\{value\}<\/Num><\/div>/g)).toHaveLength(2)
    expect(src('resource-checks-section.tsx')).toMatch(/className="text-section [^"]*" data-testid="resource-checks-value">\s*<Num>\{view\.passing\}<\/Num> .*<Num>\{view\.reporting\}<\/Num>/)
  })

  it('the KPI row is the KPI role (30 px) with tabular figures (PR A removed the ROI figure)', () => {
    expect(src('dashboard-metric-card.tsx')).toContain('<div className="text-kpi tabular-nums leading-none text-ink">')
  })

  it("the hero heading is the page-title role, shared with PageHeader; PR A removed the subtitle paragraph", () => {
    const hero = src('dashboard-hero.tsx')
    expect(hero).toContain("<h1 className={cn(PAGE_TITLE_CLASS, 'm-0')}>{DASHBOARD_TITLE}</h1>")
    expect(hero).not.toContain('PAGE_SUBTITLE_CLASS')
    expect(hero).not.toMatch(/leading-relaxed/)
  })
})
