import Link from 'next/link'
import { Zap } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { Skeleton } from '@/components/ui/skeleton'
import { toneText } from './evidence-badge'
import type { RecommendedAction } from '@/app/(app)/dashboard/recommendedAction'

const TAG_TONE: Record<'critical' | 'high' | 'medium' | 'low', { color: string; background: string }> = {
  critical: { color: 'var(--text-danger)', background: 'var(--bg-danger)' },
  high: { color: 'var(--text-warning)', background: 'var(--bg-warning)' },
  medium: { color: 'var(--text-warning)', background: 'var(--bg-warning)' },
  low: { color: 'var(--text-secondary)', background: 'var(--surface-2)' },
}

// One fixed height for the banner and its skeleton, so the page below never jumps when it loads.
const FRAME = 'rounded-2xl border px-5 py-3.5 mb-6 min-h-[5.25rem] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3'

/**
 * The compact recommended action banner (PR A, design §3): the one most urgent
 * open item (recommendedAction.ts), its severity · category tag, its title,
 * what else is open, and the way to review it. Nothing open, or either source
 * failed: no banner. Loading: a skeleton of the same height.
 */
export function RecommendedActionBanner({ action }: { action: RecommendedAction | null }) {
  if (!action) return null
  if (action.state === 'loading') {
    return (
      <div className={FRAME} style={{ borderColor: 'var(--border)' }} data-testid="recommended-action-loading" aria-busy="true">
        <span className="sr-only">Loading the recommended action…</span>
        <div className="flex items-start gap-3.5 min-w-0 flex-1">
          <Skeleton className="w-9 h-9 rounded-xl shrink-0" />
          <div className="flex flex-col gap-2 min-w-0 flex-1">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        </div>
        <Skeleton className="h-4 w-32" />
      </div>
    )
  }
  const { item } = action
  const tone = TAG_TONE[item.severity]
  return (
    <div className={FRAME} style={{ background: 'var(--bg-accent)', borderColor: 'var(--border-accent)' }} data-testid="recommended-action" data-kind={item.kind}>
      <div className="flex items-start gap-3.5 min-w-0">
        <div className="w-9 h-9 rounded-xl bg-[var(--surface-2)] flex items-center justify-center shrink-0">
          <Zap size={16} strokeWidth={DASHBOARD_ICON_STROKE} style={{ color: 'var(--text-accent)' }} aria-hidden="true" />
        </div>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-label font-semibold px-2 py-0.5 rounded-full whitespace-nowrap" style={{ color: toneText(tone.color), background: tone.background }} data-testid="recommended-action-tag">
              {item.tag}
            </span>
            <span className="text-ui font-semibold text-ink" data-testid="recommended-action-title">{item.title}</span>
          </div>
          {item.alsoOpen && (
            <p className="text-meta text-ink-muted m-0 mt-1" data-testid="recommended-action-also-open">{item.alsoOpen}</p>
          )}
        </div>
      </div>
      <Link
        href={item.href}
        className="text-meta font-semibold no-underline whitespace-nowrap shrink-0 inline-flex items-center min-h-11 sm:min-h-0"
        style={{ color: 'var(--text-accent)' }}
        data-testid="recommended-action-cta"
      >
        {item.linkLabel}
      </Link>
    </div>
  )
}
