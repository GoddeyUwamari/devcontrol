/**
 * match-mock: "What this scan covers" rows (scanCoverage.ts) and card
 * (scan-coverage-card.tsx): the mock's order, a chip per row mapped from its
 * existing state, the Resources "See regions" link, the static Not checked
 * row, and bug (b): the Security row always shows.
 */
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { SystemIntelligenceResult } from '@/lib/services/system-intelligence.service'
import type { CostSummary } from '@/lib/types'
import { NOT_CHECKED_LINE, scanCoverageRows, SECURITY_COVERAGE_LINE, type ScanCoverageRow } from '../scanCoverage'
import { noViewSentence } from '../regionPartial'
import { ScanCoverageCard } from '@/components/dashboard/scan-coverage-card'
import { liveMultiRegionCoverage } from './__fixtures__/multi-region-partial'

type Components = SystemIntelligenceResult['components']
const component = (extra: Record<string, unknown> = {}) => ({ score: 90, status: 'Strong', ready: true, state: 'available', reason: null, ...extra })
const components = (security: Record<string, unknown> = {}, observability: Record<string, unknown> = {}): Components => ({
  cost: component(), security: component(security), observability: component({ score: 100, ...observability }),
} as unknown as Components)

const spend = (extra: Partial<CostSummary['spend']> = {}): CostSummary['spend'] => ({
  state: 'available', source: 'aws_cost_explorer', provenance: 'actual', asOf: null, coverage: null, reason: null,
  data: { amount: 17.88, basis: 'billed_month_to_date', lastDayInProgress: true } as never, ...extra,
})

function rows(i: Partial<Parameters<typeof scanCoverageRows>[0]> = {}): ScanCoverageRow[] {
  return scanCoverageRows({
    coverage: liveMultiRegionCoverage(),
    securityReason: null,
    resourceScanCompleted: true,
    resourceComplianceError: false,
    costSource: 'Nov 1–29 (UTC) · AWS Cost Explorer · latest days still updating',
    costSpend: spend(),
    intelligence: { loading: false, components: components() },
    ...i,
  })
}
const row = (rs: ScanCoverageRow[], key: ScanCoverageRow['key']) => rs.find((r) => r.key === key)

describe('order and the static Live health row (launch fix 8: labelled Live health, chip still Not checked)', () => {
  it('Costs, Resources, Security, Alerts, Live health (the mock\'s order)', () => {
    expect(rows().map((r) => r.label)).toEqual(['Costs', 'Resources', 'Security', 'Alerts', 'Live health'])
  })

  it('Live health states what DevControl does not check, with the grey Not checked chip', () => {
    expect(row(rows(), 'not-checked')).toEqual({ key: 'not-checked', label: 'Live health', status: 'not_checked', lines: [NOT_CHECKED_LINE] })
    expect(NOT_CHECKED_LINE).toBe('Latency, error rates, application health, resources not reporting telemetry')
  })
})

describe('bug (b): the Security row always shows', () => {
  it('a security component with no reason and no pending compliance scan (the live account): still a Security row, Checked', () => {
    const security = row(rows(), 'security')!
    expect(security.lines).toEqual([SECURITY_COVERAGE_LINE])
    expect(security.status).toBe('checked')
  })

  it('fix round item 10: "Account and resource checks · <last scan time>" when the scan time is known', () => {
    expect(row(rows({ scanTime: 'today, 1:00 PM' }), 'security')!.lines).toEqual(['Account and resource checks · today, 1:00 PM'])
    expect(row(rows({ scanTime: null }), 'security')!.lines).toEqual([SECURITY_COVERAGE_LINE])
  })

  it('its existing states: the reason, then "Compliance scan pending" (Partly checked)', () => {
    const security = row(rows({ securityReason: 'Account checks only', resourceScanCompleted: false }), 'security')!
    expect(security.lines).toEqual([SECURITY_COVERAGE_LINE, 'Account checks only', 'Compliance scan pending'])
    expect(security.status).toBe('partial')
  })

  it('partial evidence is Partly checked; no ready score is Not checked', () => {
    expect(row(rows({ intelligence: { loading: false, components: components({ state: 'partial' }) } }), 'security')!.status).toBe('partial')
    expect(row(rows({ intelligence: { loading: false, components: components({ ready: false, score: null }) } }), 'security')!.status).toBe('not_checked')
  })

  it('while System Intelligence loads it shows without a chip; a missing response is "Unavailable", no chip', () => {
    const loading = row(rows({ intelligence: { loading: true, components: undefined } }), 'security')!
    expect(loading).toMatchObject({ status: null, lines: [SECURITY_COVERAGE_LINE] })
    const missing = row(rows({ intelligence: { loading: false, components: undefined } }), 'security')!
    expect(missing).toMatchObject({ status: null, lines: [SECURITY_COVERAGE_LINE, 'Unavailable'] })
  })
})

describe('chips per state', () => {
  it('Costs: billed spend Checked, a partial section or an estimate Partly checked, no figure Not checked; no row without a caption', () => {
    expect(row(rows(), 'costs')!.status).toBe('checked')
    expect(row(rows({ costSpend: spend({ state: 'partial' }) }), 'costs')!.status).toBe('partial')
    expect(row(rows({ costSpend: spend({ provenance: 'estimated', data: { amount: 4, basis: 'estimated_monthly_run_rate', lastDayInProgress: false } as never }) }), 'costs')!.status).toBe('partial')
    expect(row(rows({ costSpend: spend({ state: 'error', provenance: null, data: null }) }), 'costs')!.status).toBe('not_checked')
    expect(row(rows({ costSource: null }), 'costs')).toBeUndefined()
  })

  it('Resources: the live shape is Partly checked with the sentence alone (no count line) and the "See regions" link', () => {
    const resources = row(rows(), 'resources')!
    expect(resources.status).toBe('partial')
    expect(resources.lines).toEqual([noViewSentence({ n: 12, m: 17 })])
    expect(resources.lines.join(' ')).not.toMatch(/regions checked|with resources|\d+ partly checked/)
    expect(resources.link).toEqual({ href: '/services#region-coverage', label: 'See regions' })
  })

  it('Resources: incomplete warnings keep the sentence without numbers', () => {
    const resources = row(rows({ coverage: liveMultiRegionCoverage({ warningsComplete: false }) }), 'resources')!
    expect(resources.status).toBe('partial')
    expect(resources.lines).toEqual([noViewSentence(null)])
  })

  it('Resources: every region clean is Checked, with no link; no scan yet is Not checked', () => {
    const clean = liveMultiRegionCoverage()
    const mr = clean.multi_region!
    mr.regions = mr.regions.map((r) => ({ ...r, error_code: null, state: 'checked' as const }))
    mr.regions_checked.by_state = { ...mr.regions_checked.by_state, checked: 17, checked_with_warnings: 0 }
    mr.scan = { ...mr.scan!, regions_empty: 12, regions_zero_with_warnings: 0 }
    mr.region_warnings = []
    const resources = row(rows({ coverage: clean }), 'resources')!
    expect(resources.status).toBe('checked')
    expect(resources.link).toBeUndefined()
    // Nothing partly checked: the Services page's organising line, as before.
    expect(resources.lines).toEqual(['17 of 17 regions checked · 5 with resources · 12 empty'])
    const noScan = liveMultiRegionCoverage()
    noScan.multi_region = { ...noScan.multi_region!, scan: null, coverage_status: 'unavailable', regions_checked: { ...noScan.multi_region!.regions_checked, by_state: { ...noScan.multi_region!.regions_checked.by_state, checked_with_warnings: 0 } } }
    expect(row(rows({ coverage: noScan }), 'resources')!.status).toBe('not_checked')
  })

  it('Alerts: a score Checked, a partial score Partly checked, not yet available Not checked, an error or no response no chip', () => {
    expect(row(rows(), 'alerts')!.status).toBe('checked')
    expect(row(rows({ intelligence: { loading: false, components: components({}, { state: 'partial' }) } }), 'alerts')!.status).toBe('partial')
    expect(row(rows({ intelligence: { loading: false, components: components({}, { ready: false, score: null }) } }), 'alerts')!.status).toBe('not_checked')
    expect(row(rows({ intelligence: { loading: false, components: components({}, { ready: false, score: null, state: 'error' }) } }), 'alerts')!.status).toBeNull()
    expect(row(rows({ intelligence: { loading: false, components: undefined } }), 'alerts')).toMatchObject({ status: null, lines: ['Unavailable'] })
  })
})

describe('the card', () => {
  it('each chip in the mock\'s colours (green / amber / grey), the text alone in <dd>, the partly-checked lead in bold, and "See regions"', () => {
    const rs = rows({ resourceScanCompleted: false })
    render(<ScanCoverageCard rows={rs} />)
    const chip = (key: string) => screen.getByTestId(`scan-coverage-${key}-status`)
    expect(chip('costs')).toHaveTextContent('Checked')
    expect(chip('costs').style.color).toBe('var(--app-color-ink-success-strong)')
    expect(chip('costs').className).toContain('bg-[var(--bg-success)]')
    expect(chip('resources')).toHaveTextContent('Partly checked')
    expect(chip('resources').style.color).toBe('var(--app-color-ink-warning-strong)')
    expect(chip('resources').className).toContain('bg-[var(--bg-warning)]')
    expect(chip('not-checked')).toHaveTextContent('Not checked')
    expect(chip('not-checked').style.color).toBe('var(--text-secondary)')
    expect(chip('not-checked').className).toContain('bg-slate-100')
    const resources = screen.getByTestId('scan-coverage-resources')
    expect(resources.getAttribute('data-status')).toBe('partial')
    expect(within(resources).getByText('Some regions were partly checked.').tagName).toBe('STRONG')
    expect(within(resources).getByRole('link', { name: 'See regions' })).toHaveAttribute('href', '/services#region-coverage')
    // The chip is outside <dd>: the row's text is only its lines (and the link).
    expect(screen.getByTestId('scan-coverage-costs').querySelector('dd')!.textContent).toBe('Nov 1–29 (UTC) · AWS Cost Explorer · latest days still updating')
    expect(screen.queryByText(/All checks/)).toBeNull()
  })

  it('a row with no known state has no chip', () => {
    render(<ScanCoverageCard rows={rows({ intelligence: { loading: true, components: undefined } })} />)
    expect(screen.getByTestId('scan-coverage-security')).toBeInTheDocument()
    expect(screen.queryByTestId('scan-coverage-security-status')).toBeNull()
  })
})
