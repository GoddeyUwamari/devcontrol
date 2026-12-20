'use client'

/**
 * The Anomalies table (desktop, mock Main) and list (phone, mock Phone).
 * Fixed columns: Severity | Service (16px chevron slot on every row) | AWS
 * account | Days | Spend | Baseline / day | Above baseline | % above | Status |
 * action. An expanded group's day rows put their pill under Severity and their
 * date under Days. Withdrawn rows (state E) say what AWS revised, or that a later
 * check no longer flags the day, instead of showing figures that no longer apply.
 */
import { Fragment } from 'react'
import { cn } from '@/lib/utils'
import type { AnomalyDay } from '@/lib/services/cost-anomalies.service'
import {
  type AnomalyGroup, dayLabel, formatMoney, formatPct, formatSignedMoney, groupDaysLabel, serviceLabel, statusBeforeWithdrawal, withdrawnPanelNote,
  withdrawnSentence,
} from '../anomalies-model'
import { ABOVE_TEXT, SeverityPill, StatusLabel } from './bits'

const TD = 'px-3 align-middle'
const NUM = 'text-right tabular-nums'

function Chevron({ open }: { open: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#64748B" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true"
      style={{ transform: open ? 'none' : 'rotate(-90deg)' }}>
      <path d="M6 9l6 6 6-6" />
    </svg>
  )
}

export function AnomaliesTable({ groups, accountName, expanded, onToggle, onOpen, emptyText }: {
  groups: AnomalyGroup[]
  accountName: (awsAccountId: string) => string
  expanded: ReadonlySet<string>
  onToggle: (key: string) => void
  onOpen: (group: AnomalyGroup) => void
  emptyText: string
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[1100px] table-fixed border-collapse text-meta" data-testid="anomalies-table">
        <colgroup>
          <col style={{ width: '9%' }} /><col style={{ width: '10%' }} /><col style={{ width: '10%' }} /><col style={{ width: '13%' }} />
          <col style={{ width: '10%' }} /><col style={{ width: '10%' }} /><col style={{ width: '11%' }} /><col style={{ width: '7%' }} />
          <col style={{ width: '9%' }} /><col style={{ width: '11%' }} />
        </colgroup>
        <thead>
          <tr className="bg-[#F8FAFC] text-left text-label text-ink-muted font-normal">
            <th scope="col" className="py-2.5 pl-5 pr-3 font-semibold">Severity</th>
            <th scope="col" className="px-3 py-2.5 font-semibold">
              <span aria-hidden="true" className="mr-1.5 inline-block h-px w-4" />Service
            </th>
            <th scope="col" className="px-3 py-2.5 font-semibold">AWS account</th>
            <th scope="col" className="px-3 py-2.5 font-semibold">Days</th>
            <th scope="col" className="px-3 py-2.5 text-right font-semibold">Spend</th>
            <th scope="col" className="px-3 py-2.5 text-right font-semibold">Baseline / day</th>
            <th scope="col" className="px-3 py-2.5 text-right font-semibold">Above baseline</th>
            <th scope="col" className="px-3 py-2.5 text-right font-semibold">% above</th>
            <th scope="col" className="py-2.5 pl-6 pr-3 font-semibold">Status</th>
            <th scope="col" className="py-2.5 pl-3 pr-5 font-semibold"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {groups.length === 0 && (
            <tr className="border-t border-[#F1F5F9]">
              <td colSpan={10} className="px-5 py-6 text-meta text-ink-muted" data-testid="anomalies-table-empty">{emptyText}</td>
            </tr>
          )}
          {groups.map((g) => {
            const multi = g.days.length > 1
            const isOpen = multi && expanded.has(g.key)
            const withdrawn = g.status === 'withdrawn'
            // Days that had different statuses before: "was Open and Not an anomaly" needs more room than one status.
            const mixedBefore = withdrawn && new Set(g.days.map((d) => d.statusBeforeWithdrawal).filter((b) => b !== null)).size > 1
            const label = serviceLabel(g.service)
            return (
              <Fragment key={g.key}>
                <tr className="border-t border-[#F1F5F9]" data-testid="anomaly-group-row" data-group={g.key}>
                  <td className="py-3.5 pl-5 pr-3 align-middle"><SeverityPill severity={g.severity} struck={withdrawn} /></td>
                  <td className={cn(TD, 'whitespace-nowrap py-3.5 font-semibold', withdrawn && 'text-ink-muted')}>
                    {multi ? (
                      <button type="button" aria-expanded={isOpen} aria-label={`${isOpen ? 'Collapse' : 'Expand'} ${label} days`} onClick={() => onToggle(g.key)}
                        className="relative mr-1.5 inline-flex h-4 w-4 cursor-pointer items-center justify-center border-none bg-transparent p-0 align-middle before:absolute before:-inset-1 before:content-['']"
                        data-testid="group-toggle">
                        {/* N-5: drawn at 16 px as the mock; the ::before extends the hit area to 24 × 24 px (WCAG 2.5.8) without moving anything. */}
                        <Chevron open={isOpen} />
                      </button>
                    ) : <span className="mr-1.5 inline-block w-4 align-middle" />}
                    <span className="align-middle">{label}</span>
                  </td>
                  <td className={cn(TD, 'py-3.5', withdrawn ? 'text-ink-muted' : 'text-slate-700')}>{accountName(g.awsAccountId)}</td>
                  <td className={cn(TD, 'whitespace-nowrap py-3.5', withdrawn ? 'text-ink-muted' : 'text-slate-700')}>{groupDaysLabel(g)}</td>
                  {withdrawn ? (
                    <td colSpan={4} className={cn(TD, 'py-3.5 text-ink-muted', mixedBefore ? 'pr-52' : 'pr-7')} data-testid="withdrawn-sentence">
                      {g.days.length === 1 ? withdrawnSentence(g.days[0]) : withdrawnPanelNote(g.days)}
                    </td>
                  ) : (
                    <>
                      <td className={cn(TD, NUM, 'py-3.5 font-semibold')} data-testid="group-spend">{formatMoney(g.spend)}</td>
                      <td className={cn(TD, NUM, 'py-3.5 text-ink-muted')} data-testid="group-baseline">{formatMoney(g.baselinePerDay)}</td>
                      <td className={cn(TD, NUM, 'py-3.5', ABOVE_TEXT[g.severity])} data-testid="group-above">{formatSignedMoney(g.above)}</td>
                      <td className={cn(TD, NUM, 'py-3.5', ABOVE_TEXT[g.severity])} data-testid="group-pct">{formatPct(g.pct)}</td>
                    </>
                  )}
                  <td className="py-3.5 pl-6 pr-3 align-middle">
                    {/* Two lines, "Withdrawn Nov 24" and "was Open", are wider than this column: they start further left, in the room the sentence leaves, clear of View details. */}
                    <StatusLabel stacked status={g.status} withdrawnAt={withdrawn ? g.days[g.days.length - 1].withdrawnAt : null} was={withdrawn ? statusBeforeWithdrawal(g.days) : null} className={withdrawn ? cn('w-max', mixedBefore ? '-ml-48 max-w-72' : '-ml-11') : undefined} />
                  </td>
                  <td className="py-3.5 pl-3 pr-5 text-right align-middle">
                    <button type="button" onClick={() => onOpen(g)} aria-label={`View details: ${label}, ${groupDaysLabel(g)}`}
                      className="inline-block cursor-pointer whitespace-nowrap rounded-lg border border-[#E2E8F0] bg-white px-3 py-1.5 text-label font-medium text-slate-700 hover:bg-[#F8FAFC]">
                      View details
                    </button>
                  </td>
                </tr>
                {isOpen && g.days.map((d) => <DayRow key={d.id} d={d} withdrawn={withdrawn} />)}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function DayRow({ d, withdrawn }: { d: AnomalyDay; withdrawn: boolean }) {
  return (
    <tr className="bg-[#FAFAFB]" data-testid="anomaly-day-row">
      <td className="py-2 pl-5 pr-3 align-middle"><SeverityPill severity={d.severity} size="day" struck={withdrawn} /></td>
      <td /><td />
      <td className={cn(TD, 'py-2 text-ink-muted')}>{dayLabel(d.usageDay)}</td>
      {withdrawn ? (
        <td colSpan={4} className={cn(TD, 'py-2 text-ink-muted')}>{withdrawnSentence(d)}</td>
      ) : (
        <>
          <td className={cn(TD, NUM, 'py-2 text-slate-700')}>{formatMoney(d.spend)}</td>
          <td className={cn(TD, NUM, 'py-2 text-ink-muted')}>{formatMoney(d.baseline)}</td>
          <td className={cn(TD, NUM, 'py-2', ABOVE_TEXT[d.severity])}>{formatSignedMoney(d.above)}</td>
          <td className={cn(TD, NUM, 'py-2', ABOVE_TEXT[d.severity])}>{formatPct(d.abovePct)}</td>
        </>
      )}
      <td colSpan={2} />
    </tr>
  )
}

/** The phone list (mock Phone): one tappable card per group. */
export function AnomaliesList({ groups, accountName, onOpen, emptyText }: {
  groups: AnomalyGroup[]
  accountName: (awsAccountId: string) => string
  onOpen: (group: AnomalyGroup) => void
  emptyText: string
}) {
  if (groups.length === 0) return <p className="m-0 px-4 py-5 text-meta text-ink-muted" data-testid="anomalies-list-empty">{emptyText}</p>
  return (
    <ul className="m-0 list-none p-0" data-testid="anomalies-list">
      {groups.map((g, i) => {
        const withdrawn = g.status === 'withdrawn'
        return (
          <li key={g.key} className={cn(i < groups.length - 1 && 'border-b border-[#F1F5F9]')}>
            <button type="button" onClick={() => onOpen(g)} className="block w-full cursor-pointer border-none bg-transparent px-4 py-3.5 text-left text-inherit">
              <span className="mb-1.5 flex items-center gap-2">
                <SeverityPill severity={g.severity} size="phone" struck={withdrawn} />
                <span className="text-card-title font-semibold text-ink">{serviceLabel(g.service)}</span>
                <span className="text-meta text-ink-muted">· {accountName(g.awsAccountId)}</span>
              </span>
              <span className="mb-0.5 block text-meta text-ink-muted">{groupDaysLabel(g)}</span>
              {withdrawn ? (
                <span className="block text-ui text-ink-muted">
                  {g.days.length === 1 ? withdrawnSentence(g.days[0]) : withdrawnPanelNote(g.days)}
                </span>
              ) : (
                <>
                  <span className="block text-ui tabular-nums text-slate-700">
                    <strong className="font-semibold">{formatMoney(g.spend)}</strong> vs {formatMoney(g.baselinePerDay)}/day baseline
                  </span>
                  <span className={cn('mt-0.5 block text-meta tabular-nums', ABOVE_TEXT[g.severity])}>
                    {g.days.length > 1 ? `${formatSignedMoney(g.above)} above baseline` : `${formatSignedMoney(g.above)} · ${formatPct(g.pct)}`}
                  </span>
                </>
              )}
              {g.status !== 'open' && <span className="mt-1 block text-meta"><StatusLabel stacked status={g.status} withdrawnAt={withdrawn ? g.days[g.days.length - 1].withdrawnAt : null} was={withdrawn ? statusBeforeWithdrawal(g.days) : null} /></span>}
            </button>
          </li>
        )
      })}
    </ul>
  )
}
