'use client'

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { LOOP_SENTENCE } from '@/lib/dependency-loop'
import { cn } from '@/lib/utils'
import { useCurrentRole } from '@/lib/hooks/use-current-role'
import { dependencyKeys, SessionOrganizationChangedError, useDependencyCycles, useDependencyList, useDependencyServices } from '@/lib/hooks/use-dependencies'
import { ChangeDialog, type Change } from './ChangeDialogs'
import { DependencyCards, DependencyTable, ServiceCards, ServicesTable, type ChangeActions } from './DependencyList'
import { DependencyPanel, loopPath, LoopPanel, ServicePanel, servicesAndDependencies } from './DetailPanels'
import { ExportMenu } from './ExportMenu'
import { FocusGraph } from './FocusGraph'
import { Icon } from './icons'
import { readLink, writeLink, type LinkState } from './link-state'
import {
  criticalCount, dependenciesOfServices, dependencyCount, filterCount, filterDependencies, filterServices, isFiltered, LARGE_WORKSPACE_SERVICES, linkedServiceIds,
  loopFrom, NO_FILTERS, noMatchText, plural, focusText, loopShowingText, matchText, showingText, sortDependencies, startingServiceId, typeCounts, unlinkedServices, type LoopState,
} from './model'
import { PhoneFilters, SearchField, Tabs, TypeMenu } from './PageControls'
import { buttonClass, CenteredMessage, Chip, LINK } from './ui'
import { useIsPhone } from './useIsPhone'
import type { RegisteredService, ServiceDependency } from '@/lib/types'

// React Flow needs the browser.
const DependencyGraph = dynamic(() => import('./DependencyGraph').then((mod) => mod.DependencyGraph), { ssr: false })

/** How long the first load may take before the page says so. */
export const LOADING_TIMEOUT_MS = 15_000

const PANEL_ID = 'dependencies-view'
const NO_DEPENDENCIES: ServiceDependency[] = []
const NO_SERVICES: RegisteredService[] = []
const NOTICE = 'flex flex-wrap items-start gap-2.5 rounded-[10px] border border-solid border-[#E2E8F0] bg-[#F8FAFC] px-3.5 py-2.5 text-ui leading-[1.5] text-slate-700'

/** One message at a time, in the design's dark style. */
const notify = (message: string) =>
  toast(message, { id: 'dependency-change', className: '!rounded-[10px] !border-0 !bg-[#0F172A] !text-white [overflow-wrap:anywhere]', classNames: { title: 'text-ui' } })

/** The page's state lives in its link, so Back, reload and a shared link all work. */
function useLinkState(): [LinkState, (patch: Partial<LinkState>, how?: 'push' | 'replace') => void] {
  const params = useSearchParams()
  const query = params.toString()
  const link = useMemo(() => readLink(new URLSearchParams(query)), [query])
  const change = useCallback((patch: Partial<LinkState>, how: 'push' | 'replace' = 'push') => {
    const current = new URLSearchParams(window.location.search)
    const next = writeLink({ ...readLink(current), ...patch }, current)
    if (next === current.toString()) return
    window.history[how === 'push' ? 'pushState' : 'replaceState'](null, '', `${window.location.pathname}${next && `?${next}`}`)
  }, [])
  return [link, change]
}

/**
 * Service dependencies as recorded in service_dependencies, read through
 * /api/dependencies. Every figure and name here comes from those rows, the
 * organization's registered services or the loop check.
 *
 * Mounted once per organization (the page keys it by organizationId), so no
 * selection, dialog or message carries over to another workspace.
 */
export function DependenciesView({ organizationId }: { organizationId: string | null }) {
  const queryClient = useQueryClient()
  const phone = useIsPhone()
  const [link, change] = useLinkState()
  const role = useCurrentRole()
  const [roleLost, setRoleLost] = useState(false)
  const canManage = !roleLost && (role === 'owner' || role === 'admin')

  const listQuery = useDependencyList(organizationId)
  const cyclesQuery = useDependencyCycles(organizationId)
  const servicesQuery = useDependencyServices(organizationId)
  const all = useMemo(() => sortDependencies(listQuery.data ?? NO_DEPENDENCIES), [listQuery.data])
  const services = servicesQuery.data ?? NO_SERVICES

  const [isRefreshing, setIsRefreshing] = useState(false)
  const refresh = async () => {
    setIsRefreshing(true)
    try {
      await queryClient.refetchQueries({ queryKey: dependencyKeys.all(organizationId), type: 'active' })
    } finally {
      setIsRefreshing(false)
    }
  }

  // ── The loop check ────────────────────────────────────────────────────────
  // After a failed check, the loop an earlier one found may be gone: it isn't shown.
  const cycles = cyclesQuery.isError ? undefined : cyclesQuery.data
  const loop = useMemo(() => loopFrom(cycles ?? [], all), [cycles, all])
  const cyclesFetching = cyclesQuery.isFetching
  // The check names a pair the list doesn't have: the two were read at different moments.
  const outOfStep = (cyclesQuery.data?.length ?? 0) > 0 && loop === null && !cyclesQuery.isError && listQuery.isSuccess
  const [rereadOnce, setRereadOnce] = useState(false)
  const settled = !cyclesFetching && !listQuery.isFetching
  const { refetch: refetchCycles } = cyclesQuery
  const { refetch: refetchList } = listQuery
  useEffect(() => {
    if (!settled) return
    if (!outOfStep) setRereadOnce(false)
    else if (!rereadOnce) {
      setRereadOnce(true)
      void refetchCycles()
      void refetchList()
    }
  }, [settled, outOfStep, rereadOnce, refetchCycles, refetchList])
  const loopState: LoopState =
    cyclesQuery.isError ? { kind: cyclesFetching ? 'checking' : 'failed' }
      : loop ? { kind: 'found', loop }
        : outOfStep ? { kind: settled && rereadOnce ? 'failed' : 'checking' }
          : { kind: cyclesFetching || !cyclesQuery.isSuccess ? 'checking' : 'none' }
  const checkAgain = () => {
    if (outOfStep) void refetchList()
    void refetchCycles()
  }

  // ── What is on screen ─────────────────────────────────────────────────────
  const large = services.length > LARGE_WORKSPACE_SERVICES
  const view = link.view ?? (phone || large ? 'list' : 'graph')
  const filters = { q: link.q, type: link.type, critical: link.critical }
  const filtered = isFiltered(filters)
  const servicesTab = large && view === 'list' && link.tab === 'services'
  // The same rows until the data or a filter changes: new ones would draw the graph again.
  const shown = useMemo(() => filterDependencies(all, { q: link.q, type: link.type, critical: link.critical }), [all, link.q, link.type, link.critical])
  const shownServices = servicesTab ? filterServices(services, all, filters) : NO_SERVICES
  const unlinked = useMemo(() => unlinkedServices(services, all), [services, all])

  // Show in graph: the loop is drawn whatever the filters, and alone above 50. Each press centers it again.
  const [loopShown, setLoopShown] = useState(0)
  if (loopShown > 0 && cyclesQuery.isError) setLoopShown(0)
  const loopInGraph = loopShown > 0 && view === 'graph' && !phone ? loop : null
  const drawn = useMemo(() => {
    if (!loopInGraph) return null
    if (large) return loopInGraph.dependencies
    const ids = new Set([...filterDependencies(all, { q: link.q, type: link.type, critical: link.critical }), ...loopInGraph.dependencies].map((d) => d.id))
    return all.filter((d) => ids.has(d.id))
  }, [loopInGraph, large, all, link.q, link.type, link.critical])

  const whole = !phone && view === 'graph' && (!large || link.full || loopInGraph !== null)
  const focused = view === 'graph' ? !whole : servicesTab && !phone
  // Searching services moves the graph with them; type and critical choose the lines it draws.
  const focusRows = servicesTab ? filterDependencies(all, { ...filters, q: '' }) : shown
  const focusId = services.some((s) => s.id === link.service) ? link.service
    : startingServiceId(focusRows, servicesTab && filters.q ? new Set(shownServices.map((s) => s.id)) : undefined) ?? startingServiceId(all)
  const focus = focused ? services.find((s) => s.id === focusId) : undefined

  const selectedDependency = all.find((d) => d.id === link.dependency)
  const serviceOpen = phone || (large && !whole) ? link.details : true
  const selectedService = !selectedDependency && serviceOpen ? services.find((s) => s.id === (large && !whole ? link.service ?? focusId : link.service)) : undefined
  const panelOpen = selectedDependency ? 'dependency' : selectedService ? 'service' : null
  const showPanel = phone || view === 'graph' ? panelOpen : null

  const graphRows = drawn ?? shown
  const drawnServices = linkedServiceIds(graphRows).size + (link.unlinked && !loopInGraph ? unlinked.length : 0)
  const showing = loopInGraph ? loopShowingText(graphRows.length, all.length) : showingText(shown.length, all.length, filters)
  // On the Services tab a search chooses the service and hides none of its neighbors.
  const narrowedTo = focusText(servicesTab ? { ...filters, q: '' } : filters)
  const caption = focus ? [`${focus.name} and its direct neighbors`, narrowedTo].filter(Boolean).join(' · ')
    : filtered ? showing
      : loopInGraph && large ? loopPath(loopInGraph)
        : `Full graph: ${servicesAndDependencies(drawnServices, graphRows.length)}`

  // Above 50: the service the graph was last on, for Back to one service.
  const lastFocus = useRef<string | null>(null)
  useEffect(() => { if (focus) lastFocus.current = focus.id }, [focus])

  const graphRef = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  // ── Selecting and closing ─────────────────────────────────────────────────
  const panelOpener = useRef<{ element: HTMLElement | null; keyboard: boolean }>(null)
  const select = useCallback((patch: Partial<LinkState>) => {
    const element = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
    // From inside the panel, the control that first opened it stays the one to return to.
    if (!element?.closest('aside, [role=dialog]')) panelOpener.current = { element, keyboard: element?.matches(':focus-visible') ?? false }
    change(patch)
  }, [change])
  const selectService = useCallback((id: string) => select({ service: id, dependency: null }), [select])
  const openService = useCallback((id: string) => select({ service: id, dependency: null, details: true }), [select])
  const openDependency = useCallback((id: string) => select({ dependency: id }), [select])
  const returningFocus = useRef(false)
  const closePanel = useCallback(() => {
    change({ dependency: null, details: false, ...((!large || whole) && !phone && { service: null }) })
    const opener = panelOpener.current?.element
    requestAnimationFrame(() => {
      returningFocus.current = true
      if (opener?.isConnected) opener.focus(); else document.querySelector<HTMLElement>(`[aria-controls=${PANEL_ID}][aria-selected=true]`)?.focus()
      returningFocus.current = false
    })
  }, [change, large, whole, phone])

  // With the keyboard, or from a control that is now gone, the focus moves into the panel.
  const panelKey = showPanel && !phone ? selectedDependency?.id ?? selectedService?.id : undefined
  useEffect(() => {
    if (!panelKey || !panelOpener.current) return
    if (panelOpener.current.keyboard || document.activeElement === document.body) document.querySelector<HTMLElement>('[data-close-panel]')?.focus()
  }, [panelKey])

  // ── Changes ───────────────────────────────────────────────────────────────
  const [dialog, setDialog] = useState<Change | null>(null)
  const dialogOpener = useRef<HTMLElement | null>(null)
  const openDialog = (next: Change, opener: HTMLElement | null) => {
    dialogOpener.current = opener
    setDialog(next)
  }
  const actions: ChangeActions | null = canManage ? {
    onEdit: (dep, opener) => openDialog({ kind: 'edit', dep }, opener),
    onDelete: (dep, opener) => openDialog({ kind: 'delete', dep }, opener),
  } : null
  // After a write, confirmed or not, the page can't say that nothing changed until it has read both again.
  const [written, setWritten] = useState<{ list: number; services: number } | null>(null)
  const readSince = written === null || (listQuery.dataUpdatedAt !== written.list && servicesQuery.dataUpdatedAt !== written.services)
  const noteWrite = () => {
    const readAt = (key: readonly unknown[]) => queryClient.getQueryState(key)?.dataUpdatedAt ?? 0
    setWritten({ list: readAt(dependencyKeys.list(organizationId)), services: readAt(dependencyKeys.services(organizationId)) })
  }

  // ── First load ────────────────────────────────────────────────────────────
  const failed = listQuery.isError || servicesQuery.isError
  const isFirstLoad = !failed && (listQuery.isPending || servicesQuery.isPending)
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    if (!isFirstLoad) return
    const timer = setTimeout(() => setSlow(true), LOADING_TIMEOUT_MS)
    return () => { clearTimeout(timer); setSlow(false) }
  }, [isFirstLoad])

  const ready = !failed && !isFirstLoad && all.length > 0

  // Escape closes the panel, unless a dialog or menu is open and takes it.
  const escapable = ready && showPanel !== null && !phone && dialog === null
  useEffect(() => {
    if (!escapable) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[role=dialog],[role=menu]')) closePanel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [escapable, closePanel])

  const addDependency = canManage && services.length >= 2
    ? (opener: HTMLElement | null, sourceServiceId: string | null = null) => openDialog({ kind: 'add', sourceServiceId }, opener)
    : null
  const addButton = addDependency && (
    <button type="button" aria-haspopup="dialog" onClick={(e) => addDependency(e.currentTarget)} className={buttonClass('primary')}><Icon name="plus" />Add dependency</button>
  )
  const setView = (next: 'graph' | 'list') => {
    setLoopShown(0)
    change({ view: next, full: false, dependency: null, details: next === 'graph' && large && !phone })
  }
  const exportMenu = ready && (
    <ExportMenu
      dependencies={drawn && large ? drawn : servicesTab ? dependenciesOfServices(all, services, filters) : graphRows}
      total={all.length}
      cycles={loopState.kind === 'found' || loopState.kind === 'none' ? cyclesQuery.data ?? null : null}
      loopPath={loopState.kind === 'found' ? loopPath(loopState.loop) : null}
      graphRef={graphRef}
      hasGraph={(whole || focus !== undefined) && (servicesTab || graphRows.length > 0)}
      phone={phone ? { onRefresh: refresh, isRefreshing } : undefined}
    />
  )

  const readOnlyNotice = role !== null && !canManage && (
    <div className={NOTICE}><Icon name="lock" stroke="#475569" className="mt-0.5 shrink-0" /><span className="min-w-0 flex-1">You can view dependencies. Only owners and admins can add, edit or delete them.</span></div>
  )

  let body: React.ReactNode
  if (failed) {
    const sessionChanged = [listQuery.error, servicesQuery.error].some((e) => e instanceof SessionOrganizationChangedError)
    body = (
      <CenteredMessage
        role="alert"
        icon={<Icon name="alert" size={28} stroke="#B91C1C" weight={1.8} />}
        title="Couldn't load your dependencies"
        action={!sessionChanged && <button type="button" disabled={isRefreshing} onClick={refresh} className={buttonClass()}>Try again</button>}
      >
        {sessionChanged ? 'Your session switched to a different organization. Reload the page to see its dependencies.'
          : readSince ? "Your recorded dependencies weren't changed. Try loading them again." : 'Try loading them again.'}
      </CenteredMessage>
    )
  } else if (isFirstLoad) {
    body = slow ? (
      <CenteredMessage role="status" title="This is taking longer than usual" action={<button type="button" disabled={isRefreshing} onClick={refresh} className={buttonClass()}>Refresh</button>}>
        We&apos;re still loading your dependencies. You can wait or try refreshing.
      </CenteredMessage>
    ) : <LoadingSkeleton />
  } else if (services.length < 2 && all.length === 0) {
    body = (
      <>
        {readOnlyNotice}
        <CenteredMessage
          title={services.length === 0 ? 'Register your services first' : 'Register one more service'}
          action={<>
            <Link href="/services" className={buttonClass('primary')}>Go to Services</Link>
            {canManage && <Link href="/services/new" className={buttonClass()}>Add a service</Link>}
          </>}
        >
          {services.length === 0
            ? "Dependencies connect services you've registered on the Services page. Register at least two to record a dependency between them."
            : `A dependency connects two services, and you've registered one so far: ${services[0].name}.`}
        </CenteredMessage>
      </>
    )
  } else if (all.length === 0) {
    body = (
      <>
        {readOnlyNotice}
        <section className="flex flex-col items-center gap-4 rounded-xl border border-dashed border-[#CBD5E1] px-6 py-16 text-center">
          <EmptyPicture />
          <h2 className="m-0 mt-2 text-heading text-ink">No dependencies recorded yet</h2>
          <p className="m-0 max-w-[520px] text-body text-ink-muted">Record which of your services depend on each other. DevControl draws the map, flags circular dependencies and shows what depends on each service.</p>
          {addButton && <div className="mt-2">{addButton}</div>}
          <p className="m-0 mt-1 text-ui text-ink-muted">You have {plural(services.length, 'registered service', 'registered services')}. <Link href="/services" className={cn(LINK, 'font-normal')}>Manage services</Link></p>
        </section>
      </>
    )
  } else {
    const clearFilters = () => change({ ...NO_FILTERS })
    const clearText = filters.q.trim() ? 'Clear search and filters' : 'Clear filters'
    const nothingMatches = filtered && !servicesTab && !loopInGraph && shown.length === 0

    const filterStatus = filtered && !nothingMatches && (
      <div className={cn('flex items-center gap-2 text-ink-muted', phone ? 'w-full justify-between text-meta' : 'text-ui')}>
        <span role="status">{servicesTab ? `${plural(shownServices.length, 'service matches', 'services match')}` : focus ? matchText(shown.length, all.length, filters) : showing}</span>
        <button type="button" onClick={clearFilters} className={cn(LINK, 'no-underline hover:underline', phone && 'min-h-11 px-1 text-ui')}>{clearText}</button>
      </div>
    )
    // Show and Hide are one button, so the focus stays on it.
    const unlinkedShown = link.unlinked && (phone ? view === 'graph' : whole)
    const hideUnlinked = () => change({ unlinked: false, ...(unlinked.some((s) => s.id === link.service) && { service: null }) })
    const showUnlinked = () => {
      if (!large || phone) return change({ unlinked: true })
      setLoopShown(0)
      change({ view: 'graph', full: true, unlinked: true, service: null, dependency: null })
    }
    // The one the graph is on isn't among those outside it.
    const focusUnlinked = !unlinkedShown && focus !== undefined && unlinked.some((s) => s.id === focus.id)
    const outside = unlinked.length - (focusUnlinked ? 1 : 0)
    const unlinkedNote = outside > 0 && !loopInGraph && (view === 'graph' || (large && !phone)) && (
      <span>
        {plural(outside, focusUnlinked ? 'other service' : 'service', focusUnlinked ? 'other services' : 'services')} without dependencies{unlinkedShown ? '' : large && !phone ? ` ${outside === 1 ? 'is' : 'are'} in the list but not the graph` : ` ${outside === 1 ? "isn't" : "aren't"} in the graph`}{/* On a phone the button can wrap below, and would leave a dot at the end of the line. */}{phone ? ' ' : ' · '}
        <button type="button" onClick={unlinkedShown ? hideUnlinked : showUnlinked} className={cn(LINK, phone && 'min-h-11')}>{unlinkedShown ? 'Hide' : large && !phone ? 'Show all in graph' : 'Show all'}</button>
      </span>
    )
    // One button too, for the same reason.
    const fullGraphOpen = whole && link.full && !loopInGraph
    const toggleFullGraph = () => {
      // Back opens the service's panel beside the graph; the focus stays here.
      panelOpener.current = null
      setLoopShown(0)
      change(fullGraphOpen
        ? { full: false, unlinked: false, service: link.service ?? lastFocus.current, dependency: null, details: true }
        : { view: 'graph', full: true, service: null, dependency: null })
    }

    const graph = whole ? (
      <DependencyGraph
        dependencies={graphRows}
        allDependencies={all}
        services={services}
        unlinked={link.unlinked && !loopInGraph ? unlinked : NO_SERVICES}
        selectedService={link.dependency ? null : link.service}
        selectedDependency={link.dependency}
        loop={loop}
        centerLoop={loopInGraph ? loopShown : 0}
        caption={caption}
        graphRef={graphRef}
        returningFocus={returningFocus}
        onSelectService={selectService}
        onSelectDependency={openDependency}
      />
    ) : focus && (
      <FocusGraph
        service={focus}
        dependencies={focusRows}
        allDependencies={all}
        loop={loop}
        phone={phone}
        narrowedTo={narrowedTo}
        caption={caption}
        graphRef={graphRef}
        onSelectService={selectService}
        onOpenService={(id) => (phone ? openService(id) : select({ view: 'graph', service: id, dependency: null, details: true }))}
        onSelectDependency={(id) => (phone ? openDependency(id) : select({ view: 'graph', service: focus.id, dependency: id, details: true }))}
      />
    )

    const panel = showPanel === 'dependency' && selectedDependency ? (
      <DependencyPanel dep={selectedDependency} phone={phone} actions={actions} onOpenService={openService} onClose={closePanel} />
    ) : showPanel === 'service' && selectedService ? (
      <ServicePanel service={selectedService} allDependencies={all} phone={phone} actions={actions} onAdd={addDependency && ((id, opener) => addDependency(opener, id))} onOpenDependency={openDependency} onClose={closePanel} />
    ) : null
    const loopPanel = loop && view === 'graph' && <LoopPanel loop={loop} phone={phone} onDelete={actions?.onDelete ?? null} />

    const noMatch = (
      <CenteredMessage role="status" title="No dependencies match" action={<button type="button" onClick={clearFilters} className={buttonClass()}>{clearText}</button>}>
        {noMatchText(all.length, filters)}
      </CenteredMessage>
    )
    const listTabs = large && view === 'list' && (
      <Tabs
        label="List contents" look="underline" panelId={PANEL_ID} value={link.tab} onChange={(tab) => change({ tab })}
        tabs={[{ value: 'services', label: `Services · ${services.length}` }, { value: 'dependencies', label: `Dependencies · ${all.length}` }]}
      />
    )

    let content: React.ReactNode
    if (nothingMatches) content = <>{listTabs}{noMatch}</>
    else if (phone && view === 'list') {
      content = (
        <>
          {listTabs}
          {servicesTab ? <ServiceCards services={shownServices} allDependencies={all} onSelect={openService} /> : <DependencyCards dependencies={shown} actions={actions} onOpen={openDependency} />}
        </>
      )
    } else if (phone) {
      content = (
        <>
          {graph}
          {focus && <button type="button" onClick={() => openService(focus.id)} className={buttonClass('plain', 'phone', 'h-auto min-h-12 w-full whitespace-normal py-2 [overflow-wrap:anywhere]')}>See {focus.name} details</button>}
          {loopPanel}
          {unlinkedNote && <p className="m-0 text-ui text-ink-muted">{unlinkedNote}</p>}
          {link.unlinked && unlinked.length > 0 && <ServiceCards services={unlinked} allDependencies={all} onSelect={openService} />}
        </>
      )
    } else if (servicesTab) {
      content = (
        <div className="flex flex-wrap items-start gap-5">
          <div className="flex min-w-0 flex-[1_1_420px] flex-col gap-2.5">
            {listTabs}
            <ServicesTable services={shownServices} allDependencies={all} selected={focus?.id ?? null} onSelect={selectService} />
          </div>
          {graph}
        </div>
      )
    } else if (view === 'list') content = <>{listTabs}<DependencyTable dependencies={shown} actions={actions} /></>
    else content = <div className="flex flex-wrap items-stretch gap-5">{graph}{panel ?? loopPanel}</div>

    const controls = phone ? (
      <>
        <div className="flex gap-2">
          <Tabs label="View" look="phone-switch" panelId={PANEL_ID} value={view} onChange={setView} tabs={[{ value: 'list', label: 'List' }, { value: 'graph', label: 'Graph' }]} />
          {addDependency && <button type="button" aria-label="Add dependency" aria-haspopup="dialog" onClick={(e) => addDependency(e.currentTarget)} className={buttonClass('primary', 'page', 'size-11 rounded-[10px] p-0')}><Icon name="plus" size={20} /></button>}
        </div>
        <div className="flex gap-2">
          <SearchField value={link.q} onChange={(q) => change({ q }, 'replace')} label={servicesTab ? 'Search services' : 'Search services or descriptions'} placeholder="Search" className="h-11 flex-1 rounded-[10px] border-[#E2E8F0] px-3" />
          <PhoneFilters filters={filters} active={filterCount(filters)} countFor={(f) => filterDependencies(all, f).length} onChange={change} />
        </div>
        {filterStatus}
      </>
    ) : (
      <div className="flex flex-wrap items-center gap-2.5 border-0 border-t border-solid border-[#E2E8F0] pt-4">
        <Tabs label="View" look="switch" panelId={PANEL_ID} value={view} onChange={setView} tabs={[{ value: 'graph', label: 'Graph' }, { value: 'list', label: 'List' }]} />
        <SearchField value={link.q} onChange={(q) => change({ q }, 'replace')} label={servicesTab ? 'Search services' : 'Search services or descriptions'} placeholder={servicesTab ? 'Search services' : 'Search services or descriptions'} className={cn('h-9', servicesTab ? 'w-[220px]' : 'w-[280px]')} />
        <TypeMenu type={link.type} onChange={(type) => change({ type })} />
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-ui text-slate-700"><input type="checkbox" checked={link.critical} onChange={(e) => change({ critical: e.target.checked })} className="size-4 accent-[#4F46E5]" />Critical only</label>
        {filterStatus}
        <span className="ml-auto text-ui text-ink-muted">{unlinkedNote || (view === 'list' && <span className="text-meta">The page link includes your filters</span>)}</span>
      </div>
    )

    body = (
      <>
        {!phone && (
          <div className="flex flex-wrap items-center gap-2 text-ui text-ink-muted">
            <span className="font-semibold text-ink">{dependencyCount(all.length)}</span><span aria-hidden="true">·</span><span>{criticalCount(all)} critical</span><span aria-hidden="true">·</span>
            {typeCounts(all).map(({ type, text }) => <span key={type}>{text}</span>)}
            <span role="status" className="ml-2 inline-flex">
              {loopState.kind === 'none' && <Chip><Icon name="check" size={13} stroke="#15803D" weight={2.4} />No circular dependencies found</Chip>}
              {loopState.kind === 'checking' && <Chip>Checking for circular dependencies…</Chip>}
              {loopState.kind === 'found' && <Chip tone="loop">Circular dependency found</Chip>}
            </span>
          </div>
        )}
        {readOnlyNotice}
        {loopState.kind === 'found' && (
          <div role="alert" className="flex flex-wrap items-start gap-3 rounded-xl border border-solid border-[#FCD34D] bg-[#FFFBEB] px-4 py-3.5 text-ui leading-[1.5]">
            <Icon name="warning" size={20} stroke="#B45309" className="mt-px shrink-0" />
            <div className="min-w-0 flex-[1_1_220px] text-amber-800 [overflow-wrap:anywhere]">
              <div className="font-semibold text-amber-900">Circular dependency found</div>
              {[...loopState.loop.services, loopState.loop.services[0]].map((s, i) => <span key={i}>{i > 0 && ' → '}<b className="font-semibold">{s.name}</b></span>)}. {LOOP_SENTENCE}
            </div>
            <button type="button" onClick={() => { setLoopShown((n) => n + 1); change({ view: 'graph', full: false, service: phone ? loopState.loop.services[0].id : null, dependency: null, details: false }) }} className={buttonClass('plain', 'page', 'border-[#FCD34D] max-md:h-11')}>Show in graph</button>
          </div>
        )}
        {loopState.kind === 'failed' && (
          <div role="status" className={NOTICE}>
            <Icon name="alert" size={18} stroke="#475569" className="mt-0.5 shrink-0" />
            <div className="min-w-0 flex-[1_1_220px]"><b className="font-semibold">Couldn&apos;t check for circular dependencies.</b> Your dependencies loaded, but there may be a loop that isn&apos;t shown.</div>
            <button type="button" onClick={checkAgain} className={buttonClass('plain', 'page', 'max-md:h-11')}>Try again</button>
          </div>
        )}
        {large && !phone && (
          <div className={cn(NOTICE, 'items-center')}>
            <Icon name="info" size={18} stroke="#475569" className="shrink-0" />
            <span className="min-w-[240px] flex-1"><b className="font-semibold">{services.length} registered services, {dependencyCount(all.length)}.</b> With more than {LARGE_WORKSPACE_SERVICES} services, the list opens first and the graph starts with one service and its direct neighbors.{!fullGraphOpen && ' Open the full graph to see every recorded dependency.'}</span>
            <button type="button" onClick={toggleFullGraph} className={buttonClass()}>{fullGraphOpen ? 'Back to one service' : 'Open full graph'}</button>
          </div>
        )}
        {controls}
        <div id={PANEL_ID} role="tabpanel" aria-label={view === 'graph' ? 'Graph' : 'List'} className="flex min-w-0 flex-col gap-4 max-md:gap-2.5">{content}</div>
        {phone && panel}
      </>
    )
  }

  const loopWords = { none: 'no circular dependencies found', found: 'circular dependency found', checking: 'checking for circular dependencies…', failed: '' }[loopState.kind]
  return (
    <div className="mx-auto box-border flex w-full max-w-[1280px] flex-col gap-4 px-8 pb-8 pt-6 text-ink max-md:gap-3 max-md:p-4 max-md:pb-16">
      <div className="flex flex-wrap items-start justify-between gap-4 max-md:flex-nowrap max-md:gap-2">
        <div className="min-w-0">
          <h1 ref={heading} tabIndex={-1} className="app-title-compact m-0 text-title text-ink outline-none">Service dependencies</h1>
          {phone && ready
            ? <p role="status" className="m-0 mt-1 text-meta text-ink-muted">{[dependencyCount(all.length), `${criticalCount(all)} critical`, loopWords].filter(Boolean).join(' · ')}</p>
            : <p className="m-0 mt-1 text-ui text-ink-muted">Dependencies your team has recorded between registered services.</p>}
        </div>
        {ready && (phone ? exportMenu : (
          <div className="flex flex-wrap gap-2">
            {exportMenu}
            <button type="button" disabled={isRefreshing} onClick={refresh} className={buttonClass()}><Icon name="refresh" className={cn(isRefreshing && 'animate-spin')} />{isRefreshing ? 'Refreshing...' : 'Refresh'}</button>
            {addButton}
          </div>
        ))}
      </div>
      {body}
      {dialog && organizationId && (
        <ChangeDialog
          change={dialog}
          organizationId={organizationId}
          services={services}
          onSaved={(message, saved) => {
            noteWrite()
            notify(message)
            if (saved.kind !== 'delete') return
            // Its row, panel and buttons are about to go.
            dialogOpener.current = null
            change({ dependency: null }, 'replace')
          }}
          onForbidden={() => {
            notify('Your role changed. You can no longer change dependencies.')
            dialogOpener.current = null
            setRoleLost(true)
          }}
          onUnknown={noteWrite}
          onRefresh={refresh}
          onClose={() => setDialog(null)}
          onReturnFocus={() => { const opener = dialogOpener.current; if (opener?.isConnected) opener.focus(); else heading.current?.focus() }}
        />
      )}
    </div>
  )
}

/** Clears this page's state from the link when the workspace changes: its ids and search text belong to the previous one. */
export function useLinkOfOneWorkspace(organizationId: string | null) {
  const previous = useRef(organizationId)
  useLayoutEffect(() => {
    if (organizationId === null || previous.current === organizationId) return
    const switched = previous.current !== null
    previous.current = organizationId
    if (!switched) return
    const next = writeLink(readLink(new URLSearchParams()), new URLSearchParams(window.location.search))
    window.history.replaceState(null, '', `${window.location.pathname}${next && `?${next}`}`)
  }, [organizationId])
}

function LoadingSkeleton() {
  const bar = 'rounded-md bg-[#E2E8F0]'
  return (
    <div className="flex min-h-[360px] flex-col gap-3.5">
      <div aria-hidden="true" className={cn(bar, 'h-[22px] w-[220px]')} />
      <div aria-hidden="true" className={cn(bar, 'h-3.5 w-[340px] max-w-full')} />
      <div aria-hidden="true" className="mt-2 flex flex-1 gap-4">
        <div className="flex min-h-[220px] flex-1 flex-wrap items-center justify-center gap-6 rounded-xl bg-[#F1F5F9]">
          {[0, 1, 2].map((i) => <div key={i} className={cn(bar, 'h-9 w-24')} />)}
        </div>
        <div className="flex w-[150px] flex-col gap-2.5 max-md:hidden"><div className={cn(bar, 'h-3.5')} /><div className={cn(bar, 'h-3.5 w-[70%]')} /><div className={cn(bar, 'h-3.5')} /></div>
      </div>
      <span role="status" className="text-ui text-ink-muted">Loading dependencies…</span>
    </div>
  )
}

function EmptyPicture() {
  return (
    <svg role="img" aria-label="Three services joined by arrows" width="220" height="64" viewBox="0 0 220 64" fill="none">
      <rect x="1" y="16" width="52" height="32" rx="8" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="2" />
      <rect x="84" y="16" width="52" height="32" rx="8" fill="#EEF2FF" stroke="#4F46E5" strokeWidth="2" />
      <rect x="167" y="16" width="52" height="32" rx="8" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="2" />
      <path d="M55 32H78M138 32H161" stroke="#94A3B8" strokeWidth="2" />
      <path d="M74 27l6 5-6 5M157 27l6 5-6 5" stroke="#94A3B8" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
