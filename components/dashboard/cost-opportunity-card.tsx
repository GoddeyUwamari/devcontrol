import Link from 'next/link'
import { TrendingUp } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { Skeleton } from '@/components/ui/skeleton'
import { toneText } from './evidence-badge'
import { DemoTag } from './demo-tag'
import { UPPER_BOUND_TAG, type CostOpportunityCard } from '@/app/(app)/dashboard/costOpportunity'
import { NO_DOLLAR_ESTIMATE } from '@/lib/savings-basis'

export const COST_OPPORTUNITIES_TITLE = 'Cost-saving opportunities'
const REVIEW_HREF = '/cost-optimization'

export type CostOpportunityView =
  | { state: 'loading' }
  | { state: 'unavailable' }
  /** No card: nothing open. `text` is the finished analysis's own wording ("None found"), or null to say nothing. */
  | { state: 'none'; text: string | null }
  | { state: 'card'; card: CostOpportunityCard }

/**
 * Cost-saving opportunities (PR A, design §5): at most one opportunity card
 * (costOpportunity.ts) and one "Analysis notes" line (analysisNotes.ts). A
 * figure is an estimate or an upper bound, never confirmed savings; an
 * unpriced group has no figure ("No dollar estimate").
 */
export function CostOpportunitySection({ view, notes, isDemoActive = false, onRetry, activeCount }: {
  view: CostOpportunityView
  notes: string[]
  isDemoActive?: boolean
  onRetry?: () => void
  /** The existing active recommendation count (/cost-recommendations/stats activeRecommendations), for "View all (n) →". */
  activeCount?: number | null
}) {
  return (
    <section className="bg-[var(--surface-2)] rounded-2xl border border-border p-5 mb-6 flex flex-col gap-3.5" data-testid="cost-opportunities" aria-labelledby="cost-opportunities-title">
      {/* The mock's purple eyebrow header with its icon, and "View all (n) →" on the right. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-[30px] h-[30px] rounded-lg flex items-center justify-center shrink-0 bg-[var(--bg-accent)]">
            <TrendingUp size={16} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" className="text-ink-accent" />
          </div>
          <h2 id="cost-opportunities-title" className="text-label uppercase tracking-[0.06em] text-ink-accent m-0">{COST_OPPORTUNITIES_TITLE}</h2>
          {isDemoActive && view.state === 'card' && <DemoTag />}
        </div>
        {view.state === 'card' && typeof activeCount === 'number' && activeCount > 0 && (
          <Link href={REVIEW_HREF} className="text-meta font-semibold no-underline whitespace-nowrap" style={{ color: 'var(--text-accent)' }} data-testid="cost-opportunity-view-all">
            View all ({activeCount}) →
          </Link>
        )}
      </div>

      {view.state === 'loading' ? (
        <div className="rounded-xl border border-border p-4 flex flex-col gap-2" data-testid="cost-opportunity-loading">
          <Skeleton className="h-3.5 w-1/3" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-3.5 w-1/4" />
        </div>
      ) : view.state === 'unavailable' ? (
        <div data-testid="cost-opportunity-unavailable">
          <p className="text-meta text-ink-muted m-0">Could not be retrieved</p>
          {/* The error state only (the former savings header's Retry): refetches the same queries. */}
          {onRetry && (
            <button type="button" onClick={onRetry} className="text-label font-semibold bg-transparent border-none p-0 mt-1.5 cursor-pointer" style={{ color: 'var(--text-accent)' }} data-testid="cost-opportunity-retry">
              Retry
            </button>
          )}
        </div>
      ) : view.state === 'none' ? (
        view.text ? <p className="text-meta text-ink-muted m-0" data-testid="cost-opportunity-none">{view.text}</p> : null
      ) : (
        <OpportunityCard card={view.card} />
      )}

      {notes.length > 0 && (
        <p className="text-meta text-ink-muted m-0" data-testid="analysis-notes">
          <span className="font-medium text-ink">Analysis notes:</span> {notes.join(' · ')}
        </p>
      )}
    </section>
  )
}

/** "Up to $0.01/mo" as the mock's figure (22 px, 700), with "/mo" at 13 px, 500, #64748B. */
function FigureText({ text }: { text: string }) {
  const at = text.indexOf('/mo')
  if (at < 0) return <>{text}</>
  return <>{text.slice(0, at)}<span className="text-[13px] font-medium text-slate-500" data-testid="cost-opportunity-per-month">{text.slice(at)}</span></>
}

function OpportunityCard({ card }: { card: CostOpportunityCard }) {
  return (
    <div className="rounded-xl border border-border px-5 py-[18px] flex flex-wrap items-center gap-x-6 gap-y-3.5" data-testid="cost-opportunity-card" data-type={card.resourceType}>
      <div className="min-w-0 flex-[999_1_420px] flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-label font-semibold text-ink-muted" data-testid="cost-opportunity-service">{card.serviceLine}</span>
          {/* Low priority is the mock's grey pill; the others keep their tones. */}
          <span
            className={`text-label font-semibold px-2 py-0.5 rounded-full whitespace-nowrap${card.severity === 'LOW' ? ' bg-slate-100 text-ink-muted' : ''}`}
            style={card.severity === 'LOW' ? undefined : { color: toneText(card.priority.color), background: card.priority.background }}
            data-testid="cost-opportunity-priority"
          >
            {card.priority.label}
          </span>
          {/* An upper bound is its own purple tag (#F5F3FF / #6D28D9), never part of the figure. */}
          {card.figure.kind === 'ceiling' && (
            <span className="text-label font-semibold px-2 py-0.5 rounded-full whitespace-nowrap bg-[var(--bg-accent)] text-ink-accent" data-testid="cost-opportunity-upper-bound">
              {UPPER_BOUND_TAG}
            </span>
          )}
        </div>
        <p className="text-body font-semibold text-ink m-0" data-testid="cost-opportunity-title">{card.title}</p>
        {/* The recommendation's own description field; no line at all when it is empty (never invented). */}
        {card.description && <p className="text-meta text-ink-muted m-0" data-testid="cost-opportunity-description">{card.description}</p>}
      </div>
      <div className="flex-[1_0_auto] flex flex-col items-start sm:items-end gap-2">
        {/* The mock's near-black figure (#0F172A) for an estimate and an upper bound alike: the purple
            "Upper bound" tag carries the difference (final round, founder-approved). No figure stays neutral. */}
        <p
          className={`m-0 whitespace-nowrap ${card.figure.kind === 'none' ? 'text-meta font-semibold text-ink-muted' : 'text-[22px] font-bold leading-tight text-ink'}`}
          data-testid="cost-opportunity-figure"
          data-kind={card.figure.kind}
        >
          {card.figure.kind === 'none' ? NO_DOLLAR_ESTIMATE : <FigureText text={card.figure.text} />}
        </p>
        <Link
          href={REVIEW_HREF}
          className="text-meta font-semibold no-underline whitespace-nowrap inline-flex items-center min-h-10 px-4 rounded-lg border border-violet-300"
          style={{ color: 'var(--text-accent)' }}
          data-testid="cost-opportunity-cta"
        >
          Review recommendation →
        </Link>
      </div>
    </div>
  )
}
