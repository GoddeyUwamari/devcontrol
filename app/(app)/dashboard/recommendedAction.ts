/**
 * The Dashboard's recommended action banner (PR A, design §3): the one most
 * urgent open item, from two live sources.
 *
 * - Security: the account-findings list (GET /api/security/account-findings,
 *   the Security page's own useAccountSecurityFindings cache), open findings
 *   only (`is_open`, PR B). The list arrives in the repository's severity order
 *   (critical first, then newest first); it is read in that order and never
 *   re-sorted here. Never `?limit`: that returns the newest rows, not the most
 *   severe.
 * - Cost: the active cost recommendations list, each priced only through
 *   savingsFigure() (the raw row amount turns a missing figure into 0).
 *
 * Ranking: Critical security, then High, then Medium, then cost with a
 * quantified figure (a firm estimate or an upper bound above $0), then Low
 * security and unpriced cost. A cost item therefore never ranks above a
 * Critical, High or Medium finding. Inside a tier: security in list order;
 * cost by the largest figure (list order on a tie); in the last tier Low
 * security comes before unpriced cost.
 *
 * "Also open" counts come from the open-finding counts (/stats bySeverity) and
 * the active recommendation count, minus the item shown; zero parts are left out.
 *
 * States: nothing open → null; any source still loading → loading (the banner's
 * same-height skeleton); any source failed → null, so a cost item can never look
 * most urgent while a High finding may be hidden.
 *
 * Pure and in its own module (a Next.js page may export only its component).
 */
import type { AccountSecurityFinding, ComplianceSeverity } from '@/lib/services/account-security-findings.service'
import type { CostRecommendation } from '@/lib/types'
import { isPricedFigure, savingsFigure } from '@/lib/savings-basis'

export const SECURITY_HREF = '/security'
export const COST_OPTIMIZATION_HREF = '/cost-optimization'
export const REVIEW_FINDING = 'Review finding →'
export const REVIEW_RECOMMENDATION = 'Review recommendation →'

/** A source's request state, as the page's queries report it. */
export interface SourceState<T> {
  data: T | undefined
  isLoading: boolean
  /** Failed with nothing to show (a failed background refetch keeps its data and is not a failure here). */
  isError: boolean
}

export type SeverityCounts = Record<ComplianceSeverity, number>

export interface RecommendedActionInput {
  findings: SourceState<readonly AccountSecurityFinding[]>
  findingCounts: SourceState<SeverityCounts>
  costRecommendations: SourceState<readonly CostRecommendation[]>
  /** /cost-recommendations/stats activeRecommendations. */
  activeCostCount: SourceState<number>
}

export interface RecommendedActionItem {
  kind: 'security' | 'cost'
  /** "High · Security", "Medium · Cost". */
  tag: string
  severity: 'critical' | 'high' | 'medium' | 'low'
  title: string
  /** "Also open: 1 more High · 2 Medium · 1 cost opportunity", or null when nothing else is open. */
  alsoOpen: string | null
  href: string
  linkLabel: string
}

export type RecommendedAction =
  | { state: 'loading' }
  | { state: 'shown'; item: RecommendedActionItem }

const SEVERITY_ORDER: readonly ComplianceSeverity[] = ['critical', 'high', 'medium', 'low']
const SEVERITY_LABEL: Record<ComplianceSeverity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' }
const COST_SEVERITY: Record<CostRecommendation['severity'], ComplianceSeverity> = { HIGH: 'high', MEDIUM: 'medium', LOW: 'low' }

/** Open under PR B's rule (the backend's is_open). A finding without the field is never treated as open. */
export function isOpenFinding(finding: Pick<AccountSecurityFinding, 'is_open'>): boolean {
  return finding.is_open === true
}

/** The open findings, in the list's own (repository severity) order. */
export function openFindingsInOrder(findings: readonly AccountSecurityFinding[]): AccountSecurityFinding[] {
  return findings.filter(isOpenFinding)
}

// Tier numbers: lower is more urgent.
const TIER_CRITICAL = 0
const TIER_HIGH = 1
const TIER_MEDIUM = 2
const TIER_PRICED_COST = 3
const TIER_LOW = 4

const SECURITY_TIER: Record<ComplianceSeverity, number> = { critical: TIER_CRITICAL, high: TIER_HIGH, medium: TIER_MEDIUM, low: TIER_LOW }

interface Candidate {
  tier: number
  /** Inside the last tier, security (0) before unpriced cost (1). */
  kindOrder: number
  /** Cost only: the quantified figure; larger first. 0 for unpriced cost and for security. */
  figure: number
  /** The source list position, for a stable order on ties. */
  index: number
  item: Omit<RecommendedActionItem, 'alsoOpen'>
}

/**
 * RC-M1 (multi-region default-on PR-1, OD-5 "exclude from counts with the same predicate"): a finding from an
 * earlier scan of a region not scanned now is never the "most urgent open item". The banner's "Also open" counts
 * are GET /stats (getOpenStats, in the counted scope), which leave it out, so showing it would also subtract it
 * from counts that never held it. It stays listed, labelled, in Security findings and on the Security page.
 */
function securityCandidates(findings: readonly AccountSecurityFinding[]): Candidate[] {
  return openFindingsInOrder(findings).filter((f) => !f.from_earlier_scan).map((f, index) => ({
    tier: SECURITY_TIER[f.severity],
    kindOrder: 0,
    figure: 0,
    index,
    item: {
      kind: 'security',
      tag: `${SEVERITY_LABEL[f.severity]} · Security`,
      severity: f.severity,
      title: f.title,
      href: SECURITY_HREF,
      linkLabel: REVIEW_FINDING,
    },
  }))
}

function costCandidates(recs: readonly CostRecommendation[]): Candidate[] {
  return recs.map((rec, index) => {
    const fig = savingsFigure(rec)
    // A firm estimate or an upper bound above $0; sub-cent and "none" are unpriced.
    const priced = isPricedFigure(fig)
    const severity = COST_SEVERITY[rec.severity] ?? 'low'
    return {
      tier: priced ? TIER_PRICED_COST : TIER_LOW,
      kindOrder: 1,
      figure: priced ? fig.amount : 0,
      index,
      item: {
        kind: 'cost',
        tag: `${SEVERITY_LABEL[severity]} · Cost`,
        severity,
        title: rec.issue,
        href: COST_OPTIMIZATION_HREF,
        linkLabel: REVIEW_RECOMMENDATION,
      },
    }
  })
}

function compare(a: Candidate, b: Candidate): number {
  return a.tier - b.tier || a.kindOrder - b.kindOrder || b.figure - a.figure || a.index - b.index
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

/** "Also open: …" from the open counts and the active cost count, minus the item shown; null when every part is zero. */
export function alsoOpenLine(shown: Pick<RecommendedActionItem, 'kind' | 'severity'>, counts: SeverityCounts, activeCostCount: number): string | null {
  const parts: string[] = []
  for (const severity of SEVERITY_ORDER) {
    const same = shown.kind === 'security' && shown.severity === severity
    const n = Math.max(0, (counts[severity] ?? 0) - (same ? 1 : 0))
    if (n > 0) parts.push(`${n} ${same ? 'more ' : ''}${SEVERITY_LABEL[severity]}`)
  }
  const cost = Math.max(0, activeCostCount - (shown.kind === 'cost' ? 1 : 0))
  if (cost > 0) parts.push(`${cost} ${shown.kind === 'cost' ? 'more ' : ''}cost ${plural(cost, 'opportunity', 'opportunities')}`)
  return parts.length > 0 ? `Also open: ${parts.join(' · ')}` : null
}

export function computeRecommendedAction(input: RecommendedActionInput): RecommendedAction | null {
  const sources = [input.findings, input.findingCounts, input.costRecommendations, input.activeCostCount]
  // Either side failed: no banner at all (never a cost item standing in for a hidden finding).
  if (sources.some((s) => s.isError && s.data === undefined)) return null
  if (sources.some((s) => s.data === undefined)) return sources.some((s) => s.isLoading) ? { state: 'loading' } : null

  const candidates = [...securityCandidates(input.findings.data!), ...costCandidates(input.costRecommendations.data!)].sort(compare)
  const top = candidates[0]
  if (!top) return null
  return {
    state: 'shown',
    item: { ...top.item, alsoOpen: alsoOpenLine(top.item, input.findingCounts.data!, input.activeCostCount.data!) },
  }
}
