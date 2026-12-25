'use client'

import { earlierRegionsOf, showsEarlierScanCopy } from '@/lib/multi-region/earlier-scan-copy'
import { PLAN_COUNT_COPY } from '@/lib/plan/plan-count-copy'
import { Fragment, useId, useState } from 'react'
import { CheckCircle2, Layers, RefreshCw, Scan, SearchX } from 'lucide-react'
import { cn } from '@/lib/utils'
import { APP_CARD } from '@/components/ui/app-card'
import type { AWSService, AWSServicesPage, ServicesCoverage } from '@/lib/services/aws-services.service'
import { SeverityBadge } from '@/components/ui/severity-badge'
import { RESOURCE_TYPE_CHIPS, TYPE_DISPLAY } from './resourceTypes'
import { Details, OwnerCell, SEVERITY_LABEL, environmentLabel, typeLabel } from './AttentionTable'
import { ComingSoonTag } from './ComingSoonTag'
import { NO_OWNER_TAG_LABEL } from './ownership'
import { resourcesScopeCaption, timeAgo } from './coverage'
import { allResourcesScope, REDESIGN_COPY, formerHomeOf } from './redesignModel'
import type { StatsState } from './SummaryTiles'
import {
  type AllResourcesFilters, type ShowFilter, MAX_SEARCH_LENGTH,
  countsAreNarrowed, filterMissTitle, filteredHeaderSuffix, hasActiveFilter, isPositiveEmpty, listHeaderCount, listedResourcesOf, planHeaderParts, planListLines, regionOptionLabel, showsNoFlaggedLine,
} from './allResources'
import type { PlanActions } from './usePlanActions'
import { NotCountedNote } from './NotCountedNote'
import { LAYOUT, TAP } from './redesignTone'

export type AllResourcesState =
  | { status: 'loading' }
  | { status: 'error'; retry: () => void }
  /** dimmed: the previous page, shown while the next one loads. */
  | { status: 'ready'; page: AWSServicesPage; dimmed: boolean }

const selectClass = 'w-full min-h-[34px] rounded-lg border border-slate-300 bg-white px-2.5 text-ui text-slate-900'
/** The redesign's: 36 px, 44 on a phone. */
const REDESIGN_CONTROL = 'w-full min-h-11 sm:min-h-9 rounded-lg border border-slate-200 bg-white px-2.5 text-ui text-slate-900'
const labelClass = 'flex flex-col gap-1 text-label font-medium text-slate-600'

/** A count for a Show option: "…" while loading, "—" when /stats failed, never 0 by default. */
function showCount(n: number | undefined, stats: StatsState): string {
  if (stats.loading) return '…'
  if (stats.unavailable || typeof n !== 'number') return '—'
  return String(n)
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function Row({ row, explainUnknown = false, redesign = false }: { row: AWSService; explainUnknown?: boolean; redesign?: boolean }) {
  const [open, setOpen] = useState(false)
  // "Last seen" is read against the time the row mounted.
  const [now] = useState(() => Date.now())
  const detailsId = `all-resources-details-${row.id}`
  const owner = row.ownership === 'unknown'
  const edge = (base: string) => (redesign ? cn(base, LAYOUT.cell) : base)
  return (
    <Fragment>
      <tr className={redesign ? 'border-b border-slate-100 align-top' : 'border-b border-slate-100 align-middle'}>
        <td className={edge('px-4 py-3')}>
          {/* "View details" always on its own line under the name. */}
          <div className="flex flex-col items-start gap-1">
          <span className="font-medium text-slate-900">{row.name}</span>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-controls={open ? detailsId : undefined}
            aria-label={`${open ? 'Hide details' : 'View details'} for ${row.name}`}
            className={cn('-ml-1.5 rounded px-1.5 py-0.5 text-label text-violet-700 hover:bg-violet-50', redesign && TAP)}
          >
            {open ? 'Hide details' : 'View details'}
          </button>
          </div>
        </td>
        <td className="px-3 py-3 whitespace-nowrap">
          <span className="rounded bg-slate-100 px-2 py-0.5 text-label text-slate-700">{typeLabel(row.type)}</span>
        </td>
        <td className="px-3 py-3 whitespace-nowrap font-mono text-meta text-slate-700">{row.aws_region ?? '—'}</td>
        <td className="px-3 py-3 whitespace-nowrap text-slate-700">{environmentLabel(row)}</td>
        <td className="px-3 py-3 whitespace-nowrap"><OwnerCell row={row} withTeam={false} explainUnknown={explainUnknown} redesign={redesign} /></td>
        <td className="px-3 py-3 whitespace-nowrap text-slate-700">{owner || !row.team ? <span className="text-slate-600">—</span> : row.team}</td>
        <td className="px-3 py-3 min-w-[200px]">
          {row.needs_attention ? (
            // One layout for every row: the chip, then the text on the same line, wrapping after it.
            <p className={redesign ? 'm-0 text-slate-900' : 'm-0 leading-6 text-slate-900'}>
              {row.priority_severity && <SeverityBadge className="mr-2 align-middle" severity={row.priority_severity} label={SEVERITY_LABEL[row.priority_severity]} />}
              {row.reason ?? '—'}
            </p>
          ) : <span className="text-slate-600">None flagged</span>}
          {/* RC-M1 (multi-region default-on PR-1, OD-5): a row of a region not scanned now says so (C-5). */}
          {/* Multi-region PR-6 (D4, D7, FD-2): else the server's one reason for leaving the row out of the plan count
              (D9: an earlier scan wins). One slot, so unmarked rows render byte for byte as before (useId paths). */}
          {row.from_earlier_scan ? <span data-testid="from-earlier-scan" className="block text-meta text-slate-600">{REDESIGN_COPY.fromEarlier}</span> : <NotCountedNote row={row} />}
        </td>
        <td className={edge('px-3 py-3 whitespace-nowrap text-slate-600')}>{row.last_seen_at ? timeAgo(row.last_seen_at, now) : '—'}</td>
      </tr>
      {open && (
        <tr id={detailsId} className="border-b border-slate-100 bg-slate-50">
          <td colSpan={8} className="px-4 py-4"><Details row={row} redesign={redesign} /></td>
        </tr>
      )}
    </Fragment>
  )
}

const PAGER_CLASS = 'px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-label text-slate-700 disabled:cursor-not-allowed disabled:opacity-50'
const ACTION_CLASS = 'whitespace-nowrap font-medium text-violet-700 underline'

/**
 * Multi-region PR-6 (MK-3, MK-4; locked render.tsx headerCount): the lines under the header, unfiltered
 * only. Held rows first, then rows not on the plan (D9, founder Q5). "Update billing" (Customer Portal)
 * only when allowed; "Upgrade to keep them current" only when Billing offers an upgrade and not held.
 */
function PlanListLines({ billingHold, notOnPlan, actions, redesign }: { billingHold: number; notOnPlan: number; actions: PlanActions | undefined; redesign: boolean }) {
  const line = cn('m-0 px-4 pt-2.5 pb-3 text-meta text-slate-600', redesign && 'sm:px-5')
  const action = cn(ACTION_CLASS, redesign && TAP)
  return (
    <>
      {/* The locked markup uses the one testid for both lines (render.tsx headerCount). */}
      {billingHold > 0 && (
        <p data-testid="not-on-plan-line" className={line}>
          {PLAN_COUNT_COPY.holdLine(billingHold)}
          {actions?.canUpdateBilling && <>{' '}<button type="button" data-action="open-customer-portal" onClick={actions.onUpdateBilling} disabled={actions.portalBusy} className={action}>{PLAN_COUNT_COPY.updateBilling}</button></>}
        </p>
      )}
      {notOnPlan > 0 && (
        <p data-testid="not-on-plan-line" className={line}>
          {PLAN_COUNT_COPY.listNotOnPlan(notOnPlan)}
          {actions?.showUpgradeLink && <>{' '}<a href="/settings/billing/upgrade" className={action}>{PLAN_COUNT_COPY.upgradeKeepCurrent}</a></>}
        </p>
      )}
    </>
  )
}

/**
 * All resources (Phase 1, PR S1-D): every resource of the organization, paged
 * and filtered by the server (S1-A's params), in the attention order. Replaces
 * the current page's two-section list when the redesign flag is on. Filters
 * are controlled by ServicesOverview, so the tiles and cards above can set them.
 */
export function AllResourcesTable({
  state, filters, searchInput, onSearchInput, onFilters, onClearFilters, onPage,
  stats, coverage, knownNoAccount, teamSelectRef, isDiscovering, onAutoDiscover, scanRunning = false, redesign = false, planActions,
}: {
  state: AllResourcesState
  filters: AllResourcesFilters
  searchInput: string
  onSearchInput: (value: string) => void
  onFilters: (change: Partial<AllResourcesFilters>) => void
  onClearFilters: () => void
  onPage: (page: number) => void
  stats: StatsState
  coverage: ServicesCoverage | undefined
  /** The page knows the organization has no AWS account (used while coverage is unknown). */
  knownNoAccount: boolean
  teamSelectRef: React.RefObject<HTMLSelectElement | null>
  isDiscovering: boolean
  onAutoDiscover: () => void
  /** A discovery scan is running on the server (M6 only): Auto Discover is disabled. */
  scanRunning?: boolean
  /**
   * The Services redesign (PR 3b): "{n} resources" for a flagged organization
   * (S23), no Group by control, "Scan now" (S38/S39) as a secondary button
   * (Scan now in the header is the only primary one), the Unknown tooltip.
   */
  redesign?: boolean
  /** Multi-region PR-6: what the held / not-on-plan lines may offer (usePlanActions); absent = nothing. */
  planActions?: PlanActions
}) {
  const ids = useId()
  const id = (name: string) => `${ids}-${name}`
  const statsData = stats.stats
  const home = coverage?.account.connected ? coverage.scope.home_region?.region ?? null : null
  // PR 3c (HR-S17): the former home region's option, redesign and flag off only.
  const formerHome = redesign ? formerHomeOf(coverage)?.region ?? null : null
  // Default-on PR-1 (C-8): the regions an earlier scan reached, not scanned now.
  const earlier = earlierRegionsOf(coverage).filter((e) => !e.former_home).map((e) => e.region)
  const teams = statsData?.teams
  const moreTeams = teams ? teams.total_teams - teams.all.length : 0
  const filtered = hasActiveFilter(filters)
  const narrowed = countsAreNarrowed(filters)
  const page = state.status === 'ready' ? state.page : null
  // Default-on PR-1: unfiltered, earlier-scan rows are listed but not counted in the header (D5);
  // with a filter, the header counts the listed rows and names the earlier-scan part (FD-3).
  const header = listHeaderCount(page, filters, showsEarlierScanCopy(coverage))
  const total = header?.total
  // The organization's total, only from loaded /stats: never a number from a failed or loading request.
  const orgTotal = !stats.loading && !stats.unavailable && typeof statsData?.total === 'number' ? statsData.total : undefined
  // Multi-region PR-6 (L-3, founder Q2): "anything listed?" reads every listed row, unfiltered (rows from an earlier
  // scan, kept from an earlier plan or held included), never the counted total; only from loaded /stats.
  const orgListed = !stats.loading && !stats.unavailable ? listedResourcesOf(statsData) : undefined
  const lines = planListLines(page, filters)

  const controlClass = redesign ? REDESIGN_CONTROL : selectClass
  const phoneTap = redesign ? 'max-sm:min-h-11' : ''

  const showOptions: { value: ShowFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'needs_attention', label: `Needs attention (${showCount(statsData?.needs_attention, stats)})` },
    // The redesign calls it "No owner tag" (in-app polish); the legacy page keeps "Unowned".
    { value: 'unowned', label: `${redesign ? NO_OWNER_TAG_LABEL : 'Unowned'} (${showCount(statsData?.ownership?.unowned, stats)})` },
    { value: 'unknown', label: `Owner unknown (${showCount(statsData?.ownership?.unknown, stats)})` },
  ]

  let body: React.ReactNode
  if (state.status === 'loading') {
    body = (
      <div role="status" className="px-7 py-12 text-center">
        <RefreshCw size={20} className="text-slate-500 mx-auto mb-3" aria-hidden="true" style={{ animation: 'spin 1s linear infinite' }} />
        <p className="text-ui text-slate-600 m-0">Loading resources…</p>
      </div>
    )
  } else if (state.status === 'error') {
    body = (
      <div className="px-5 py-10 text-center" role="alert">
        <p className="text-ui font-semibold text-slate-900 mb-1">The resource list could not be loaded</p>
        <p className="text-meta text-slate-600 mb-4 leading-relaxed">This is a loading error, not an empty result.</p>
        <button type="button" onClick={state.retry} className={cn('bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 px-4 py-2 rounded-lg text-label inline-flex items-center gap-1.5', phoneTap)}>
          <RefreshCw size={13} aria-hidden="true" /> Try again
        </button>
      </div>
    )
  } else if (state.page.pagination.total === 0) {
    // Review L-2: a counted 0 while rows are listed (kept from an earlier plan, held, from an earlier scan) would read as
    // "all 0 resources"; the sentences then take their existing no-number variants. Otherwise the counted total, as before.
    const n = orgTotal === 0 && (orgListed ?? 0) > 0 ? undefined : orgTotal
    const noAccount = coverage ? !coverage.account.connected : knownNoAccount
    // No resources at all (nothing listed, from loaded /stats): the no-filter states, whatever the filters.
    const unfilteredState = !filtered || orgListed === 0
    if (unfilteredState && noAccount) {
      body = (
        <div className="px-5 sm:px-12 py-12 text-center">
          <Layers size={22} className="text-slate-500 mx-auto mb-4" aria-hidden="true" />
          <p className="text-ui font-semibold text-slate-900 mb-1.5">No AWS account connected</p>
          <p className="text-ui text-slate-600 mb-6 leading-relaxed max-w-md mx-auto">Connect an AWS account with read-only access. DevControl lists the resources it discovers here.</p>
          <a href="/connect-aws" className={cn('bg-violet-600 hover:bg-violet-700 text-white px-6 py-2.5 rounded-lg text-ui font-semibold no-underline inline-flex items-center gap-2', phoneTap)}>
            Connect AWS account
          </a>
        </div>
      )
    } else if (unfilteredState) {
      body = (
        <div className="px-5 py-10 text-center">
          <Layers size={18} className="text-slate-500 mx-auto mb-3" aria-hidden="true" />
          <p className="text-ui font-semibold text-slate-900 mb-1">No resources discovered yet</p>
          {redesign ? (
            <>
              <p className="text-meta text-slate-600 mb-4 leading-relaxed">{REDESIGN_COPY.emptyListAction}</p>
              <button type="button" onClick={onAutoDiscover} disabled={isDiscovering || scanRunning} className="inline-flex max-sm:min-h-11 items-center gap-1.5 rounded-lg border border-border bg-card px-4 py-2 text-label text-ink hover:bg-muted disabled:cursor-not-allowed disabled:text-ink-muted dark:text-slate-100">
                <Scan size={13} aria-hidden="true" /> {isDiscovering || scanRunning ? REDESIGN_COPY.scanning : REDESIGN_COPY.scanNow}
              </button>
            </>
          ) : (
            <>
              <p className="text-meta text-slate-600 mb-4 leading-relaxed">Run Auto Discover to scan your connected account.</p>
              <button type="button" onClick={onAutoDiscover} disabled={isDiscovering || scanRunning} className="bg-violet-600 hover:bg-violet-700 text-white px-4 py-2 rounded-lg text-label inline-flex items-center gap-1.5">
                {scanRunning && !isDiscovering ? <><Scan size={13} aria-hidden="true" /> Scan running…</> : <><Scan size={13} aria-hidden="true" /> Auto Discover</>}
              </button>
            </>
          )}
        </div>
      )
    } else if (isPositiveEmpty(filters) && orgListed !== 0) {
      // The count only when /stats is loaded; otherwise the state without it.
      body = (
        <div className="px-5 py-10 text-center">
          <CheckCircle2 size={18} className="text-green-700 mx-auto mb-3" aria-hidden="true" />
          <p className={`text-ui font-semibold text-slate-900 ${typeof n === 'number' ? 'mb-1' : 'mb-4'}`}>Nothing needs attention right now</p>
          {typeof n === 'number' && <p className="text-meta text-slate-600 mb-4 leading-relaxed">None of the {n} resource{n !== 1 ? 's have' : ' has'} a flagged issue.</p>}
          <button type="button" onClick={onClearFilters} className={cn('bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 px-4 py-2 rounded-lg text-label', phoneTap)}>
            Show all resources
          </button>
        </div>
      )
    } else {
      body = (
        <div className="px-5 py-8 text-center">
          <SearchX size={18} className="text-slate-500 mx-auto mb-3" aria-hidden="true" />
          <p className="text-ui font-semibold text-slate-900 mb-1">{filterMissTitle(filters)}</p>
          <p className="text-meta text-slate-600 mb-4 leading-relaxed">
            {typeof n === 'number'
              ? `Try a different resource type, or clear filters to see all ${n} resource${n !== 1 ? 's' : ''}.`
              : 'Try a different resource type, or clear filters to see all resources.'}
          </p>
          <button type="button" onClick={onClearFilters} className={redesign ? 'max-sm:min-h-11 rounded-lg border border-border bg-card px-4 py-2 text-label text-ink hover:bg-muted dark:text-slate-100' : 'bg-violet-600 hover:bg-violet-700 text-white px-4 py-2 rounded-lg text-label'}>
            Clear filter
          </button>
        </div>
      )
    }
  } else {
    const { pagination } = state.page
    const first = Math.min((pagination.page - 1) * pagination.limit + 1, pagination.total)
    const last = Math.min(pagination.page * pagination.limit, pagination.total)
    body = (
      <div className={state.dimmed ? 'opacity-60' : ''}>
        {/* The table scrolls in its own box at phone width; the box is focusable for keyboard scrolling. */}
        <div role="region" aria-label="All resources table" tabIndex={0} className="overflow-x-auto focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500">
          <table className="w-full text-ui">
            <thead>
              <tr className="border-b border-slate-100 bg-slate-50 text-left text-label uppercase tracking-[0.04em] text-slate-600">
                {['Resource', 'Type', 'Region', 'Environment', 'Owner', 'Team', 'Issue', 'Last seen'].map((h) => (
                  <th key={h} scope="col" className={redesign ? cn('px-3 py-2.5 first:px-4 whitespace-nowrap', LAYOUT.cell) : 'px-3 py-2.5 first:px-4 whitespace-nowrap'}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {state.page.services.map((row) => <Row key={row.id} row={row} explainUnknown={redesign} redesign={redesign} />)}
            </tbody>
          </table>
        </div>
        <nav aria-label="All resources pages" className={cn('flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-3 border-t border-slate-100', redesign && 'sm:px-5')}>
          <p className="text-meta text-slate-600 font-medium m-0">Showing {first}–{last} of {pagination.total}</p>
          <div className="flex items-center gap-2">
            <button type="button" className={cn(PAGER_CLASS, phoneTap)}
              disabled={state.dimmed || pagination.page <= 1} onClick={() => onPage(pagination.page - 1)}>Previous</button>
            <span className="text-meta text-slate-600 font-medium">Page {pagination.page} of {Math.max(1, pagination.total_pages)}</span>
            <button type="button" className={cn(PAGER_CLASS, phoneTap)}
              disabled={state.dimmed || !pagination.has_more} onClick={() => onPage(pagination.page + 1)}>Next</button>
          </div>
        </nav>
      </div>
    )
  }

  const scope = redesign ? allResourcesScope(coverage) : resourcesScopeCaption(coverage)
  const noFlagged = page?.counts.no_flagged_issues
  return (
    <section aria-labelledby={id('heading')} className={redesign ? cn(APP_CARD, LAYOUT.section, 'bg-white overflow-hidden') : 'bg-white rounded-xl border border-slate-200 overflow-hidden mb-6'}>
      {/* The header and the PR-6 lines share one child slot of the section, so the rows' useId paths (static
          markup) stay as before for a workspace with nothing marked (PR-6b identity). */}
      <>
      <div className={redesign ? cn('flex flex-wrap items-baseline gap-x-4 gap-y-1 border-slate-100', LAYOUT.cardHeader) : 'flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-100 px-4 py-3.5'}>
        <h2 id={id('heading')} className="m-0 text-section text-slate-900">All resources</h2>
        {typeof total === 'number' && (
          <span className="text-ui text-slate-600">
            {plural(total, 'resource')}{filtered ? ` matching current filters${filteredHeaderSuffix({ fromEarlierScan: header?.fromEarlierScan ?? 0, ...planHeaderParts(page) })}` : scope ? ` ${scope}` : ''}
          </span>
        )}
        {typeof noFlagged === 'number' && noFlagged > 0 && showsNoFlaggedLine(filters) && (
          <span className="text-ui text-slate-600">
            · {plural(noFlagged, 'resource')} with no flagged issues{narrowed ? ' matching current filters' : ''}
          </span>
        )}
      </div>
      <PlanListLines redesign={redesign} billingHold={lines.billingHold} notOnPlan={lines.notOnPlan} actions={planActions} />
      </>

      <div className={redesign ? cn('flex flex-col gap-3 border-slate-100', LAYOUT.cardHeader) : 'flex flex-col gap-2 border-b border-slate-100 px-4 py-3'}>
        {/* Six filters in 1, 2, 3 or 6 equal columns, so every row is full: none is left alone on a second row.
            The redesign's phone: Search and Show across both columns, the other four in pairs. */}
        <div data-testid="all-resources-filters" className={redesign ? 'grid grid-cols-2 gap-2.5 sm:gap-3 md:grid-cols-3 xl:grid-cols-6' : 'grid grid-cols-1 gap-2 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-6'}>
        <label htmlFor={id('search')} className={cn(labelClass, redesign && 'max-sm:col-span-2')}>Search
          <input id={id('search')} type="search" placeholder="Name, ID or tag" maxLength={MAX_SEARCH_LENGTH}
            value={searchInput} onChange={(e) => onSearchInput(e.target.value)} className={controlClass} />
        </label>
        <label htmlFor={id('type')} className={labelClass}>Type
          <select id={id('type')} value={filters.type} onChange={(e) => onFilters({ type: e.target.value })} className={controlClass}>
            {RESOURCE_TYPE_CHIPS.map((t) => <option key={t} value={t}>{TYPE_DISPLAY[t]}</option>)}
          </select>
        </label>
        <label htmlFor={id('region')} className={labelClass}>Region
          <select id={id('region')} value={filters.region} onChange={(e) => onFilters({ region: e.target.value })} className={controlClass}>
            <option value="all">All scanned regions</option>
            {(statsData?.regions ?? []).map((r) => <option key={r.region} value={r.region}>{regionOptionLabel(r.region, r.count, home, formerHome, earlier)}</option>)}
          </select>
        </label>
        <label htmlFor={id('env')} className={labelClass}>Environment
          <select id={id('env')} value={filters.env} onChange={(e) => onFilters({ env: e.target.value })} className={controlClass}>
            <option value="all">All environments</option>
            <option value="production">Production</option>
            <option value="staging">Staging</option>
            <option value="untagged">Untagged</option>
          </select>
        </label>
        <label htmlFor={id('team')} className={labelClass}>Owner / team
          <select id={id('team')} ref={teamSelectRef} value={filters.team} onChange={(e) => onFilters({ team: e.target.value })} className={controlClass}>
            <option value="">Everyone</option>
            {(teams?.all ?? []).map((t) => <option key={t.team} value={t.team}>{`${t.team} (${t.count})`}</option>)}
            {moreTeams > 0 && <option disabled value="__more">{`${moreTeams} more ${moreTeams === 1 ? 'team' : 'teams'} not listed`}</option>}
          </select>
        </label>
        <label htmlFor={id('show')} className={cn(labelClass, redesign && 'max-sm:col-span-2')}>Show
          <select id={id('show')} value={filters.show} onChange={(e) => onFilters({ show: e.target.value as ShowFilter })} className={controlClass}>
            {showOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-pressed={filters.env === 'production'}
          onClick={() => onFilters({ env: filters.env === 'production' ? 'all' : 'production' })}
          className={`${redesign ? 'min-h-11 sm:min-h-[34px]' : 'min-h-[34px]'} rounded-full border px-3 text-label ${filters.env === 'production' ? 'border-violet-700 bg-violet-700 text-white' : 'border-slate-300 bg-white text-slate-700 hover:border-slate-400'}`}
        >
          Production
        </button>
        {!redesign && (
          <div role="group" aria-label="Group by" className="ml-auto flex flex-wrap items-center gap-1.5 text-meta text-slate-600">
            <span aria-hidden="true">Group by</span>
            <button type="button" aria-pressed="true" className="rounded-lg border border-violet-300 bg-violet-50 px-2.5 py-1 font-semibold text-violet-900">Resource</button>
            <button type="button" disabled className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-semibold text-slate-700 opacity-60 cursor-not-allowed">Service</button>
            <ComingSoonTag />
          </div>
        )}
        </div>
      </div>
      {body}
    </section>
  )
}
