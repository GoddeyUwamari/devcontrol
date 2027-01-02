'use client'

import { useRef } from 'react'
import Link from 'next/link'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { cn } from '@/lib/utils'
import { Icon } from './icons'
import { dayText, isEdited, joinNames, linksByService, multipleText, ownerText, plural, repositoryUrl, sourceName, targetName, teamText, typeLabel, type Loop } from './model'
import { ActionButtons, ActionsMenu, type ChangeActions } from './DependencyList'
import { buttonClass, Chip, CriticalChip, ICON_BUTTON, LINK, SECTION_HEADING } from './ui'
import type { RegisteredService, ServiceDependency } from '@/lib/types'

const PANEL = 'box-border flex min-w-0 max-w-[360px] flex-[1_1_340px] flex-col gap-3 self-start rounded-xl border border-solid border-[#E2E8F0] bg-white p-5 text-ui text-ink [overflow-wrap:anywhere] max-lg:max-w-none'

/** Beside the graph. Not modal: the page stays usable while it is open. */
function SidePanel({ label, title, onClose, children }: { label: string; title: React.ReactNode; onClose: () => void; children: React.ReactNode }) {
  return (
    <aside aria-label={label} className={PANEL}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">{title}</div>
        <button type="button" data-close-panel aria-label="Close panel" onClick={onClose} className={ICON_BUTTON}><Icon name="close" /></button>
      </div>
      {children}
    </aside>
  )
}

/** On a phone the same details are a page of their own, over this one. The browser's Back closes it too: the selection is in the link. */
function PhonePage({ title, onClose, footer, children }: { title: string; onClose: () => void; footer?: React.ReactNode; children: React.ReactNode }) {
  const back = useRef<HTMLButtonElement>(null)
  return (
    <DialogPrimitive.Root open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          aria-describedby={undefined}
          onOpenAutoFocus={(e) => { e.preventDefault(); back.current?.focus() }}
          className="fixed inset-0 z-50 flex flex-col bg-white text-ui text-ink outline-none"
        >
          <header className="flex min-h-14 shrink-0 items-center gap-1 border-0 border-b border-solid border-[#E2E8F0] px-2">
            <button ref={back} type="button" aria-label="Back to dependencies" onClick={onClose} className={ICON_BUTTON}><Icon name="back" size={20} /></button>
            <DialogPrimitive.Title className="m-0 min-w-0 py-2 text-body font-semibold [overflow-wrap:anywhere]">{title}</DialogPrimitive.Title>
          </header>
          <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 [overflow-wrap:anywhere]">{children}</div>
          {footer && <div className="shrink-0 border-0 border-t border-solid border-[#E2E8F0] px-4 pb-5 pt-3">{footer}</div>}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/** Above this many, the names are only in the Used by list below the sentence. */
const NAMES_IN_SENTENCE = 10

function ServiceDetails({ service, allDependencies, phone, actions, onOpenDependency }: {
  service: RegisteredService
  allDependencies: ServiceDependency[]
  phone: boolean
  actions: ChangeActions | null
  onOpenDependency: (id: string) => void
}) {
  const { dependsOn, usedBy, dependents } = linksByService(allDependencies)(service.id)
  const repository = repositoryUrl(service)
  const row = (dep: ServiceDependency, name: string, editable: boolean) => (
    <li key={dep.id} className={cn('flex items-center gap-2 border-0 border-b border-solid border-[#F1F5F9] last:border-b-0', phone ? 'py-1.5' : 'py-2')}>
      <div className="min-w-0 flex-1">
        <button type="button" aria-label={`Show dependency ${sourceName(dep)} → ${targetName(dep)}, ${typeLabel(dep.dependencyType)}`} onClick={() => onOpenDependency(dep.id)} className={cn(LINK, 'font-semibold text-ink no-underline hover:underline', phone && 'min-h-11')}>{name}</button>
        {dep.isCritical && <CriticalChip className="ml-1.5" />}
        <div className="text-meta text-ink-muted">{[typeLabel(dep.dependencyType), editable && dep.description].filter(Boolean).join(' · ')}</div>
      </div>
      {editable && actions && (phone
        ? <ActionsMenu dep={dep} label={`Edit or delete dependency on ${name}`} actions={actions} />
        : <ActionButtons dep={dep} actions={actions} on={`on ${name}`} />)}
    </li>
  )
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Chip>Registered status: {service.status}</Chip>
        {repository && <a href={repository} target="_blank" rel="noopener noreferrer" className="text-meta text-indigo-700 underline hover:text-indigo-800">Repository</a>}
        <Link href="/services" className="text-meta text-indigo-700 underline hover:text-indigo-800">View Full Service</Link>
      </div>
      <div className="rounded-[10px] bg-[#EEF2FF] px-3.5 py-3 leading-[1.45]">
        <p className={cn('m-0 font-semibold text-indigo-900', phone ? 'text-body' : 'text-ui')}>{dependents.length} {dependents.length === 1 ? 'service depends' : 'services depend'} directly on {service.name}</p>
        <p className={cn('m-0 mt-0.5 text-indigo-700', phone ? 'text-meta' : 'text-ui')}>
          {dependents.length > 0 && dependents.length <= NAMES_IN_SENTENCE && `${joinNames(dependents.map((s) => s.name))}. `}Services further along aren&apos;t counted.
        </p>
      </div>
      <section>
        <h3 className={cn(SECTION_HEADING, 'mb-1.5')}>Depends on · {dependsOn.length}</h3>
        <ul className="m-0 list-none p-0">{dependsOn.map((dep) => row(dep, targetName(dep), true))}</ul>
      </section>
      <section>
        <h3 className={cn(SECTION_HEADING, 'mb-1.5')}>Used by · {usedBy.length}</h3>
        <ul className="m-0 list-none p-0">{usedBy.map((dep) => row(dep, sourceName(dep), false))}</ul>
      </section>
    </>
  )
}

export function ServicePanel({ service, allDependencies, phone, actions, onAdd, onOpenDependency, onClose }: {
  service: RegisteredService
  allDependencies: ServiceDependency[]
  phone: boolean
  actions: ChangeActions | null
  /** Null for people who can only read. */
  onAdd: ((serviceId: string, opener: HTMLElement | null) => void) | null
  onOpenDependency: (id: string) => void
  onClose: () => void
}) {
  const who = `${teamText(service.teamName)} · ${ownerText(service.owner)}`
  const details = <ServiceDetails service={service} allDependencies={allDependencies} phone={phone} actions={actions} onOpenDependency={onOpenDependency} />
  const add = onAdd && (
    <button type="button" aria-haspopup="dialog" onClick={(e) => onAdd(service.id, e.currentTarget)} className={buttonClass(phone ? 'primary' : 'plain', phone ? 'phone' : 'page', 'h-auto min-h-9 w-full whitespace-normal py-1.5')}>
      Add a dependency for {service.name}
    </button>
  )
  if (phone) {
    return <PhonePage title={service.name} onClose={onClose} footer={add}><p className="m-0 text-ui text-ink-muted">{who}</p>{details}</PhonePage>
  }
  return (
    <SidePanel label="Selected service" onClose={onClose} title={<><h2 className="m-0 text-section text-ink">{service.name}</h2><p className="m-0 mt-0.5 text-ui text-ink-muted">{who}</p></>}>
      {details}
      {add}
    </SidePanel>
  )
}

export function DependencyPanel({ dep, phone, actions, onOpenService, onClose }: {
  dep: ServiceDependency
  phone: boolean
  actions: ChangeActions | null
  onOpenService: (id: string) => void
  onClose: () => void
}) {
  const [source, target] = [sourceName(dep), targetName(dep)]
  const facts: [string, React.ReactNode][] = [
    ['Type', typeLabel(dep.dependencyType)],
    ['Critical', dep.isCritical ? <CriticalChip key="critical" /> : 'No'],
    ['Description', dep.description || 'No description'],
    ['Recorded by', dep.createdBy],
    ['Recorded on', dayText(dep.createdAt)],
    ['Last edited', isEdited(dep) ? dayText(dep.updatedAt) : 'Not edited'],
  ]
  const size = phone ? 'h-11 flex-1' : undefined
  const details = (
    <>
      <p className="m-0 leading-[1.5] text-slate-700">{source} depends on {target}.</p>
      <dl className="m-0 border-0 border-t border-solid border-[#F1F5F9]">
        {facts.map(([name, value]) => (
          <div key={name} className="flex justify-between gap-4 border-0 border-b border-solid border-[#F1F5F9] py-2.5">
            <dt className="shrink-0 text-ink-muted">{name}</dt>
            <dd className="m-0 min-w-0 text-right">{value}</dd>
          </div>
        ))}
      </dl>
      {actions && (
        <div className="flex gap-2">
          <button type="button" aria-haspopup="dialog" onClick={(e) => actions.onEdit(dep, e.currentTarget)} className={buttonClass('plain', 'page', size)}>Edit</button>
          <button type="button" aria-haspopup="dialog" onClick={(e) => actions.onDelete(dep, e.currentTarget)} className={buttonClass('plain', 'page', cn('text-red-700', size))}>Delete</button>
        </div>
      )}
      <div className="flex flex-wrap gap-4">
        <button type="button" onClick={() => onOpenService(dep.sourceServiceId)} className={cn(LINK, 'font-normal', phone && 'min-h-11')}>Open {source}</button>
        <button type="button" onClick={() => onOpenService(dep.targetServiceId)} className={cn(LINK, 'font-normal', phone && 'min-h-11')}>Open {target}</button>
      </div>
    </>
  )
  if (phone) return <PhonePage title={`${source} → ${target}`} onClose={onClose}>{details}</PhonePage>
  return (
    <SidePanel label="Selected dependency" onClose={onClose} title={<><p className="m-0 text-ui text-ink-muted">Dependency</p><h2 className="m-0 mt-0.5 text-section text-ink">{source} → {target}</h2></>}>
      {details}
    </SidePanel>
  )
}

/** Every dependency of the loop, so the person can see what breaking it takes. */
export function LoopPanel({ loop, phone, onDelete }: { loop: Loop; phone: boolean; onDelete: ChangeActions['onDelete'] | null }) {
  return (
    <aside aria-label="Dependencies in the loop" className={cn(PANEL, phone && 'max-w-none flex-none self-stretch')}>
      <h2 className="m-0 text-body font-semibold text-ink">Dependencies in the loop</h2>
      <p className="m-0 leading-[1.5] text-ink-muted">Delete every dependency between one pair to break the loop. Editing one can&apos;t, because its services stay the same. DevControl then checks again and shows any other loop it finds.</p>
      <ul className="m-0 list-none p-0">
        {loop.dependencies.map((dep, i) => (
          <li key={dep.id} className="flex items-center gap-2 border-0 border-b border-solid border-[#F1F5F9] py-2 last:border-b-0">
            <div className="min-w-0 flex-1">
              <b className="font-semibold">{sourceName(dep)}</b> → <b className="font-semibold">{targetName(dep)}</b>{dep.isCritical && <CriticalChip className="ml-1.5" />}
              <div className="text-meta text-ink-muted">{[typeLabel(dep.dependencyType), dep.description].filter(Boolean).join(' · ')}</div>
            </div>
            {onDelete && <button type="button" aria-label={`Delete dependency ${i + 1} in the loop`} onClick={(e) => onDelete(dep, e.currentTarget)} className={ICON_BUTTON}><Icon name="trash" size={15} /></button>}
          </li>
        ))}
      </ul>
      {loop.multiple.map((pair) => (
        <p key={`${pair.source}>${pair.target}`} className="m-0 rounded-lg bg-[#FFFBEB] px-3 py-2.5 leading-[1.5] text-amber-900">{multipleText(pair)}</p>
      ))}
    </aside>
  )
}

/** For a screen reader and the exports: "orders-service → ... → orders-service". */
export const loopPath = (loop: Loop) => [...loop.services, loop.services[0]].map((s) => s.name).join(' → ')

export const servicesAndDependencies = (services: number, dependencies: number) =>
  `${plural(services, 'service', 'services')}, ${plural(dependencies, 'dependency', 'dependencies')}`
