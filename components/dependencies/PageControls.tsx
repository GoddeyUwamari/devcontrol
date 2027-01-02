'use client'

import { useEffect, useRef, useState } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { cn } from '@/lib/utils'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Icon } from './icons'
import { dependencyCount, DEPENDENCY_TYPES, TYPE_LABELS, type PageFilters } from './model'
import { buttonClass, ICON_BUTTON } from './ui'
import type { DependencyType } from '@/lib/types'

/** A tab list with the arrow keys, Home and End. `panelId` names the one area below that the tabs change. */
export function Tabs<T extends string>({ label, tabs, value, onChange, panelId, look }: {
  label: string
  tabs: { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
  panelId: string
  look: 'switch' | 'phone-switch' | 'underline'
}) {
  const list = useRef<HTMLDivElement>(null)
  const onKeyDown = (event: React.KeyboardEvent) => {
    const at = tabs.findIndex((t) => t.value === value)
    const to = { ArrowRight: (at + 1) % tabs.length, ArrowLeft: (at - 1 + tabs.length) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key]
    if (to === undefined) return
    event.preventDefault()
    onChange(tabs[to].value)
    list.current?.querySelectorAll<HTMLElement>('[role=tab]')[to]?.focus()
  }
  return (
    <div
      ref={list}
      role="tablist"
      aria-label={label}
      onKeyDown={onKeyDown}
      className={look === 'underline' ? 'flex gap-5' : cn('flex bg-[#F1F5F9] p-[3px]', look === 'phone-switch' ? 'min-w-0 flex-1 rounded-[10px]' : 'rounded-lg')}
    >
      {tabs.map((tab) => {
        const selected = tab.value === value
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={panelId}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(tab.value)}
            className={cn(
              'cursor-pointer border-0 text-ui font-medium',
              look === 'underline'
                ? cn('h-9 border-b-2 border-solid bg-transparent p-0 max-md:h-11', selected ? 'border-[#4F46E5] text-ink' : 'border-transparent text-ink-muted')
                : cn(look === 'phone-switch' ? 'h-[38px] flex-1 rounded-lg' : 'h-[30px] rounded-md px-3.5', selected ? 'bg-white text-ink shadow-[0_1px_2px_rgba(15,23,42,.08)]' : 'bg-transparent text-ink-muted'),
            )}
          >
            {tab.label}
          </button>
        )
      })}
    </div>
  )
}

const SEARCH_DELAY_MS = 150

/** Keeps what is being typed here; the page's link, and so the results, follow a moment later. */
export function SearchField({ value, onChange, label, placeholder, className }: {
  value: string
  onChange: (value: string) => void
  label: string
  placeholder: string
  className?: string
}) {
  const [text, setText] = useState(value)
  const [seen, setSeen] = useState(value)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  // Changed by something else: Clear, or the browser's Back.
  if (value !== seen) {
    setSeen(value)
    setText(value)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <label className={cn('flex min-w-0 items-center gap-2 rounded-lg border border-solid border-[#CBD5E1] bg-white px-2.5 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[#4F46E5]', className)}>
      <Icon name="search" className="shrink-0 text-ink-muted" />
      <input
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={text}
        onChange={(event) => {
          const next = event.target.value
          setText(next)
          clearTimeout(timer.current)
          timer.current = setTimeout(() => { setSeen(next); onChange(next) }, SEARCH_DELAY_MS)
        }}
        className="h-full w-full min-w-0 flex-1 border-0 bg-transparent p-0 text-ui text-ink outline-none placeholder:text-ink-muted"
      />
    </label>
  )
}

const ALL = 'all'
const asType = (value: string) => (value === ALL ? null : value as DependencyType)

export function TypeMenu({ type, onChange }: { type: DependencyType | null; onChange: (type: DependencyType | null) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={buttonClass()}>Type: {type ? TYPE_LABELS[type] : 'All'}<Icon name="chevron" size={14} /></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuRadioGroup value={type ?? ALL} onValueChange={(value) => onChange(asType(value))}>
          <DropdownMenuRadioItem value={ALL}>All types</DropdownMenuRadioItem>
          {DEPENDENCY_TYPES.map((t) => <DropdownMenuRadioItem key={t} value={t}>{TYPE_LABELS[t]}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const ROW = 'flex min-h-11 cursor-pointer items-center gap-3 text-body text-ink'
const NO_CHOICE = { type: null, critical: false }
const MARK = 'm-0 size-[18px] shrink-0 accent-[#4F46E5]'

/** The phone's filters. Choices wait for the Show button, which says how many dependencies they leave; closing another way drops them. */
export function PhoneFilters({ filters, active, countFor, onChange }: {
  filters: PageFilters
  /** How many are on. */
  active: number
  countFor: (filters: PageFilters) => number
  onChange: (filters: Pick<PageFilters, 'type' | 'critical'>) => void
}) {
  const [chosen, setChosen] = useState<Pick<PageFilters, 'type' | 'critical'>>(NO_CHOICE)
  const { type, critical } = chosen
  return (
    <DialogPrimitive.Root onOpenChange={(open) => { if (open) setChosen({ type: filters.type, critical: filters.critical }) }}>
      <DialogPrimitive.Trigger asChild>
        <button type="button" className={buttonClass('plain', 'page', cn('h-11 rounded-[10px]', active > 0 && 'border-[#4F46E5] bg-[#EEF2FF] text-indigo-700'))}>
          Filters{active > 0 && ` · ${active}`}
        </button>
      </DialogPrimitive.Trigger>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-[rgba(15,23,42,.45)]" />
        <DialogPrimitive.Content aria-describedby={undefined} className="fixed inset-x-0 bottom-0 z-50 box-border flex max-h-[90dvh] flex-col gap-3 overflow-y-auto rounded-t-2xl bg-white px-4 pb-6 pt-4 text-ink outline-none">
          <div className="flex items-center justify-between">
            <DialogPrimitive.Title className="m-0 text-section">Filters</DialogPrimitive.Title>
            <DialogPrimitive.Close asChild><button type="button" aria-label="Close filters" className={ICON_BUTTON}><Icon name="close" size={18} /></button></DialogPrimitive.Close>
          </div>
          <fieldset className="m-0 border-0 p-0">
            <legend className="p-0 pb-1 text-meta font-semibold text-ink-muted">Type</legend>
            {[null, ...DEPENDENCY_TYPES].map((t) => (
              <label key={t ?? ALL} className={ROW}>
                <input type="radio" name="dependency-type" checked={type === t} onChange={() => setChosen({ type: t, critical })} className={MARK} />{t ? TYPE_LABELS[t] : 'All types'}
              </label>
            ))}
          </fieldset>
          <label className={cn(ROW, 'border-0 border-t border-solid border-[#E2E8F0] pt-2')}>
            <input type="checkbox" checked={critical} onChange={(event) => setChosen({ type, critical: event.target.checked })} className={MARK} />Critical only
          </label>
          <div className="flex gap-2.5">
            <button type="button" onClick={() => setChosen(NO_CHOICE)} className={buttonClass('plain', 'phone', 'flex-1')}>Clear</button>
            <DialogPrimitive.Close asChild><button type="button" onClick={() => { if (type !== filters.type || critical !== filters.critical) onChange(chosen) }} className={buttonClass('primary', 'phone', 'flex-[2]')}>Show {dependencyCount(countFor({ ...filters, ...chosen }))}</button></DialogPrimitive.Close>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
