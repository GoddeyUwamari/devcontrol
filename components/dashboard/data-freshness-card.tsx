import type { FreshnessSegment, ServiceStatusView } from '@/app/(app)/dashboard/dashboardFreshness'

/**
 * Data freshness (match-mock): the mock's small grey eyebrow "DATA FRESHNESS"
 * (11 px, 600, 0.06em, #64748B), then one line per source. The DevControl
 * service line starts with the mock's status dot: green when operational,
 * otherwise the status's existing colour (degraded, unavailable, checking).
 */
export function DataFreshnessCard({ segments, serviceStatus, className = '' }: {
  segments: FreshnessSegment[]
  serviceStatus: Pick<ServiceStatusView, 'state' | 'color'>
  className?: string
}) {
  if (segments.length === 0) return null
  return (
    <div className={`rounded-xl border border-border bg-[var(--surface-2)] px-4 py-3 text-meta ${className}`} data-testid="data-freshness">
      <p className="m-0 text-[11px] font-semibold uppercase tracking-[0.06em] text-slate-500" data-testid="data-freshness-label">Data freshness</p>
      {/* Item text in the secondary text colour (--text-secondary, which also has a dark value). */}
      <ul className="list-none m-0 p-0 mt-1.5 flex flex-col gap-0.5" style={{ color: 'var(--text-secondary)' }}>
        {segments.map((segment) => (
          <li
            key={segment.key}
            className={segment.key === 'service' ? 'flex items-baseline gap-1.5' : undefined}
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
    </div>
  )
}
