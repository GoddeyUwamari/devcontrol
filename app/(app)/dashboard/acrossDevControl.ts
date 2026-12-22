/**
 * "Across DevControl" (PR A, design §7): one compact row per product area,
 * each with its live status only (never a list of pages). Pure text builders
 * for the rows; the card is components/dashboard/across-devcontrol-card.tsx.
 *
 * - Monitoring: the resource checks view (resourceChecksView over GET
 *   /api/cloudwatch/metrics, still fetched lazily). Its line states (Loading…,
 *   Could not be retrieved, Not connected, Couldn't connect to AWS, Couldn't
 *   check, No check results yet) as they are;
 *   never a 0 when there are no results.
 * - DORA metrics: useEngineeringHealth's rows (the former Engineering health card).
 * - Compliance: SOC 2 readiness, resource compliance and custom frameworks, in
 *   their existing states (dashboardCompliance.ts, securityHealthKpi.ts).
 */
import type { ResourceChecksView } from '@/components/dashboard/resource-checks-section'
import { dashboardNeutralParts } from '@/lib/resource-checks'

export const MONITORING_HREF = '/admin/monitoring'
export const DORA_METRICS_HREF = '/app/dora-metrics'
export const COMPLIANCE_HREF = '/compliance/frameworks'

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/**
 * "12 resources monitored · EC2: status checks passing · ALB (2): … · 2 need attention".
 * The per-type part is the view's caption, which it leaves out while the response is
 * paginated. A line state is returned as it is.
 */
export function monitoringRowText(view: ResourceChecksView): string {
  if (view.kind === 'line') return view.line
  const parts = [`${view.reporting} ${plural(view.reporting, 'resource', 'resources')} monitored`]
  if (view.caption) parts.push(view.caption)
  parts.push(view.withIssues > 0 ? `${view.withIssues} need attention` : 'No issues detected')
  if (view.undetermined > 0) parts.push(`${view.undetermined} undetermined`)
  parts.push(...dashboardNeutralParts(view, view.eks))
  return parts.join(' · ')
}

/**
 * The Monitoring row as the mock shows it (match-mock item 6): the same summary
 * without its attention part, and that count as the row's chip ("N need
 * attention", green at 0, the view's own issue tone otherwise). A line state
 * has no chip: there is no count to show.
 */
// EKS (board 0 rows 17, 18, 20): "{n} being created", EKS being deleted / deleted joining "{n} deleted", and
// "{N} EKS clusters in other regions not counted", from healthSummary.eks's round-5 counts (the whole fleet, never
// the page); none of them in "N resources monitored" or the chip. The other-region part shows with a green chip too,
// so the row never reads fully healthy without its scope. Case C is a line state (no chip): resourceChecksView.
export function monitoringRowParts(view: ResourceChecksView): { text: string; chip: { label: string; tone: 'success' | 'warning' | 'danger' } | null } {
  if (view.kind === 'line') return { text: view.line, chip: null }
  const parts = [`${view.reporting} ${plural(view.reporting, 'resource', 'resources')} monitored`]
  if (view.caption) parts.push(view.caption)
  if (view.undetermined > 0) parts.push(`${view.undetermined} undetermined`)
  parts.push(...dashboardNeutralParts(view, view.eks))
  return {
    text: parts.join(' · '),
    chip: { label: `${view.withIssues} need attention`, tone: view.withIssues === 0 ? 'success' : view.issueTone ?? 'warning' },
  }
}

/**
 * The DORA row's figures: "4.2/day deployment frequency · 8.3% change failure rate · Last deploy 2 days ago (Failed)".
 * `statusInPill` (launch fixes item 5 follow-up): the row's pill already says "Last deploy succeeded", so the
 * last deploy's "(Succeeded)" is left out of the text; any other status stays.
 */
export function doraRowText(rows: ReadonlyArray<{ key: string; label: string; value: string; sub: string }>, planRequired: boolean, statusInPill = false): string | null {
  const parts: string[] = []
  for (const row of rows) {
    if (planRequired && row.key !== 'last-deploy') continue
    if (row.value === '—') continue
    if (row.key === 'last-deploy') parts.push(`${row.label} ${row.value}${row.sub && !statusInPill ? ` (${row.sub})` : ''}`)
    else parts.push(`${row.value} ${row.label.toLowerCase()}`)
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

export interface ComplianceFact {
  key: 'soc2' | 'resource-compliance' | 'custom-frameworks'
  label: string
  /** null while its request is in flight (a skeleton). */
  text: string | null
}

export function complianceRowFacts(i: {
  soc2Text: string
  soc2Loading: boolean
  resourceComplianceText: string
  resourceComplianceLoading: boolean
  customFrameworksText: string
  customFrameworksLoading: boolean
}): ComplianceFact[] {
  return [
    { key: 'soc2', label: 'SOC 2 readiness', text: i.soc2Loading ? null : i.soc2Text },
    { key: 'resource-compliance', label: 'Resource compliance', text: i.resourceComplianceLoading ? null : i.resourceComplianceText },
    { key: 'custom-frameworks', label: 'Custom frameworks', text: i.customFrameworksLoading ? null : i.customFrameworksText },
  ]
}

export type RowChip = { label: string; tone: 'success' | 'warning' | 'danger' }

/** The DORA row's pill (launch fix 5): green "Last deploy succeeded" only when the latest deploy succeeded; otherwise none. */
export function doraRowChip(i: { isDemoActive: boolean; loaded: boolean; failed: boolean; lastDeploySucceeded: boolean }): RowChip | null {
  if (i.isDemoActive || !i.loaded || i.failed || !i.lastDeploySucceeded) return null
  return { label: 'Last deploy succeeded', tone: 'success' }
}

/** The Compliance row's pill (launch fix 5): red "N High" from the real resource-compliance High count; none when 0 or unknown. */
export function complianceRowChip(highCount: number | null | undefined): RowChip | null {
  if (typeof highCount !== 'number' || !Number.isFinite(highCount) || highCount <= 0) return null
  return { label: `${highCount} High`, tone: 'danger' }
}
