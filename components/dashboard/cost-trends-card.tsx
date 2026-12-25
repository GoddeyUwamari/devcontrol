import { MoreHorizontal } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { CostTrendChart } from './cost-trend-chart'
import { CostBreakdownBarList } from './cost-breakdown-barlist'
import { COST_TREND_TITLE } from './cost-trend-chart'
import { DemoTag } from './demo-tag'
import type { CostReportState } from '@/lib/cost-trend-basis'

type DateRange = '7d' | '30d' | '90d' | '6mo' | '1yr'

interface CostTrendsCardProps {
  isDemoActive: boolean
  hasBillingData: boolean
  /** Passed through to CostTrendChart, report state included (not_reported is a gap, updating is lighter). */
  costTrend: Array<{ date: string; compute: number; storage: number; database: number; network: number; other: number; total: number; lineItems?: number; reportState?: CostReportState; provisional?: boolean; currencyNotUsd?: true }>
  costTrendLoading: boolean
  /** The trend request failed -- shown as such, never as an empty (zero-spend) chart. */
  costTrendError?: boolean
  demoBreakdownData: Array<{ name: string; value: number; change: number; color: string }>
  demoTotalCost: number
  dateRange: DateRange
  onDateRangeChange: (range: DateRange) => void
  /** The range's services folded into "Other" (GET /costs/trend otherServices), for the legend's hover. */
  otherServices?: readonly string[]
}

/**
 * Thin composition wrapper around the existing CostTrendChart (real data,
 * renders its own header) and CostBreakdownBarList (demo data, headless) —
 * no new chart implementation. Falls back to a truthful "syncing" state
 * when AWS is connected but billing hasn't synced yet.
 */
export function CostTrendsCard({
  isDemoActive,
  hasBillingData,
  costTrend,
  costTrendLoading,
  costTrendError = false,
  demoBreakdownData,
  demoTotalCost,
  dateRange,
  onDateRangeChange,
  otherServices = [],
}: CostTrendsCardProps) {
  if (isDemoActive) {
    return (
      <div className="bg-[var(--surface-2)] rounded-2xl border border-border p-5 h-full">
        <div className="flex items-start justify-between mb-5">
          <div className="flex items-center gap-2">
            <h3 className="text-section text-ink">{COST_TREND_TITLE}</h3>
            <DemoTag />
          </div>
          <a href="/costs" className="text-ink-muted" aria-label="Open costs"><MoreHorizontal size={16} strokeWidth={DASHBOARD_ICON_STROKE} /></a>
        </div>
        <CostBreakdownBarList
          data={demoBreakdownData}
          totalCost={demoTotalCost}
          isLoading={false}
          dateRange={dateRange}
          onDateRangeChange={onDateRangeChange}
        />
      </div>
    )
  }

  if (hasBillingData) {
    // CostTrendChart renders its own Card + "AWS Cost Trends" title/period
    // control — no outer wrapper here to avoid double-nesting cards.
    return (
      <CostTrendChart
        data={costTrend}
        isLoading={costTrendLoading}
        unavailableMessage={
          costTrendLoading ? null
            : costTrendError ? 'The cost trend could not be retrieved from AWS Cost Explorer.'
            : costTrend.length === 0 ? 'No AWS Cost Explorer data is available for this range.'
            : null
        }
        dateRange={dateRange}
        onDateRangeChange={onDateRangeChange}
        otherServices={otherServices}
      />
    )
  }

  return (
    <div className="bg-[var(--surface-2)] rounded-2xl border border-border p-5 h-full flex flex-col items-center justify-center text-center py-12 gap-3">
      <h3 className="sr-only">{COST_TREND_TITLE}</h3>
      <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-[var(--surface-1)]">
        <span className="text-section font-normal text-ink-muted">$</span>
      </div>
      <p className="text-ui font-semibold text-ink">Cost data syncing</p>
      <p className="text-meta text-ink-muted leading-relaxed max-w-[240px]">
        Billing data is available within 24–48h of connecting your AWS account
      </p>
    </div>
  )
}
