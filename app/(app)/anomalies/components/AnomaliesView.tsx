'use client'

/**
 * The Anomalies page with detection on (mock-v3: Main, Phone, Detail,
 * PhoneDetail, States A–E). Reads one /api/cost-anomalies answer (every status,
 * 90 days) and filters it here, the 90-day cost trend for "Spend changes by
 * service", and one finding's detail when its panel is open.
 */
import { useCallback, useMemo, useState } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { cn } from '@/lib/utils'
import api from '@/lib/api'
import { useAuth } from '@/lib/contexts/auth-context'
import { costSummaryKey, useUtcDay, utcDayOf } from '@/lib/hooks/useCostSummary'
import type { CostSummary } from '@/lib/types'
import { billingScopePendingFor, consolidatedBillOf } from '../../costs/cost-display'
import { anyPointNotUsd, COST_CURRENCY_NOT_SHOWN_TEXT } from '@/lib/cost-trend-basis'
import { organizationsService } from '@/lib/services/organizations.service'
import costAnomaliesService, { type AnomalyDetail, type AnomalyList, statusOf } from '@/lib/services/cost-anomalies.service'
import {
  type AnomalyGroup, type Filters, type TabKey, DEFAULT_FILTERS, PERIODS, TABS,
  accountLabel, actionResultText, allAccountsList, checkedAt, checkedDaysLabel, connectedCoverage, consolidatedBillLabel, currencyRefused, detailChartPoints, coverageFor, creditBanner, creditBannerCandidates, creditBannerText,
  dayLabel, evaluatedDays, failureReason, filterDays, formatMoney, groupDays, groupOf, groupsForTab, lastFailure, nextUnflaggedDay, nothingFlaggedText, pageFinishedThrough,
  pageState, relativeTime, serviceLabel, servicesChecked, severityCountsLabel, spendChanges, summaryOf, tabCounts, tooNewServices, withdrawnChartPoints,
  type TrendPoint, type ActionSpec, SEVERITY_LABEL,
} from '../anomalies-model'
import { AnomaliesList, AnomaliesTable } from './AnomaliesTable'
import { AnomalyDetailPanel } from './AnomalyDetailPanel'
import { CARD, EYEBROW, SeverityPill } from './bits'
import { SpendChangesSection } from './SpendChangesSection'
import { useRereadList } from './useRereadList'

/**
 * Copy bundle item 4: every organization-scoped query here is keyed by the organization's id, the dashboard's
 * shape (['cost-anomalies', 'list', orgId]), so another organization's cached answer is never shown. LIST_KEY is the
 * organization-less prefix: invalidating it (or ['cost-anomalies']) still reaches every organization's list.
 */
export const LIST_KEY = ['cost-anomalies', 'list'] as const
export const listKey = (orgId: string | null | undefined) => [...LIST_KEY, orgId ?? null] as const
export const DETAIL_KEY = (orgId: string | null | undefined, id: string) => ['cost-anomalies', 'detail', orgId ?? null, id] as const
export const TREND_KEY = (orgId: string | null | undefined) => ['cost-anomalies', 'trend-90d', orgId ?? null] as const

const SELECT = 'h-[34px] rounded-lg border border-[#E2E8F0] bg-white px-2.5 font-[inherit] text-label text-slate-700 font-normal'

async function fetchTrend(): Promise<TrendPoint[]> {
  const res = await api.get<{ success: boolean; data: TrendPoint[] }>('/api/platform/costs/trend', { params: { range: '90d' } })
  return res.data.data
}

export interface AccountInfo {
  /** account_id -> nickname, for every AWS account row the organization has. */
  nicknames: ReadonlyMap<string, string | null>
  /** The connected account's id (the one the cost trend covers), or null. */
  connectedAccountId: string | null
}

export function AnomaliesView({ list, accounts }: { list: AnomalyList; accounts: AccountInfo }) {
  const queryClient = useQueryClient()
  const { organization } = useAuth()
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS)
  const [tab, setTab] = useState<TabKey>('open')
  const [panelIds, setPanelIds] = useState<string[] | null>(null)
  const throughDay = list.period.throughDay

  const accountName = useCallback((id: string) => accountLabel(id, accounts.nicknames), [accounts.nicknames])
  const accountIds = useMemo(() => [...new Set([...list.coverage.map((c) => c.awsAccountId), ...list.days.map((d) => d.awsAccountId)])]
    .sort((a, b) => accountName(a).localeCompare(accountName(b))), [list, accountName])

  // Everything below follows the account filter; the cards also ignore severity, service and period (last 30 finished days).
  // Under "All accounts" a former account refused for its currency is left out (R4-1): `view`, never `list`, feeds the figures.
  const view = useMemo(() => (filters.account === 'all' ? allAccountsList(list, accounts.connectedAccountId) : list), [list, filters.account, accounts.connectedAccountId])
  const coverage = coverageFor(view, filters.account)
  const state = pageState(coverage)
  const accountDays = useMemo(() => view.days.filter((d) => filters.account === 'all' || d.awsAccountId === filters.account), [view.days, filters.account])
  const summary = useMemo(() => summaryOf(view.days, filters.account, throughDay), [view.days, filters.account, throughDay])
  const shown = useMemo(() => groupDays(filterDays(view.days, filters, throughDay)), [view.days, filters, throughDay])
  const counts = tabCounts(shown)
  const rows = groupsForTab(shown, tab)
  const services = useMemo(() => [...new Set(accountDays.map((d) => d.service))].sort((a, b) => serviceLabel(a).localeCompare(serviceLabel(b))), [accountDays])
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const firstMulti = groupsForTab(groupDays(filterDays(view.days, DEFAULT_FILTERS, throughDay)), 'open').find((g) => g.days.length > 1)
    return new Set(firstMulti ? [firstMulti.key] : [])
  })
  const toggle = (key: string) => setExpanded((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n })

  // The header's run lines read the CONNECTED account's runs only, never an account the organization used to have (S-1).
  // `through` is the page's one finished-through day: nothing below treats a later day as finished (B-1).
  const connectedRuns = connectedCoverage(list.coverage, accounts.connectedAccountId)
  const through = pageFinishedThrough(list.coverage, accounts.connectedAccountId)
  const checked = checkedAt(connectedRuns)
  const failedAt = lastFailure(connectedRuns)
  const tooNew = tooNewServices(coverage)
  const evaluated = servicesChecked(coverage)
  const daysEvaluated = evaluatedDays(coverage)
  const nothingFlagged = nothingFlaggedText(daysEvaluated, tooNew.length > 0)

  // "Spend changes by service": the existing 90-day trend (connected account only).
  const orgId = organization?.id ?? null
  const trend = useQuery({ queryKey: TREND_KEY(orgId), queryFn: fetchTrend, enabled: orgId !== null, staleTime: 5 * 60_000, refetchOnWindowFocus: false, retry: false })
  // Currency truth (FD-7): the trend is not all in USD, or the latest check was refused for that (the
  // connected account's, or the selected account's). The cards, the stored
  // findings and their panel then give way to the message; no figure is shown as dollars it may not be.
  const trendNotUsd = anyPointNotUsd(trend.data ?? [])
  const refused = currencyRefused(coverage) || (trendNotUsd && (filters.account === 'all' || filters.account === accounts.connectedAccountId))
  // Then the header leaves out its green "Checked ..." stamp and finished-through line: an earlier run's, not the current state.
  const stampsHidden = refused || currencyRefused(connectedRuns)
  const changes = useMemo(() => (trend.data ? spendChanges(trend.data, through) : null), [trend.data, through])
  const connectedName = accounts.connectedAccountId ? accountName(accounts.connectedAccountId) : null
  // Ruling Q6: when the connected account's Cost Explorer scope is a consolidated bill, the trend is
  // the whole bill, so the caption says so. Review M-1: this page never asks for the cost summary
  // (GET /costs/summary can fill month to date, i.e. Cost Explorer requests main's anomalies page never
  // made). It only reads the entry Dashboard or Costs already put in this browser's query cache under
  // costSummaryKey for today (UTC): enabled: false, so no fetch on mount, focus, invalidation or
  // otherwise, and no queryFn. Nothing cached, single account, unknown or an error: the account name.
  const utcDay = useUtcDay()
  // O-6: the first visit of the day shows the previous check, and the trend request above is what starts today's. Once
  // the trend has answered (today), the saved list alone is re-read until the check is today's, at most 3 times.
  const notToday = orgId !== null && accounts.connectedAccountId !== null && (checked === null || checked.slice(0, 10) < utcDay)
  const rereading = useRereadList({
    queryKey: listKey(orgId),
    due: notToday && trend.isSuccess && utcDayOf(trend.dataUpdatedAt) === utcDay,
    visitKey: `${orgId}|${accounts.connectedAccountId}|${utcDay}`,
  })
  const updating = rereading || (notToday && trend.isLoading)
  const costSummary = useQuery<CostSummary>({
    queryKey: costSummaryKey(orgId, utcDay),
    enabled: false,
    gcTime: 24 * 60 * 60 * 1000,
  })
  // While that summary's billing-scope read is pending (founder addendum): no account part at all,
  // so the caption never names one account for what may be a whole bill.
  const scopePending = billingScopePendingFor(costSummary.data?.spend, costSummary.data?.billingScopePending === true)
  const bill = scopePending ? null : consolidatedBillOf(costSummary.data?.spend)
  const trendScopeName = scopePending ? null : bill ? consolidatedBillLabel(bill.accountCount) : connectedName

  // State D: credit evidence for the services of a "rose together" day, from each one's detail (no extra endpoint).
  const candidates = useMemo(() => creditBannerCandidates(accountDays).slice(0, 2), [accountDays])
  const candidateDayIds = candidates.flatMap((c) => [...new Map(c.days.map((d) => [d.service, d.id])).values()])
  const evidenceQueries = useQueries({
    queries: candidateDayIds.map((id) => ({ queryKey: DETAIL_KEY(orgId, id), queryFn: () => costAnomaliesService.detail(id), enabled: orgId !== null, staleTime: 60_000, retry: false })),
  })
  const banners = candidates.map((c) => {
    const evidence = new Map(c.days.map((d) => {
      const q = evidenceQueries[candidateDayIds.indexOf(d.id)]
      return [d.service, (q?.data as AnomalyDetail | undefined)?.creditEvidence] as const
    }))
    return creditBanner(c, evidence)
  }).filter((b): b is NonNullable<typeof b> => b !== null)

  // Detail panel: tracked by its day ids, so it follows the days through status changes. One status per panel (N-2): if a
  // re-read leaves its days with different statuses, it keeps the days with the status of the first one it opened on.
  const tracked = panelIds ? view.days.filter((d) => panelIds.includes(d.id)) : []
  const lead = tracked.find((d) => d.id === panelIds?.[0]) ?? tracked[0]
  const panelDays = lead ? tracked.filter((d) => d.status === lead.status) : []
  const panelGroup: AnomalyGroup | null = panelDays.length ? groupOf(panelDays) : null
  const detailId = panelGroup?.days[0].id ?? null
  const detail = useQuery({
    queryKey: DETAIL_KEY(orgId, detailId ?? 'none'), queryFn: () => costAnomaliesService.detail(detailId as string),
    enabled: detailId !== null && orgId !== null, retry: false,
  })
  const members = useQuery({
    queryKey: ['cost-anomalies', 'members', organization?.id ?? 'none'],
    queryFn: () => organizationsService.getMembers(organization!.id),
    enabled: panelGroup !== null && !!organization?.id, staleTime: 5 * 60_000, retry: false,
  })
  const nameOf = useCallback((actor: string) => {
    if (actor === 'deleted_user') return 'a former member'
    const m = members.data?.find((x) => x.id === actor)
    return m?.fullName?.trim() || 'a team member'
  }, [members.data])

  const nextDay = useMemo(() => (panelGroup ? nextUnflaggedDay(panelGroup, trend.data, list.days, accounts.connectedAccountId, through) : null),
    [panelGroup, trend.data, list.days, accounts.connectedAccountId, through])

  // The chart through the page's finished-through day (F-8, B-1): the stored chart, extended from the trend only for its
  // account + service. A withdrawn group's days are drawn at their revised spend (S-2).
  const chart = useMemo(() => {
    if (!panelGroup || !detail.data) return null
    const points = detailChartPoints(detail.data.chart, trend.data, panelGroup, accounts.connectedAccountId, through)
    return panelGroup.status === 'withdrawn' ? withdrawnChartPoints(points, panelGroup.days) : points
  }, [panelGroup, detail.data, trend.data, accounts.connectedAccountId, through])

  const onAction = useCallback(async (spec: ActionSpec, group: AnomalyGroup) => {
    const targets = group.days.filter((d) => (spec.from as readonly string[]).includes(d.status))
    const settled = await Promise.allSettled(targets.map((d) => costAnomaliesService.act(d.id, spec.action)))
    const outcomes = targets.map((d, i) => {
      const s = settled[i]
      if (s.status === 'fulfilled') return { day: d.usageDay, ok: true }
      const err = s.reason as { response?: { data?: { status?: string } } }
      return { day: d.usageDay, ok: false, reason: failureReason(statusOf(s.reason), err?.response?.data?.status), conflict: statusOf(s.reason) === 409 }
    })
    const failedIds = targets.filter((_, i) => !outcomes[i].ok).map((d) => d.id)
    if (failedIds.length && failedIds.length < targets.length) setPanelIds(failedIds)
    await queryClient.invalidateQueries({ queryKey: ['cost-anomalies'] })
    return actionResultText(spec, outcomes)
  }, [queryClient])

  // Stable, so the panel's focus/Escape effect runs once per opening, not on every render.
  const closePanel = useCallback(() => setPanelIds(null), [])

  const creditSince = panelGroup
    ? (list.coverage.find((c) => c.awsAccountId === panelGroup.awsAccountId)?.lastCreditRead ?? null)
    : null

  const tabEmpty = tab === 'open' && state.kind === 'checked'
    ? `No open anomalies for these filters in up to the last ${filters.period} finished days.`
    : `No ${tab === 'all' ? '' : `${TABS.find((t) => t.key === tab)!.label.toLowerCase()} `}anomalies for these filters.`

  return (
    <div className="mx-auto box-border flex min-h-screen max-w-[1320px] flex-col gap-3.5 bg-[var(--app-page-bg)] px-4 pb-8 pt-6 text-ink md:gap-5 md:px-14 md:pb-14 md:pt-9" data-testid="anomalies-page">

      {/* Header */}
      <section className="flex flex-wrap items-start justify-between gap-0 md:gap-4">
        <div className="min-w-0 flex-[1_1_560px]">
          <h1 className="m-0 mb-1 text-title font-semibold tracking-[-0.01em]">Anomaly Detection</h1>
          <p className="m-0 text-ui leading-[1.5] text-ink-muted">Unusual daily AWS spend, by service, from your measured data</p>
          <p className="m-0 mt-1.5 text-meta leading-[1.5] text-ink-muted md:text-label font-normal">
            <span className="hidden md:inline">Daily net spend from AWS Cost Explorer, after credits and refunds AWS records against each service.</span>
            <span className="md:hidden">After credits and refunds AWS records against each service.</span>
          </p>
          {through && !stampsHidden && (
            <p className="m-0 mt-1.5 flex items-start gap-1.5 text-meta leading-[1.5] text-ink-muted md:mt-1 md:items-center md:text-label font-normal" data-testid="finished-through">
              <span aria-hidden="true" className="mt-1.5 h-[7px] w-[7px] shrink-0 rounded-full bg-[#10B981] md:mt-0" />
              Finished days through {dayLabel(through)} (UTC); later days aren&apos;t finished or checked yet.
            </p>
          )}
        </div>
        <div className="flex w-full flex-col items-start gap-0 md:w-auto md:items-end md:gap-2">
          {checked ? !stampsHidden && (
            <span className="mt-1 inline-flex items-center gap-1.5 text-meta font-medium text-emerald-700 md:mt-0 md:text-label" data-testid="checked-at">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#047857" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5" /></svg>
              Checked {relativeTime(checked)}
            </span>
          ) : accounts.connectedAccountId !== null ? (
            <span className="mt-1 text-meta font-medium text-ink-muted md:mt-0 md:text-label" data-testid="checked-at">Not checked yet</span>
          ) : null}
          {updating && (
            <span role="status" className="mt-1 text-meta text-ink-muted md:mt-0 md:text-label font-normal" data-testid="check-updating">Updating: looking for today&apos;s check</span>
          )}
          {failedAt && !currencyRefused(connectedRuns) && (
            <span className="mt-1 text-meta text-ink-warning md:mt-0 md:text-right md:text-label font-normal" data-testid="check-failed">
              The last check didn&apos;t finish ({relativeTime(failedAt)}){checked ? '; showing the one above' : ''}.
            </span>
          )}
          <label className="mt-3 flex w-full flex-col gap-1 text-meta text-ink-muted md:mt-0 md:w-auto md:flex-row md:items-center md:gap-1.5 md:text-label font-normal">
            AWS account
            <select value={filters.account} onChange={(e) => setFilters((f) => ({ ...f, account: e.target.value }))} data-testid="account-filter"
              className="h-11 rounded-lg border border-[#E2E8F0] bg-white px-3 font-[inherit] text-ui text-slate-700 md:h-[34px] md:px-2.5 md:text-label font-normal">
              <option value="all">All accounts ({accountIds.length})</option>
              {accountIds.map((id) => <option key={id} value={id}>{accountName(id)}</option>)}
            </select>
          </label>
        </div>
      </section>

      {refused ? (
        <StatePanel tone="slate" title="No spend figures" body={COST_CURRENCY_NOT_SHOWN_TEXT} testId="currency-not-usd" />
      ) : state.kind === 'collecting' ? (
        <CollectingPanel historyDays={state.historyDays} requiredDays={state.requiredDays} startsAround={state.startsAround} />
      ) : (
        <>
          <SummaryCards state={state.kind} summary={summary} evaluated={evaluated} tooNew={tooNew.length} checkedDays={checkedDaysLabel(daysEvaluated)} />

          {state.kind === 'checked' && tooNew.length > 0 && (
            <section className={cn(CARD, 'flex items-center gap-2.5 px-5 py-3.5')} data-testid="too-new">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#64748B" strokeWidth="2" strokeLinecap="round" aria-hidden="true" className="shrink-0"><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16h.01" /></svg>
              <p className="m-0 text-meta text-ink-muted">
                {tooNew.length} {tooNew.length === 1 ? 'service has' : 'services have'} fewer than 14 finished days and {tooNew.length === 1 ? "isn't" : "aren't"} checked yet:{' '}
                <strong className="font-semibold text-ink">{tooNew.map(serviceLabel).join(', ')}</strong>.
              </p>
            </section>
          )}

          {banners.map((b) => {
            const t = creditBannerText(b, accountName(b.awsAccountId))
            return (
              <section key={`${b.awsAccountId}|${b.usageDay}`} className="flex items-start gap-3 rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-5 py-4" data-testid="credit-banner">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#B45309" strokeWidth="2" strokeLinecap="round" aria-hidden="true" className="mt-px shrink-0"><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16h.01" /></svg>
                <div>
                  <p className="m-0 mb-1 text-ui font-semibold text-amber-900">{t.title}</p>
                  <p className="m-0 text-meta leading-[1.55] text-amber-900">{t.body}</p>
                </div>
              </section>
            )
          })}

          {state.kind === 'not_checked' ? (
            <StatePanel tone="slate" title="Not checked yet"
              body="No check has finished for this account yet. Checks run when DevControl reads daily spend from AWS Cost Explorer, at least once a day." />
          ) : accountDays.length === 0 ? (
            <StatePanel tone={daysEvaluated === 0 ? 'slate' : 'green'} title={nothingFlagged.title} body={nothingFlagged.body} testId="nothing-unusual" />
          ) : (
            <section className={cn(CARD, 'overflow-hidden')} aria-labelledby="anomalies-heading">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#F1F5F9] px-4 py-3.5 md:px-5 md:py-4">
                <div className="min-w-0 flex-[1_1_420px]">
                  <h2 id="anomalies-heading" className="m-0 mb-1 text-card-title font-semibold">Anomalies</h2>
                  <p className="m-0 text-meta leading-[1.5] text-ink-muted md:text-label font-normal">
                    <span className="hidden md:inline" data-testid="rule-sentence-desktop">A day is flagged when a service&apos;s spend is at least $5 and 50% above the median of its 14 finished days before, and stands out from its usual day-to-day swings and its normal weekday and start-of-month patterns. Medium: $25 and 100% above. High: $100 and 200% above.</span>
                    <span className="md:hidden" data-testid="rule-sentence-phone">Flagged when a service&apos;s day is at least $5 and 50% above the median of its 14 finished days before, and stands out from its usual day-to-day swings, weekday and start-of-month patterns.</span>
                  </p>
                </div>
                {/* Desktop: tabs and filters */}
                <div className="hidden flex-wrap items-center gap-2 md:flex">
                  <div role="tablist" aria-label="Status" className="flex flex-wrap gap-0.5 rounded-lg bg-[#F1F5F9] p-[3px]">
                    {TABS.map((t) => (
                      <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)} data-testid={`tab-${t.key}`}
                        className={cn('cursor-pointer rounded-md border-none px-3 py-1.5 font-[inherit] text-label',
                          tab === t.key ? 'bg-white font-semibold text-ink shadow-[0_1px_2px_rgba(15,23,42,0.08)]' : 'bg-transparent font-normal text-ink-muted')}>
                        {t.key === 'all' ? t.label : `${t.label} (${counts[t.key]})`}
                      </button>
                    ))}
                  </div>
                  <label><span className="sr-only">Severity</span>
                    <select className={SELECT} value={filters.severity} data-testid="severity-filter" onChange={(e) => setFilters((f) => ({ ...f, severity: e.target.value as Filters['severity'] }))}>
                      <option value="all">All severities</option>
                      {(['high', 'medium', 'low'] as const).map((s) => <option key={s} value={s}>{SEVERITY_LABEL[s]}</option>)}
                    </select>
                  </label>
                  <label><span className="sr-only">Service</span>
                    <select className={SELECT} value={filters.service} data-testid="service-filter" onChange={(e) => setFilters((f) => ({ ...f, service: e.target.value }))}>
                      <option value="all">All services</option>
                      {services.map((s) => <option key={s} value={s}>{serviceLabel(s)}</option>)}
                    </select>
                  </label>
                  <label><span className="sr-only">Period</span>
                    <select className={SELECT} value={filters.period} data-testid="period-filter" onChange={(e) => setFilters((f) => ({ ...f, period: Number(e.target.value) as Filters['period'] }))}>
                      {PERIODS.map((p) => <option key={p} value={p}>Last {p} days</option>)}
                    </select>
                  </label>
                </div>
                {/* Phone: status pills */}
                <div className="-mx-0 mt-0 flex w-full gap-1.5 overflow-x-auto md:hidden" role="tablist" aria-label="Status">
                  {TABS.filter((t) => t.key !== 'all').map((t) => (
                    <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
                      className={cn('min-h-9 cursor-pointer whitespace-nowrap rounded-full px-3.5 font-[inherit] text-meta',
                        tab === t.key ? 'border-none bg-[#0F172A] font-semibold text-white' : 'border border-[#E2E8F0] bg-white text-ink-muted')}>
                      {tab === t.key && t.key !== 'all' ? `${t.label} (${counts[t.key]})` : t.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="hidden md:block">
                <AnomaliesTable groups={rows} accountName={accountName} expanded={expanded} onToggle={toggle} onOpen={(g) => setPanelIds(g.days.map((d) => d.id))} emptyText={tabEmpty} />
              </div>
              <div className="md:hidden">
                <AnomaliesList groups={rows} accountName={accountName} onOpen={(g) => setPanelIds(g.days.map((d) => d.id))} emptyText={tabEmpty} />
              </div>
              {list.truncated && <p className="m-0 border-t border-[#F1F5F9] px-5 py-2.5 text-label text-ink-muted font-normal">Showing the latest 1,000 flagged days.</p>}
            </section>
          )}
        </>
      )}

      <SpendChangesSection
        state={trend.isLoading ? { kind: 'loading' } : trend.isError ? { kind: 'error' } : trendNotUsd ? { kind: 'currency' } : { kind: 'ready', data: changes }}
        account={trendScopeName}
        servicesChecked={state.kind === 'checked' && summary.openGroups === 0 ? evaluated : null}
      />

      {/* Coming later */}
      <section className={cn(CARD, 'px-4 py-3.5 md:px-5 md:py-4')} data-testid="coming-later">
        <p className={cn(EYEBROW, 'mb-2 md:mb-2.5')}>Coming later</p>
        <div className="hidden grid-cols-3 gap-4 md:grid">
          <div><p className="m-0 mb-0.5 text-meta font-semibold">Alerts by email or Slack</p><p className="m-0 text-label text-ink-muted font-normal">Get told when a day is flagged.</p></div>
          <div><p className="m-0 mb-0.5 text-meta font-semibold">Region and usage-type breakdown</p><p className="m-0 text-label text-ink-muted font-normal">On request, for a flagged day.</p></div>
          <div><p className="m-0 mb-0.5 text-meta font-semibold">Custom detection rules</p><p className="m-0 text-label text-ink-muted font-normal">Your own thresholds per service.</p></div>
        </div>
        <ul className="m-0 list-disc pl-[18px] text-ui leading-[1.7] text-slate-700 md:hidden">
          <li>Alerts by email or Slack</li><li>Region and usage-type breakdown, on request</li><li>Custom detection rules</li>
        </ul>
      </section>

      <p className="m-0 text-meta leading-[1.5] text-ink-muted md:text-label font-normal" data-testid="footnote">
        Credits AWS records without a service aren&apos;t included in any service&apos;s figures. While credits cover a service in full, its net spend is $0.00, so a usage increase doesn&apos;t appear here and may not be flagged when those credits end. Detection is a fixed rule; AI doesn&apos;t decide what is flagged<span className="hidden md:inline"> or how severe it is</span>. You can use this alongside AWS Cost Anomaly Detection; DevControl doesn&apos;t read its results. DevControl flags from $5 above a service&apos;s usual day; AWS&apos;s default alerts start at $100.
      </p>

      {panelGroup && !refused && (
        <AnomalyDetailPanel
          group={panelGroup}
          account={accountName(panelGroup.awsAccountId)}
          detail={detail.data}
          chart={chart}
          detailState={detail.isError ? 'error' : detail.data ? 'ready' : 'loading'}
          onRetry={() => detail.refetch()}
          nextDay={nextDay}
          creditSince={creditSince?.outcome === 'ok' ? creditSince.monthsFrom : null}
          nameOf={nameOf}
          onAction={onAction}
          onClose={closePanel}
        />
      )}
    </div>
  )
}

function SummaryCards({ state, summary, evaluated, tooNew, checkedDays }: {
  state: 'not_checked' | 'checked'
  summary: ReturnType<typeof summaryOf>
  evaluated: number | null
  tooNew: number
  /** checkedDaysLabel: how many finished days were evaluated. */
  checkedDays: string
}) {
  const none = state === 'not_checked'
  const quiet = state === 'checked' && summary.openGroups === 0
  const card = 'rounded-xl border border-[#E2E8F0] bg-white p-3.5 md:p-5'
  const label = 'm-0 mb-1.5 text-label font-semibold uppercase tracking-[0.06em] text-ink-muted md:mb-2 md:tracking-[0.08em]'
  const big = 'm-0 mb-1 text-kpi font-semibold leading-none tabular-nums md:mb-1.5'
  const muted = 'm-0 mb-1 text-card-title font-semibold text-ink-muted md:mb-1.5'
  const sub = 'm-0 text-label text-ink-muted font-normal'
  const both = (desktop: string, phone: string) => <><span className="hidden md:inline">{desktop}</span><span className="md:hidden">{phone}</span></>

  return (
    <section className="grid grid-cols-2 gap-2.5 md:grid-cols-4 md:gap-4" data-testid="summary-cards">
      <div className={card} data-testid="card-open">
        <p className={label}>{both('Open anomalies', 'Open')}</p>
        <p className={none ? muted : big}>{none ? '—' : summary.openGroups}</p>
        <p className={sub}>{none ? 'Not checked yet' : quiet ? checkedDays
          : both(`${summary.openDays} flagged ${summary.openDays === 1 ? 'day' : 'days'} · up to the last 30 finished days`, `${summary.openDays} flagged ${summary.openDays === 1 ? 'day' : 'days'}`)}</p>
      </div>
      <div className={card} data-testid="card-severity">
        <p className={label}>{both('Highest severity', 'Highest')}</p>
        {summary.highest && !none ? (
          <>
            <p className="m-0 mb-1 flex items-center gap-2 md:mb-1.5">
              <SeverityPill severity={summary.highest.severity} size="card" />
              <span className="hidden text-ui font-semibold md:inline">{serviceLabel(summary.highest.service)}</span>
            </p>
            <p className={sub}>{both(severityCountsLabel(summary.severityCounts), serviceLabel(summary.highest.service))}</p>
          </>
        ) : (
          <><p className={muted}>{none ? '—' : 'None'}</p><p className={sub}>{none ? 'Not checked yet' : 'No day flagged'}</p></>
        )}
      </div>
      <div className={card} data-testid="card-above">
        <p className={label}>{both('Spend above baseline', 'Above baseline')}</p>
        {summary.openDays > 0 && !none ? (
          <>
            <p className="m-0 mb-1 text-section font-semibold leading-[1.1] tabular-nums md:mb-1.5 md:text-kpi md:leading-none">{formatMoney(summary.above)}</p>
            <p className={sub}>{both('Estimate across open flagged days · not a bill', 'Estimate · not a bill')}</p>
          </>
        ) : (
          <><p className={muted}>{none ? '—' : 'Nothing flagged'}</p><p className={sub}>{none ? 'Not checked yet' : 'Shown when a day is flagged'}</p></>
        )}
      </div>
      <div className={card} data-testid="card-services">
        {quiet || none ? (
          <>
            <p className={label}>{both('Services checked', 'Checked')}</p>
            <p className={none || evaluated === null ? muted : big}>{none || evaluated === null ? '—' : evaluated}</p>
            <p className={sub}>{none ? 'Not checked yet' : tooNew === 0 ? 'All with 14+ finished days' : `With 14+ finished days; ${tooNew} too new`}</p>
          </>
        ) : (
          <>
            <p className={label}>{both('Services affected', 'Services')}</p>
            <p className={big}>{summary.services.length}</p>
            <p className={sub}>{both(`${summary.services.map(serviceLabel).join(' · ')} · in ${summary.accounts} ${summary.accounts === 1 ? 'account' : 'accounts'}`,
              `In ${summary.accounts} ${summary.accounts === 1 ? 'account' : 'accounts'}`)}</p>
          </>
        )}
      </div>
    </section>
  )
}

function StatePanel({ tone, title, body, testId }: { tone: 'green' | 'slate'; title: string; body: string; testId?: string }) {
  return (
    <section className={cn(CARD, 'flex items-start gap-3.5 px-6 py-[22px]')} data-testid={testId ?? 'state-panel'}>
      <div className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px]', tone === 'green' ? 'bg-[#ECFDF5]' : 'bg-[#F1F5F9]')}>
        {tone === 'green'
          ? <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#047857" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5" /></svg>
          : <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#64748B" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>}
      </div>
      <div><p className="m-0 mb-1 text-ui font-semibold">{title}</p><p className="m-0 text-meta leading-[1.55] text-ink-muted">{body}</p></div>
    </section>
  )
}

function CollectingPanel({ historyDays, requiredDays, startsAround }: { historyDays: number; requiredDays: number; startsAround: string | null }) {
  const pct = Math.max(0, Math.min(100, Math.round((historyDays / requiredDays) * 100)))
  return (
    <section className={cn(CARD, 'flex items-start gap-3.5 px-6 py-[22px]')} data-testid="collecting-history">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[#F1F5F9]">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#64748B" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
      </div>
      <div className="min-w-0 flex-1">
        <p className="m-0 mb-1 text-ui font-semibold">{startsAround === null ? 'Collecting history: no finished days with spend yet.' : `Collecting history: ${historyDays} of ${requiredDays} finished days`}</p>
        <p className="m-0 mb-3 text-meta leading-[1.55] text-ink-muted">
          A service needs {requiredDays} finished days of spend before its days can be compared with a baseline.{startsAround !== null && ` Checks start around ${dayLabel(startsAround)}.`}
        </p>
        <div role="img" aria-label={`${historyDays} of ${requiredDays} days collected`} className="h-1.5 max-w-[420px] overflow-hidden rounded-full bg-[#F1F5F9]">
          <div className="h-1.5 bg-[#A78BFA]" style={{ width: `${pct}%` }} />
        </div>
      </div>
    </section>
  )
}

