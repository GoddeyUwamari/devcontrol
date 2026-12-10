/**
 * Multi-region default-on PR-1, RC-M1 (founder-approved sweep): the Dashboard's Security findings card lists a
 * finding from an earlier scan of a region not scanned now with the C-5 label (REDESIGN_COPY.fromEarlier), under its
 * category line. Its summary line is the open counts (GET /stats, OD-5), which leave the finding out; the row is
 * labelled, never hidden. An in-scope finding, and every workspace with nothing from an earlier scan, is unchanged.
 */
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { AccountSecurityFinding } from '@/lib/services/account-security-findings.service'
import { SecurityFindingsCard } from '../security-findings-card'

const f = (id: string, o: Partial<AccountSecurityFinding>): AccountSecurityFinding => ({
  id, organization_id: 'org-test', finding_key: id, category: 'networking', severity: 'critical', title: `Finding ${id}`,
  recommendation: 'r', resource_identifier: `sg-${id}`, region: 'us-east-1', status: 'active',
  detected_at: '2026-09-01T08:00:00Z', last_seen_at: '2026-09-01T08:00:00Z', resolved_at: null, disposition: null,
  disposition_actor_id: null, disposition_at: null, disposition_note: null, evidence: null, created_at: '2026-09-01T08:00:00Z',
  updated_at: '2026-09-01T08:00:00Z', derived_status: 'active', framework_mapping: null, is_open: true, ...o,
} as AccountSecurityFinding)
const RDP = f('rdp', { region: 'eu-west-1', title: 'RDP open to the world', from_earlier_scan: true })
const SSH = f('ssh', { title: 'SSH open to the world' })
const rowOf = (title: string) => screen.getAllByTestId('security-finding-row').find((r) => r.textContent?.includes(title))!

describe('RC-M1: Dashboard Security findings card', () => {
  it('OFF state: the eu-west-1 "RDP open to the world" row carries the label; the in-scope row has none; the summary is the counted one', () => {
    render(<SecurityFindingsCard findings={[RDP, SSH]} isLoading={false} isError={false} summary="1 critical account finding" />)
    expect(within(rowOf('RDP open to the world')).getByTestId('from-earlier-scan')).toHaveTextContent(/^from an earlier scan$/)
    expect(within(rowOf('SSH open to the world')).queryByTestId('from-earlier-scan')).toBeNull()
    expect(screen.getAllByTestId('from-earlier-scan')).toHaveLength(1)
    expect(screen.getByTestId('security-findings-summary')).toHaveTextContent('1 critical account finding')
  })

  it('another workspace (nothing from an earlier scan): the same rows, no label', () => {
    const { from_earlier_scan: _, ...plain } = RDP
    const { container } = render(<SecurityFindingsCard findings={[plain as AccountSecurityFinding, SSH]} isLoading={false} isError={false} summary="2 critical account findings" />)
    expect(screen.queryAllByTestId('from-earlier-scan')).toHaveLength(0)
    expect(container.textContent).not.toContain('from an earlier scan')
    expect(screen.getAllByTestId('security-finding-row')).toHaveLength(2)
  })
})
