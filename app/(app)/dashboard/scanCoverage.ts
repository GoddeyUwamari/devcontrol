/**
 * "What this scan covers" (PR A, design §8): one row per area, each from data
 * the page already loads, in its existing wording; a row with no data is left
 * out (Alerts keeps its existing unavailable and not-yet-available states).
 *
 * - Resources: the Services page's organising line, then the partly-checked
 *   sentence (regionPartial.ts).
 * - Security: the security component's own reason, and "Compliance scan
 *   pending" under the shared rule (complianceScanPending).
 * - Costs: the spend tile's face caption (dashboardSpendCard's caption), the same
 *   wording for the same fact (basis, range, updating state).
 * - Alerts: the alert coverage component (describePostureComponent): its score
 *   and reason, "Not yet available" / "Could not be retrieved", or "Unavailable"
 *   when the System Intelligence response is missing.
 */
import type { ServicesCoverage } from '@/lib/services/aws-services.service'
import type { SystemIntelligenceResult } from '@/lib/services/system-intelligence.service'
import { describePostureComponent } from '@/components/dashboard/posture-evidence'
import { complianceScanPending, SECURITY_STATUS_BADGE } from './securityHealthKpi'
import { resourcesCoverageLines } from './regionPartial'

export interface ScanCoverageRow { key: 'resources' | 'security' | 'costs' | 'alerts'; label: string; lines: string[] }

export function scanCoverageRows(i: {
  coverage: ServicesCoverage | undefined
  securityReason: string | null | undefined
  resourceScanCompleted: boolean | undefined
  resourceComplianceError: boolean
  costSource: string | null | undefined
  intelligence: { loading: boolean; components: SystemIntelligenceResult['components'] | undefined }
}): ScanCoverageRow[] {
  const rows: ScanCoverageRow[] = []
  const resources = resourcesCoverageLines(i.coverage)
  if (resources.length > 0) rows.push({ key: 'resources', label: 'Resources', lines: resources })

  const security = [
    ...(i.securityReason ? [i.securityReason] : []),
    ...(complianceScanPending(i.resourceScanCompleted, i.resourceComplianceError) ? ['Compliance scan pending'] : []),
  ]
  if (security.length > 0) rows.push({ key: 'security', label: 'Security', lines: security })

  if (i.costSource) rows.push({ key: 'costs', label: 'Costs', lines: [i.costSource] })

  const alerts = alertLines(i.intelligence)
  if (alerts) rows.push({ key: 'alerts', label: 'Alerts', lines: alerts })
  return rows
}

function alertLines({ loading, components }: { loading: boolean; components: SystemIntelligenceResult['components'] | undefined }): string[] | null {
  if (loading) return null
  if (!components?.observability) return ['Unavailable']
  const d = describePostureComponent('observability', components.observability, SECURITY_STATUS_BADGE)
  const head = d.score !== null ? `${d.label} ${d.scoreText}/100${d.partial ? ' · Partial' : ''}` : `${d.label}: ${d.missingText}`
  return [head, ...(components.observability.reason ? [components.observability.reason] : [])]
}
