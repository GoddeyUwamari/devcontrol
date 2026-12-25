'use client'

import { useEffect, useRef } from 'react'
import {
  FARGATE_ACCOUNT_LEVEL, FARGATE_BILLED_BY_AWS, FARGATE_CARD_ID, FARGATE_COLLAPSE_BUTTON, FARGATE_COLLAPSED_TITLE,
  FARGATE_ECS_NOT_FARGATE_DETAIL, FARGATE_LOAD_FAILED, FARGATE_LOADING, FARGATE_NET_BASIS, FARGATE_NET_NOT_RECONCILED,
  FARGATE_NET_TITLE, FARGATE_OTHER_ECS_DETAIL_PHONE, FARGATE_REQUEST_DISCLOSURE, FARGATE_SHOW_BUTTON, FARGATE_USAGE_BASIS,
  FARGATE_USAGE_TITLE, FARGATE_WINDOWS_SUFFIX, fargateCollapsedLine, fargateNothingReported, fargateOtherDisclosure,
  fargateOtherEcsDisclosure, fargateSplitView, type FargateEcsRow, type FargateUsageTypeLine,
} from './fargate-split'
import { COST_CURRENCY_NOT_SHOWN_TEXT } from './cost-display'
import type { FargateSplitState } from './useFargateSplit'

const HEADING_ID = 'fargate-split-heading'
const SECTION = 'bg-white rounded-xl border border-slate-200 mb-5 min-w-0'

/** The usage-type names behind an Other row, in a disclosure (rulings 4, 5). Names as AWS gives them. */
function UsageTypeNames({ summary, names, testId }: { summary: string; names: FargateUsageTypeLine[]; testId: string }) {
  return (
    <details className="text-meta text-ink-muted" data-testid={testId}>
      {/* Phone: a 44px target (the phone board). */}
      <summary className="cursor-pointer min-h-11 flex items-center sm:min-h-0 sm:list-item">{summary}</summary>
      <span className="block pl-3.5 sm:pt-1.5 font-mono text-label font-normal [overflow-wrap:anywhere]">
        {names.map((n) => (
          <span key={n.usageType} className="block">
            <span data-testid="fargate-usage-type-name">{n.usageType}</span> · {n.amount}
          </span>
        ))}
      </span>
    </details>
  )
}

/** A row with the ECS net, outside the Fargate total: "ECS charges that aren't Fargate" or "Other ECS charges". */
function EcsRow({ row }: { row: FargateEcsRow }) {
  return (
    <div className="flex flex-col gap-1 sm:gap-1.5 text-ui text-slate-900 min-w-0" data-testid={`fargate-row-${row.key}`}>
      <span className="flex justify-between gap-2">
        <span className="min-w-0">
          {row.label}
          <span className="hidden sm:inline text-meta text-ink-muted"> · {row.detail}</span>
        </span>
        <b className="font-semibold tabular-nums shrink-0" data-testid="fargate-row-amount">{row.amount}</b>
      </span>
      <span className="sm:hidden text-meta text-ink-muted">{row.key === 'other_ecs' ? FARGATE_OTHER_ECS_DETAIL_PHONE : FARGATE_ECS_NOT_FARGATE_DETAIL}</span>
      {row.names.length > 0 && <UsageTypeNames summary={fargateOtherEcsDisclosure(row.names.length)} names={row.names} testId="fargate-other-ecs-names" />}
    </div>
  )
}

/**
 * The Fargate split card under the Costs page's bottom row (founder LOCKED v2, Dec 4; States A, B, C, H and
 * the opened card of Main/Phone). `state` comes from useFargateSplit; `hidden` renders nothing.
 */
export function FargateSplitCard({ state, onShow, onCollapse }: { state: FargateSplitState; onShow: () => void; onCollapse: () => void }) {
  // After Show or Collapse the button that had focus is gone: focus moves to the card's heading.
  // Every action changes the state's kind (collapsed → loading → opened, opened → collapsed), so the effect runs
  // after each. Through loading the flag is kept, so the opened card's heading gets focus too, unless the user has
  // moved focus elsewhere on the page meanwhile.
  const headingRef = useRef<HTMLHeadingElement>(null)
  const moveFocus = useRef(false)
  useEffect(() => {
    if (!moveFocus.current) return
    const active = document.activeElement
    if (active && active !== document.body && !document.getElementById(FARGATE_CARD_ID)?.contains(active)) {
      moveFocus.current = false
      return
    }
    headingRef.current?.focus()
    if (state.kind !== 'loading') moveFocus.current = false
  }, [state.kind])
  const show = () => { moveFocus.current = true; onShow() }
  const collapse = () => { moveFocus.current = true; onCollapse() }

  if (state.kind === 'hidden') return null

  const heading = (text: string, className: string) => (
    <h2 id={HEADING_ID} ref={headingRef} tabIndex={-1} className={`m-0 font-semibold text-slate-900 outline-none ${className}`}>{text}</h2>
  )

  if (state.kind === 'collapsed') {
    return (
      <section id={FARGATE_CARD_ID} aria-labelledby={HEADING_ID} className={`${SECTION} p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3`} data-testid="fargate-card" data-state="collapsed">
        <div className="flex flex-col gap-1 min-w-0">
          {heading(FARGATE_COLLAPSED_TITLE, 'text-card-title')}
          <p className="m-0 text-meta text-ink-muted" data-testid="fargate-collapsed-line">{fargateCollapsedLine(state.ecsMonthToDate)}</p>
        </div>
        <button type="button" onClick={show} className="min-h-11 px-4 rounded-lg border-0 bg-violet-800 hover:bg-violet-900 text-white text-ui font-semibold cursor-pointer transition-colors">
          {FARGATE_SHOW_BUTTON}
        </button>
        {/* Founder ruling Q-5: the one-request line only until the breakdown has loaded once in this session; after that,
            showing it again reuses the answer and makes no request, so the line would be untrue. */}
        {!state.loaded && <p className="m-0 basis-full text-label font-normal text-ink-muted" data-testid="fargate-request-disclosure">{FARGATE_REQUEST_DISCLOSURE}</p>}
      </section>
    )
  }

  if (state.kind === 'loading') {
    return (
      <section id={FARGATE_CARD_ID} aria-labelledby={HEADING_ID} aria-busy="true" className={`${SECTION} p-4 sm:p-5 flex flex-col gap-3`} data-testid="fargate-card" data-state="loading">
        {heading(FARGATE_COLLAPSED_TITLE, 'text-card-title')}
        <p className="m-0 text-meta text-ink-muted" role="status">{FARGATE_LOADING}</p>
        <span className="block h-2 w-[70%] rounded-full bg-slate-100" aria-hidden="true" />
        <span className="block h-2 w-[45%] rounded-full bg-slate-100" aria-hidden="true" />
      </section>
    )
  }

  if (state.kind === 'failed') {
    // 502 (a held failure included), 409 or anything else: no figure, no retry (ruling 7).
    return (
      <section id={FARGATE_CARD_ID} aria-labelledby={HEADING_ID} className={`${SECTION} p-4 sm:p-5 flex flex-col gap-2`} data-testid="fargate-card" data-state="failed">
        {heading(FARGATE_COLLAPSED_TITLE, 'text-card-title')}
        {/* Announced (review N-7): the loading line it replaces was a status too. */}
        <p className="m-0 text-ui text-slate-700" role="status">{FARGATE_LOAD_FAILED}</p>
      </section>
    )
  }

  if (state.kind === 'currency') {
    // FD-7: the amounts are not in USD. No figure, no $0, and no button: a request would not change the answer.
    return (
      <section id={FARGATE_CARD_ID} aria-labelledby={HEADING_ID} className={`${SECTION} p-4 sm:p-5 flex flex-col gap-2`} data-testid="fargate-card" data-state="currency">
        {heading(FARGATE_COLLAPSED_TITLE, 'text-card-title')}
        <p className="m-0 text-ui text-slate-700" role="status">{COST_CURRENCY_NOT_SHOWN_TEXT}</p>
      </section>
    )
  }

  const view = fargateSplitView(state.data)
  if (view.kind === 'nothing_reported') {
    // totals null: nothing reported yet, never a $0 month (ruling 6).
    return (
      <section id={FARGATE_CARD_ID} aria-labelledby={HEADING_ID} className={`${SECTION} p-4 sm:p-5 flex flex-col gap-2`} data-testid="fargate-card" data-state="nothing-reported">
        {heading(FARGATE_COLLAPSED_TITLE, 'text-card-title')}
        <p className="m-0 text-ui text-slate-700">{fargateNothingReported(view.month)}</p>
      </section>
    )
  }

  const collapseButton = (className: string) => (
    <button type="button" onClick={collapse} className={`min-h-11 px-4 rounded-lg border border-slate-300 bg-white hover:border-slate-400 text-slate-700 text-ui font-semibold cursor-pointer transition-colors ${className}`}>
      {FARGATE_COLLAPSE_BUTTON}
    </button>
  )

  // The opened card's head and foot, shared by the breakdown and the no-Fargate-usage answer (founder ruling N-4).
  const header = (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex flex-col gap-1.5 min-w-0">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          {heading(view.title, 'text-section tracking-tight')}
          <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-800 text-label" data-testid="fargate-billed-by-aws">{FARGATE_BILLED_BY_AWS}</span>
        </div>
        <p className="m-0 text-ui font-semibold text-slate-900" data-testid="fargate-freshness">
          {view.freshness.lead}
          {view.freshness.rest.length > 0 && (
            <span className="font-normal text-ink-muted">{view.freshness.lead ? ' · ' : ''}{view.freshness.rest.join(' · ')}</span>
          )}
        </p>
        <p className="m-0 text-meta sm:text-ui text-ink-muted">{FARGATE_ACCOUNT_LEVEL}</p>
      </div>
      {/* Desktop: top right (Main). Phone: at the foot of the card (Phone). */}
      {collapseButton('hidden sm:inline-flex items-center')}
    </div>
  )
  // The ECS net: its own figure on its own basis, in its own box. Nothing joins it to the rows (ruling 8).
  // The not-reconcile sentence names the Fargate usage breakdown, so only the card that shows one carries it
  // (founder ruling, Dec 5: the no-usage card leaves it out; the opened card keeps it word for word).
  const netBox = ({ notReconciled }: { notReconciled: boolean }) => (
    <div className="rounded-[10px] border border-slate-200 bg-slate-50 p-3.5 sm:p-4 flex flex-col gap-1.5" data-testid="fargate-net">
      <span className="text-ui font-semibold text-slate-900">{FARGATE_NET_TITLE}</span>
      <span className="text-meta text-ink-muted">{FARGATE_NET_BASIS}</span>
      <span className="flex flex-wrap items-baseline gap-x-2">
        <b className="text-heading text-slate-900 tabular-nums" data-testid="fargate-net-total">{view.ecsNet}</b>
        {view.soFar && <span className="text-meta text-ink-muted">{view.soFar}</span>}
      </span>
      {notReconciled && <span className="text-meta text-ink-muted" data-testid="fargate-net-not-reconciled">{FARGATE_NET_NOT_RECONCILED}</span>}
    </div>
  )
  const footer = (
    <div className="border-t border-slate-200 pt-3 sm:pt-3.5 flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:justify-between sm:gap-x-6 sm:gap-y-2 text-meta text-ink-muted" data-testid="fargate-footer">
      {view.footer.days && <span>{view.footer.days}</span>}
      <span>{view.footer.request}</span>
    </div>
  )

  if (view.kind === 'no_fargate_usage') {
    // Reported days, Fargate usage $0 (founder rulings N-4): the message instead of the Fargate usage figures, then the
    // ECS rows and the net in the ruled order. One column, as wide as the opened card's net column on desktop.
    return (
      <section id={FARGATE_CARD_ID} aria-labelledby={HEADING_ID} className={`${SECTION} p-4 sm:p-6 flex flex-col gap-4 sm:gap-5`} data-testid="fargate-card" data-state="no-fargate-usage">
        {header}
        <div className="flex flex-col gap-3.5 min-w-0 lg:w-1/2" data-testid="fargate-no-usage-body">
          <p className="m-0 text-ui text-slate-700" data-testid="fargate-no-usage">{view.message}</p>
          {view.notFargateRow && <EcsRow row={view.notFargateRow} />}
          {netBox({ notReconciled: false })}
          {view.otherEcsRow && <EcsRow row={view.otherEcsRow} />}
        </div>
        {footer}
        {collapseButton('sm:hidden w-full')}
      </section>
    )
  }

  return (
    <section id={FARGATE_CARD_ID} aria-labelledby={HEADING_ID} className={`${SECTION} p-4 sm:p-6 flex flex-col gap-4 sm:gap-5`} data-testid="fargate-card" data-state="opened">
      {header}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 lg:gap-6 items-start">
        {/* Fargate usage: before credits, refunds and Savings Plans. */}
        <div className="flex flex-col gap-3.5 min-w-0" data-testid="fargate-usage">
          <div className="flex flex-col gap-0.5">
            <span className="text-ui font-semibold text-slate-900">{FARGATE_USAGE_TITLE}</span>
            <span className="text-meta text-ink-muted">{FARGATE_USAGE_BASIS}</span>
            <span className="flex flex-wrap items-baseline gap-x-2">
              <b className="text-kpi text-slate-900 tabular-nums" data-testid="fargate-usage-total">{view.fargateTotal}</b>
              {view.soFar && <span className="text-meta text-ink-muted">{view.soFar}</span>}
            </span>
          </div>
          {view.rows.length > 0 && (
            <ul className="m-0 p-0 list-none flex flex-col gap-3 text-ui text-slate-900">
              {view.rows.map((row) => (
                <li key={row.key} className="flex flex-col gap-1.5 min-w-0" data-testid={`fargate-row-${row.key}`}>
                  <span className="flex justify-between gap-2">
                    <span className="min-w-0">
                      {row.label}
                      {row.key === 'windows_os_license' && <span className="text-meta text-ink-muted"> {FARGATE_WINDOWS_SUFFIX}</span>}
                    </span>
                    <b className="font-semibold tabular-nums shrink-0" data-testid="fargate-row-amount">{row.amount}</b>
                  </span>
                  <span className="block h-2 rounded-full bg-slate-100" aria-hidden="true">
                    <span className={`block h-2 rounded-full ${row.other ? 'bg-slate-400' : 'bg-blue-600'}`} style={{ width: `${row.barPercent}%` }} data-testid="fargate-bar" />
                  </span>
                  {row.other && row.names.length > 0 && (
                    <UsageTypeNames summary={fargateOtherDisclosure(row.names.length)} names={row.names} testId="fargate-other-fargate-names" />
                  )}
                </li>
              ))}
            </ul>
          )}
          {view.architectureNote && <p className="m-0 text-meta text-ink-muted" data-testid="fargate-architecture">{view.architectureNote}</p>}
        </div>

        {/* The ECS net box and the ECS rows outside the Fargate total. */}
        <div className="flex flex-col gap-3.5 min-w-0">
          {netBox({ notReconciled: true })}
          {view.ecsRows.map((row) => <EcsRow key={row.key} row={row} />)}
        </div>
      </div>

      {footer}

      {collapseButton('sm:hidden w-full')}
    </section>
  )
}
