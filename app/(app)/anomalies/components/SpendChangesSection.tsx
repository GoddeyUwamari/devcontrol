'use client'

/**
 * "Spend changes by service" (mock Main + Phone). Descriptive only: the latest
 * finished day against the mean of the 7 finished days before it, per service,
 * from the existing 90-day cost trend (GET /api/platform/costs/trend?range=90d,
 * the same cached Cost Explorer read the Dashboard and detection use). The
 * trend covers the organization's connected AWS account, so the caption names
 * that account.
 */
import { useState } from 'react'
import { cn } from '@/lib/utils'
import { COST_CURRENCY_NOT_SHOWN_TEXT } from '@/lib/cost-trend-basis'
import {
  type SpendChanges, changeLabel, dayLabel, formatMoney, formatPct, formatSignedMoney, isNotableIncrease, serviceLabel, smallChangeLabel,
} from '../anomalies-model'
import { CARD } from './bits'

const DESKTOP_ROWS = 5
const PHONE_ROWS = 3

export function SpendChangesSection({ state, account, servicesChecked = null }: {
  /** 'currency': the trend is not all in USD (FD-7). */
  state: { kind: 'loading' } | { kind: 'error' } | { kind: 'currency' } | { kind: 'ready'; data: SpendChanges | null }
  /** What the trend covers: the connected account's name, "Consolidated bill (<N> accounts)" for a consolidated bill (ruling Q6), or null when unknown. */
  account: string | null
  /** The "Services checked" card's count when that card is shown; null otherwise. */
  servicesChecked?: number | null
}) {
  const [showAll, setShowAll] = useState(false)
  const heading = <h2 className="m-0 mb-0.5 text-card-title font-semibold">Spend changes by service</h2>

  if (state.kind !== 'ready' || !state.data) {
    const text = state.kind === 'loading' ? 'Loading spend by service…'
      : state.kind === 'error' ? "Couldn't load spend by service."
      : state.kind === 'currency' ? COST_CURRENCY_NOT_SHOWN_TEXT
        : 'Not enough finished days to compare yet: each service needs the 7 finished days before the latest one.'
    return (
      <section className={cn(CARD, 'overflow-hidden')} data-testid="spend-changes" aria-busy={state.kind === 'loading'}>
        <div className="px-4 py-3.5 md:px-5 md:py-4">
          {heading}
          <p className="m-0 text-meta text-ink-muted md:text-label font-normal" data-testid="spend-changes-status">{text}</p>
        </div>
      </section>
    )
  }

  const { day, rows } = state.data
  // Copy bundle item 3a: the card counts every service the detector checked (14+ finished days, any spend); this list
  // has only the services with charges on the day or the 7 finished days before it (anomalies-model spendChanges).
  const notListed = servicesChecked !== null && rows.length < servicesChecked
    ? `Services with no charges on ${dayLabel(day)} or the 7 finished days before it aren't listed, so this shows fewer than the ${servicesChecked} services checked.`
    : null
  const desktopRows = showAll ? rows : rows.slice(0, DESKTOP_ROWS)
  const phoneRows = showAll ? rows : rows.slice(0, PHONE_ROWS)
  const changeColor = (r: (typeof rows)[number]) => (isNotableIncrease(r) ? 'text-ink-warning' : 'text-ink-muted')
  const avg = (r: (typeof rows)[number]) => (r.average === null ? `New · ${r.newDays} finished ${r.newDays === 1 ? 'day' : 'days'}` : formatMoney(r.average))
  const toggle = (shown: number) => rows.length > shown && (
    <>
      {' · '}
      <button type="button" onClick={() => setShowAll((v) => !v)} className="cursor-pointer border-none bg-transparent p-0 font-[inherit] text-ink-accent underline hover:text-violet-800">
        {showAll ? 'Show fewer' : 'Show all'}
      </button>
    </>
  )

  return (
    <section className={cn(CARD, 'overflow-hidden')} data-testid="spend-changes">
      <div className="border-b border-[#F1F5F9] px-4 py-3.5 md:px-5 md:py-4">
        {heading}
        <p className="m-0 hidden text-label text-ink-muted md:block font-normal" data-testid="spend-changes-caption">
          {dayLabel(day)} against each service&apos;s 7-day average{account ? ` · ${account}` : ''} · largest increases first
        </p>
        <p className="m-0 text-meta text-ink-muted md:hidden">{dayLabel(day)} vs each service&apos;s 7-day average</p>
      </div>

      {rows.length === 0 ? (
        <p className="m-0 px-4 py-4 text-meta text-ink-muted md:px-5">No service had charges on {dayLabel(day)} or the 7 finished days before it.</p>
      ) : (
        <>
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[700px] border-collapse text-meta" data-testid="spend-changes-table">
              <thead>
                <tr className="bg-[#F8FAFC] text-left text-label text-ink-muted font-normal">
                  <th scope="col" className="px-5 py-2.5 font-semibold">Service</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-semibold">{dayLabel(day)}</th>
                  <th scope="col" className="px-3 py-2.5 text-right font-semibold">7-day average</th>
                  <th scope="col" className="px-5 py-2.5 text-right font-semibold">Change</th>
                </tr>
              </thead>
              <tbody>
                {desktopRows.map((r) => (
                  <tr key={r.service} className="border-t border-[#F1F5F9]" data-testid="spend-change-row">
                    <td className="px-5 py-3 font-semibold">{serviceLabel(r.service)}</td>
                    <td className="px-3 py-3 text-right tabular-nums">{formatMoney(r.spend)}</td>
                    <td className="px-3 py-3 text-right tabular-nums text-ink-muted">{avg(r)}</td>
                    <td className={cn('px-5 py-3 text-right tabular-nums', changeColor(r))}>{changeLabel(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="m-0 px-5 pb-3.5 pt-2.5 text-label text-ink-muted font-normal">
              Showing {desktopRows.length} of {rows.length} {rows.length === 1 ? 'service' : 'services'}{toggle(DESKTOP_ROWS)}
            </p>
            {notListed && <p className="m-0 -mt-2 px-5 pb-3.5 text-label text-ink-muted font-normal" data-testid="spend-changes-not-listed">{notListed}</p>}
          </div>

          <div className="md:hidden" data-testid="spend-changes-phone">
            {phoneRows.map((r, i) => (
              <div key={r.service} className={cn('flex justify-between gap-3 px-4 py-3', i < phoneRows.length - 1 && 'border-b border-[#F1F5F9]')}>
                <div>
                  <p className="m-0 text-ui font-semibold">{serviceLabel(r.service)}</p>
                  <p className="m-0 mt-0.5 text-meta tabular-nums text-ink-muted">
                    {formatMoney(r.spend)} · {r.average === null ? avg(r) : `avg ${formatMoney(r.average)}`}
                  </p>
                </div>
                <p className={cn('m-0 text-right text-meta tabular-nums', changeColor(r))}>
                  {r.change === null ? '—' : smallChangeLabel(r) ?? (<>{formatSignedMoney(r.change)}<br />{formatPct(r.pct)}</>)}
                </p>
              </div>
            ))}
            <p className="m-0 px-4 pb-3.5 pt-2.5 text-meta text-ink-muted">
              {phoneRows.length} of {rows.length} {rows.length === 1 ? 'service' : 'services'}{toggle(PHONE_ROWS)}
            </p>
            {notListed && <p className="m-0 -mt-2 px-4 pb-3.5 text-meta text-ink-muted" data-testid="spend-changes-not-listed">{notListed}</p>}
          </div>
        </>
      )}
    </section>
  )
}
