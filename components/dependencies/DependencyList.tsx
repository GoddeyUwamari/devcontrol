'use client'

import { useRef } from 'react'
import { cn } from '@/lib/utils'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { DotsIcon, Icon } from './icons'
import { byName, dayText, isEdited, linksByService, pairText, sourceName, targetName, typeLabel } from './model'
import { CriticalChip, ICON_BUTTON, LINK } from './ui'
import type { RegisteredService, ServiceDependency } from '@/lib/types'

/** Opening a change dialog: the control it came from gets the focus back. Null for people who can only read. */
export interface ChangeActions {
  onEdit: (dep: ServiceDependency, opener: HTMLElement | null) => void
  onDelete: (dep: ServiceDependency, opener: HTMLElement | null) => void
}

/** A phone row's "Edit or delete" menu. */
export function ActionsMenu({ dep, label, actions }: { dep: ServiceDependency; label: string; actions: ChangeActions }) {
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button ref={trigger} type="button" aria-label={label} className={ICON_BUTTON}><DotsIcon /></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem className="min-h-11 px-3" onSelect={() => actions.onEdit(dep, trigger.current)}>Edit</DropdownMenuItem>
        <DropdownMenuItem className="min-h-11 px-3 text-red-700 focus:text-red-700" onSelect={() => actions.onDelete(dep, trigger.current)}>Delete</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The desktop's edit and delete icons. */
export function ActionButtons({ dep, actions, on = pairText(dep) }: { dep: ServiceDependency; actions: ChangeActions; on?: string }) {
  return (
    <>
      <button type="button" aria-label={`Edit dependency ${on}`} onClick={(e) => actions.onEdit(dep, e.currentTarget)} className={ICON_BUTTON}><Icon name="edit" size={15} /></button>
      <button type="button" aria-label={`Delete dependency ${on}`} onClick={(e) => actions.onDelete(dep, e.currentTarget)} className={ICON_BUTTON}><Icon name="trash" size={15} /></button>
    </>
  )
}

const TABLE = 'w-full border-separate border-spacing-0 overflow-clip rounded-xl border border-solid border-[#E2E8F0] text-ui text-ink'
const TH = 'border-0 border-b border-solid border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2.5 text-left text-meta font-semibold text-ink-muted'
const TD = 'border-0 border-b border-solid border-[#F1F5F9] px-3 py-2.5 align-middle [overflow-wrap:anywhere] group-last:border-b-0'

/** Every dependency given, one row each: nothing is paged or cut off. */
export function DependencyTable({ dependencies, actions }: { dependencies: ServiceDependency[]; actions: ChangeActions | null }) {
  return (
    <>
      <div role="region" aria-label="Dependencies table" tabIndex={0} className="overflow-x-auto rounded-xl">
        <table className={cn(TABLE, 'min-w-[980px] table-fixed')}>
          <thead>
            <tr>
              <th scope="col" className={cn(TH, 'w-[16%]')}>Service</th>
              <th scope="col" className={cn(TH, 'w-[16%]')}>Depends on</th>
              <th scope="col" className={cn(TH, 'w-[11%]')}>Type</th>
              <th scope="col" className={cn(TH, 'w-[9%]')}>Critical</th>
              <th scope="col" className={cn(TH, 'w-[24%]')}>Description</th>
              <th scope="col" className={cn(TH, 'w-[16%]')}>Recorded</th>
              {actions && <th scope="col" className={cn(TH, 'w-[8%] text-right')}>Actions</th>}
            </tr>
          </thead>
          <tbody>
            {dependencies.map((dep) => (
              <tr key={dep.id} className="group">
                <td className={cn(TD, 'font-semibold')}>{sourceName(dep)}</td>
                <td className={TD}>{targetName(dep)}</td>
                <td className={TD}>{typeLabel(dep.dependencyType)}</td>
                <td className={TD}>{dep.isCritical ? <CriticalChip /> : <span className="text-ink-muted">—</span>}</td>
                <td className={cn(TD, dep.description ? 'text-slate-700' : 'italic text-ink-muted')}>{dep.description || 'No description'}</td>
                <td className={cn(TD, 'text-meta leading-[1.4] text-ink-muted')}>
                  {dep.createdBy}<br />{dayText(dep.createdAt)}{isEdited(dep) && ` · edited ${dayText(dep.updatedAt)}`}
                </td>
                {actions && <td className={cn(TD, 'text-right whitespace-nowrap')}><ActionButtons dep={dep} actions={actions} /></td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="m-0 text-ui text-ink-muted">Sorted by service name</p>
    </>
  )
}

const CARD = 'flex items-center gap-2 rounded-xl border border-solid border-[#E2E8F0] bg-white py-3 pl-3.5 pr-2 text-ui text-ink'
const CARD_BUTTON = 'min-h-11 min-w-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left text-ui text-ink [overflow-wrap:anywhere]'

export function DependencyCards({ dependencies, actions, onOpen }: {
  dependencies: ServiceDependency[]
  actions: ChangeActions | null
  onOpen: (id: string) => void
}) {
  return (
    <ul aria-label="Dependencies" className="m-0 flex list-none flex-col gap-2.5 p-0">
      {dependencies.map((dep) => (
        <li key={dep.id} className={CARD}>
          <button type="button" onClick={() => onOpen(dep.id)} className={CARD_BUTTON}>
            <b className="font-semibold">{sourceName(dep)}</b> → {targetName(dep)}
            <span className="mt-[3px] flex items-center gap-1.5 text-meta text-ink-muted">{typeLabel(dep.dependencyType)}{dep.isCritical && <CriticalChip />}</span>
          </button>
          {actions && <ActionsMenu dep={dep} label={`Actions for ${sourceName(dep)} to ${targetName(dep)}`} actions={actions} />}
        </li>
      ))}
    </ul>
  )
}

interface ServicesProps {
  services: RegisteredService[]
  /** Every dependency: the counts are of distinct services and don't follow the filters. */
  allDependencies: ServiceDependency[]
  onSelect: (id: string) => void
}

const NOT_IN_GRAPH = <span className="mt-0.5 block text-meta font-normal text-ink-muted">Not in the graph</span>

/** Above 50: every registered service given, with the one the graph beside it is on highlighted. */
export function ServicesTable({ services, allDependencies, selected, onSelect }: ServicesProps & { selected: string | null }) {
  const links = linksByService(allDependencies)
  return (
    <div className="overflow-x-auto">
      <table className={TABLE}>
        <thead>
          <tr>
            <th scope="col" className={cn(TH, 'w-[36%]')}>Service</th>
            <th scope="col" className={cn(TH, 'w-[22%]')}>Team</th>
            <th scope="col" className={cn(TH, 'w-[24%] whitespace-nowrap')}>Depends on</th>
            <th scope="col" className={cn(TH, 'w-[18%] whitespace-nowrap')}>Used by</th>
          </tr>
        </thead>
        <tbody>
          {[...services].sort(byName).map((service) => {
            const { dependsOnServices, usedByServices } = links(service.id)
            const cell = cn(TD, service.id === selected && 'bg-[#EEF2FF]')
            return (
              <tr key={service.id} className="group">
                <td className={cn(cell, 'font-semibold')}>
                  <button type="button" aria-current={service.id === selected || undefined} onClick={() => onSelect(service.id)} className={cn(LINK, 'font-semibold text-ink no-underline hover:underline [overflow-wrap:anywhere]')}>{service.name}</button>
                  {dependsOnServices + usedByServices === 0 && NOT_IN_GRAPH}
                </td>
                <td className={cell}>{service.teamName || 'No team'}</td>
                <td className={cell}>{dependsOnServices}</td>
                <td className={cell}>{usedByServices}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export function ServiceCards({ services, allDependencies, onSelect }: ServicesProps) {
  const links = linksByService(allDependencies)
  return (
    <ul aria-label="Services" className="m-0 flex list-none flex-col gap-2.5 p-0">
      {[...services].sort(byName).map((service) => {
        const { dependsOnServices, usedByServices } = links(service.id)
        return (
          <li key={service.id} className={CARD}>
            <button type="button" onClick={() => onSelect(service.id)} className={CARD_BUTTON}>
              <b className="font-semibold">{service.name}</b>
              <span className="mt-[3px] block text-meta text-ink-muted">{service.teamName || 'No team'} · Depends on {dependsOnServices} · Used by {usedByServices}</span>
              {dependsOnServices + usedByServices === 0 && NOT_IN_GRAPH}
            </button>
          </li>
        )
      })}
    </ul>
  )
}
