'use client'

import { useMemo, useState } from 'react'
import { ChevronRight, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ecsCouldntCheckText, ecsLaunchTypeText, ecsListLabel, type EcsView } from '@/lib/ecs-service-state'
import { ROW_REASON } from '@/app/(app)/admin/monitoring/operational-health/operationalHealthCopy'
import { notCheckedText, notCheckedView } from '@/app/(app)/admin/monitoring/operational-health/resourceTableModel'
import type { CheckFailure, CheckOutcome } from '@/lib/resource-checks'

interface ServiceMetric {
  label: string
  value: number
  unit?: string
}

interface ServiceHealth {
  name: string
  description?: string
  status: 'healthy' | 'degraded' | 'critical' | 'down' | 'unknown'
  uptime: string
  responseTime: string
  errorRate: number | null
  critical?: boolean
  recentIncidents?: number
  uptimeHistory?: number[]
  monitored?: boolean
  // Phase B additions — both optional so demo-mode/Prometheus-fallback rows (which have
  // neither) keep working unchanged.
  resourceType?: string
  metrics?: ServiceMetric[]
  // ECS UI follow-up: an ECS service's state and launch type (lib/resource-checks.ts mapServiceRow).
  ecs?: EcsView
  // Multi-region PR-5b (lib/resource-checks.ts mapServiceRow): the row's recorded region, the earlier-scan flag
  // and its explicit check outcome, as the backend sent them.
  region?: string | null
  from_earlier_scan?: true
  checkOutcome?: CheckOutcome
  checkFailure?: CheckFailure
}

/** The status-dot tooltip of a row that answered with no datapoints (unchanged): only such a row carries it. */
export const NO_TELEMETRY_TOOLTIP = 'No telemetry was received for this resource in this window — status from inventory only'

/**
 * PR-5b (lock record N-2, review M-2/M-3): a not-checked row's label, badge and status-dot tooltip alike, from Operational
 * Health's own rule (resourceTableModel.ts notCheckedView) over the row's region and from_earlier_scan, the home region
 * and multi_region_effective. Null for any other row. Without the home region (a caller that has none) a row with a
 * region shows the bare label.
 */
export function notCheckedLabel(
  service: Pick<ServiceHealth, 'checkOutcome' | 'region' | 'from_earlier_scan'>,
  homeRegion?: string | null,
  multiRegionEffective?: boolean,
): string | null {
  if (service.checkOutcome !== 'not_checked') return null
  const hasRegion = typeof service.region === 'string' && service.region !== ''
  if (hasRegion && (typeof homeRegion !== 'string' || homeRegion === '')) return notCheckedView(service, '', multiRegionEffective).label
  return notCheckedText(service, homeRegion ?? '', multiRegionEffective)
}

/**
 * PR-5b (lock record: tooltip on Undetermined rows; review M-6): a failed row's reason, Operational Health's strings
 * (operationalHealthCopy.ts ROW_REASON), worst failure first (the backend's checkFailure). Null for any other row,
 * so a not-checked or answered-empty row never carries failure wording.
 */
export function checkFailedReason(service: Pick<ServiceHealth, 'checkOutcome' | 'checkFailure'>): string | null {
  if (service.checkOutcome !== 'check_failed') return null
  return ROW_REASON[service.checkFailure ?? 'query_failed']
}

interface ServiceHealthTableProps {
  services: ServiceHealth[]
  loading?: boolean
  // Monitoring Truthfulness Phase 1: the actual MonitoringRange value the caller fetched
  // (e.g. '1h', '7d') -- previously this table hardcoded "Uptime (30d)" regardless of what
  // window was actually queried; no 30-day window exists anywhere in cloudwatch.service.ts's
  // RANGE_CONFIG (max is 7d). Required, not defaulted, so a caller can't silently ship a
  // wrong label the way the old hardcoded string did.
  rangeLabel: string
  // Multi-region PR-5b: the response's own home region (`region`) and multiRegionEffective, so a not-checked row is
  // worded exactly as Operational Health words it.
  homeRegion?: string | null
  multiRegionEffective?: boolean
}

// Fixed, known resource types with display labels — deliberately not derived purely from
// whatever's present in `services`, so the tab row also communicates which types the
// monitoring capability model supports, even when an account currently has zero of a type
// (e.g. "DynamoDB (0)" still shows the capability exists, not just what's populated today).
const RESOURCE_TYPE_TABS: { key: string; label: string }[] = [
  { key: 'ec2', label: 'EC2' },
  { key: 'rds', label: 'RDS' },
  { key: 'load-balancer', label: 'ALB' },
  { key: 'lambda', label: 'Lambda' },
  { key: 'dynamodb', label: 'DynamoDB' },
  { key: 'ecs', label: 'ECS' },
  { key: 'eks', label: 'EKS' },
  { key: 'ebs', label: 'EBS' },
  { key: 'cloudfront', label: 'CloudFront' },
  { key: 'aurora', label: 'Aurora' },
]

/** Display label for a resourceType from the response; an unlisted type shows as-is. */
export function resourceTypeLabel(type: string): string {
  return RESOURCE_TYPE_TABS.find((t) => t.key === type)?.label ?? type
}

// What a row's existing status means for its resource type, in terms of the
// check that produced it (cloudwatch.service.ts's per-type rules). Display only
// -- statuses are never re-derived here. EC2 uses AWS status checks when
// StatusCheckFailed reported (uptime present) and falls back to a CPU threshold
// otherwise; EBS uses DescribeVolumeStatus; ALB/Lambda/DynamoDB use metric
// thresholds; CloudFront/Aurora mix thresholds with control-plane state, and
// ECS/EKS use control-plane state only, so their non-passing results are not
// called threshold breaches. A row with no telemetry gets no check label: its
// status comes from inventory only.
const STATUS_CHECK_TYPES = new Set(['ebs'])
const THRESHOLD_TYPES = new Set(['load-balancer', 'lambda', 'dynamodb'])
const MIXED_THRESHOLD_TYPES = new Set(['cloudfront', 'aurora'])

const DOWN_LABELS: Record<string, string> = {
  ec2: 'Not running',
  ebs: 'Volume error or deleting',
  lambda: 'Function failed or inactive',
  cloudfront: 'Distribution disabled',
  aurora: 'Cluster stopped or deleting',
  ecs: 'Service inactive',
}

export function checkResultLabel(service: Pick<ServiceHealth, 'status' | 'monitored' | 'resourceType' | 'uptime' | 'ecs' | 'checkOutcome'>): string | null {
  // PR-5b: a failed required check is undetermined by its explicit outcome, whatever else the row carries; a
  // not-checked row has no check result at all (it gets its not-checked label instead).
  if (service.checkOutcome === 'check_failed') return 'Undetermined'
  if (service.checkOutcome === 'not_checked') return null
  // ECS (ECS UI follow-up): the service's state. A couldn't-check service is listed as
  // "Undetermined" though not monitored, because the fleet counts include it (founder
  // ruling, count-vs-list); any other unmonitored row still gets no label.
  if (service.resourceType === 'ecs' && service.ecs && (service.monitored !== false || service.ecs.state === 'couldnt_check')) return ecsListLabel(service.ecs)
  if (service.monitored === false || !service.resourceType) return null
  const type = service.resourceType
  const { status } = service
  if (status === 'unknown') return 'Undetermined'
  if (status === 'down') return DOWN_LABELS[type] ?? 'Down'

  const passed = status === 'healthy'
  // EC2's status-check path reports a numeric uptime; the CPU fallback does not.
  const usesStatusChecks = STATUS_CHECK_TYPES.has(type) || (type === 'ec2' && service.uptime !== 'N/A')
  if (usesStatusChecks) return passed ? 'Status checks passing' : 'Status check issue detected'
  if (type === 'ec2' || THRESHOLD_TYPES.has(type)) return passed ? 'Within thresholds' : 'Threshold exceeded'
  if (MIXED_THRESHOLD_TYPES.has(type)) {
    if (passed) return 'Within thresholds'
    // Only these types' 'critical' results come solely from a metric threshold.
    return status === 'critical' ? 'Threshold exceeded' : 'Issue detected'
  }
  return passed ? 'No issues detected' : 'Issue detected'
}

function formatMetricValue(metric: ServiceMetric): string {
  const formatted = metric.value.toLocaleString(undefined, { maximumFractionDigits: 2 })
  return `${metric.label} ${formatted}${metric.unit ?? ''}`
}

function Sparkline({ data }: { data: number[] }) {
  if (!data || data.length === 0) return null

  const max = Math.max(...data)
  const min = Math.min(...data)
  const range = max - min || 1

  return (
    <svg className="w-24 h-8" viewBox="0 0 96 32">
      <polyline
        points={data
          .map((value, index) => {
            const x = (index / (data.length - 1)) * 96
            const y = 32 - ((value - min) / range) * 28
            return `${x},${y}`
          })
          .join(' ')}
        fill="none"
        stroke="#3B82F6"
        strokeWidth="2"
      />
    </svg>
  )
}

export function ServiceHealthTable({ services, loading = false, rangeLabel, homeRegion, multiRegionEffective }: ServiceHealthTableProps) {
  const [activeFilter, setActiveFilter] = useState<string>('all')

  // Only show filter tabs when at least one row actually has a resourceType — demo-mode
  // and the Prometheus self-monitoring fallback don't carry AWS resource types, and
  // showing "EC2 (0) · RDS (0) ..." tabs above made-up service names would be misleading.
  const hasResourceTypeData = useMemo(() => services.some((s) => s.resourceType), [services])

  const typeCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const tab of RESOURCE_TYPE_TABS) {
      counts[tab.key] = services.filter((s) => s.resourceType === tab.key).length
    }
    return counts
  }, [services])

  const filteredServices = useMemo(() => {
    if (activeFilter === 'all') return services
    return services.filter((s) => s.resourceType === activeFilter)
  }, [services, activeFilter])

  return (
    <div className="bg-white rounded-lg border">
      <div className="px-6 py-4 border-b">
        <h3 className="text-lg font-semibold">Resource Checks</h3>
        <p className="text-sm text-gray-600">Latest check result for each discovered AWS resource</p>
      </div>

      {hasResourceTypeData && (
        <div className="flex flex-wrap gap-2 px-6 py-3 border-b">
          <button
            onClick={() => setActiveFilter('all')}
            className={cn(
              "px-3 py-1.5 rounded-full text-xs font-medium border transition-colors",
              activeFilter === 'all'
                ? "bg-gray-900 text-white border-gray-900"
                : "bg-white text-gray-600 border-gray-200 hover:bg-gray-50"
            )}
          >
            All ({services.length})
          </button>
          {RESOURCE_TYPE_TABS.map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveFilter(tab.key)}
              className={cn(
                "px-3 py-1.5 rounded-full text-xs font-medium border transition-colors",
                activeFilter === tab.key
                  ? "bg-gray-900 text-white border-gray-900"
                  : "bg-white text-gray-600 border-gray-200 hover:bg-gray-50"
              )}
            >
              {tab.label} ({typeCounts[tab.key] ?? 0})
            </button>
          ))}
        </div>
      )}

      <div className="divide-y">
        {loading ? (
          <div className="px-6 py-12 flex items-center justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-gray-400" />
            <span className="ml-2 text-sm text-gray-600">Loading services...</span>
          </div>
        ) : filteredServices.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm text-gray-600">No services found</p>
          </div>
        ) : (
          filteredServices.map((service) => {
            const ecsCouldntCheck = service.resourceType === 'ecs' && service.ecs?.state === 'couldnt_check' ? ecsCouldntCheckText(service.ecs) : null
            const launchType = service.resourceType === 'ecs' && service.ecs ? ecsLaunchTypeText(service.ecs) : null
            // PR-5b: one label for the badge and the dot (not checked), the failure reason on a failed row's dot only.
            const notChecked = notCheckedLabel(service, homeRegion, multiRegionEffective)
            const failedReason = checkFailedReason(service)
            return (
            <div
              key={service.name}
              className="px-6 py-4 hover:bg-gray-50 cursor-pointer transition-colors"
            >
              {/* Below sm the row stacks and wraps so a phone never scrolls sideways; sm and up is unchanged. */}
              <div className="flex items-center justify-between max-sm:flex-col max-sm:items-start max-sm:gap-3">
                {/* Left: Service Info */}
                <div className="flex items-center gap-4 max-sm:min-w-0 max-sm:max-w-full">
                  {/* Status Dot */}
                  <div
                    className={cn(
                      "w-3 h-3 shrink-0 rounded-full",
                      service.monitored === false
                        ? "bg-gray-300"
                        : service.status === 'healthy' && "bg-green-500",
                      service.monitored !== false && service.status === 'degraded' && "bg-amber-500",
                      service.monitored !== false && service.status === 'critical' && "bg-red-600",
                      service.monitored !== false && service.status === 'down' && "bg-red-900",
                      service.monitored !== false && service.status === 'unknown' && "bg-gray-300"
                    )}
                    title={ecsCouldntCheck ?? notChecked ?? failedReason ?? (service.monitored === false ? NO_TELEMETRY_TOOLTIP : undefined)}
                  />

                  {/* Service Name + Tags */}
                  <div className="max-sm:min-w-0">
                    <div className="flex items-center gap-2 max-sm:flex-wrap">
                      <h4 className="font-semibold text-gray-900 max-sm:[overflow-wrap:anywhere]">
                        {service.name}
                      </h4>
                      {service.critical && (
                        <span className="px-2 py-0.5 bg-purple-100 text-purple-700 text-xs rounded-full font-medium">
                          Core Service
                        </span>
                      )}
                      {notChecked ? (
                        <span data-testid="not-checked" className="px-2 py-0.5 bg-gray-100 text-gray-500 text-xs rounded-full font-medium">
                          {notChecked}
                        </span>
                      ) : service.monitored === false && !ecsCouldntCheck && !failedReason && (
                        <span className="px-2 py-0.5 bg-gray-100 text-gray-500 text-xs rounded-full font-medium">
                          No telemetry received
                        </span>
                      )}
                      {checkResultLabel(service) && (
                        <span data-testid="check-result" className="px-2 py-0.5 bg-gray-100 text-gray-700 text-xs rounded-full font-medium">
                          {checkResultLabel(service)}
                        </span>
                      )}
                      {launchType && (
                        <span data-testid="launch-type" className="px-2 py-0.5 bg-gray-100 text-gray-700 text-xs rounded-full font-medium">
                          {launchType}
                        </span>
                      )}
                    </div>
                    {ecsCouldntCheck && (
                      <p data-testid="ecs-couldnt-check" className="text-xs text-gray-500">
                        {ecsCouldntCheck}
                      </p>
                    )}
                    {service.description && (
                      <p className="text-xs text-gray-500">
                        {service.description}
                      </p>
                    )}
                    {/* Phase B: generic per-resource metrics — renders whatever the
                        capability populated, no per-resourceType branching here. */}
                    {service.metrics && service.metrics.length > 0 && (
                      <p className="text-xs text-gray-400 mt-0.5">
                        {service.metrics.map(formatMetricValue).join(' · ')}
                      </p>
                    )}
                  </div>
                </div>

                {/* Right: Metrics */}
                <div className="flex items-center gap-8 max-sm:flex-wrap max-sm:gap-x-6 max-sm:gap-y-2 max-sm:pl-7">
                  {/* Uptime */}
                  <div className="text-right">
                    <div className="text-sm font-semibold text-gray-900">
                      {service.uptime}
                    </div>
                    <div className="text-xs text-gray-500">Uptime ({rangeLabel})</div>
                  </div>

                  {/* Response Time */}
                  <div className="text-right">
                    <div className="text-sm font-semibold text-gray-900">
                      {service.responseTime}
                    </div>
                    <div className="text-xs text-gray-500">Avg Latency</div>
                  </div>

                  {/* Error Rate */}
                  <div className="text-right">
                    <div
                      className={cn(
                        "text-sm font-semibold",
                        service.errorRate === null ? "text-gray-400" : service.errorRate > 1 ? "text-red-600" : "text-gray-900"
                      )}
                    >
                      {service.errorRate === null ? '—' : `${service.errorRate}%`}
                    </div>
                    <div className="text-xs text-gray-500">Error Rate</div>
                  </div>

                  {/* Mini Sparkline */}
                  {service.uptimeHistory && service.uptimeHistory.length > 0 && (
                    <Sparkline data={service.uptimeHistory} />
                  )}

                  {/* Action */}
                  <ChevronRight className="w-5 h-5 text-gray-400" />
                </div>
              </div>

              {/* Recent Incidents (if any) */}
              {service.recentIncidents !== undefined && (
                <div className={`mt-2 ml-7 text-xs rounded px-2 py-1 inline-block ${
                  service.recentIncidents > 0
                    ? 'text-ink-warning-strong bg-amber-50'
                    : 'text-gray-400 bg-gray-50'
                }`}>
                  {service.recentIncidents === 0
                    ? '0 incidents in last 24h'
                    : `${service.recentIncidents} incident${service.recentIncidents > 1 ? 's' : ''} in last 24h`
                  }
                </div>
              )}
            </div>
            )
          })
        )}
      </div>
    </div>
  )
}