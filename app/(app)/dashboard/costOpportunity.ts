/**
 * The Dashboard's one cost opportunity card (PR A, design §5): at most one
 * group of active recommendations, any resource type.
 *
 * - Groups: the active recommendations by resourceType.
 * - Pick: the group whose most severe item is the most severe, then the
 *   highest figure (firm estimate, else upper bound), then list order.
 * - Priority tag: the group's most severe item (never simply the first row:
 *   the list is ordered by savings, not severity).
 * - Description: the same most severe item's description field, or none when
 *   it is empty (never a stand-in text).
 * - Figure: only from the /stats per-type totals, which the server
 *   de-duplicates (two findings can draw on one instance's cost). A firm total
 *   above $0 reads "$X/mo"; with only an upper bound above $0, "Up to $X/mo",
 *   with its own "Upper bound" tag on the card (UPPER_BOUND_TAG). A total under half a cent or of $0 is no figure. The raw
 *   row amount is never read (the list mapper turns a missing figure into 0).
 *   Never presented as confirmed savings.
 *
 * Pure and in its own module (a Next.js page may export only its component).
 */
import type { CostRecommendation, RecommendationStats } from '@/lib/types'
import { formatSavingsCents } from '@/lib/utils'
import { roundCents } from '../costs/cost-display'

export const UPPER_BOUND_TAG = 'Upper bound'

/** The existing Dashboard titles for the three types it always had a card for; other types use their most severe finding's own issue. */
const TYPE_TITLES: Record<string, string> = {
  EC2: 'Review EC2 instances',
  EBS: 'Optimize EBS volumes',
  S3: 'Optimize S3 storage',
}

type Severity = CostRecommendation['severity']
const SEVERITY_RANK: Record<Severity, number> = { HIGH: 3, MEDIUM: 2, LOW: 1 }

export const PRIORITY_BADGE: Record<Severity, { label: string; color: string; background: string }> = {
  HIGH: { label: 'High priority', color: 'var(--text-danger)', background: 'var(--bg-danger)' },
  MEDIUM: { label: 'Medium priority', color: 'var(--text-warning)', background: 'var(--bg-warning)' },
  LOW: { label: 'Low priority', color: 'var(--text-secondary)', background: 'var(--surface-2)' },
}

export type OpportunityFigure =
  | { kind: 'firm'; cents: number; text: string }
  | { kind: 'ceiling'; cents: number; text: string }
  | { kind: 'none' }

export interface CostOpportunityCard {
  resourceType: string
  /** "EBS · 3 findings". */
  serviceLine: string
  count: number
  severity: Severity
  priority: { label: string; color: string; background: string }
  title: string
  /** The most severe item's own description field, trimmed; null when it is empty (the line is then omitted, never invented). */
  description?: string | null
  figure: OpportunityFigure
}

/** The per-type figure from /stats: firm above $0, else an upper bound above $0, else none. */
export function opportunityFigure(stats: Pick<RecommendationStats, 'potentialSavingsByResourceType' | 'potentialSavingsCeilingByResourceType'> | undefined, resourceType: string): OpportunityFigure {
  // Shown only above $0 once rounded to cents ("Never show $0"); a missing total is no figure, never 0.
  const firm = stats?.potentialSavingsByResourceType?.[resourceType]
  if (typeof firm === 'number' && Number.isFinite(firm) && roundCents(firm) > 0) {
    return { kind: 'firm', cents: roundCents(firm), text: `${formatSavingsCents(roundCents(firm))}/mo` }
  }
  const ceiling = stats?.potentialSavingsCeilingByResourceType?.[resourceType]
  if (typeof ceiling === 'number' && Number.isFinite(ceiling) && roundCents(ceiling) > 0) {
    return { kind: 'ceiling', cents: roundCents(ceiling), text: `Up to ${formatSavingsCents(roundCents(ceiling))}/mo` }
  }
  return { kind: 'none' }
}

const figureValue = (f: OpportunityFigure) => (f.kind === 'none' ? 0 : f.cents)
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

export function pickCostOpportunity(
  recs: readonly CostRecommendation[],
  stats: Pick<RecommendationStats, 'potentialSavingsByResourceType' | 'potentialSavingsCeilingByResourceType'> | undefined,
): CostOpportunityCard | null {
  const groups = new Map<string, { items: CostRecommendation[]; first: number }>()
  recs.forEach((rec, index) => {
    if (!rec.resourceType) return
    const group = groups.get(rec.resourceType) ?? { items: [], first: index }
    group.items.push(rec)
    groups.set(rec.resourceType, group)
  })
  const cards = [...groups.entries()].map(([resourceType, { items, first }]) => {
    // The most severe item, first in list order among equals.
    const top = items.reduce((best, rec) => ((SEVERITY_RANK[rec.severity] ?? 0) > (SEVERITY_RANK[best.severity] ?? 0) ? rec : best), items[0])
    const severity: Severity = SEVERITY_RANK[top.severity] ? top.severity : 'LOW'
    const figure = opportunityFigure(stats, resourceType)
    const card: CostOpportunityCard = {
      resourceType,
      serviceLine: `${resourceType} · ${items.length} ${plural(items.length, 'finding', 'findings')}`,
      count: items.length,
      severity,
      priority: PRIORITY_BADGE[severity],
      title: TYPE_TITLES[resourceType] ?? top.issue,
      description: typeof top.description === 'string' && top.description.trim() !== '' ? top.description.trim() : null,
      figure,
    }
    return { card, first }
  })
  cards.sort((a, b) =>
    SEVERITY_RANK[b.card.severity] - SEVERITY_RANK[a.card.severity]
    || figureValue(b.card.figure) - figureValue(a.card.figure)
    || a.first - b.first)
  return cards[0]?.card ?? null
}
