import Link from 'next/link'
import { Zap } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { Skeleton } from '@/components/ui/skeleton'
import { HIGH_PILL_CLASS, toneText } from './evidence-badge'
import type { RecommendedAction } from '@/app/(app)/dashboard/recommendedAction'

// High is the mock's red pill (HIGH_PILL_CLASS); the others keep their tones (Medium is the mock's amber).
const TAG_TONE: Record<'critical' | 'medium' | 'low', { color: string; background: string }> = {
  critical: { color: 'var(--text-danger)', background: 'var(--bg-danger)' },
  medium: { color: 'var(--text-warning)', background: 'var(--bg-warning)' },
  low: { color: 'var(--text-secondary)', background: 'var(--surface-2)' },
}

// One minimum height for the banner and its skeleton, so the page below never jumps when it loads.
const FRAME = 'rounded-xl border px-4 py-3 mb-6 min-h-[5.25rem] flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-x-4 gap-y-3'

export const RECOMMENDED_ACTION_EYEBROW = 'Recommended action'

/**
 * The compact recommended action banner (PR A, design §3; match-mock): the one
 * most urgent open item (recommendedAction.ts) under a small "RECOMMENDED
 * ACTION" eyebrow with its severity · category tag, its title, what else is
 * open, and a filled button to review it. Neither source has a short title
 * field, so the full title is shown, wrapped to at most two lines at word
 * breaks (the whole title stays in the tooltip). Nothing open, or either
 * source failed: no banner. Loading: a skeleton of the same height.
 */
export function RecommendedActionBanner({ action }: { action: RecommendedAction | null }) {
  if (!action) return null
  if (action.state === 'loading') {
    return (
      <div className={FRAME} style={{ borderColor: 'var(--border)' }} data-testid="recommended-action-loading" aria-busy="true">
        <span className="sr-only">Loading the recommended action…</span>
        <div className="flex items-start gap-3.5 min-w-0 flex-1">
          <Skeleton className="w-[34px] h-[34px] rounded-[9px] shrink-0" />
          <div className="flex flex-col gap-2 min-w-0 flex-1">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        </div>
        <Skeleton className="h-11 w-36 rounded-[10px]" />
      </div>
    )
  }
  const { item } = action
  const tone = item.severity === 'high' ? null : TAG_TONE[item.severity]
  return (
    <section className={`${FRAME} border-violet-300`} style={{ background: 'var(--bg-accent)' }} data-testid="recommended-action" data-kind={item.kind} aria-label={RECOMMENDED_ACTION_EYEBROW}>
      <div className="flex items-start gap-3.5 min-w-0 sm:flex-[999_1_420px]">
        <div className="hidden sm:flex w-[34px] h-[34px] rounded-[9px] bg-[var(--surface-2)] items-center justify-center shrink-0">
          <Zap size={17} strokeWidth={DASHBOARD_ICON_STROKE} className="text-ink-accent" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span className="text-label uppercase tracking-[0.08em] text-ink-accent" data-testid="recommended-action-eyebrow">{RECOMMENDED_ACTION_EYEBROW}</span>
            <span
              className={`text-label font-semibold px-2 py-0.5 rounded-full whitespace-nowrap${tone ? '' : ` ${HIGH_PILL_CLASS}`}`}
              style={tone ? { color: toneText(tone.color), background: tone.background } : undefined}
              data-testid="recommended-action-tag"
              data-severity={item.severity}
            >
              {item.tag}
            </span>
          </div>
          <h2 className="text-body font-semibold text-ink m-0 line-clamp-2 break-words" title={item.title} data-testid="recommended-action-title">{item.title}</h2>
          {item.alsoOpen && (
            <p className="text-meta text-ink-muted m-0" data-testid="recommended-action-also-open">{item.alsoOpen}</p>
          )}
        </div>
      </div>
      <Link
        href={item.href}
        className="text-ui font-semibold no-underline whitespace-nowrap shrink-0 inline-flex items-center justify-center min-h-11 px-5 rounded-[10px] bg-violet-600 hover:bg-violet-700 text-white"
        data-testid="recommended-action-cta"
      >
        {item.linkLabel}
      </Link>
    </section>
  )
}
