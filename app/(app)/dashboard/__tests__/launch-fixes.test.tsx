/**
 * Dashboard launch fixes (LOCKED v1 mock, Dec 3), part 1: one focused
 * behaviour test per UI fix. Fix 9 (sparkline) is spend-sparkline.test.ts and
 * dashboard-top-sections.test.tsx; fix 11 (today stub) is
 * components/dashboard/__tests__/cost-trend-chart-today-stub.test.tsx.
 */
import * as fs from 'fs'
import * as path from 'path'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'

// The DORA row's data (fix 5): the shared hook, controlled per test.
const dora = vi.hoisted(() => ({
  value: { planRequired: false, failed: false, loaded: true, noneRecorded: false, withoutResult: 0, realRows: [] as Array<{ key: string; label: string; value: string; sub: string }>, lastDeploySucceeded: false },
}))
vi.mock('@/components/dashboard/engineering-health-card', () => ({
  RECORD_DEPLOYMENT_HREF: '/deployments?record=1',
  useEngineeringHealth: () => dora.value,
}))
vi.mock('@/lib/hooks/useResourceChecks', () => ({
  useInViewOnce: () => [{ current: null }, false],
  useResourceChecks: () => ({ status: 'idle' }),
}))
vi.mock('@/components/dashboard/resource-checks-section', () => ({
  resourceChecksView: () => ({ kind: 'line', line: 'Loading…' }),
}))

import { AcrossDevControlCard, ComplianceRow } from '@/components/dashboard/across-devcontrol-card'
import { DataFreshnessCard } from '@/components/dashboard/data-freshness-card'
import { RecentActivityCard } from '@/components/dashboard/recent-activity-card'
import { ScanCoverageCard } from '@/components/dashboard/scan-coverage-card'
import { complianceRowChip, doraRowChip, doraRowText } from '../acrossDevControl'
import { activityDisplayMessage, costActivityMessage, securityActivityMessage } from '../activityMessage'
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_RIGHTSIZING } from '../../../../backend/src/config/optimization-rules'
import { awsEstimatePhrase } from '../../../../backend/src/services/aws-estimate-figure'
import { LIVE_HEALTH_LABEL, NOT_CHECKED_LINE, scanCoverageRows } from '../scanCoverage'
import { SECURITY_SCORE_BANDS, securityScoreBand } from '../securityHealthKpi'
import type { ActivityEvent } from '@/lib/services/activity-feed.service'

const root = path.resolve(__dirname, '../../../..')
const classes = (el: Element) => el.className.split(/\s+/)

// ── Fix 4 ──
describe('fix 4: Data freshness is its own full-width card, two columns at desktop', () => {
  const segments = [
    { key: 'costs' as const, label: 'Costs', text: 'AWS Cost Explorer, billed through Dec 2 · refreshed today, 4:12 AM' },
    { key: 'resources' as const, label: 'Resources and security', text: 'last scan finished today, 1:00 AM · every 6 hours' },
    { key: 'alerts' as const, label: 'Alerts', text: 'CloudWatch · checked today, 4:12 AM' },
    { key: 'service' as const, label: 'DevControl service', text: 'Operational · Checked today, 4:42 AM' },
  ]

  it('one column on a phone, two at lg: Costs, Resources and security and the service on the left, Alerts on the right beside Costs', () => {
    render(<DataFreshnessCard segments={segments} serviceStatus={{ state: 'operational', color: 'var(--text-success)' }} />)
    const card = screen.getByTestId('data-freshness')
    expect(card.tagName).toBe('SECTION')
    const list = screen.getByTestId('data-freshness-list')
    expect(classes(list)).toEqual(expect.arrayContaining(['grid', 'grid-cols-1', 'lg:grid-cols-2', 'lg:grid-flow-row-dense']))
    const column = (key: string) => classes(screen.getByTestId(`freshness-${key}`)).find((c) => c.startsWith('lg:col-start-'))
    expect(['costs', 'resources', 'alerts', 'service'].map(column)).toEqual(['lg:col-start-1', 'lg:col-start-1', 'lg:col-start-2', 'lg:col-start-1'])
    // DOM order (the phone's order) is unchanged.
    expect(within(list).getAllByRole('listitem').map((li) => li.getAttribute('data-testid'))).toEqual(['freshness-costs', 'freshness-resources', 'freshness-alerts', 'freshness-service'])
  })

  it('the page renders it after the coverage + activity row, outside it (the last card before the footer)', () => {
    const page = fs.readFileSync(path.join(root, 'app/(app)/dashboard/page.tsx'), 'utf8')
    const rowEnd = page.indexOf('data-testid="activity-column"')
    const card = page.indexOf('<DataFreshnessCard')
    expect(rowEnd).toBeGreaterThan(0)
    expect(card).toBeGreaterThan(rowEnd)
    expect(page.slice(card, page.indexOf('/>', card))).not.toMatch(/lg:col-start|lg:row-start/)
  })
})

// ── Fix 5 ──
describe('fix 5: every Across DevControl row has a status pill when its data says so', () => {
  const compliance = {
    soc2Subtext: '6 of 6 criteria evaluated', soc2Loading: false, soc2Error: false,
    resourceComplianceStatus: '2 High · 2 Medium · 6 Low', resourceComplianceLoading: false,
    customFrameworksSubtext: '1 framework configured', customFrameworksLoading: false, customFrameworksError: false,
    customFrameworksCount: 1, demo: false,
  }

  it('Compliance: red "N High" from the real High count; none at 0, unknown, or in demo mode', () => {
    const { unmount } = render(<ul><ComplianceRow {...compliance} highCount={2} /></ul>)
    const chip = screen.getByTestId('across-compliance-chip')
    expect(chip).toHaveTextContent(/^2 High$/)
    expect(classes(chip)).toContain('bg-[var(--bg-danger)]')
    unmount()
    for (const highCount of [0, null, undefined]) {
      const view = render(<ul><ComplianceRow {...compliance} highCount={highCount} /></ul>)
      expect(screen.queryByTestId('across-compliance-chip')).toBeNull()
      view.unmount()
    }
    render(<ul><ComplianceRow {...compliance} demo highCount={3} /></ul>)
    expect(screen.queryByTestId('across-compliance-chip')).toBeNull()
    expect(complianceRowChip(5)).toEqual({ label: '5 High', tone: 'danger' })
  })

  describe('DORA: green "Last deploy succeeded" only when the latest deploy succeeded', () => {
    const card = (isDemoActive = false) => render(
      <AcrossDevControlCard isDemoActive={isDemoActive} organizationId="org-test" aboveLoaded={false} {...compliance} demoDoraText="demo" />,
    )
    beforeEach(() => {
      dora.value = { ...dora.value, loaded: true, failed: false, realRows: [{ key: 'last-deploy', label: 'Last deploy', value: '7 hours ago', sub: 'Succeeded' }], lastDeploySucceeded: true }
    })

    it('succeeded: the green pill', () => {
      card()
      const chip = screen.getByTestId('across-dora-chip')
      expect(chip).toHaveTextContent(/^Last deploy succeeded$/)
      expect(classes(chip)).toContain('bg-[var(--bg-success)]')
    })

    it('failed, not loaded, failed to load, or demo mode: no pill', () => {
      for (const v of [{ lastDeploySucceeded: false }, { loaded: false }, { failed: true }]) {
        dora.value = { ...dora.value, lastDeploySucceeded: true, loaded: true, failed: false, ...v }
        const view = card()
        expect(screen.queryByTestId('across-dora-chip')).toBeNull()
        view.unmount()
      }
      dora.value = { ...dora.value, lastDeploySucceeded: true, loaded: true, failed: false }
      card(true)
      expect(screen.queryByTestId('across-dora-chip')).toBeNull()
      expect(doraRowChip({ isDemoActive: false, loaded: true, failed: false, lastDeploySucceeded: true })).toEqual({ label: 'Last deploy succeeded', tone: 'success' })
    })

    it('follow-up: the text drops "(Succeeded)" once the pill says it; any other status stays in the text', () => {
      const view = card()
      const row = screen.getByTestId('across-dora')
      expect(row).toHaveTextContent('Last deploy 7 hours ago')
      expect(row).not.toHaveTextContent('(Succeeded)')
      view.unmount()
      dora.value = { ...dora.value, realRows: [{ key: 'last-deploy', label: 'Last deploy', value: '7 hours ago', sub: 'Failed' }], lastDeploySucceeded: false }
      card()
      expect(screen.getByTestId('across-dora')).toHaveTextContent('Last deploy 7 hours ago (Failed)')
      expect(screen.queryByTestId('across-dora-chip')).toBeNull()
      expect(doraRowText([{ key: 'last-deploy', label: 'Last deploy', value: '2 days ago', sub: 'Succeeded' }], false)).toBe('Last deploy 2 days ago (Succeeded)')
      expect(doraRowText([{ key: 'last-deploy', label: 'Last deploy', value: '2 days ago', sub: 'Succeeded' }], false, true)).toBe('Last deploy 2 days ago')
    })
  })
})

// ── Fixes 6 and 7 ──
describe('fixes 6 and 7: Recent activity display wording (formatter only)', () => {
  const at = (type: ActivityEvent['type'], message: string, severity?: string): ActivityEvent =>
    ({ type, message, timestamp: new Date().toISOString(), ...(severity ? { severity } : {}) } as ActivityEvent)

  it('fix 6: severity and "IAM" cased at display time; the stored message is kept as the title', () => {
    expect(securityActivityMessage('Security finding detected · medium iam issue')).toBe('Security finding detected · Medium IAM issue')
    expect(securityActivityMessage('Security finding resolved · high iam issue')).toBe('Security finding resolved · High IAM issue')
    expect(securityActivityMessage('Security finding detected · critical networking issue')).toBe('Security finding detected · Critical networking issue')
    // Not the expected shape (or an unknown severity): unchanged.
    expect(securityActivityMessage('Security finding detected · urgent iam issue')).toBe('Security finding detected · urgent iam issue')
    expect(securityActivityMessage('Something else')).toBe('Something else')
    render(<RecentActivityCard isDemoActive={false} isLoading={false} isError={false} data={[at('security', 'Security finding detected · medium iam issue', 'medium')]} />)
    const title = screen.getByTestId('activity-message')
    expect(title).toHaveTextContent(/^Security finding detected · Medium IAM issue$/)
    expect(title).toHaveAttribute('title', 'Security finding detected · medium iam issue')
    // The subline keeps the feed's severity as it is.
    expect(screen.getByText(/· medium$/)).toBeInTheDocument()
  })

  it('fix 7: the cost entry, shortened from its real values, wraps instead of being cut off', () => {
    const stored = 'Cost optimization found · S3 Lifecycle Optimization — up to $0.01/month opportunity'
    expect(costActivityMessage(stored)).toBe('Cost opportunity found · S3 lifecycle, up to $0.01/mo')
    expect(costActivityMessage('Cost optimization found · Unattached EBS Volume — ~$3.20/month opportunity')).toBe('Cost opportunity found · Unattached EBS volume, ~$3.20/mo')
    expect(costActivityMessage('Cost optimization found · Low-activity instance — up to $8.47/month (default estimate, price unknown)')).toBe('Cost opportunity found · Low-activity instance, up to $8.47/mo (default estimate)')
    expect(costActivityMessage('Cost optimization found · Old EBS Snapshot — less than $0.01/month opportunity (upper bound)')).toBe('Cost opportunity found · Old EBS snapshot, less than $0.01/mo')
    expect(costActivityMessage('Cost optimization found · Idle NAT Gateway — no dollar estimate')).toBe('Cost opportunity found · Idle NAT gateway, no dollar estimate')
    // C3b (S9): the feed's own message for a log group kept forever (no basis: "no dollar estimate").
    expect(costActivityMessage('Cost optimization found · Log Group With No Retention Limit — no dollar estimate')).toBe('Cost opportunity found · Log group with no retention limit, no dollar estimate')
    // An issue not in the list keeps its text; a message of another shape is unchanged.
    expect(costActivityMessage('Cost optimization found · Brand New Check — up to $1.00/month opportunity')).toBe('Cost opportunity found · Brand New Check, up to $1.00/mo')
    expect(costActivityMessage('Cost optimization found · no separator')).toBe('Cost optimization found · no separator')
    // Other types pass through.
    expect(activityDisplayMessage({ type: 'sync', message: 'AWS resources synced · 12 resources updated' })).toBe('AWS resources synced · 12 resources updated')

    render(<RecentActivityCard isDemoActive={false} isLoading={false} isError={false} data={[at('optimization', stored, 'low'), at('sync', 'AWS resources synced · 12 resources updated')]} />)
    const [cost, sync] = screen.getAllByTestId('activity-message')
    expect(cost).toHaveTextContent(/^Cost opportunity found · S3 lifecycle, up to \$0\.01\/mo$/)
    expect(cost).toHaveAttribute('title', stored)
    expect(classes(cost)).not.toContain('line-clamp-1')
    expect(classes(sync)).toContain('line-clamp-1')
  })
})

// ── C4b-on ON-3 ──
describe('C4b-on ON-3: AWS figures in Recent activity (locked mock r8, MK-R)', () => {
  // The feed's stored message, built from the backend's own issue and phrase.
  const stored = (issue: string, phrase: string) => `Cost optimization found · ${issue} — ${phrase}`
  it.each([
    [stored(ISSUE_EC2_RIGHTSIZING, awsEstimatePhrase(58)), 'Cost opportunity found · EC2 rightsizing, AWS estimate $58.00/mo'],
    [stored(ISSUE_EC2_RIGHTSIZING, awsEstimatePhrase(null)), 'Cost opportunity found · EC2 rightsizing, no AWS figure'],
    [stored(ISSUE_EC2_AWS_IDLE, awsEstimatePhrase(34)), 'Cost opportunity found · Idle instance (AWS), AWS estimate $34.00/mo'],
    [stored(ISSUE_EC2_AWS_IDLE, awsEstimatePhrase(null)), 'Cost opportunity found · Idle instance (AWS), no AWS figure'],
    [stored('Low-activity instance', awsEstimatePhrase(61)), 'Cost opportunity found · Low-activity instance, AWS estimate $61.00/mo'],
    [stored('Low-activity instance', 'up to $30.00/month'), 'Cost opportunity found · Low-activity instance, up to $30.00/mo'],
  ])('%s', (message, shown) => {
    expect(costActivityMessage(message)).toBe(shown)
  })
})

// ── Fix 8 ──
describe('fix 8: the not-checked row is labelled "Live health"; its chip still says "Not checked"', () => {
  it('label Live health, Not checked chip, same text', () => {
    const rows = scanCoverageRows({
      coverage: undefined, securityReason: null, resourceScanCompleted: true, resourceComplianceError: false, costSource: null,
      intelligence: { loading: true, components: undefined },
    })
    const row = rows.find((r) => r.key === 'not-checked')!
    expect(row.label).toBe(LIVE_HEALTH_LABEL)
    expect(LIVE_HEALTH_LABEL).toBe('Live health')
    render(<ScanCoverageCard rows={rows} />)
    const el = screen.getByTestId('scan-coverage-not-checked')
    expect(el).toHaveTextContent('Live health')
    expect(screen.getByTestId('scan-coverage-not-checked-status')).toHaveTextContent(/^Not checked$/)
    expect(el).toHaveTextContent(NOT_CHECKED_LINE)
  })
})

// ── Fix 10 ──
describe("fix 10: the Security posture bar's colour comes from the Security page's own score bands", () => {
  it('80 and above green, 70-79 amber, below 70 red (the fill tokens)', () => {
    expect([100, 88, 80].map((s) => securityScoreBand(s).fillClassName)).toEqual(Array(3).fill('bg-[var(--fill-success)]'))
    expect([79, 70].map((s) => securityScoreBand(s).fillClassName)).toEqual(Array(2).fill('bg-[var(--fill-warning)]'))
    expect([69, 57, 0].map((s) => securityScoreBand(s).fillClassName)).toEqual(Array(3).fill('bg-[var(--fill-danger)]'))
  })

  it("the thresholds and colours are the Security page's (no new ones): security/page.tsx scoreColor and the --fill-* light values", () => {
    const security = fs.readFileSync(path.join(root, 'app/(app)/security/page.tsx'), 'utf8')
    expect(security).toContain("score >= 80 ? '#059669' : score >= 70 ? '#D97706' : '#DC2626'")
    expect(SECURITY_SCORE_BANDS.map((b) => b.min)).toEqual([80, 70, Number.NEGATIVE_INFINITY])
    const css = fs.readFileSync(path.join(root, 'app/globals.css'), 'utf8')
    const lightRoot = css.slice(0, css.indexOf('--fill-danger') + 40)
    expect(lightRoot).toContain('--fill-success: #059669;')
    expect(lightRoot).toContain('--fill-warning: #D97706;')
    expect(lightRoot).toContain('--fill-danger: #DC2626;')
  })

  it('the page draws the bar from the band, never the former dark slate', () => {
    const page = fs.readFileSync(path.join(root, 'app/(app)/dashboard/page.tsx'), 'utf8')
    expect(page).toContain('fillClassName: securityScoreBand(securityKpi.score).fillClassName')
    expect(page).not.toContain("fillClassName: 'bg-slate-700'")
  })
})
