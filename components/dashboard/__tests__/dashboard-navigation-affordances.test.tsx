/**
 * Dashboard navigation/interaction consistency: every chevron or arrow that
 * implies navigation belongs to a real link to an existing page, and elements
 * with no truthful destination render no navigation affordance at all.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

// vi.hoisted: vi.mock factories are hoisted above plain top-level consts.
const { push, toastInfo } = vi.hoisted(() => ({ push: vi.fn(), toastInfo: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))
vi.mock('sonner', () => ({ toast: { info: toastInfo } }))

import { SecurityFindingsCard } from '../security-findings-card'
import { ComplianceRow } from '../across-devcontrol-card'
import { DashboardHero } from '../dashboard-hero'
import { CostBreakdownBarList } from '../cost-breakdown-barlist'

const chevronsIn = (el: Element) => el.querySelectorAll('svg.lucide-chevron-right')

describe('Security findings (PR A)', () => {
  it('"View all" goes to the findings section, not the top of /security; finding rows are not links', () => {
    render(<SecurityFindingsCard findings={[{ id: '1', severity: 'high', title: 'Open SSH', is_open: true } as never]} isLoading={false} isError={false} summary="1 high account finding" />)
    expect(screen.getByText('View all →').closest('a')!.getAttribute('href')).toBe('/security#findings')
    expect(screen.getByText('Open SSH').closest('a')).toBeNull()
    expect(chevronsIn(document.body)).toHaveLength(0)
  })
})

describe('the Compliance row (PR A: the former Key Findings compliance rows)', () => {
  it('one "Open →" link to /compliance/frameworks; the facts themselves are not links', () => {
    render(<ul><ComplianceRow soc2Subtext="6 of 6 criteria evaluated" soc2Loading={false} soc2Error={false} resourceComplianceStatus="9 critical" resourceComplianceLoading={false} customFrameworksSubtext="1 framework configured" customFrameworksLoading={false} customFrameworksError={false} demo={false} /></ul>)
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(1)
    expect(links[0]).toHaveAttribute('href', '/compliance/frameworks')
    expect(links[0]).toHaveAccessibleName('Open compliance')
    for (const text of ['SOC 2 readiness:', 'Resource compliance', 'Custom frameworks:']) expect(screen.getByText(text).closest('a')).toBeNull()
  })

  it('match-mock: one summary line, "Resource compliance … · SOC 2 readiness: … · N custom framework(s)", from the same values', () => {
    const props = { soc2Subtext: '6 of 6 criteria evaluated', soc2Loading: false, soc2Error: false, resourceComplianceStatus: '2 High · 2 Medium · 6 Low', resourceComplianceLoading: false, customFrameworksSubtext: '1 framework configured', customFrameworksLoading: false, customFrameworksError: false, demo: false }
    const { unmount } = render(<ul><ComplianceRow {...props} customFrameworksCount={1} /></ul>)
    const status = screen.getByTestId('across-compliance-status')
    expect(status.querySelectorAll('p')).toHaveLength(1)
    expect(status.textContent).toBe('Resource compliance 2 High · 2 Medium · 6 Low · SOC 2 readiness: 6 of 6 criteria evaluated · 1 custom framework')
    unmount()
    // No count (none configured, or a failed request): the existing wording.
    render(<ul><ComplianceRow {...props} customFrameworksSubtext="No custom frameworks yet" customFrameworksCount={0} /></ul>)
    expect(screen.getByTestId('across-compliance-status').textContent).toBe('Resource compliance 2 High · 2 Medium · 6 Low · SOC 2 readiness: 6 of 6 criteria evaluated · Custom frameworks: No custom frameworks yet')
  })
})

describe('AWS connection chip (PR A: replaces the provider pills)', () => {
  it('connected: a status indicator with no chevron and no link', () => {
    render(<DashboardHero awsConnection="connected" orgName="Org" />)
    const pill = screen.getByTestId('connection-chip')
    expect(pill.closest('a')).toBeNull()
    expect(chevronsIn(pill)).toHaveLength(0)
  })
})

describe('Demo cost breakdown', () => {
  it('category rows are plain content: not buttons, no chevron, and clicking them neither navigates nor toasts', () => {
    const { container } = render(
      <CostBreakdownBarList
        data={[
          { name: 'Compute (EC2, Lambda, ECS)', value: 600, change: 5, color: '#7C3AED' },
          { name: 'Storage (S3, EBS)', value: 400, change: -3, color: '#059669' },
        ]}
        totalCost={1000}
      />
    )
    // The name appears in both the bar list and the detailed rows -- check every occurrence.
    const occurrences = screen.getAllByText('Compute (EC2, Lambda, ECS)')
    for (const el of occurrences) {
      expect(el.closest('button')).toBeNull()
      expect(el.closest('a')).toBeNull()
      fireEvent.click(el)
    }
    expect(push).not.toHaveBeenCalled()
    expect(toastInfo).not.toHaveBeenCalled()
    expect(chevronsIn(container)).toHaveLength(0)
    expect(screen.queryByText(/Click any category/)).toBeNull()
  })
})
