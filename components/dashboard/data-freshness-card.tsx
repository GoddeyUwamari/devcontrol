import type { FreshnessSegment, ServiceStatusView } from '@/app/(app)/dashboard/dashboardFreshness'

/**
 * Where each line sits at desktop (launch fix 4): Costs, Resources and security and the
 * DevControl service in the left column, Alerts in the right (row-major, densely packed, so
 * Alerts sits beside Costs). Phone: one column in DOM order.
 */
const DESKTOP_COLUMN: Record<FreshnessSegment['key'], string> = {
  costs: 'lg:col-start-1',
  resources: 'lg:col-start-1',
  service: 'lg:col-start-1',
  alerts: 'lg:col-start-2',
  anomalies: 'lg:col-start-2',
}

/**
 * Data freshness (match-mock): the mock's small grey eyebrow "DATA FRESHNESS"
 * (11 px, 600, 0.06em, #64748B), then one line per source. The DevControl
 * service line starts with the mock's status dot: green when operational,
 * otherwise the status's existing colour (degraded, unavailable, checking).
 * Launch fix 4: a full-width card of its own, the lines in two columns at desktop.
 */
export function DataFreshnessCard({ segments, serviceStatus, className = '' }: {
  segments: FreshnessSegment[]
  serviceStatus: Pick<ServiceStatusView, 'state' | 'color'>
  className?: string
}) {
  if (segments.length === 0) return null
  return (
    <section className={`rounded-2xl border border-border bg-[var(--surface-2)] px-5 py-[18px] text-meta ${className}`} data-testid="data-freshness" aria-label="Data freshness">
      <p className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-500" data-testid="data-freshness-label">Data freshness</p>
      {/* Item text in the secondary text colour (--text-secondary, which also has a dark value). */}
      <ul className="list-none m-0 p-0 mt-2.5 grid grid-cols-1 gap-y-0.5 lg:grid-cols-2 lg:grid-flow-row-dense lg:gap-x-8 lg:gap-y-[7px]" style={{ color: 'var(--text-secondary)' }} data-testid="data-freshness-list">
        {segments.map((segment) => (
          <li
            key={segment.key}
            className={`min-w-0 ${DESKTOP_COLUMN[segment.key]}${segment.key === 'service' ? ' flex items-baseline gap-1.5' : ''}`}
            data-testid={`freshness-${segment.key}`}
            data-state={segment.key === 'service' ? serviceStatus.state : undefined}
          >
            {segment.key === 'service' && (
              <span
                aria-hidden="true"
                className={`shrink-0 self-center w-[7px] h-[7px] rounded-full${serviceStatus.state === 'operational' ? ' bg-green-600' : ''}`}
                style={serviceStatus.state === 'operational' ? undefined : { background: serviceStatus.color }}
                data-testid="freshness-service-dot"
              />
            )}
            <span><span className="font-medium text-ink">{segment.label}:</span> <span>{segment.text}</span></span>
          </li>
        ))}
      </ul>
    </section>
  )
}
