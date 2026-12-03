import { useState } from 'react'
import { formatDistanceToNow } from 'date-fns'
import { Activity as ActivityIcon } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import type { ActivityEventType, ActivityEvent } from '@/lib/services/activity-feed.service'
import { activityDisplayMessage } from '@/app/(app)/dashboard/activityMessage'

interface RecentActivityCardProps {
  isDemoActive: boolean
  data: ActivityEvent[] | undefined
  isLoading: boolean
  isError: boolean
}

export const RECENT_ACTIVITY_TITLE = 'Recent activity'

// The mock's 8 px dots, from the event's type only: sync green, cost opportunity purple, score snapshot
// grey, anomaly amber. Security-finding events take the neutral grey (#64748B) whether detected or
// resolved: the feed has no structured "resolved" field and the message text is never parsed, so no
// colour may suggest either state.
const DOT_CLASS: Record<ActivityEventType, string> = {
  sync: 'bg-green-600',
  optimization: 'bg-violet-600',
  score: 'bg-slate-500',
  security: 'bg-slate-500',
  anomaly: 'bg-amber-600',
}
/** Neutral grey: an event type the card does not know. */
const NEUTRAL_DOT = 'bg-slate-500'
export function activityDotClass(event: Pick<ActivityEvent, 'type'>): string {
  return DOT_CLASS[event.type] ?? NEUTRAL_DOT
}

const DEFAULT_VISIBLE_COUNT = 6

/**
 * Reconstructed from real signals (sync, cost optimization, security
 * findings, score changes, anomalies) — never shown in demo mode, matching
 * every other real-data-only feature on this dashboard.
 *
 * Shows the newest 6 events; "Show all N" reveals the rest of the events the
 * feed already returned (the backend caps it at 15). It's an in-card toggle,
 * not a link -- there is no dedicated activity page -- and never fetches.
 */
export function RecentActivityCard({ isDemoActive, data, isLoading, isError }: RecentActivityCardProps) {
  // Expansion belongs to the specific feed it was requested for: when a refetch
  // replaces the data with a different array, the card falls back to 6 rows.
  const [expandedFor, setExpandedFor] = useState<ActivityEvent[] | null>(null)

  if (isDemoActive) return null

  const totalActivityCount = data?.length ?? 0
  const hasMoreActivities = totalActivityCount > DEFAULT_VISIBLE_COUNT
  const expanded = hasMoreActivities && expandedFor === data
  const visibleActivities = expanded ? data ?? [] : (data ?? []).slice(0, DEFAULT_VISIBLE_COUNT)

  return (
    <div className="bg-[var(--surface-2)] border border-border rounded-2xl p-5 h-full flex flex-col gap-1" data-testid="recent-activity">
      {/* The mock's 16 px title (typography-strict exception, approved: dashboard mock v21, Nov 29). */}
      <h3 className="text-[16px] font-semibold text-ink m-0 mb-2" data-testid="recent-activity-title">{RECENT_ACTIVITY_TITLE}</h3>

      {isLoading ? (
        <div className="flex flex-col gap-3 py-2">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ) : isError || !data || data.length === 0 ? (
        <div className="text-center py-10 flex flex-col items-center gap-2">
          <div className="w-10 h-10 rounded-xl bg-[var(--surface-1)] flex items-center justify-center mb-1">
            <ActivityIcon size={18} className="text-ink-muted" />
          </div>
          <p className="text-ui font-semibold text-ink">No activity yet</p>
          <p className="text-meta text-ink-muted leading-relaxed">Activity will appear here once resources sync, findings are detected, or scores update</p>
        </div>
      ) : (
        <div className="flex flex-col">
          {visibleActivities.map((event, i) => (
            <div key={`${event.type}-${event.timestamp}-${i}`} className="flex gap-3 py-[11px] border-t border-slate-100" data-testid="activity-row">
              <span aria-hidden="true" className={`shrink-0 w-2 h-2 mt-1.5 rounded-full ${activityDotClass(event)}`} data-testid="activity-dot" />
              <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                {/* Display wording (activityMessage.ts, launch fixes 6-7); the full stored message is the title.
                    A cost opportunity wraps rather than being cut off. */}
                <span className={`text-meta font-semibold text-ink leading-snug${event.type === 'optimization' ? '' : ' line-clamp-1'}`} title={event.message} data-testid="activity-message">{activityDisplayMessage(event)}</span>
                {/* 'score' events are periodic historical snapshots (risk_score_history),
                    not the live current score shown in the Security Posture KPI -- the two
                    can legitimately differ. Label this explicitly rather than the generic
                    type name, so the timestamp reads as "this was the score then", not an
                    implicit claim that it's still current. Message/timestamp are untouched
                    real values from the API. */}
                <span className="text-label font-normal text-slate-500">
                  {event.type === 'score' ? 'Historical snapshot' : <span className="capitalize">{event.type}</span>}
                  {event.severity ? ` · ${event.severity}` : ''}
                </span>
              </span>
              <span className="text-label font-normal text-slate-500 whitespace-nowrap shrink-0">
                {formatDistanceToNow(new Date(event.timestamp), { addSuffix: true })}
              </span>
            </div>
          ))}
          {hasMoreActivities && (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpandedFor(expanded ? null : data)}
              className="self-stretch text-left text-meta font-semibold bg-transparent border-0 border-t border-solid border-slate-100 pt-2.5 px-0 pb-0 cursor-pointer hover:underline"
              style={{ color: 'var(--text-accent)' }}
            >
              {expanded ? 'Show less' : `Show all ${totalActivityCount}`}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
