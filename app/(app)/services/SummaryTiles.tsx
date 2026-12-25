'use client'

import Link from 'next/link'
import { AlertTriangle, DollarSign, Layers, LayoutGrid, Tag, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { APP_CARD } from '@/components/ui/app-card'
import type { AWSServicesStats, ServicesCoverage } from '@/lib/services/aws-services.service'
import type { CostSummary } from '@/lib/types'
import { billedThroughInPeriod, formatUsd, LATEST_DAYS_REPORTING, monthStateOf, NO_BILLED_DAYS_YET, shortDay } from '../costs/cost-display'
import { ComingSoonTag } from './ComingSoonTag'
import { inventoryGap, resourcesScopeCaption } from './coverage'
import { NO_OWNER_TAG_LABEL } from './ownership'
import { LAYOUT, TAP, TONE } from './redesignTone'

export interface StatsState { loading: boolean; unavailable: boolean; stats: AWSServicesStats | undefined }
export interface RegisteredState { loading: boolean; error: boolean; count: number | undefined }
export interface SpendState { loading: boolean; error: boolean; summary: CostSummary | undefined }

export const SPEND_UNAVAILABLE_TEXT = 'Cost data not available yet'

/** "…" while loading, "—" when the request failed or the field is missing: never 0. */
function kpi(n: number | undefined, { loading, unavailable }: { loading: boolean; unavailable: boolean }): string {
  if (loading) return '…'
  if (unavailable || typeof n !== 'number') return '—'
  return n.toLocaleString('en-US')
}

/**
 * The spend tile (Q17): only billed AWS Cost Explorer month-to-date spend.
 * Anything else (an inventory estimate, unavailable, an error) is "Cost data
 * not available yet": the estimate is never shown here. The month's state
 * decides the rest: no billed days yet is "—" (never $0.00); while the latest
 * days are still updating the tile says so; "billed through" is only Cost
 * Explorer's own evidence inside this month's period, never a calendar day of
 * another month (DAY1-D8).
 */
export function describeServicesSpend({ loading, error, summary }: SpendState):
  | { kind: 'loading' }
  | { kind: 'billed'; value: string; notes: string[] }
  | { kind: 'no_billed_days'; notes: string[] }
  | { kind: 'unavailable' } {
  if (loading) return { kind: 'loading' }
  const section = summary?.spend
  if (error || !section?.data || (section.state !== 'available' && section.state !== 'partial')) return { kind: 'unavailable' }
  if (section.provenance !== 'actual' || section.data.basis !== 'billed_month_to_date') return { kind: 'unavailable' }
  const state = monthStateOf(section)
  if (state === 'no_billed_days_yet') return { kind: 'no_billed_days', notes: ['whole account', 'from Cost Explorer', NO_BILLED_DAYS_YET] }
  const amount = section.data.amount
  if (amount === null || (state !== 'latest_days_updating' && state !== 'month_to_date')) return { kind: 'unavailable' }
  const notes = ['whole account', 'billed, from Cost Explorer']
  const through = billedThroughInPeriod(section)
  if (state === 'latest_days_updating') notes.push(LATEST_DAYS_REPORTING)
  else if (through) notes.push(`billed through ${shortDay(through)}`)
  if (section.state === 'partial') notes.push('partial data')
  return { kind: 'billed', value: formatUsd(amount), notes }
}

/**
 * The Needs attention tile's caption: "7 resources with no flagged issues",
 * "1 resource with no flagged issues". `shown` is the tile's own count text
 * ("…" loading, "—" unknown), which reads as plural.
 */
export function noFlaggedIssuesCaption(shown: string): string {
  return `${shown} ${shown === '1' ? 'resource' : 'resources'} with no flagged issues`
}

export const CONNECT_ACCOUNT_TEXT = 'Connect an AWS account'
export const NOT_SCANNED_TEXT = 'Not scanned yet'

const LINK = 'text-violet-700 hover:underline'

/** Why there is no count: a link to connect an account, or "Not scanned yet". */
function GapCaption({ gap, linkClass, textClass }: { gap: 'no-account' | 'not-scanned'; linkClass: string; textClass: string }) {
  return gap === 'no-account'
    ? <p className="m-0 text-meta"><Link href="/connect-aws" className={linkClass}>{CONNECT_ACCOUNT_TEXT}</Link></p>
    : <p className={textClass}>{NOT_SCANNED_TEXT}</p>
}

/** The redesign's tile (locked mock): the shared card frame, a small icon on the label, 30 px values (26 on a phone). */
function RedesignTile({ label, value, tone, aside, icon: Icon, className, children }: TileProps & { icon: LucideIcon }) {
  return (
    <div className={cn(APP_CARD, 'flex min-w-0 flex-col gap-1 bg-card p-3.5 sm:gap-1.5 sm:px-5 sm:py-[18px]', className)}>
      <h2 className={cn('m-0 flex items-center gap-1.5 text-label uppercase tracking-[0.04em]', TONE.muted)}><Icon size={14} aria-hidden="true" className="shrink-0" />{label}</h2>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <p className={cn('m-0 text-kpi tabular-nums app-kpi-tile', tone === 'danger' ? TONE.danger : tone === 'unmeasured' ? TONE.muted : TONE.ink)}>{value}</p>
        {/* The scope beside the count (V2-20). */}
        {aside && <span data-testid="attention-scope" className={cn('text-meta', TONE.muted)}>{aside}</span>}
      </div>
      {children}
    </div>
  )
}

/** "View all {n} →" on a tile: its own line, 44 px tall on a phone. */
function ViewAll({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={cn('inline-flex min-h-11 items-center self-start text-meta font-semibold sm:min-h-8', TONE.link, TONE.focus)}>
      View all {count.toLocaleString('en-US')} →
    </button>
  )
}

interface TileProps { label: string; value: string; tone?: 'danger' | 'unmeasured'; aside?: string | null; className?: string; children?: React.ReactNode }

function Tile({ icon, ...tile }: TileProps & { /** The redesign's label icon; absent: today's tile. */ icon?: LucideIcon }) {
  if (icon) return <RedesignTile icon={icon} {...tile} />
  const { label, value, tone, children } = tile
  const kpi = <p className={`m-0 text-kpi tabular-nums leading-none ${tone === 'danger' ? 'text-red-700' : tone === 'unmeasured' ? 'text-ink-muted' : 'text-slate-900'}`}>{value}</p>
  return (
    <div className={`bg-white rounded-xl p-4 border flex flex-col gap-1.5 ${tone === 'danger' ? 'border-red-200' : 'border-slate-200'}`}>
      <h2 className="m-0 text-label uppercase tracking-[0.04em] text-slate-700">{label}</h2>
      {kpi}
      {children}
    </div>
  )
}

/** The Services redesign's captions (PR 3b, redesignModel); absent: today's tiles. */
export interface RedesignTiles {
  /** V2-20, next to the Needs attention count. */
  attentionScope: string | null
  /** S21 / S21b (flagged) or today's scope. */
  resourcesScope: string | null
  /** V2-21. */
  resourcesEarlier: string | null
}

const SEVERITY_CHIPS = [
  { key: 'critical', label: 'Critical', className: 'bg-red-50 text-red-800' },
  { key: 'high',     label: 'High',     className: 'bg-orange-50 text-orange-800' },
  { key: 'medium',   label: 'Medium',   className: 'bg-amber-50 text-ink-warning-strong' },
  { key: 'low',      label: 'Low',      className: 'bg-slate-100 text-slate-700' },
] as const

/** The five tiles (Q11): Needs attention, Unowned, Resources, Services, AWS spend. */
export function SummaryTiles({ stats: statsState, coverage, registered, spend, onShowUnowned, onShowNeedsAttention, redesign, notConnected = false }: {
  stats: StatsState
  /**
   * No AWS account connected (PR2, the redesign only): the inventory and spend tiles are label and "—" with
   * nothing under them; Services keeps its real registered count.
   */
  notConnected?: boolean
  /** The Services redesign (PR 3b): scope captions from the server's fields, and no Coming soon tags. */
  redesign?: RedesignTiles
  coverage: ServicesCoverage | undefined
  registered: RegisteredState
  spend: SpendState
  /** "Show them" ("View all N →" in the redesign): All resources with Show = Unowned. */
  onShowUnowned?: () => void
  /** The redesign's "View all N →" on Needs attention: All resources with Show = Needs attention. */
  onShowNeedsAttention?: () => void
}) {
  const { stats } = statsState
  const ownership = stats?.ownership
  const readable = ownership ? ownership.owned + ownership.unowned : 0
  const unownedPercent = ownership && readable > 0 ? Math.round((ownership.unowned / readable) * 100) : null
  const bySeverity = stats?.attention_by_severity
  const scope = redesign ? redesign.resourcesScope : resourcesScopeCaption(coverage)
  const spendView = describeServicesSpend(spend)
  // With no account, or no scan yet, a 0 would read as "scanned, nothing
  // found": the inventory tiles show "—" and say why instead.
  const gap = statsState.loading ? null : inventoryGap(coverage, stats?.total)
  const count = (n: number | undefined) => (gap ? '—' : kpi(n, statsState))
  const unownedLabel = redesign ? NO_OWNER_TAG_LABEL : 'Unowned'
  // Red only when something is flagged.
  const flagged = !notConnected && !gap && !statsState.loading && !statsState.unavailable && (stats?.needs_attention ?? 0) > 0

  const icon = (i: LucideIcon) => (redesign ? i : undefined)
  // The redesign: 2 columns on a phone with spend across both, 5 equal-height tiles from lg.
  const grid = redesign ? cn(LAYOUT.section, 'grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-5') : 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 mb-6'
  const spendClass = redesign ? 'col-span-2 lg:col-span-1' : undefined
  const linkClass = redesign ? cn(TONE.link, TAP) : LINK
  const caption = redesign ? cn('m-0 text-meta', TONE.muted) : 'm-0 text-meta text-slate-600'

  const servicesTile = (
    <Tile icon={icon(LayoutGrid)} label="Services" value={kpi(registered.count, { loading: registered.loading, unavailable: registered.error })}>
      <p className={caption}>
        registered{!redesign && stats?.mapped_to_service === 0 && stats.total > 0 && <> · resources not mapped to services yet <ComingSoonTag /></>}
      </p>
    </Tile>
  )

  if (notConnected) {
    return (
      <section aria-label="Summary" className={grid}>
        <Tile icon={icon(AlertTriangle)} label="Needs attention" value="—" tone="unmeasured" />
        <Tile icon={icon(Tag)} label={unownedLabel} value="—" tone="unmeasured" />
        <Tile icon={icon(Layers)} label="Resources" value="—" tone="unmeasured" />
        {servicesTile}
        <Tile icon={icon(DollarSign)} className={spendClass} label="AWS spend, month to date" value="—" tone="unmeasured" />
      </section>
    )
  }

  return (
    <section aria-label="Summary" className={grid}>
      <Tile icon={icon(AlertTriangle)} label="Needs attention" value={count(stats?.needs_attention)} tone={flagged ? 'danger' : undefined} aside={redesign && flagged ? redesign.attentionScope : null}>
        {bySeverity && flagged && (
          <ul aria-label="Needs attention by severity" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
            {SEVERITY_CHIPS.filter((s) => bySeverity[s.key] > 0).map((s) => (
              <li key={s.key} className={`rounded px-2 py-0.5 text-label ${s.className}`}>{bySeverity[s.key]} {s.label}</li>
            ))}
          </ul>
        )}
        <p className={caption}>{noFlaggedIssuesCaption(count(stats?.healthy))}</p>
        {gap && <GapCaption gap={gap} linkClass={linkClass} textClass={caption} />}
        {redesign && flagged && onShowNeedsAttention && <ViewAll count={stats!.needs_attention} onClick={onShowNeedsAttention} />}
      </Tile>

      <Tile icon={icon(Tag)} label={unownedLabel} value={count(ownership?.unowned)}>
        {gap && <GapCaption gap={gap} linkClass={linkClass} textClass={caption} />}
        {!gap && unownedPercent !== null && !statsState.loading && (
          <p className={caption}>
            {unownedPercent}% of resources whose tags we could read have neither an Owner nor a Team tag
            {!redesign && onShowUnowned && (ownership?.unowned ?? 0) > 0 && (
              <> · <button type="button" onClick={onShowUnowned} className="font-semibold text-violet-700 hover:underline">Show them</button></>
            )}
          </p>
        )}
        {redesign && !gap && !statsState.loading && !statsState.unavailable && onShowUnowned && ownership && ownership.unowned > 0 && (
          <ViewAll count={ownership.unowned} onClick={onShowUnowned} />
        )}
      </Tile>

      <Tile icon={icon(Layers)} label="Resources" value={count(stats?.total)}>
        {gap && <GapCaption gap={gap} linkClass={linkClass} textClass={caption} />}
        {!gap && scope && <p className={caption}>{scope}</p>}
        {!gap && redesign?.resourcesEarlier && <p data-testid="resources-earlier" className={caption}>{redesign.resourcesEarlier}</p>}
      </Tile>

      {servicesTile}

      <Tile icon={icon(DollarSign)} className={spendClass} label="AWS spend, month to date" value={spendView.kind === 'loading' ? '…' : spendView.kind === 'billed' ? spendView.value : '—'}>
        {(spendView.kind === 'billed' || spendView.kind === 'no_billed_days') && (
          <p className={caption}>{spendView.notes.join(' · ')}{!redesign && <> · per service <ComingSoonTag /></>}</p>
        )}
        {spendView.kind === 'unavailable' && (
          <p className={caption}>
            {SPEND_UNAVAILABLE_TEXT} · <Link href="/costs" className={linkClass}>Costs</Link>
          </p>
        )}
      </Tile>
    </section>
  )
}
