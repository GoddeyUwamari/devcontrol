'use client'

import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import { APP_CARD } from '@/components/ui/app-card'
import type { RegisteredService } from '@/lib/types'
import { AddServiceButton } from './AddServiceButton'
import { ComingSoonTag } from './ComingSoonTag'
import { NO_OWNER_SET, serviceOwnerLabel } from './ownership'
import { REDESIGN_COPY } from './redesignModel'
import { PHONE_CELL, PHONE_ROW, PHONE_TABLE } from './AttentionTable'
import { LAYOUT, TAP } from './redesignTone'

export type YourServicesState =
  | { status: 'loading' }
  | { status: 'error'; retry: () => void }
  | { status: 'ready'; services: RegisteredService[] }

/**
 * Your services (Q12): the services registered with Add Service. The
 * Registered date column is kept. The per-service column and the footer
 * sentence say resources are not mapped, so they show only while /stats says
 * no resource is mapped to a service (mappedToService === 0); unknown shows
 * neither. With no resources at all there is nothing to map, so the footer
 * sentence is left out.
 */
/** Rows shown before "Show all N". */
export const SERVICES_PREVIEW_ROWS = 10

/** PHONE_CELL with this table's 6rem label column. */
const PHONE_LABELLED = cn(PHONE_CELL, 'max-sm:py-0.5 max-sm:before:w-24')

export function YourServices({ state, mappedToService, totalResources, listedResources, redesign = false }: {
  state: YourServicesState
  mappedToService: number | undefined
  totalResources: number | undefined
  /**
   * Multi-region PR-6 (founder Q3): every listed resource (listedResourcesOf), for the redesign's
   * "any resources?" decision, which shows no number. The legacy sentence keeps totalResources, the
   * counted total its number and mapped_to_service are both over. Absent = totalResources.
   */
  listedResources?: number
  /**
   * The Services redesign (PR 3b): no per-service column, no footer sentence
   * or disabled button; one Coming soon line (V2-60) instead, and a secondary
   * + Add Service (Scan now is the page's only primary button).
   */
  redesign?: boolean
}) {
  const notMapped = mappedToService === 0
  const showColumn = notMapped && !redesign
  const addVariant = redesign ? 'secondary' : 'primary'
  // Expands and collapses in place: the rows are already loaded; nothing is fetched.
  const [showAll, setShowAll] = useState(false)

  // The redesign's phone layout, as What needs attention's: each service a stacked block with its labels.
  const td = (base: string, phone = PHONE_LABELLED) => (redesign ? cn(base, LAYOUT.cell, phone) : base)
  const label = (name: string) => (redesign ? name : undefined)

  let body: React.ReactNode
  if (state.status === 'error') {
    body = (
      <div role="alert" className="flex flex-col items-start gap-3 px-4 py-6">
        <p className="text-ui font-medium text-red-700 m-0">Couldn&apos;t load registered services.</p>
        <button
          type="button"
          onClick={state.retry}
          className={cn('flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-label text-slate-700 hover:border-slate-300', redesign && 'max-sm:min-h-11')}
        >
          <RefreshCw size={12} aria-hidden="true" /> Try again
        </button>
      </div>
    )
  } else if (state.status === 'loading') {
    body = <p role="status" className="px-4 py-6 text-ui text-slate-600 m-0">Loading registered services...</p>
  } else if (state.services.length === 0) {
    body = (
      <div className="flex flex-col items-start gap-3 px-4 py-6">
        <p className="text-ui text-slate-700 m-0">No services registered yet.</p>
        <AddServiceButton size="sm" variant={addVariant} />
      </div>
    )
  } else {
    const total = state.services.length
    const rows = showAll ? state.services : state.services.slice(0, SERVICES_PREVIEW_ROWS)
    body = (
      <>
      <div className="overflow-x-auto">
        <table className={redesign ? cn('w-full text-ui', PHONE_TABLE) : 'w-full text-ui'}>
          <thead className={redesign ? 'max-sm:hidden' : undefined}>
            <tr className="border-b border-slate-100 bg-slate-50 text-left text-label uppercase tracking-[0.04em] text-slate-600">
              <th scope="col" className={td('px-4 py-2.5', '')}>Service</th>
              <th scope="col" className="px-3 py-2.5">Owner</th>
              <th scope="col" className="px-3 py-2.5">Team</th>
              <th scope="col" className="px-3 py-2.5">Repository</th>
              <th scope="col" className={td('px-3 py-2.5', '')}>Registered</th>
              {showColumn && <th scope="col" className="px-3 py-2.5">Resources · findings · cost · deploys <ComingSoonTag /></th>}
            </tr>
          </thead>
          <tbody className={redesign ? 'max-sm:block' : undefined}>
            {rows.map((service) => (
              <tr key={service.id} className={redesign ? cn('border-b border-slate-100 align-top last:border-0', PHONE_ROW) : 'border-b border-slate-50 last:border-0'}>
                <td className={td('px-4 py-3 font-semibold text-slate-900', 'sm:font-medium max-sm:block max-sm:px-4 max-sm:py-0.5')}>{service.name}</td>
                <td className={td('px-3 py-3 text-slate-700')} data-label={label('Owner')}>{serviceOwnerLabel(service.owner) ?? <span className="text-slate-600">{NO_OWNER_SET}</span>}</td>
                <td className={td('px-3 py-3 text-slate-700')} data-label={label('Team')}>{service.teamName ?? <span className="text-slate-600">No team set</span>}</td>
                <td className={td('px-3 py-3')} data-label={label('Repository')}>
                  {service.githubUrl ? (
                    <a href={service.githubUrl} target="_blank" rel="noopener noreferrer" className={cn('text-violet-700 hover:underline break-all', redesign && TAP)}>
                      {service.githubUrl.replace(/^https?:\/\//, '')}
                    </a>
                  ) : (
                    <span className="text-slate-600">No repository set</span>
                  )}
                </td>
                <td className={td('px-3 py-3 text-slate-700 whitespace-nowrap')} data-label={label('Registered')}>{new Date(service.createdAt).toLocaleDateString()}</td>
                {showColumn && <td className="px-3 py-3 text-slate-600">Not mapped yet</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {total > SERVICES_PREVIEW_ROWS && (
        <div className="border-t border-slate-100 px-4 py-2.5">
          <button
            type="button"
            aria-expanded={showAll}
            onClick={() => setShowAll((v) => !v)}
            className={cn('text-ui font-semibold text-violet-700 hover:underline', redesign && 'max-sm:min-h-11')}
          >
            {showAll ? 'Show fewer' : `Show all ${total}`}
          </button>
        </div>
      )}
      </>
    )
  }

  return (
    <section aria-labelledby="your-services-heading" className={redesign ? cn(APP_CARD, LAYOUT.section, 'bg-white overflow-hidden') : 'bg-white rounded-xl border border-slate-200 overflow-hidden mb-6'}>
      <div className={redesign ? cn('flex flex-wrap items-center gap-x-4 gap-y-1 border-slate-100', LAYOUT.cardHeader) : 'flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-100 px-4 py-3'}>
        <h2 id="your-services-heading" className="text-section text-slate-900 m-0">Your services</h2>
        {state.status === 'ready' && state.services.length > 0 && (
          <span className="text-ui text-slate-600">{state.services.length} registered</span>
        )}
        {/* The empty state carries its own Add Service. */}
        {!(state.status === 'ready' && state.services.length === 0) && <span className="ml-auto"><AddServiceButton size="sm" variant={addVariant} /></span>}
      </div>
      {body}
      {redesign && notMapped && typeof (listedResources ?? totalResources) === 'number' && (listedResources ?? totalResources)! > 0 && (
        <p data-testid="coming-soon-line" className="m-0 border-t border-muted px-4 py-3 text-ui text-ink-muted dark:text-slate-400 sm:px-5">
          <ComingSoonTag neutral /><span className="sr-only">:</span> {REDESIGN_COPY.comingSoon}
        </p>
      )}
      {!redesign && notMapped && typeof totalResources === 'number' && totalResources > 0 && (
        <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 bg-slate-50 px-4 py-3">
          <p className="m-0 flex-[1_1_320px] text-ui text-slate-600">
            None of the {totalResources} resources are mapped to a service yet. Mapping by tag or by hand fills in resources, findings, cost and deploys per service.
          </p>
          <button type="button" disabled className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-label text-slate-700 opacity-60 cursor-not-allowed">
            Map resources to services
          </button>
          <ComingSoonTag />
        </div>
      )}
    </section>
  )
}
