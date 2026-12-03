import type { SystemIntelligenceComponentScore } from '@/lib/services/system-intelligence.service'

export interface SecurityKpiBadge {
  label: string
  direction: 'up' | 'flat' | 'down'
  color: string
}

export interface SecurityKpi {
  /** Large KPI value. Only a number when the canonical component is ready. */
  value: string
  /** The ready component's score, else null (so no "/100" suffix is shown). */
  score: number | null
  badge?: SecurityKpiBadge
}

// Descriptive labels for the security component's own status -- which the
// backend derives at the component's 80/60 thresholds (good/warning/risk).
// Deliberately not benchmark language ("Elite Tier", "Above baseline"): no
// external benchmark exists behind this score.
export const SECURITY_STATUS_BADGE: Record<SystemIntelligenceComponentScore['status'], SecurityKpiBadge> = {
  good: { label: 'Strong', direction: 'up', color: 'var(--text-success)' },
  warning: { label: 'Needs attention', direction: 'flat', color: 'var(--text-warning)' },
  risk: { label: 'At risk', direction: 'down', color: 'var(--text-danger)' },
}

/**
 * The Security posture bar's colour (launch fix 10): the Security page's own score bands
 * (app/(app)/security/page.tsx scoreColor: 80 and above #059669, 70 and above #D97706, below
 * #DC2626), drawn with the fill tokens that carry exactly those colours (--fill-success,
 * --fill-warning, --fill-danger in globals.css, with their dark-mode values). The thresholds are
 * that page's, never new ones: security-bar-band.test.ts holds the two in step.
 */
export const SECURITY_SCORE_BANDS: ReadonlyArray<{ min: number; fillClassName: string; band: 'success' | 'warning' | 'danger' }> = [
  { min: 80, fillClassName: 'bg-[var(--fill-success)]', band: 'success' },
  { min: 70, fillClassName: 'bg-[var(--fill-warning)]', band: 'warning' },
  { min: Number.NEGATIVE_INFINITY, fillClassName: 'bg-[var(--fill-danger)]', band: 'danger' },
]

export function securityScoreBand(score: number): (typeof SECURITY_SCORE_BANDS)[number] {
  return SECURITY_SCORE_BANDS.find((b) => score >= b.min) ?? SECURITY_SCORE_BANDS[SECURITY_SCORE_BANDS.length - 1]
}

type SeverityCounts = { critical: number; high: number; medium: number; low: number }

/**
 * The Security posture tile's "N Critical · N High open" badge (PR A), from the open counts
 * (GET /account-findings/stats, PR B), while any Critical or High finding is open; it takes the
 * place of the tier badge then (SECURITY_STATUS_BADGE is unchanged: other pages use it). A count
 * of open findings shown beside the score, never the score's explanation. null when the counts
 * are missing (loading or failed), when none is Critical or High, or when there is no score.
 */
export function securityOpenCountsBadge(counts: SeverityCounts | null | undefined, hasScore: boolean): { label: string; color: string; testId: string } | null {
  if (!counts || !hasScore) return null
  const parts = [
    ...(counts.critical > 0 ? [`${counts.critical} Critical`] : []),
    ...(counts.high > 0 ? [`${counts.high} High`] : []),
  ]
  if (parts.length === 0) return null
  return { label: `${parts.join(' · ')} open`, color: counts.critical > 0 ? 'var(--text-danger)' : 'var(--text-warning)', testId: 'security-open-counts' }
}

/**
 * The one compliance-scan rule the Security Posture face caption and its
 * info panel both read, so they can't disagree: pending only when the
 * resource stats loaded and say the compliance scan has not completed
 * (scan_completed === false). A failed request or an absent field is not
 * "pending".
 */
export function complianceScanPending(resourceScanCompleted: boolean | undefined, resourceComplianceError: boolean): boolean {
  return !resourceComplianceError && resourceScanCompleted === false
}

/**
 * The resource compliance status line, shared by the Security Posture info
 * panel and Security Key Findings so the two can't disagree. Pending (see
 * complianceScanPending) wins, with any counts appended; a completed scan
 * with zero reported counts says so rather than "Not yet evaluated"; a failed
 * request is "Unavailable"; an absent scan_completed field keeps the previous
 * wording.
 */
export function resourceComplianceLine(params: {
  complianceBreakdown: string | null
  complianceCountsReported: boolean
  resourceScanCompleted: boolean | undefined
  resourceComplianceError: boolean
}): string {
  const { complianceBreakdown, complianceCountsReported, resourceScanCompleted, resourceComplianceError } = params
  if (resourceComplianceError) return 'Unavailable'
  if (complianceScanPending(resourceScanCompleted, resourceComplianceError)) {
    return `Compliance scan pending${complianceBreakdown ? ` · ${complianceBreakdown}` : ''}`
  }
  if (complianceBreakdown) return complianceBreakdown
  if (resourceScanCompleted === true) return complianceCountsReported ? 'No open issues in the completed compliance scan' : 'Not available'
  return 'Not yet evaluated'
}

/**
 * The Security Posture info panel's lines, from data the Dashboard already
 * loads (the same reads behind Security Key Findings), in its existing
 * wording: active account-level finding counts by severity (zero counts
 * omitted), resource compliance, and the security component's own
 * evaluation-state reason. A failed request reads "Unavailable", never a
 * zero or an empty result.
 */
export function computeSecurityEvidence(params: {
  isDemoActive: boolean
  isLoading: boolean
  findingCounts: SeverityCounts | null | undefined
  findingsError: boolean
  /** Already-formatted resource compliance breakdown ("2 High · 1 Low"), or null when every count is zero or none came back. */
  complianceBreakdown: string | null
  /** The resource stats carried severity counts (all zero when complianceBreakdown is null). */
  complianceCountsReported: boolean
  resourceScanCompleted: boolean | undefined
  resourceComplianceError: boolean
  securityComponent: Pick<SystemIntelligenceComponentScore, 'reason'> | undefined
}): { findings: string[]; resourceCompliance: string | null; evaluation: string | null } {
  const { isDemoActive, isLoading, findingCounts, findingsError, securityComponent } = params
  if (isDemoActive) return { findings: [], resourceCompliance: null, evaluation: null }
  if (isLoading) return { findings: ['Loading…'], resourceCompliance: null, evaluation: null }

  const counts = findingsError
    ? ['Account-level findings: Unavailable']
    : (['critical', 'high', 'medium', 'low'] as const)
        .filter((tier) => (findingCounts?.[tier] ?? 0) > 0)
        .map((tier) => `${findingCounts![tier]} ${tier} finding${findingCounts![tier] !== 1 ? 's' : ''}`)
  return {
    findings: counts.length > 0 ? counts : ['No open account-level findings recorded yet.'],
    resourceCompliance: `Resource compliance: ${resourceComplianceLine(params)}`,
    evaluation: securityComponent?.reason ?? null,
  }
}

/**
 * "1 critical · 5 high account findings": active account-level findings by
 * severity, zero counts omitted, plural from the total. null when there are
 * no counts to show (none loaded, the request failed, or every count is
 * zero -- the panel words those states).
 */
export function securityFindingsCaption(findingCounts: SeverityCounts | null | undefined): string | null {
  if (!findingCounts) return null
  const tiers = (['critical', 'high', 'medium', 'low'] as const).filter((tier) => findingCounts[tier] > 0)
  if (tiers.length === 0) return null
  const total = tiers.reduce((sum, tier) => sum + findingCounts[tier], 0)
  return `${tiers.map((tier) => `${findingCounts[tier]} ${tier}`).join(' · ')} account finding${total !== 1 ? 's' : ''}`
}

/**
 * Open resource compliance issues: the sum of the resource stats' severity
 * counts the Dashboard already loads (the same counts the panel's resource
 * compliance line shows). null when the request failed or no counts came back.
 */
export function resourceIssueCount(params: {
  bySeverity: SeverityCounts | null | undefined
  resourceComplianceError: boolean
}): number | null {
  const { bySeverity, resourceComplianceError } = params
  if (resourceComplianceError || !bySeverity) return null
  return bySeverity.critical + bySeverity.high + bySeverity.medium + bySeverity.low
}

/**
 * Both security scopes in one line: "1 critical · 5 high account findings ·
 * 3 resource issues". Each part is omitted when it is zero or unavailable.
 */
export function securityScopeCaption(params: {
  findingCounts: SeverityCounts | null | undefined
  findingsError: boolean
  resourceIssues: number | null
}): string | null {
  const { findingCounts, findingsError, resourceIssues } = params
  const parts = [
    findingsError ? null : securityFindingsCaption(findingCounts),
    resourceIssues !== null && resourceIssues > 0 ? `${resourceIssues} resource issue${resourceIssues !== 1 ? 's' : ''}` : null,
  ].filter((p): p is string => p !== null)
  return parts.length > 0 ? parts.join(' · ') : null
}

/**
 * The Security Posture card's one face caption: both scopes (above), plus
 * "compliance scan pending" under the same rule as the panel
 * (complianceScanPending). Each part is omitted when its data is loading,
 * failed, absent, or zero. While the tile's open-counts badge shows the
 * Critical and High counts (criticalHighInBadge), they are left out here
 * ("2 medium · 1 low account findings · 3 resource issues").
 */
export function securityKpiCaption(params: {
  isDemoActive: boolean
  isLoading: boolean
  findingCounts: SeverityCounts | null | undefined
  findingsError: boolean
  resourceIssues: number | null
  resourceScanCompleted: boolean | undefined
  resourceComplianceError: boolean
  /** The tile's "N Critical · N High open" badge (securityOpenCountsBadge) is shown: those counts are left out here. */
  criticalHighInBadge?: boolean
}): string | null {
  const { isDemoActive, isLoading, findingCounts, findingsError, resourceIssues, resourceScanCompleted, resourceComplianceError, criticalHighInBadge = false } = params
  if (isDemoActive || isLoading) return null
  // Each open count appears once on the tile: Critical and High in the badge, the rest here.
  const captionCounts = criticalHighInBadge && findingCounts ? { ...findingCounts, critical: 0, high: 0 } : findingCounts
  const parts = [
    securityScopeCaption({ findingCounts: captionCounts, findingsError, resourceIssues }),
    complianceScanPending(resourceScanCompleted, resourceComplianceError) ? 'compliance scan pending' : null,
  ].filter((p): p is string => p !== null)
  return parts.length > 0 ? parts.join(' · ') : null
}

/**
 * Pure, extracted-for-testability Security Posture KPI state.
 *
 * Reads the canonical System Intelligence *security component* -- the same
 * RiskTrackingService.calculateCurrentRiskScore the Pro-gated
 * /api/risk-score/trend returned, but readable on every plan -- and uses its
 * own status rather than re-deriving thresholds here. Not the overall
 * 85/70/50 System Intelligence status: that grades a different, blended score.
 *
 * `ready === false` covers both "compliance scans still pending" and the
 * component's error fallback (a score-0 placeholder); the response doesn't
 * distinguish them, so no number is shown until the component is ready. A
 * ready score of 0 is a real score and is shown as one.
 *
 * Lives in its own module (not exported from page.tsx) because Next.js's App
 * Router only permits a fixed set of named exports from a page file.
 */
export function computeSecurityHealthKpi(params: {
  isDemoActive: boolean
  hasOrganization: boolean
  isLoading: boolean
  securityComponent: Pick<SystemIntelligenceComponentScore, 'score' | 'status' | 'ready'> | undefined
}): SecurityKpi {
  const { isDemoActive, hasOrganization, isLoading, securityComponent } = params
  if (isDemoActive) return { value: '87', score: 87, badge: SECURITY_STATUS_BADGE.good }
  if (isLoading || !hasOrganization) return { value: 'Calculating…', score: null }
  if (!securityComponent) {
    return { value: '—', score: null, badge: { label: 'Unavailable', direction: 'flat', color: 'var(--text-secondary)' } }
  }
  if (!securityComponent.ready) {
    return { value: '—', score: null, badge: { label: 'Not yet available', direction: 'flat', color: 'var(--text-secondary)' } }
  }
  return {
    value: String(securityComponent.score),
    score: securityComponent.score,
    badge: SECURITY_STATUS_BADGE[securityComponent.status],
  }
}
