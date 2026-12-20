'use client'

/** Small shared pieces of the Anomalies page, in the locked mock's colours (mock-v3), on the app's type roles. */
import type { AnomalySeverity, AnomalyStatus } from '@/lib/services/cost-anomalies.service'
import { cn } from '@/lib/utils'
import { SEVERITY_LABEL, STATUS_LABEL, dayLabel } from '../anomalies-model'

export const SEVERITY_PILL: Record<AnomalySeverity, string> = {
  high: 'bg-[#FEE2E2] text-ink-danger',
  medium: 'bg-[#FEF3C7] text-ink-warning-strong',
  low: 'bg-[#E0F2FE] text-sky-800',
}

/** The colour of an "above" figure: red for High, amber for Medium, slate for Low (as the mock). */
export const ABOVE_TEXT: Record<AnomalySeverity, string> = {
  high: 'text-ink-danger',
  medium: 'text-ink-warning',
  low: 'text-ink-muted',
}

const STATUS_DOT: Record<AnomalyStatus, string> = {
  open: 'bg-[#DC2626]',
  acknowledged: 'bg-[#F59E0B]',
  resolved: 'bg-[#10B981]',
  not_anomaly: 'bg-[#94A3B8]',
  withdrawn: 'bg-[#94A3B8]',
}

export function SeverityPill({ severity, size = 'row', struck = false, className }: {
  severity: AnomalySeverity
  /** row, day, phone and panel: the label role (12 px); card: the meta role (13 px). */
  size?: 'row' | 'day' | 'card' | 'phone' | 'panel'
  struck?: boolean
  className?: string
}) {
  const sizing = {
    row: 'min-w-16 text-center text-label px-[10px] py-[3px]',
    day: 'min-w-16 text-center text-label px-2 py-[2px]',
    card: 'text-meta px-[10px] py-[3px]',
    phone: 'text-label px-[9px] py-[2px]',
    panel: 'text-label px-[10px] py-[3px]',
  }[size]
  return (
    <span
      data-testid="severity-pill"
      className={cn('inline-block box-border rounded-full font-semibold leading-[1.5]', sizing,
        struck ? 'bg-[#F1F5F9] text-ink-muted line-through' : SEVERITY_PILL[severity], className)}
    >
      {SEVERITY_LABEL[severity]}
    </span>
  )
}

export function StatusLabel({ status, withdrawnAt, was, stacked = false, className }: {
  status: AnomalyStatus
  withdrawnAt?: string | null
  /** A withdrawn group's status before it was withdrawn (statusBeforeWithdrawal). */
  was?: string | null
  /** The list rows: a withdrawn group on two lines, "Withdrawn Nov 24" above a smaller "was Open". */
  stacked?: boolean
  className?: string
}) {
  const label = status === 'withdrawn' && withdrawnAt ? `Withdrawn ${dayLabel(withdrawnAt.slice(0, 10))}` : STATUS_LABEL[status]
  if (stacked && status === 'withdrawn') {
    return (
      <span data-testid="status-label" className={cn('inline-flex items-start gap-1.5 text-ink-muted', className)}>
        <span aria-hidden="true" className={cn('mt-1.5 h-[7px] w-[7px] shrink-0 rounded-full', STATUS_DOT[status])} />
        <span>
          <span className="block whitespace-nowrap">{label}</span>{' '}
          {was && <span className="block text-label font-normal text-ink-muted" data-testid="status-before">was {was}</span>}
        </span>
      </span>
    )
  }
  const text = status === 'withdrawn' && was ? `${label} · was ${was}` : label
  return (
    <span data-testid="status-label" className={cn('inline-flex items-center gap-1.5', status === 'withdrawn' ? 'text-ink-muted' : 'text-slate-700', className)}>
      <span aria-hidden="true" className={cn('h-[7px] w-[7px] shrink-0 rounded-full', STATUS_DOT[status])} />
      {text}
    </span>
  )
}

/** The section card frame every block of the page uses. */
export const CARD = 'rounded-xl border border-[#E2E8F0] bg-white'
/** Small uppercase label (the label role, 0.08em) for the cards' and panel's headings; the mock's is 11 px. */
export const EYEBROW = 'm-0 text-label font-semibold uppercase tracking-[0.08em] text-ink-muted'
