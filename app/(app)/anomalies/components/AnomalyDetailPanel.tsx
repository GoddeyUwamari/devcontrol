'use client'

/**
 * The anomaly detail (mock Detail: a side panel at desktop widths; mock
 * PhoneDetail: a full page on a phone). Every figure comes from the stored
 * finding (GET /api/cost-anomalies/:id) and the list's group. "How this was
 * found" is a fixed template over those numbers; nothing is written by AI.
 *
 * Actions apply to every day of the group: the API changes one stored day per
 * call, so a group action is one call per day, and the result names the days
 * that changed and the ones that didn't. It never reports success when any day
 * failed.
 */
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { cn } from '@/lib/utils'
import type { AnomalyDetail, AnomalyStatus, ChartPoint, CreditEvidence } from '@/lib/services/cost-anomalies.service'
import {
  type ActionSpec, type AnomalyGroup, COST_EXPLORER_URL, actionsFor, creditSentence, dayLabel, formatMoney,
  formatSignedMoney, historyLines, historyTime, howFoundText, rangeLabel, revisedTotal, serviceLabel, spendUnchanged, statusBeforeWithdrawal, thresholdsOf, whereToLook,
  withdrawnHowFoundText, withdrawnPanelNote,
} from '../anomalies-model'
import { ABOVE_TEXT, EYEBROW, SeverityPill, StatusLabel } from './bits'
import { DetailChart } from './DetailChart'

export type GroupAction = (spec: ActionSpec, group: AnomalyGroup) => Promise<{ ok: boolean; text: string }>

/** The app's md breakpoint (Tailwind default, 768 px): the side panel above it, the full phone page below. */
const DESKTOP_QUERY = '(min-width: 768px)'
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** Focusable elements inside `root` that are shown at this width (each breakpoint hides the other's controls). */
function focusablesIn(root: HTMLElement): HTMLElement[] {
  const shown = (el: HTMLElement) => {
    for (let n: HTMLElement | null = el; n && n !== root.parentElement; n = n.parentElement) {
      const style = window.getComputedStyle(n)
      if (style.display === 'none' || style.visibility === 'hidden') return false
    }
    return true
  }
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(shown)
}

export function AnomalyDetailPanel({ group, account, detail, chart, detailState, onRetry, nextDay, creditSince, nameOf, onAction, onClose }: {
  group: AnomalyGroup
  account: string
  detail: AnomalyDetail | undefined
  /** The chart's points: the stored chart, through the latest finished day when the trend is this account's (detailChartPoints). */
  chart: ChartPoint[] | null
  detailState: 'loading' | 'error' | 'ready'
  onRetry: () => void
  /** The first finished day after the group, when the page's trend has it for this account and service. */
  nextDay: { day: string; spend: number } | null
  /** The first day the account's latest credit read covered. */
  creditSince: string | null
  nameOf: (actor: string) => string
  onAction: GroupAction
  onClose: () => void
}) {
  const closeRef = useRef<HTMLButtonElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLElement>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)

  // S-3: a modal dialog. Focus starts on Close (desktop) or the back control (phone), Tab and Shift+Tab stay inside it,
  // Escape closes it, and closing returns focus to the control that opened it ("View details").
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { onClose(); return }
      const root = dialogRef.current
      if (e.key !== 'Tab' || !root) return
      const items = focusablesIn(root)
      if (items.length === 0) { e.preventDefault(); return }
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement
      if (!(active instanceof Node) || !root.contains(active)) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
      } else if (e.shiftKey && active === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && active === last) {
        e.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    const desktop = typeof window.matchMedia === 'function' && window.matchMedia(DESKTOP_QUERY).matches
    ;(desktop ? closeRef.current : backRef.current)?.focus()
    return () => {
      document.removeEventListener('keydown', onKey)
      if (opener?.isConnected) opener.focus()
    }
  }, [onClose])

  const label = serviceLabel(group.service)
  const n = group.days.length
  const range = rangeLabel(group.firstDay, group.lastDay)
  const withdrawn = group.status === 'withdrawn'
  const thresholds = thresholdsOf(detail?.day && (detail.day as unknown as { thresholds?: unknown }).thresholds)
  const flagged = new Set(group.days.map((d) => d.usageDay))
  const ids = new Set(group.days.map((d) => d.id))
  // What each day was first flagged with: a day open again carries only its latest figures (review L-1).
  const firstSpend = new Map((detail?.group.days ?? []).flatMap((d) => (typeof d.first?.spend === 'number' ? [[d.id, d.first.spend] as const] : [])))
  const history = detail ? historyLines(detail.history.filter((h) => ids.has(h.dayId)), group.days, nameOf, false, firstSpend) : []
  const historyPhone = detail ? historyLines(detail.history.filter((h) => ids.has(h.dayId)), group.days, nameOf, true, firstSpend) : []
  const userActed = detail?.history.some((h) => ids.has(h.dayId) && h.actor !== 'system') ?? false
  const evidence: CreditEvidence = detail?.creditEvidence ?? { state: 'unknown' }
  const credit = detail ? creditSentence(evidence, detail.creditNote, group.service, creditSince) : null
  const look = whereToLook(group.service)
  const actions = actionsFor(group.status)
  const revised = withdrawn ? revisedTotal(group.days) : null
  // O-8: a day withdrawn without a change in its own spend was not revised by AWS, so nothing here says it was.
  const sameSpend = withdrawn && group.days.some(spendUnchanged)
  const titleId = 'anomaly-detail-title'

  const run = async (spec: ActionSpec) => {
    setBusy(spec.action)
    setResult(null)
    try {
      setResult(await onAction(spec, group))
    } finally {
      setBusy(null)
    }
  }

  const actionButtons = (phone: boolean) => actions.map((spec, i) => {
    const primary = i === 0 && spec.action === 'acknowledge'
    return (
      <button key={spec.action} type="button" disabled={busy !== null} onClick={() => run(spec)}
        className={cn(
          'cursor-pointer font-[inherit] disabled:cursor-not-allowed disabled:border-slate-200 disabled:bg-slate-100 disabled:text-ink-muted',
          primary ? 'border-none bg-[#6D28D9] font-semibold text-white hover:bg-[#5B21B6]' : 'border border-[#E2E8F0] bg-white font-medium text-slate-700 hover:bg-[#F8FAFC]',
          phone ? cn('rounded-[10px]', primary ? 'min-h-12 text-card-title' : 'min-h-11 text-ui') : 'min-h-11 rounded-lg px-4 text-meta',
        )}>
        {busy === spec.action ? 'Saving…' : spec.label}
      </button>
    )
  })

  return (
    <div className="fixed inset-0 z-[60] flex justify-end md:bg-[rgba(15,23,42,0.35)]" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <aside ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-label="Anomaly details" data-testid="anomaly-detail"
        className="flex h-full w-full flex-col overflow-y-auto bg-white text-ink md:max-w-[660px] md:shadow-[-8px_0_24px_rgba(15,23,42,0.12)]">

        {/* Phone: back header */}
        <header className="relative flex items-center gap-1 border-b border-[#E2E8F0] px-2 py-2.5 md:hidden">
          <button ref={backRef} type="button" onClick={onClose} aria-label="Back to anomalies" className="flex h-11 w-11 cursor-pointer items-center justify-center border-none bg-transparent">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#334155" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
          </button>
          <span className="text-card-title font-semibold">Anomaly</span>
        </header>

        <div className="flex flex-1 flex-col gap-[18px] px-4 pb-6 pt-[18px] md:gap-5 md:px-8 md:py-7">
          {/* Title */}
          <div className="flex items-start justify-between gap-4">
            <div>
              <div className="mb-2 flex flex-wrap items-center gap-2 md:mb-1.5">
                {/* S-2: a withdrawn group's severity is history only (see History), never shown as current. */}
                {!withdrawn && <SeverityPill severity={group.severity} size="panel" />}
                <StatusLabel status={group.status} withdrawnAt={withdrawn ? group.days[n - 1].withdrawnAt : null} was={withdrawn ? statusBeforeWithdrawal(group.days) : null} className="text-meta md:text-label font-normal" />
                <span className="hidden text-label text-ink-muted md:inline font-normal">· {account} account</span>
              </div>
              <h2 id={titleId} className="m-0 hidden text-section font-semibold md:block">{label} spend, {range}{n > 1 ? ` (${n} days)` : ''}</h2>
              <h1 className="m-0 mb-1 text-section font-semibold md:hidden">{label}, {range}</h1>
              <p className="m-0 text-ui text-ink-muted md:hidden">{account} account{n > 1 ? ` · ${n} days` : ''}</p>
            </div>
            <button ref={closeRef} type="button" onClick={onClose} aria-label="Close" className="hidden h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-[#E2E8F0] bg-white md:flex">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#475569" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>
          </div>

          {withdrawn && (
            <p className="m-0 rounded-[10px] border border-[#E2E8F0] bg-[#F8FAFC] px-3.5 py-3 text-meta text-ink-muted" data-testid="detail-withdrawn">
              {withdrawnPanelNote(group.days)}
            </p>
          )}

          {/* Figures */}
          {withdrawn ? (
            // S-2: the revised spend is the main figure; the figures from when it was flagged are in History only.
            <div className="grid grid-cols-2 gap-2.5 md:gap-3" data-testid="detail-figures">
              <Figure label={sameSpend ? (n > 1 ? `Spend, ${n} days` : 'Spend that day') : n > 1 ? `Revised spend, ${n} days` : 'Revised spend'} value={revised === null ? 'Not recorded' : formatMoney(revised)} />
              <Figure label="Baseline" value={`${formatMoney(group.baselinePerDay)}/day`} />
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-2.5 md:grid-cols-3 md:gap-3" data-testid="detail-figures">
              <Figure label={n > 1 ? `Spend, ${n} days` : 'Spend that day'} value={formatMoney(group.spend)} />
              <Figure label="Baseline" value={`${formatMoney(group.baselinePerDay)}/day`} />
              <Figure label="Above baseline" value={formatSignedMoney(group.above)} tone={group.severity} wide />
            </div>
          )}

          {/* Chart */}
          <div className="rounded-xl border border-[#E2E8F0] p-3.5 md:p-4">
            <p className="m-0 mb-0.5 text-ui font-semibold md:text-meta">{label} daily net spend<span className="hidden md:inline"> · {account}</span></p>
            <p className="m-0 mb-2.5 text-label text-ink-muted md:mb-3 font-normal">
              <span className="hidden md:inline">$ per day · last {chart?.length ?? 30} finished days · dashed line = baseline (14-day median)</span>
              <span className="md:hidden">Last {chart?.length ?? 30} finished days · dashed = baseline</span>
            </p>
            {detailState === 'ready' && chart ? (
              <>
                <div className="hidden md:block"><DetailChart points={chart} flagged={flagged} withdrawn={withdrawn} sameSpend={sameSpend} service={label} variant="desktop" /></div>
                <div className="md:hidden"><DetailChart points={chart} flagged={flagged} withdrawn={withdrawn} sameSpend={sameSpend} service={label} variant="phone" /></div>
              </>
            ) : <DetailStatus state={detailState} onRetry={onRetry} />}
          </div>

          {/* Days (phone) */}
          {n > 1 && (
            <section className="md:hidden">
              <p className={cn(EYEBROW, 'mb-2')}>Days</p>
              <div className="flex flex-col gap-1.5 text-ui tabular-nums">
                {group.days.map((d) => (withdrawn ? (
                  <p key={d.id} className="m-0 flex justify-between">
                    <span>{dayLabel(d.usageDay)}</span>
                    <span className="text-ink-muted">{spendUnchanged(d) ? '' : 'Revised '}{d.revisedSpend === null ? '—' : formatMoney(d.revisedSpend)}</span>
                  </p>
                ) : (
                  <p key={d.id} className="m-0 flex justify-between">
                    <span>{dayLabel(d.usageDay)} · {formatMoney(d.spend)}</span>
                    <span className={ABOVE_TEXT[d.severity]}>{formatSignedMoney(d.above)}</span>
                  </p>
                )))}
              </div>
            </section>
          )}

          {/* How this was found */}
          <section className="flex flex-col gap-1.5">
            <p className={EYEBROW}>How this was found</p>
            <p className="m-0 hidden text-meta leading-[1.6] text-slate-700 md:block" data-testid="how-found">
              {withdrawn ? withdrawnHowFoundText(group.days, nextDay) : howFoundText(group.days, thresholds, nextDay)}
            </p>
            <p className="m-0 text-ui leading-[1.6] text-slate-700 md:hidden" data-testid="how-found-phone">
              {withdrawn ? withdrawnHowFoundText(group.days, nextDay) : howFoundText(group.days, thresholds, nextDay, true)}
            </p>
            <p className="m-0 hidden text-label text-ink-muted md:block font-normal" data-testid="detail-source">
              Source: AWS Cost Explorer, daily spend for {group.service} in the {account} account.{credit ? ` ${credit}` : ''}
            </p>
            {credit && <p className="m-0 text-meta leading-[1.5] text-ink-muted md:hidden" data-testid="detail-credit-phone">{credit}</p>}
          </section>

          {/* Where to look */}
          <section className="flex flex-col gap-1.5">
            <p className={EYEBROW}>Where to look</p>
            {look ? (
              <>
                <p className="m-0 hidden text-meta leading-[1.6] text-slate-700 md:block">
                  Check what ran in the {account} account from {dayLabel(group.firstDay)}: {look}.{' '}
                  <Link href="/infrastructure" className="text-ink-accent underline hover:text-violet-800">{label} resources in DevControl</Link>
                  {' · '}
                  <a href={COST_EXPLORER_URL} target="_blank" rel="noopener noreferrer" className="text-ink-accent underline hover:text-violet-800">Open in AWS Cost Explorer</a>
                </p>
                <p className="m-0 mb-2 text-ui leading-[1.6] text-slate-700 md:hidden">{look.charAt(0).toUpperCase() + look.slice(1)}, from {dayLabel(group.firstDay)}.</p>
                {/* Touch screens give links a 44 px minimum height (globals.css); the text is centred in it. */}
                <div className="flex flex-col md:hidden">
                  <Link href="/infrastructure" className="flex items-center text-ui text-ink-accent no-underline">{label} resources in DevControl</Link>
                  <a href={COST_EXPLORER_URL} target="_blank" rel="noopener noreferrer" className="flex items-center text-ui text-ink-accent no-underline">Open in AWS Cost Explorer</a>
                </div>
              </>
            ) : (
              <p className="m-0 text-ui leading-[1.6] text-slate-700 md:text-meta">
                AWS records {label} as its own line, not as resources DevControl lists; see it in AWS Cost Explorer.{' '}
                <a href={COST_EXPLORER_URL} target="_blank" rel="noopener noreferrer" className="text-ink-accent underline hover:text-violet-800">Open in AWS Cost Explorer</a>
              </p>
            )}
          </section>

          {/* History */}
          <section className="flex flex-col gap-1.5 md:gap-2" data-testid="detail-history">
            <p className={EYEBROW}>History</p>
            {detailState !== 'ready' ? <DetailStatus state={detailState} onRetry={onRetry} /> : (
              <>
                <div className="hidden flex-col gap-2 md:flex">
                  {history.map((h, i) => (
                    <p key={i} className="m-0 text-meta text-slate-700"><strong className="font-semibold">{historyTime(h.at, true)}</strong> · {h.text}</p>
                  ))}
                  {group.status === 'open' && !userActed && <p className="m-0 text-meta text-ink-muted">No one has acknowledged or resolved it yet.</p>}
                </div>
                <div className="flex flex-col gap-1 text-meta text-slate-700 md:hidden">
                  {historyPhone.map((h, i) => <p key={i} className="m-0">{historyTime(h.at, false)} · {h.text}</p>)}
                  {group.status === 'open' && !userActed && <p className="m-0 text-ink-muted">Not acknowledged or resolved yet</p>}
                </div>
              </>
            )}
          </section>

          {result && (
            <p role={result.ok ? 'status' : 'alert'} data-testid="action-result"
              className={cn('m-0 rounded-lg px-3 py-2 text-meta', result.ok ? 'bg-[#ECFDF5] text-emerald-700' : 'bg-[#FEF2F2] text-ink-danger')}>
              {result.text}
            </p>
          )}

          {/* Actions, desktop */}
          {actions.length > 0 && (
            <div className="mt-auto hidden flex-wrap gap-2 border-t border-[#F1F5F9] pt-3 md:flex" data-testid="detail-actions">{actionButtons(false)}</div>
          )}
        </div>

        {/* Actions, phone: sticky footer */}
        {actions.length > 0 && (
          <footer className="sticky bottom-0 flex flex-col gap-2 border-t border-[#E2E8F0] bg-white px-4 py-3 md:hidden" data-testid="detail-actions-phone">
            {(() => {
              const buttons = actionButtons(true)
              const [first, ...rest] = buttons
              return actions[0].action === 'acknowledge'
                ? <>{first}{rest.length > 0 && <div className="grid grid-cols-2 gap-2">{rest}</div>}</>
                : <div className={cn('grid gap-2', buttons.length > 1 ? 'grid-cols-2' : 'grid-cols-1')}>{buttons}</div>
            })()}
          </footer>
        )}
      </aside>
    </div>
  )
}

function Figure({ label, value, tone, wide }: { label: string; value: string; tone?: AnomalyGroup['severity']; wide?: boolean }) {
  const red = tone === 'high' || tone === 'medium' || tone === 'low'
  return (
    <div className={cn('rounded-[10px] border p-3 md:px-3.5', wide && 'col-span-2 md:col-span-1',
      red ? 'border-[#FEE2E2] bg-[#FEF2F2]' : 'border-[#F1F5F9] bg-[#F8FAFC]')}>
      <p className={cn('m-0 mb-1 text-label font-semibold md:uppercase md:tracking-[0.06em]', red ? 'text-ink-danger' : 'text-ink-muted')}>{label}</p>
      <p className={cn('m-0 font-semibold tabular-nums', wide ? 'text-section' : 'text-section', red && 'text-ink-danger')}>{value}</p>
    </div>
  )
}

function DetailStatus({ state, onRetry }: { state: 'loading' | 'error' | 'ready'; onRetry: () => void }) {
  if (state === 'loading') return <p className="m-0 text-meta text-ink-muted" role="status">Loading…</p>
  return (
    <p className="m-0 text-meta text-ink-danger" role="alert">
      Couldn&apos;t load the details.{' '}
      <button type="button" onClick={onRetry} className="cursor-pointer border-none bg-transparent p-0 font-[inherit] text-ink-accent underline">Try again</button>
    </p>
  )
}

export type { AnomalyStatus }
