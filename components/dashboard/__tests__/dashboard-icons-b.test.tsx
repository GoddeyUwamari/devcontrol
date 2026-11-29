/**
 * PR-ICONS-b (dashboard-step1.md §D, mock §2, §7, §8): the Dashboard's status
 * icons and the heavier outline stroke. Synthetic data only. (PR A removed the
 * Top risk card, the service status card and the savings header, and their
 * tests with them.)
 *
 * - Status tiers on the KPI badges use StatusLabel, never a trend arrow; a real
 *   trend keeps its arrow.
 * - One shared stroke width for the Dashboard's outline category and
 *   navigation icons, and nowhere outside the Dashboard.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { render, screen, within } from '@testing-library/react'
import { DollarSign } from 'lucide-react'
import { EvidenceBadge, toneStatusKind } from '../evidence-badge'
import { CardArrowLink } from '../card-arrow-link'
import { EvidenceInfo } from '../evidence-info'
import { DashboardMetricCard } from '../dashboard-metric-card'
import { DASHBOARD_ICON_STROKE } from '../icon-stroke'

const ROOT = path.resolve(__dirname, '../../..')
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8')

// ── 1c. Evidence badges: status tiers vs real trends ──

describe('EvidenceBadge: a status tier uses StatusLabel, a trend keeps its arrow', () => {
  it('toneStatusKind: the tier colour decides the kind; a neutral colour is not a status', () => {
    expect(toneStatusKind('var(--text-success)')).toBe('success')
    expect(toneStatusKind('var(--text-warning)')).toBe('warning')
    expect(toneStatusKind('var(--text-danger)')).toBe('error')
    expect(toneStatusKind('var(--text-secondary)')).toBeUndefined()
    expect(toneStatusKind('var(--text-accent)')).toBeUndefined()
  })

  it.each([
    ['Strong', 'var(--text-success)', 'success', 'circle-check'],
    ['Needs attention', 'var(--text-warning)', 'warning', 'alert-triangle'],
    ['At risk', 'var(--text-danger)', 'error', 'alert-circle'],
  ] as const)('status "%s" → StatusLabel (%s), no trend arrow, text unchanged', (label, color, kind, glyph) => {
    render(<EvidenceBadge label={label} color={color} status={toneStatusKind(color)} testId="b" />)
    const badge = screen.getByTestId('b')
    expect(badge.textContent).toBe(label)
    const icon = badge.querySelector('svg')!
    expect(icon.getAttribute('data-status-kind')).toBe(kind)
    expect(icon.getAttribute('data-glyph')).toBe(glyph)
    expect(icon.getAttribute('aria-hidden')).toBe('true')
    // The chip is on its status tint: warning takes the -strong ink there (ruling 1).
    expect(icon.getAttribute('data-on-tint')).toBe('true')
    expect(icon.getAttribute('class')!.includes('fill-[var(--app-color-ink-warning-strong)]')).toBe(kind === 'warning')
    expect(badge.querySelector('.lucide-trending-up, .lucide-trending-down, .lucide-minus')).toBeNull()
  })

  it('status undefined (a neutral tier like "Unavailable"): no icon at all, text unchanged', () => {
    render(<EvidenceBadge label="Unavailable" color="var(--text-secondary)" status={toneStatusKind('var(--text-secondary)')} testId="b" />)
    expect(screen.getByTestId('b').textContent).toBe('Unavailable')
    expect(screen.getByTestId('b').querySelector('svg')).toBeNull()
  })

  it.each([
    ['up', 'lucide-trending-up'],
    ['down', 'lucide-trending-down'],
    ['flat', 'lucide-minus'],
  ] as const)('a real trend (%s) keeps its arrow and no status icon', (direction, cls) => {
    render(<EvidenceBadge label="-7% vs same days last month" color="var(--text-success)" direction={direction} testId="b" />)
    const badge = screen.getByTestId('b')
    expect(badge.querySelector(`.${cls}`)).not.toBeNull()
    expect(badge.querySelector('[data-status-kind]')).toBeNull()
    expect(badge.textContent).toBe('-7% vs same days last month')
  })

  it('page.tsx passes status for the Security and Posture tiers, and direction only for the spend trends', () => {
    const page = read('app/(app)/dashboard/page.tsx')
    expect(page).toContain("status: toneStatusKind(securityKpi.badge.color), testId: 'security-status'")
    expect(page).toContain("status: toneStatusKind(infraHealthBadge.color), testId: 'posture-status'")
    expect(page).not.toMatch(/securityKpi\.badge\.direction|infraHealthBadge\.direction/)
    // PR A: no KPI badge carries a direction; the spend comparison is the tile's change line (billed, demo).
    const badgeLines = page.split('\n').filter((l) => /\[\{ label: /.test(l))
    expect(badgeLines.filter((l) => /direction: /.test(l))).toEqual([])
    expect(page).toContain("direction: spendCard.trend.direction, testId: 'spend-change'")
    expect(page).toContain(': DEMO_SPEND_CHANGE_LINE')
  })
})

// ── 2. Shared outline stroke ──

/** Every Dashboard outline category / navigation icon that takes the shared stroke: file → icon tags. */
const STROKE_ICONS: Record<string, string[]> = {
  'components/dashboard/dashboard-metric-card.tsx': ['Icon'],
  'components/dashboard/posture-evidence.tsx': ['Icon'],
  'components/dashboard/engineering-health-card.tsx': ['Code2'],
  // match-mock fix round: Recent activity rows are dots (no icons), and its header icon is gone.
  'components/dashboard/resource-checks-section.tsx': ['Server', 'ExternalLink', 'ListChecks'],
  'components/dashboard/cost-trends-card.tsx': ['MoreHorizontal'],
  'components/dashboard/cost-trend-chart.tsx': ['Download', 'Info'],
  'components/dashboard/evidence-info.tsx': ['X', 'Info'],
  'components/dashboard/card-arrow-link.tsx': ['ArrowRight'],
  'components/dashboard/dashboard-hero.tsx': ['Info'],
  // PR A's cards.
  'components/dashboard/recommended-action-banner.tsx': ['Zap'],
  // match-mock: the mock's trend icon beside the purple eyebrow.
  'components/dashboard/cost-opportunity-card.tsx': ['TrendingUp'],
  'components/dashboard/security-findings-card.tsx': ['ShieldCheck'],
  'components/dashboard/across-devcontrol-card.tsx': ['Icon'],
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const rel = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(rel, out)
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(rel)
  }
  return out
}

describe('one shared stroke width for the Dashboard outline icons', () => {
  it('is 2.25: slightly heavier than lucide\'s default 2', () => {
    expect(DASHBOARD_ICON_STROKE).toBe(2.25)
  })

  it.each(Object.entries(STROKE_ICONS))('%s: each listed icon uses DASHBOARD_ICON_STROKE, and only those', (file, icons) => {
    const src = read(file)
    for (const icon of icons) {
      const tag = icon.replace('.', '\\.')
      expect(src, `${file} <${icon}>`).toMatch(new RegExp(`<${tag}\\b[^>]*strokeWidth=\\{DASHBOARD_ICON_STROKE\\}`))
    }
    expect(src.match(/strokeWidth=\{DASHBOARD_ICON_STROKE\}/g)).toHaveLength(icons.length)
    expect(src).toContain("from './icon-stroke'")
  })

  it('nothing outside the Dashboard imports or applies it, and no file hard-codes 2.25', () => {
    const users = ['app', 'components', 'lib', 'hooks']
      .filter((d) => fs.existsSync(path.join(ROOT, d)))
      .flatMap((d) => walk(d))
      .filter((f) => !f.includes('__tests__'))
      .filter((f) => /icon-stroke|DASHBOARD_ICON_STROKE/.test(read(f)))
      .sort()
    expect(users).toEqual(['components/dashboard/icon-stroke.ts', ...Object.keys(STROKE_ICONS)].sort())
    const hardCoded = ['app', 'components'].flatMap((d) => walk(d)).filter((f) => !f.includes('__tests__') && /strokeWidth=\{2\.25\}/.test(read(f)))
    expect(hardCoded).toEqual([])
  })

  it('renders as stroke-width 2.25 on the header icon, the info button and the arrow link; a trend arrow keeps 2', () => {
    render(
      <>
        <DashboardMetricCard icon={DollarSign} iconColor="var(--text-success)" iconBackground="var(--bg-success)" label="Spend" value="$1" link={{ href: '/costs', label: 'Open costs' }} />
        <EvidenceInfo about="Spend"><p>x</p></EvidenceInfo>
        <CardArrowLink href="/security" label="Open top risk" />
        <EvidenceBadge label="-7%" color="var(--text-success)" direction="down" testId="trend" />
      </>,
    )
    const stroke = (sel: string) => document.querySelector(sel)!.getAttribute('stroke-width')
    expect(stroke('.lucide-dollar-sign')).toBe('2.25')
    expect(stroke('.lucide-info')).toBe('2.25')
    expect(stroke('.lucide-arrow-right')).toBe('2.25')
    expect(within(screen.getByTestId('trend')).getByText('-7%').parentElement!.querySelector('svg')!.getAttribute('stroke-width')).toBe('2')
  })
})
