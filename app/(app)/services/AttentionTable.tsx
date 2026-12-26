'use client'

import { Fragment, useState } from 'react'
import Link from 'next/link'
import { CheckCircle2, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils'
import { APP_CARD } from '@/components/ui/app-card'
import type { AWSService, AWSServicesPage } from '@/lib/services/aws-services.service'
import { SeverityBadge } from '@/components/ui/severity-badge'
import { TYPE_DISPLAY } from './resourceTypes'
import { NO_OWNER_TAG_LABEL, TEAM_TAG_ONLY_LABEL, ownerDisplay } from './ownership'
import { timeAgo } from './coverage'
import { UnknownOwnerTip } from './UnknownOwnerTip'
import { ATTENTION_DEFINITION, REDESIGN_COPY, dayText, type FormerHome } from './redesignModel'
import { fromEarlierScanSuffix } from './allResources'
import { NotCountedNote } from './NotCountedNote'
import { LAYOUT, TAP } from './redesignTone'

/** Redesign (PR 3b) phone layout: each row a stacked block with its labels, so the list never scrolls sideways. */
export const PHONE_TABLE = 'max-sm:block'
export const PHONE_ROW = 'max-sm:block max-sm:py-2.5'
/** The label and its value share a text baseline. */
export const PHONE_CELL = 'max-sm:flex max-sm:items-baseline max-sm:min-w-0 max-sm:gap-3 max-sm:whitespace-normal max-sm:px-4 max-sm:py-1 max-sm:text-left max-sm:before:w-20 max-sm:before:shrink-0 max-sm:before:text-ink-muted max-sm:before:content-[attr(data-label)]'

/** Rows in the compact table (Q18): the server's order, severity then name. */
export const ATTENTION_ROWS = 6

/** The V2 page without the redesign keeps this text (flag-off unchanged); the redesign shows ATTENTION_DEFINITION (PR 3d-2, D4). */
export const ATTENTION_DESCRIPTION = 'Critical and high findings, high-severity cost recommendations, stopped or failed resources'

export type AttentionState =
  | { status: 'loading' }
  | { status: 'error'; retry: () => void }
  | { status: 'ready'; page: AWSServicesPage }

export const SEVERITY_LABEL: Record<string, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' }

// The lifecycle state as the list reports it, without calling anything healthy.
export const STATUS_LABEL: Record<AWSService['status'], string> = {
  healthy: 'Not stopped or failed',
  warning: 'Stopped or degraded',
  critical: 'Failed or terminated',
  unknown: 'Not read',
}

const OWNERSHIP_LABEL: Record<string, string> = { owned: 'Owned', unowned: 'Unowned', unknown: 'Unknown · tags unreadable' }

export function typeLabel(type: string) {
  return TYPE_DISPLAY[type] ?? type?.toUpperCase() ?? '—'
}

/**
 * The owner, as S1-C labels it. withTeam: the team follows the owner
 * ("{owner} · {team}", "No Owner tag · {team}"); tables with their own Team
 * column pass false, so the team is shown once.
 */
export function OwnerCell({ row, withTeam = true, explainUnknown = false, redesign = false }: { row: AWSService; withTeam?: boolean; explainUnknown?: boolean; redesign?: boolean }) {
  const owner = ownerDisplay(row)
  // The redesign's labels (in-app polish): "No owner tag" and "Team tag only"; the legacy page keeps its own.
  const teamOnly = redesign ? TEAM_TAG_ONLY_LABEL : 'No Owner tag'
  switch (owner.kind) {
    case 'unowned':
      return <span className="rounded px-2 py-0.5 text-label bg-orange-50 text-orange-900">{redesign ? NO_OWNER_TAG_LABEL : 'Unowned'}</span>
    case 'unknown':
      // The redesign explains Unknown vs Unowned in a tooltip (V2-50).
      if (explainUnknown) return <UnknownOwnerTip label={owner.label} />
      return <span className="rounded px-2 py-0.5 text-label bg-slate-100 text-slate-700">{owner.label}</span>
    case 'owner':
      return <span className="text-slate-700">{owner.label}{withTeam && owner.team ? ` · ${owner.team}` : ''}</span>
    case 'team-only':
      return <span className="text-slate-700">{withTeam ? `${teamOnly} · ${owner.team}` : teamOnly}</span>
    default:
      return <span className="text-slate-600">—</span>
  }
}

/** A row's environment: "Untagged" only when its tags were read; "—" when they could not be. */
export function environmentLabel(row: AWSService): string {
  return row.environment ?? (row.ownership === 'unknown' ? '—' : 'Untagged')
}

/** "Oct 22, 1:00 PM (2 h ago)": when a discovery last listed the resource. */
export function lastSeenText(iso: string, now: number): string {
  return `${new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} (${timeAgo(iso, now)})`
}

/** The expanded row (Q5): fields the list already returned. Nothing is fetched. */
export function Details({ row, redesign = false }: { row: AWSService; redesign?: boolean }) {
  const [now] = useState(() => Date.now())
  const owner = ownerDisplay(row)
  // The redesign names the same states as its row chips (in-app polish).
  const unownedLabel = redesign ? NO_OWNER_TAG_LABEL : 'Unowned'
  const items: [string, string][] = [
    ['Issue', row.reason ?? '—'],
    ['Resource', row.name],
    ['Type', typeLabel(row.type)],
    ['Region', row.aws_region ?? '—'],
    ['Environment', environmentLabel(row)],
    ['Owner', owner.kind === 'owner' ? owner.label : owner.kind === 'team-only' ? (redesign ? TEAM_TAG_ONLY_LABEL : 'No Owner tag') : owner.kind === 'unowned' ? unownedLabel : owner.label],
    ['Team', owner.kind === 'unknown' ? '—' : row.team ?? '—'],
    ['Ownership', row.ownership === 'unowned' ? unownedLabel : row.ownership ? OWNERSHIP_LABEL[row.ownership] : '—'],
    ['Last seen', row.last_seen_at ? lastSeenText(row.last_seen_at, now) : '—'],
    ['Lifecycle state', STATUS_LABEL[row.status] ?? '—'],
  ]
  return (
    <dl className="m-0 grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-3 text-ui">
      {items.map(([term, value]) => (
        <div key={term} className="min-w-0">
          <dt className="text-label uppercase tracking-[0.04em] text-slate-600">{term}</dt>
          {/* Multi-region PR-6 (N-4, founder Q6): the row's not-counted note under the Issue, as on the row. */}
          <dd className="m-0 break-words text-slate-900">{term === 'Issue' ? <>{value}<NotCountedNote row={row} /></> : value}</dd>
        </div>
      ))}
    </dl>
  )
}

// aria-controls names the detail row only while it is in the DOM.
function Action({ row, expanded, onToggle, detailsId, redesign }: { row: AWSService; expanded: boolean; onToggle: () => void; detailsId: string; redesign: boolean }) {
  // No Fix in Phase 1 (Q4): a cost recommendation is reviewed on its own page.
  if (row.attention_cause === 'cost_recommendation') {
    return (
      <Link href="/cost-optimization" aria-label={`Review ${row.name}`} className={cn('inline-flex items-center rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-label text-slate-700 no-underline hover:border-slate-300', redesign && 'max-sm:min-h-11')}>
        Review
      </Link>
    )
  }
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      aria-controls={expanded ? detailsId : undefined}
      aria-label={`${expanded ? 'Hide details' : 'View details'} for ${row.name}`}
      className={redesign
        // The padding is for the hover tint only: the negative margins keep the words on the Action label's line and edge.
        ? cn('-mx-2.5 -my-1 inline-flex items-center rounded-lg px-2.5 py-1 text-ui font-semibold text-violet-700 hover:bg-violet-50', TAP)
        : 'inline-flex items-center rounded-lg px-2.5 py-1 text-label text-violet-700 hover:bg-violet-50'}
    >
      {expanded ? 'Hide details' : 'View details'}
    </button>
  )
}

/**
 * What needs attention: the first six resources that need attention, across
 * the organization (no filters), in the server's order. "View all N" opens the
 * full list below with Needs attention selected.
 */
export function AttentionTable({ state, totalResources, onViewAll, onShowAll, redesign }: {
  state: AttentionState
  /** /stats' total, for the empty state's sentence; undefined when unknown. */
  totalResources: number | undefined
  onViewAll: () => void
  onShowAll: () => void
  /**
   * The Services redesign (PR 3b): "{n} resources need attention" (S7) in the
   * heading, the Unknown tooltip (V2-50), and a stacked phone layout.
   */
  redesign?: {
    needsAttention: number | undefined
    /** PR 3c (HR-S19): the former home region (flag off): its rows read "{r} · last checked {date}". */
    formerHome?: FormerHome | null
    /** The page's clock, for HR-S19's date (the shared helper's year rule). */
    now: number
  }
}) {
  // HR-S19 "{r} · last checked {date}": the suffix on its own line, so the column stays narrow.
  const regionText = (row: AWSService) => {
    const former = redesign?.formerHome
    if (redesign && former && row.aws_region === former.region && row.last_seen_at) {
      return <>{row.aws_region}<span data-testid="former-home-checked" className="block whitespace-normal font-sans text-meta"> · last checked {dayText(row.last_seen_at, redesign.now)}</span></>
    }
    return row.aws_region ?? '—'
  }
  const [expanded, setExpanded] = useState<string | null>(null)
  const ph = (base: string, phone: string) => (redesign ? cn(base, LAYOUT.cell, phone) : base)
  const total = state.status === 'ready' ? state.page.pagination.total : null
  // Default-on PR-1 (FD-1): how many of the rows "View all" opens are from an earlier scan (the server's count, same set).
  const fromEarlier = state.status === 'ready' ? state.page.counts.from_earlier_scan ?? 0 : 0

  let body: React.ReactNode
  if (state.status === 'loading') {
    body = <p role="status" className="m-0 px-5 py-6 text-ui text-slate-600">Loading resources…</p>
  } else if (state.status === 'error') {
    body = (
      <div role="alert" className="px-5 py-8 text-center">
        <p className="text-ui font-semibold text-slate-900 mb-1">The resource list could not be loaded</p>
        <p className="text-meta text-slate-600 mb-4 leading-relaxed">This is a loading error, not an empty result.</p>
        <button type="button" onClick={state.retry} className={cn('bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 px-4 py-2 rounded-lg text-label cursor-pointer inline-flex items-center gap-1.5', redesign && 'max-sm:min-h-11')}>
          <RefreshCw size={13} aria-hidden="true" /> Try again
        </button>
      </div>
    )
  } else if (state.page.services.length === 0) {
    const n = totalResources
    body = (
      <div className="px-5 py-8 text-center">
        <CheckCircle2 size={18} className="text-green-700 mx-auto mb-2" aria-hidden="true" />
        <p className="text-ui font-semibold text-slate-900 mb-1">Nothing needs attention right now</p>
        {typeof n === 'number' && (
          <p className="text-meta text-slate-600 mb-4 leading-relaxed">None of the {n} resource{n !== 1 ? 's have' : ' has'} a flagged issue.</p>
        )}
        <button type="button" onClick={onShowAll} className={cn('bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 px-4 py-2 rounded-lg text-label cursor-pointer', redesign && 'max-sm:min-h-11')}>
          Show all resources
        </button>
      </div>
    )
  } else {
    body = (
      <div className="overflow-x-auto">
        <table className={redesign ? cn('w-full text-ui', PHONE_TABLE) : 'w-full text-ui'}>
          <thead className={redesign ? 'max-sm:hidden' : undefined}>
            <tr className="border-b border-slate-100 bg-slate-50 text-left text-label uppercase tracking-[0.04em] text-slate-600">
              <th scope="col" className={ph('px-4 py-2.5', '')}>Severity</th>
              <th scope="col" className="px-3 py-2.5">Issue</th>
              <th scope="col" className="px-3 py-2.5">Resource</th>
              <th scope="col" className="px-3 py-2.5">Region</th>
              <th scope="col" className="px-3 py-2.5">Owner / team</th>
              <th scope="col" className={ph('px-4 py-2.5 text-right', '')}>Action</th>
            </tr>
          </thead>
          <tbody className={redesign ? 'max-sm:block' : undefined}>
            {state.page.services.map((row) => {
              const isOpen = expanded === row.id
              const detailsId = `attention-details-${row.id}`
              return (
                <Fragment key={row.id}>
                  <tr className={redesign ? cn('border-b border-slate-100 align-top last:border-b-0', PHONE_ROW) : 'border-b border-slate-100 align-middle'}>
                    <td className={ph('px-4 py-3 whitespace-nowrap', PHONE_CELL)} data-label={redesign ? 'Severity' : undefined}>
                      {row.priority_severity && <SeverityBadge severity={row.priority_severity} label={SEVERITY_LABEL[row.priority_severity]} />}
                    </td>
                    <td className={ph('px-3 py-3 min-w-[220px] text-slate-900', PHONE_CELL)} data-label={redesign ? 'Issue' : undefined}>
                      {/* Default-on PR-1 (FD-1, OD-5): a row from an earlier scan of a region not scanned now says so, so its issue never reads as current. */}
                      {row.from_earlier_scan
                        ? <span className="min-w-0">{row.reason ?? '—'}<span data-testid="from-earlier-scan" className="block text-meta text-slate-600">{REDESIGN_COPY.fromEarlier}</span></span>
                        : row.reason ?? '—'}
                    </td>
                    <td className={ph('px-3 py-3 whitespace-nowrap', PHONE_CELL)} data-label={redesign ? 'Resource' : undefined}>
                      <span className="font-medium text-slate-900">{row.name}</span>{' '}
                      <span className="text-meta text-slate-600">{typeLabel(row.type)}</span>
                    </td>
                    <td className={ph('px-3 py-3 whitespace-nowrap font-mono text-meta text-slate-700', PHONE_CELL)} data-label={redesign ? 'Region' : undefined}>{regionText(row)}</td>
                    <td className={ph('px-3 py-3 whitespace-nowrap', PHONE_CELL)} data-label={redesign ? 'Owner' : undefined}><OwnerCell row={row} explainUnknown={!!redesign} redesign={!!redesign} /></td>
                    <td className={ph('px-4 py-3 text-right whitespace-nowrap', PHONE_CELL)} data-label={redesign ? 'Action' : undefined}>
                      <Action redesign={!!redesign} row={row} expanded={isOpen} detailsId={detailsId} onToggle={() => setExpanded(isOpen ? null : row.id)} />
                    </td>
                  </tr>
                  {isOpen && (
                    <tr id={detailsId} className={redesign ? 'border-b border-slate-100 bg-slate-50 max-sm:block' : 'border-b border-slate-100 bg-slate-50'}>
                      <td colSpan={6} className={ph('px-4 py-4', 'max-sm:block')}><Details row={row} redesign={!!redesign} /></td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  return (
    <section aria-labelledby="attention-heading" className={redesign ? cn(APP_CARD, LAYOUT.section, 'bg-white overflow-hidden') : 'bg-white rounded-xl border border-slate-200 overflow-hidden mb-6'}>
      <div className={redesign ? cn('flex flex-wrap items-baseline gap-x-4 gap-y-1 border-slate-100', LAYOUT.cardHeader) : 'flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-100 px-4 py-3.5'}>
        <h2 id="attention-heading" className="m-0 text-section text-slate-900">What needs attention</h2>
        {redesign && typeof redesign.needsAttention === 'number' && redesign.needsAttention > 0 && (
          <span data-testid="attention-count" className="text-ui font-semibold text-slate-900 max-sm:basis-full">
            {redesign.needsAttention.toLocaleString('en-US')} {redesign.needsAttention === 1 ? 'resource needs' : 'resources need'} attention
          </span>
        )}
        {!redesign && <span className="text-ui text-slate-600">{ATTENTION_DESCRIPTION}</span>}
        {/* The redesign: beside the count, so the definition has a line of its own; on a phone, below the definition. */}
        {total !== null && total > 0 && (
          <button type="button" onClick={onViewAll} className={redesign
            ? 'ml-auto text-ui font-semibold text-violet-700 hover:underline max-sm:order-last max-sm:ml-0 max-sm:min-h-11'
            : 'ml-auto text-ui font-semibold text-violet-700 hover:underline'}>
            View all {total}{fromEarlierScanSuffix(fromEarlier)} →
          </button>
        )}
        {redesign && <span className="basis-full text-ui text-slate-600">{ATTENTION_DEFINITION}</span>}
      </div>
      {body}
    </section>
  )
}
