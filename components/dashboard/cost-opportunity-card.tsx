import Link from 'next/link'
import { Sparkles } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { Skeleton } from '@/components/ui/skeleton'
import { toneText } from './evidence-badge'
import { DemoTag } from './demo-tag'
import type { CostOpportunityCard } from '@/app/(app)/dashboard/costOpportunity'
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
export function CostOpportunitySection({ view, notes, isDemoActive = false, onRetry }: { view: CostOpportunityView; notes: string[]; isDemoActive?: boolean; onRetry?: () => void }) {
  return (
    <section className="bg-[var(--surface-2)] rounded-2xl border border-border p-5 mb-6" data-testid="cost-opportunities" aria-labelledby="cost-opportunities-title">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-3">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-[var(--bg-success)]">
            <Sparkles size={16} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" style={{ color: 'var(--text-success)' }} />
          </div>
          <h2 id="cost-opportunities-title" className="text-section text-ink m-0">{COST_OPPORTUNITIES_TITLE}</h2>
          {isDemoActive && view.state === 'card' && <DemoTag />}
        </div>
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
        <p className="text-meta text-ink-muted m-0 mt-3" data-testid="analysis-notes">
          <span className="font-medium text-ink">Analysis notes:</span> {notes.join(' · ')}
        </p>
      )}
    </section>
  )
}

function OpportunityCard({ card }: { card: CostOpportunityCard }) {
  return (
    <div className="rounded-xl border border-border p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3" data-testid="cost-opportunity-card" data-type={card.resourceType}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-meta text-ink-muted" data-testid="cost-opportunity-service">{card.serviceLine}</span>
          <span
            className="text-label font-semibold px-2 py-0.5 rounded-full whitespace-nowrap"
            style={{ color: toneText(card.priority.color), background: card.priority.background }}
            data-testid="cost-opportunity-priority"
          >
            {card.priority.label}
          </span>
        </div>
        <p className="text-ui font-semibold text-ink m-0 mt-1" data-testid="cost-opportunity-title">{card.title}</p>
        {/* An estimate is green text (DB-D14, no status icon); an upper bound and no figure are neutral. */}
        <p
          className="text-meta font-semibold m-0 mt-1"
          style={{ color: card.figure.kind === 'firm' ? 'var(--text-success)' : 'var(--text-secondary)' }}
          data-testid="cost-opportunity-figure"
          data-kind={card.figure.kind}
        >
          {card.figure.kind === 'none' ? NO_DOLLAR_ESTIMATE : card.figure.text}
        </p>
      </div>
      <Link href={REVIEW_HREF} className="text-meta font-semibold no-underline whitespace-nowrap shrink-0 inline-flex items-center min-h-11 sm:min-h-0" style={{ color: 'var(--text-accent)' }} data-testid="cost-opportunity-cta">
        Review recommendation →
      </Link>
    </div>
  )
}
