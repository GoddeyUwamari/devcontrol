'use client'

import { cn } from '@/lib/utils'
import { APP_CARD } from '@/components/ui/app-card'
import type { AWSServicesStats } from '@/lib/services/aws-services.service'
import { ComingSoonTag } from './ComingSoonTag'
import { NO_OWNER_TAG_LABEL } from './ownership'
import { LAYOUT, TAP } from './redesignTone'

/**
 * Unowned resources (Q19): how many resources have neither an Owner nor a
 * Team tag, beside the three largest teams (by Team tag, case-insensitively,
 * from /stats). Resources whose tags could not be read are in neither.
 * Rendered only with /stats loaded.
 */
export function UnownedCard({ stats, onShowUnowned, onOpenTeamFilter, redesign = false }: {
  stats: AWSServicesStats
  /** The Services redesign (PR 3b): no disabled "Assign owner" or Coming soon tag; team bars neutral (rule 15). */
  redesign?: boolean
  /** "Show the N" ("View all N" in the redesign): All resources with Show = Unowned. */
  onShowUnowned?: () => void
  /** "all teams": opens the Owner / team filter. Hidden when there are no teams. */
  onOpenTeamFilter?: () => void
}) {
  const unowned = stats.ownership?.unowned
  if (typeof unowned !== 'number') return null
  const top = stats.teams?.top ?? []
  const bars = [...top.map((t) => ({ key: `team-${t.team}`, label: t.team, count: t.count, unowned: false })), { key: 'unowned', label: redesign ? NO_OWNER_TAG_LABEL : 'Unowned', count: unowned, unowned: true }]
  const max = Math.max(1, ...bars.map((b) => b.count))

  return (
    <section aria-labelledby="unowned-heading" className={redesign
      ? cn(APP_CARD, LAYOUT.section, 'flex flex-wrap items-center gap-x-8 gap-y-3.5 bg-white p-4 sm:p-5')
      : 'bg-white rounded-xl border border-slate-200 p-4 mb-6 flex flex-wrap items-center gap-x-6 gap-y-3'}>
      <div className="flex-[1_1_320px]">
        <h2 id="unowned-heading" className="m-0 mb-1 text-section text-slate-900">
          {/* The redesign (in-app polish): "N resources have no owner tag"; the legacy page keeps "are unowned". */}
          {redesign
            ? `${unowned} resource${unowned === 1 ? ' has' : 's have'} no owner tag`
            : <>{unowned} resource{unowned === 1 ? ' is' : 's are'} unowned</>}
        </h2>
        <p className="m-0 text-ui text-slate-600">
          They have neither an Owner nor a Team tag, so nobody is on the hook for them. A resource with only a Team tag counts as owned by that team.
        </p>
      </div>
      <div className={cn('flex min-w-0 flex-[0_1_320px] flex-col gap-1 text-meta', redesign && 'max-sm:basis-full')}>
        <ul aria-label="Resources per team" className="m-0 flex list-none flex-col gap-1 p-0">
          {bars.map((bar) => (
            <li key={bar.key}>
              <div className="flex justify-between gap-2">
                <span className={bar.unowned ? 'font-semibold text-orange-900' : 'text-slate-900'}>{bar.label}</span>
                <span className="text-slate-600">{bar.count}</span>
              </div>
              <div aria-hidden="true" className={`h-1.5 rounded ${bar.unowned ? 'bg-orange-50' : redesign ? 'bg-muted' : 'bg-violet-50'}`}>
                <div className={`h-1.5 rounded ${bar.unowned ? 'bg-orange-600' : redesign ? 'bg-slate-500 dark:bg-slate-400' : 'bg-violet-600'}`} style={{ width: `${Math.round((bar.count / max) * 100)}%` }} />
              </div>
            </li>
          ))}
        </ul>
        <p className="m-0 text-meta text-slate-600">
          Resources per team (Team tag)
          {onOpenTeamFilter && (stats.teams?.total_teams ?? 0) > 0 && <> · <button type="button" onClick={onOpenTeamFilter} className={cn('font-semibold text-violet-700 hover:underline', redesign && TAP)}>all teams</button></>}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {onShowUnowned && unowned > 0 && (
          <button type="button" onClick={onShowUnowned} className={redesign
            ? 'min-h-11 rounded-lg border border-slate-300 bg-white px-3 text-meta font-semibold text-slate-900 hover:border-slate-400 sm:min-h-9'
            : 'rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-label text-slate-900 hover:border-slate-400'}>
            {redesign ? `View all ${unowned.toLocaleString('en-US')}` : <>Show the {unowned}</>}
          </button>
        )}
        {!redesign && (
          <>
            <button type="button" disabled className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-label text-slate-700 opacity-60 cursor-not-allowed">
              Assign owner
            </button>
            <ComingSoonTag />
          </>
        )}
      </div>
    </section>
  )
}
