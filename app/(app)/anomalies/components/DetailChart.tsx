'use client'

/**
 * The detail panel's chart (mock Detail / PhoneDetail): a service's daily net
 * spend over the 30 finished days stored with the finding, extended through the
 * latest finished day when the page's trend is that account's
 * (detailChartPoints), the rule's baseline for each day as a dashed line (the
 * median of its 14 finished days before; absent where that window was
 * incomplete), and the group's days as red points. A withdrawn group's days
 * (drawn at their revised spend, withdrawnChartPoints) are hollow grey points:
 * no longer flagged (fix round 2, S-2).
 */
import type { ChartPoint } from '@/lib/services/cost-anomalies.service'
import { dayLabel, formatAxisMoney, formatMoney, rangeLabel } from '../anomalies-model'

/** Rounds up to 2 significant digits: 1,410 -> 1,500; 64 -> 64; 0 -> 1. */
export function niceTop(max: number): number {
  if (max <= 0) return 1
  const magnitude = 10 ** (Math.floor(Math.log10(max)) - 1)
  return Math.ceil(max / magnitude) * magnitude
}

export function DetailChart({ points, flagged, withdrawn = false, sameSpend = false, service, variant }: {
  points: ChartPoint[]
  flagged: ReadonlySet<string>
  /** The group was withdrawn: its days are marked as revised, not flagged. */
  withdrawn?: boolean
  /** Withdrawn although a day's own spend didn't change (O-8): the label doesn't say AWS revised it. */
  sameSpend?: boolean
  service: string
  variant: 'desktop' | 'phone'
}) {
  const desktop = variant === 'desktop'
  const W = desktop ? 560 : 340
  const H = desktop ? 200 : 150
  const left = desktop ? 40 : 30
  const right = desktop ? 550 : 336
  const top = desktop ? 50 : 38
  const bottom = desktop ? 170 : 128
  if (points.length === 0) return <p className="m-0 text-meta text-ink-muted">No finished days to draw.</p>

  const values = points.flatMap((p) => [p.spend, p.baseline ?? 0])
  const maxV = niceTop(Math.max(...values))
  const minV = Math.min(0, ...values)
  const x = (i: number) => (points.length === 1 ? (left + right) / 2 : left + (i * (right - left)) / (points.length - 1))
  const y = (v: number) => bottom - ((v - minV) * (bottom - top)) / (maxV - minV)
  const line = points.map((p, i) => `${x(i).toFixed(1)},${y(p.spend).toFixed(1)}`).join(' ')

  // The baseline: one dashed run per stretch of days that have one.
  const baselineRuns: string[] = []
  let run: string[] = []
  points.forEach((p, i) => {
    if (p.baseline === null) { if (run.length) baselineRuns.push(run.join(' ')); run = []; return }
    run.push(`${x(i).toFixed(1)},${y(p.baseline).toFixed(1)}`)
  })
  if (run.length) baselineRuns.push(run.join(' '))

  const marked = points.map((p, i) => ({ p, i })).filter(({ p }) => flagged.has(p.date))
  const flaggedDates = marked.map(({ p }) => p.date)
  const label = flaggedDates.length ? rangeLabel(flaggedDates[0], flaggedDates[flaggedDates.length - 1]) : null
  const labelX = marked.length ? x(marked[Math.floor(marked.length / 2)].i) : 0
  const labelY = marked.length ? Math.max(12, Math.min(...marked.map(({ p }) => y(p.spend))) - 14) : 0
  const mid = Math.floor((points.length - 1) / 2)
  const aria = `${service} daily spend over ${points.length} finished days, ${dayLabel(points[0].date)} to ${dayLabel(points[points.length - 1].date)}`
    + (label && withdrawn ? `, ${label} ${sameSpend ? '' : 'revised by AWS and '}no longer flagged` : '')
    + (label && !withdrawn ? `, flagged on ${label}, highest ${formatMoney(Math.max(...marked.map(({ p }) => p.spend)))}` : '')

  return (
    <svg role="img" aria-label={aria} viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" data-testid={`detail-chart-${variant}`}>
      <line x1={left} y1={y(0)} x2={right} y2={y(0)} stroke="#E2E8F0" />
      {desktop && <line x1={left} y1={y(maxV / 2)} x2={right} y2={y(maxV / 2)} stroke="#F1F5F9" />}
      {desktop && <line x1={left} y1={y(maxV)} x2={right} y2={y(maxV)} stroke="#F1F5F9" />}
      <text x={left - 6} y={y(0) + 4} textAnchor="end" fontSize="10" fill="#64748B">$0</text>
      {desktop && <text x={left - 6} y={y(maxV / 2) + 4} textAnchor="end" fontSize="10" fill="#64748B">{formatAxisMoney(maxV / 2)}</text>}
      <text x={left - 6} y={y(maxV) + 4} textAnchor="end" fontSize="10" fill="#64748B">{formatAxisMoney(maxV)}</text>
      {baselineRuns.map((pts, i) => (
        <polyline key={i} fill="none" stroke="#7C3AED" strokeDasharray={desktop ? '5 4' : '4 3'} strokeWidth="1.5" points={pts} data-testid="chart-baseline" />
      ))}
      <polyline fill="none" stroke="#3B82F6" strokeWidth="2" points={line} />
      {marked.map(({ p, i }) => (withdrawn
        ? <circle key={p.date} cx={x(i)} cy={y(p.spend)} r={desktop ? 4.5 : 4} fill="#FFFFFF" stroke="#64748B" strokeWidth="1.5" data-testid="chart-withdrawn" />
        : <circle key={p.date} cx={x(i)} cy={y(p.spend)} r={desktop ? 4.5 : 4} fill="#DC2626" data-testid="chart-flagged" />))}
      {desktop && label && <text x={labelX} y={labelY} textAnchor="middle" fontSize="11" fontWeight="600" fill={withdrawn ? '#475569' : '#B91C1C'}>{label}</text>}
      <text x={left} y={H - 10} fontSize="10" fill="#64748B">{dayLabel(points[0].date)}</text>
      {desktop && points.length > 2 && <text x={x(mid)} y={H - 10} textAnchor="middle" fontSize="10" fill="#64748B">{dayLabel(points[mid].date)}</text>}
      <text x={desktop ? x(points.length - 1) : right - 16} y={H - 10} textAnchor="end" fontSize="10" fill="#64748B">{dayLabel(points[points.length - 1].date)}</text>
    </svg>
  )
}
