'use client'

import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ScatterChart, Scatter, ZAxis,
  ReferenceLine, Cell,
} from 'recharts'
import {
  TrendingUp, TrendingDown, Zap, Download, ArrowRight,
  AlertTriangle, Activity,
} from 'lucide-react'
import { useDemoMode } from '@/components/demo/demo-mode-toggle'
import { useSalesDemo } from '@/lib/demo/sales-demo-data'
import { usePlan } from '@/lib/hooks/use-plan'
import { PlanLoadingState, WorkspaceLoadError } from '@/components/plan/plan-status'
import { infrastructureService } from '@/lib/services/infrastructure.service'
import { useAuth } from '@/lib/contexts/auth-context'
import { useCostSummary, useUtcDay } from '@/lib/hooks/useCostSummary'
import { costRecommendationsService } from '@/lib/services/cost-recommendations.service'
import { anomalyService } from '@/lib/services/anomaly.service'
import awsAccountsService from '@/lib/services/aws-accounts.service'
import { ConnectAwsHeaderButton, HeaderActionLoading, NotConnectedCard, NotConnectedLoading, UnmeasuredValue } from '@/components/aws/not-connected'
import { buildEfficiencyModel, DEMO_EFFICIENCY_RESOURCES, DEMO_WASTEFUL_SAVINGS, RUNNING_STATE_EXPLANATION, RUNNING_STATE_HEADING, RUNNING_STATE_TICKS, runningStateBandLabel, UTILIZATION_NOTE } from './efficiency-model'
import { inventoryCostExplanation, inventoryCostText, withInventoryCost } from '@/lib/inventory-cost-display'
import type { AnomalyDetection } from '@/types/anomaly.types'
import { describeSavingsTotal } from '@/lib/savings-basis'
import { PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from '@/components/ui/typography'
import { CHART_TICK } from '@/lib/chart-theme'
import { describeSpend, formatUsd, roundCents } from '../cost-display'
import { CostExplorerNotReadyNote, costExplorerNotReady, STATUS_COST_EXPLORER_NOT_READY, withNotReadySpend } from '../CostExplorerNotReady'
import Link from 'next/link'
import { anyPointNotUsd, COST_CURRENCY_NOT_SHOWN_TEXT, isNotReportedYet, isStillUpdating, STILL_UPDATING_LEGEND, stillUpdatingTooltip, TREND_TOTALS_NOTE, unreportedTrendNote, type CostReportState } from '@/lib/cost-trend-basis'

/** Fill opacity of a month AWS Cost Explorer is still updating: the same colors, lighter. */
const UPDATING_BAR_OPACITY = 0.45
/** Row flags in barData that are not amounts. */
const BAR_FLAG_KEYS: ReadonlySet<string> = new Set(['month', 'notReported', 'updating'])

// ── Demo data ─────────────────────────────────────────────────────────────────

// Billed-spend and savings demo figures. The resource-inventory tiles, scatter, wasteful list
// and service list are derived from DEMO_EFFICIENCY_RESOURCES through the same code as real mode
// (efficiency-model.ts), so the demo never shows a price the product could not produce.
const DEMO_KPIS = {
  totalSpend:      94280,
  totalSpendDelta: -12.4,
  savingsRealized: 18960,
  savingsDelta:    +14.7,
}

const DEMO_BAR_DATA = [
  { month: 'Mar', EC2: 5200, RDS: 2800, S3: 1200, Lambda: 800,  Other: 600  },
  { month: 'Apr', EC2: 6100, RDS: 3100, S3: 1400, Lambda: 900,  Other: 700  },
  { month: 'May', EC2: 5800, RDS: 3400, S3: 1300, Lambda: 900,  Other: 650  },
  { month: 'Jun', EC2: 7200, RDS: 3800, S3: 1600, Lambda: 1100, Other: 800  },
  { month: 'Jul', EC2: 6400, RDS: 3600, S3: 1500, Lambda: 1000, Other: 750  },
  { month: 'Aug', EC2: 7800, RDS: 4100, S3: 1700, Lambda: 1200, Other: 900  },
]

const DEMO_ANOMALIES = [
  { service: 'payment-processor', type: 'EC2',    delta: +178, severity: 'critical', date: 'Apr 13', detail: 'Lambda invocation spike' },
  { service: 'analytics-worker',  type: 'EC2',    delta: +94,  severity: 'high',     date: 'Apr 12', detail: 'CPU overload detected'   },
  { service: 'rds-prod-primary',  type: 'RDS',    delta: +67,  severity: 'high',     date: 'Apr 11', detail: 'Unusual query volume'     },
  { service: 's3-data-lake',      type: 'S3',     delta: +43,  severity: 'medium',   date: 'Apr 10', detail: 'Storage growth spike'     },
]

// Demo bar data uses per-service labels; real data comes from AWS Cost Explorer's
// category breakdown (compute/storage/database/network/other) via /api/platform/costs/trend
// — Lambda and EC2 both fold into "Compute" there, so the two datasets use different
// legends rather than forcing real spend into fake per-service buckets.
const DEMO_SERVICE_COLORS: Record<string, string> = {
  EC2:    '#4f8ef7',
  RDS:    '#38c9a0',
  S3:     '#a78bfa',
  Lambda: '#f59e0b',
  Other:  '#64748b',
}

const REAL_SERVICE_COLORS: Record<string, string> = {
  Compute:  '#4f8ef7',
  Storage:  '#a78bfa',
  Database: '#38c9a0',
  Network:  '#f59e0b',
  Other:    '#64748b',
}

const QUADRANT_COLORS: Record<string, string> = {
  'strategic': '#4f8ef7',
  'efficient': '#38c9a0',
  'at-risk':   '#e05d2e',
  'low-roi':   '#64748b',
}

// The quadrants in running-state and cost terms (PR 2 follow-up): the keys still place each
// resource exactly as before (efficiency-model.ts deriveQuadrant); only the words changed.
const QUADRANT_LABELS: Record<string, string> = {
  'strategic': 'Running · higher cost',
  'efficient': 'Running · lower cost',
  'at-risk':   'Stopped or starting · lower cost',
  'low-roi':   'Stopped or starting · higher cost',
}

const SEVERITY_COLORS: Record<string, string> = {
  critical: '#ef4444',
  high:     '#f59e0b',
  medium:   '#7c3aed',
  // Real AnomalyDetection.severity values (info/warning/critical) differ from the
  // demo vocabulary above (medium/high/critical) — both are supported rather than
  // force-mapped, since they come from genuinely different taxonomies.
  warning:  '#f59e0b',
  info:     '#3b82f6',
}

// ── Helpers ───────────────────────────────────────────────────────────────────

// Axis tick formatter: dividing by 1000 for the "$XK" suffix turns small
// real-account spend (e.g. $8.50) into a meaningless "$0K". Below the K
// threshold, render plain dollars instead — decided by the dataset's max
// so every tick on a given axis uses the same format.
function formatAxisDollar(value: number, maxValue: number): string {
  if (maxValue < 1000) {
    return '$' + (Number.isInteger(value) ? value : value.toFixed(1))
  }
  return '$' + (value / 1000).toFixed(0) + 'K'
}

// The score is lifecycle state only (F-8, efficiency-model.ts deriveEfficiencyScore). It is never
// presented: the page shows the running state it stands for (PR 2 follow-up), explained here.
function RunningStateInfoBadge() {
  return (
    <span
      title={RUNNING_STATE_EXPLANATION}
      aria-label={RUNNING_STATE_EXPLANATION}
      data-testid="running-state-info"
      className="text-label font-semibold text-ink-muted normal-case tracking-normal"
      style={{
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: '13px', height: '13px', borderRadius: '50%',
        background: '#e5e7eb',
        marginLeft: '5px', cursor: 'help',
      }}
    >
      i
    </span>
  )
}

// ── Sub-components ─────────────────────────────────────────────────────────────

// Resources observed stopped or pending (idle.ts), through the pricing rule: a stopped instance
// is "Not running: no instance-hour charge" (never a running-rate figure), and only priced
// figures are summed, with K of N (placeholder-costs PR 2).
const NOT_RUNNING_LABEL = 'Stopped or Starting Resources'

function KPICard({
  label, value, delta, prefix = '', suffix = '', accent = false, note, unmeasured = false,
}: {
  label: string; value: number | string; delta?: number
  prefix?: string; suffix?: string; accent?: boolean
  /** Where the figure came from, or why it is missing. */
  note?: string
  /** No AWS account connected: the label and "—" only, nothing under it (PR4b). */
  unmeasured?: boolean
}) {
  const isPositiveDelta = (delta ?? 0) > 0
  const deltaColor = label === NOT_RUNNING_LABEL
    ? isPositiveDelta ? 'text-ink-danger' : 'text-ink-success'
    : isPositiveDelta ? 'text-ink-success' : 'text-ink-danger'

  return (
    <div style={{ background: '#fff', border: accent ? '1.5px solid #e5e7eb' : '1.5px solid #e5e7eb', borderRadius: '10px', padding: '16px', borderLeft: accent ? '3px solid #7c3aed' : undefined }}>
      <p className="text-label font-normal text-ink-muted uppercase tracking-[0.04em]" style={{ marginBottom: '8px' }}>{label}</p>
      {unmeasured ? <UnmeasuredValue className="text-section" /> : (<>
      <p className="text-section text-ink tabular-nums leading-none" style={{ marginBottom: '8px' }}>
        {prefix}{typeof value === 'number' ? value.toLocaleString() : value}{suffix}
      </p>
      {delta !== undefined && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
          {delta > 0 ? <TrendingUp size={12} className={deltaColor} /> : <TrendingDown size={12} className={deltaColor} />}
          <span className={`text-label font-semibold tabular-nums ${deltaColor}`}>{delta > 0 ? '+' : ''}{delta}%</span>
          <span className="text-meta text-ink-muted">vs previous</span>
        </div>
      )}
      {note && <p className="text-meta text-ink-muted" style={{ margin: 0 }}>{note}</p>}
      </>)}
    </div>
  )
}

const CustomScatterTooltip = ({ active, payload }: any) => {
  if (!active || !payload?.length) return null
  const d = payload[0]?.payload
  if (!d) return null
  return (
    <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: '8px', padding: '10px 14px', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
      <p className="text-label font-semibold text-ink" style={{ marginBottom: '4px' }}>{d.name}</p>
      <p className="text-meta text-ink-body">Cost: {inventoryCostText(d.cost)}/mo</p>
      <p className="text-meta text-ink-muted">{d.cost.basis}</p>
      <p className="text-meta text-ink-body" data-testid="scatter-tooltip-state">{RUNNING_STATE_HEADING}: {d.state}</p>
      <p className="text-label font-semibold" style={{ marginTop: '4px', color: QUADRANT_COLORS[d.q] }}>{QUADRANT_LABELS[d.q]}</p>
    </div>
  )
}

const CustomBarTooltip = ({ active, payload, label }: any) => {
  if (!active || !payload?.length) return null
  // A month AWS Cost Explorer has not reported yet has no amounts to list (never $0).
  if (payload[0]?.payload?.notReported) {
    return (
      <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: '8px', padding: '10px 14px', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
        <p className="text-label font-semibold text-ink" style={{ marginBottom: '6px' }}>{label}</p>
        <p className="text-meta text-ink-body" style={{ margin: 0 }}>No billed days yet</p>
      </div>
    )
  }
  const total = payload.reduce((s: number, p: any) => s + (p.value || 0), 0)
  // A month Cost Explorer is still updating: its amount so far, once.
  if (payload[0]?.payload?.updating) {
    return (
      <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: '8px', padding: '10px 14px', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
        <p className="text-label font-semibold text-ink" style={{ marginBottom: '6px' }}>{label}</p>
        <p className="text-meta text-ink-body" style={{ margin: 0 }}>{stillUpdatingTooltip(formatUsd(roundCents(total)))}</p>
      </div>
    )
  }
  return (
    <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: '8px', padding: '10px 14px', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
      <p className="text-label font-semibold text-ink" style={{ marginBottom: '6px' }}>{label}</p>
      {payload.map((p: any) => (
        <p key={p.name} className="text-meta text-ink-body" style={{ marginBottom: '2px' }}>
          <span style={{ display: 'inline-block', width: '8px', height: '8px', borderRadius: '2px', background: p.fill, marginRight: '6px' }} />
          {p.name}: ${p.value.toLocaleString()}
        </p>
      ))}
      <p className="text-label font-semibold text-ink" style={{ marginTop: '6px', borderTop: '1px solid #e5e7eb', paddingTop: '6px' }}>
        Total: ${total.toLocaleString()}
      </p>
    </div>
  )
}

// ── Page ───────────────────────────────────────────────────────────────────────

export default function EfficiencyPage() {
  const demoMode         = useDemoMode()
  const { enabled: salesDemo } = useSalesDemo()
  const isDemoActive     = demoMode || salesDemo
  const plan             = usePlan()
  // Nothing loads until the workspace is known; /api/anomalies is Pro-only.
  const planKnown        = plan.isKnown

  const [barGrouping,    setBarGrouping]    = useState<'service' | 'region' | 'team'>('service')
  const [scatterFilter,  setScatterFilter]  = useState<'all' | 'at-risk' | 'efficient' | 'strategic' | 'low-roi'>('all')

  const { data: resources = [], isLoading: resourcesLoading, isError: resourcesError } = useQuery({
    queryKey: ['infrastructure-all'],
    queryFn: async () => {
      const all = await infrastructureService.getAll()
      // Every row's cost re-read through the rule result's validator (PR 2): never a stray figure.
      return all.filter(r => (r.resourceType as string) !== 'AWS_COST_TOTAL').map(withInventoryCost)
    },
    enabled: !isDemoActive && planKnown,
  })

  const { data: savingsStats, isLoading: savingsLoading, isError: savingsError } = useQuery({
    queryKey: ['cost-recommendations-stats'],
    queryFn: costRecommendationsService.getStats,
    enabled: !isDemoActive && planKnown,
  })

  // Source A — month-to-date spend as an evidence section (actual Cost Explorer /
  // inventory estimate / unavailable / error), the same endpoint and cache entry
  // costs/page.tsx reads. A missing figure is a state, never $0.
  // Keyed by organization and UTC day (DAY1-D10): the Dashboard's and Costs' entry.
  const { organization } = useAuth()
  const orgId = organization?.id
  const utcDay = useUtcDay()
  const { data: costSummary, isLoading: costSummaryLoading, isError: costSummaryError } = useCostSummary(orgId, {
    staleTime: 4 * 60 * 60 * 1000, gcTime: 24 * 60 * 60 * 1000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && planKnown,
  })

  // Same endpoint app/(app)/dashboard/page.tsx uses for its cost trend chart —
  // real AWS Cost Explorer data; [] only when the request succeeded with no data
  // (e.g. no connected account). A failed request is an error, not an empty series.
  // Keyed ['cost-trend', '6mo', org, UTC day], distinct from the Costs page's own key. (Since PR A the Dashboard keeps
  // its { points, otherServices } under ['cost-trend', 'dashboard', range, org, day], so this entry is this page's own.)
  const { data: realCostTrend = [], isError: realCostTrendError } = useQuery<Array<{ date: string; compute: number; storage: number; database: number; network: number; other: number; total: number; lineItems?: number; currencyNotUsd?: true; reportState?: CostReportState; provisional?: boolean }>>({
    queryKey: ['cost-trend', '6mo', orgId ?? null, utcDay],
    queryFn: async () => {
      const token = document.cookie.split(';').find(c => c.trim().startsWith('auth-token='))?.split('=')[1] || localStorage.getItem('accessToken')
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080'}/api/platform/costs/trend?range=6mo`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        credentials: 'include',
      })
      if (!res.ok) throw new Error('The AWS Cost Explorer trend could not be retrieved')
      const json = await res.json()
      return json.data ?? []
    },
    staleTime: 4 * 60 * 60 * 1000, gcTime: 24 * 60 * 60 * 1000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && planKnown && !!orgId,
  })

  // Same anomalyService the Security and Anomalies pages already use.
  const { data: realAnomalies = [], isError: realAnomaliesError } = useQuery<AnomalyDetection[]>({
    queryKey: ['anomalies', 'efficiency-page'],
    queryFn: async () => {
      const { anomalies } = await anomalyService.getAnomalies()
      return anomalies
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    enabled: !isDemoActive && planKnown && plan.isPro,
  })

  // PR4b empty states: the server's connection state, the same query (and cache entry) as Costs and
  // Cost Optimization. Not connected only when the server says so; a failed or ambiguous check is
  // today's page, unchanged.
  const { data: awsAccounts, isError: accountsError } = useQuery({
    queryKey: ['aws-accounts'],
    queryFn: awsAccountsService.getAccountsAndConnection,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    enabled: !isDemoActive && planKnown,
  })
  const notConnected = !isDemoActive && awsAccounts?.connection === 'not_connected'
  const connectionLoading = !isDemoActive && awsAccounts === undefined && !accountsError

  // ── Derived resource data ──
  // Every resource figure goes through the backend pricing rule (resource.cost, PR 2): priced
  // figures only, with their basis and K of N; an unpriced resource is never $0.
  const model = buildEfficiencyModel(isDemoActive ? DEMO_EFFICIENCY_RESOURCES : resources, isDemoActive ? DEMO_WASTEFUL_SAVINGS : {})
  // Source A — the Total Spend KPI, with its provenance (see costSummary above).
  // Copy bundle item 5: Cost Explorer isn't enabled or its data isn't ready yet: the Connect page's copy and state.
  const ceNotReady = costExplorerNotReady(costSummary, { isError: costSummaryError, isDemo: isDemoActive })
  const realSpend = withNotReadySpend(describeSpend(costSummary?.spend, { isLoading: costSummaryLoading, isError: costSummaryError, costExplorerCode: costSummary?.costExplorerCode }), ceNotReady)

  // Real-mode KPI cards. No period-over-period deltas are computed for real data,
  // so none is shown (a 0 here used to render as a fabricated "0% vs previous").
  // Resource-based figures carry the rule's basis and K of N; a failed request is "—", never $0.
  const inventoryUnavailable = resourcesLoading || resourcesError
  const inventoryNote = resourcesLoading ? 'Loading…' : 'Could not be retrieved'
  const savingsTotal = describeSavingsTotal(savingsStats ?? null)
  const realKpis = {
    totalSpend: { label: realSpend.label, value: realSpend.value, note: realSpend.sub },
    costPerResource: inventoryUnavailable ? { value: '—', note: inventoryNote } : { value: model.costPerResource.value, note: model.costPerResource.note },
    idleCost: inventoryUnavailable ? { value: '—', note: inventoryNote } : { value: model.notRunning.value, note: model.notRunning.note },
    // "Never show $0" (lib/savings-basis.ts describeSavingsTotal): a firm total keeps this tile's figure and note;
    // otherwise the shared words ("Up to $X/mo · upper bound only", "No dollar estimate", "None found") and line.
    // This page doesn't read the analysis state, so "None found" says only what is true: nothing is open.
    savings: savingsLoading || savingsError || savingsTotal.kind === 'unavailable'
      ? { value: '—', note: savingsLoading ? 'Loading…' : 'Could not be retrieved' }
      : savingsTotal.kind === 'firm'
        ? { value: savingsTotal.amount, note: 'Estimated monthly savings from recommendations' }
        : { value: savingsTotal.value, note: savingsTotal.kind === 'none_found' ? 'No open recommendations' : savingsTotal.lines[0] ?? '' },
  }

  // ── Scatter data ── priced resources only (x = the priced figure, unrounded).
  const scatterData = model.scatter

  // Decides whether the X-axis ticks render as "$XK" or plain dollars (see formatAxisDollar).
  const maxScatterX = scatterData.reduce((max, d) => Math.max(max, d.x), 0)

  const filteredScatter = scatterFilter === 'all' ? scatterData : scatterData.filter(d => d.q === scatterFilter)
  const scatterByQ = ['strategic', 'efficient', 'at-risk', 'low-roi'].map(q => ({
    q, data: filteredScatter.filter(d => d.q === q),
  }))

  // ── Wasteful resources ── stopped or starting (the state-only score below 50), priced first.
  const wastefulResources = model.wasteful

  // ── Service efficiency ── priced figures per service, with K of N; never "$0/mo".
  const serviceEfficiency = model.services

  const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

  const barColors = isDemoActive ? DEMO_SERVICE_COLORS : REAL_SERVICE_COLORS
  // A month Cost Explorer has not reported yet keeps its label with no bar and
  // says so (DAY1-D14); its zeros are never a measured $0.
  // A month that is not all in USD (FD-7): no chart, and the message instead; the export leaves that month out.
  const barCurrencyNotUsd = !isDemoActive && anyPointNotUsd(realCostTrend)
  const barNotReportedNote = isDemoActive ? null : unreportedTrendNote(realCostTrend, 'month')
  const barHasUpdating = !isDemoActive && realCostTrend.some(isStillUpdating)
  const usdBarData: Array<Record<string, string | number | boolean>> = isDemoActive
    ? DEMO_BAR_DATA
    : realCostTrend.filter(p => !p.currencyNotUsd).map(p => ({
        month:    MONTH_LABELS[parseInt(p.date.slice(5, 7), 10) - 1] ?? p.date,
        notReported: isNotReportedYet(p),
        updating: isStillUpdating(p),
        // Cents, not whole dollars: a sub-dollar month must not read as $0.
        Compute:  roundCents(p.compute),
        Storage:  roundCents(p.storage),
        Database: roundCents(p.database),
        Network:  roundCents(p.network),
        Other:    roundCents(p.other),
      }))

  const barData = barCurrencyNotUsd ? [] : usdBarData

  // Max stacked total across months — decides whether the Y-axis ticks
  // render as "$XK" or plain dollars (see formatAxisDollar).
  const maxBarStack = barData.reduce((max, d) => {
    const total = Object.entries(d).reduce((sum, [key, val]) => BAR_FLAG_KEYS.has(key) ? sum : sum + (Number(val) || 0), 0)
    return Math.max(max, total)
  }, 0)

  // ── Anomalies ──
  const anomalies = isDemoActive
    ? DEMO_ANOMALIES
    : realAnomalies.map(a => ({
        service:  a.resourceName || a.resourceId || a.title || 'Unknown resource',
        type:     (a.resourceType || '').toUpperCase() || '—',
        delta:    Math.round(a.deviation),
        severity: a.severity,
        date:     new Date(a.detectedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
        detail:   a.description || a.title,
      }))

  const handleExport = () => {
    const cols = Object.keys(barColors)
    const rows = [
      ...(barCurrencyNotUsd ? [[COST_CURRENCY_NOT_SHOWN_TEXT]] : []),
      ['Month', ...cols, 'Total'],
      ...usdBarData.filter(d => !d.notReported).map(d => [
        d.month, ...cols.map(c => d[c] ?? 0),
        cols.reduce((sum, c) => sum + (Number(d[c]) || 0), 0),
      ]),
    ]
    const csv = rows.map(r => r.join(',')).join('\n')
    const blob = new Blob([csv], { type: 'text/csv' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `cloud-efficiency-${new Date().toISOString().split('T')[0]}.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  if (!isDemoActive && plan.status === 'loading') return <PlanLoadingState />
  if (!isDemoActive && plan.status === 'error') return <WorkspaceLoadError onRetry={plan.retry} />

  return (
    <div
      className="px-4 pt-page-top pb-6 sm:px-6 sm:pb-8 lg:px-14 lg:pb-10 max-w-[1400px] mx-auto min-h-screen"
      style={{ background: '#fff' }}
    >

      {/* ── HEADER ── */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between mb-8">
        <div>
          <h1 className={PAGE_TITLE_CLASS} style={{ margin: '0 0 6px' }}>Cloud Efficiency Overview</h1>
          <p className={PAGE_SUBTITLE_CLASS}>Resource running state, spend breakdown, and cost analysis across your AWS environment.</p>
        </div>
        {connectionLoading ? <HeaderActionLoading /> : notConnected ? <ConnectAwsHeaderButton /> : (
        <div className="flex items-center gap-2 shrink-0">
          <Link href="/cost-optimization" className="text-ui font-semibold text-white" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', background: '#7C3AED', padding: '9px 18px', borderRadius: '8px', textDecoration: 'none' }}>
            <Zap size={14} /> Review Optimizations
          </Link>
          <button onClick={handleExport} className="text-ui text-ink-body" style={{ display: 'flex', alignItems: 'center', gap: '6px', background: '#f9fafb', border: '1px solid #e5e7eb', padding: '9px 14px', borderRadius: '8px', cursor: 'pointer' }}>
            <Download size={14} /> Export
          </button>
        </div>
        )}
      </div>

      {!connectionLoading && !notConnected && ceNotReady && <CostExplorerNotReadyNote className="mb-6" />}

      {connectionLoading ? <NotConnectedLoading tiles={4} /> : (<>

      {/* ── KPI CARDS ── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        {isDemoActive ? (
          <>
            <KPICard label="Total Spend"        value={DEMO_KPIS.totalSpend}                   delta={DEMO_KPIS.totalSpendDelta} prefix="$" accent />
            <KPICard label="Cost Per Resource"  value={model.costPerResource.value} note={model.costPerResource.note} />
            <KPICard label={NOT_RUNNING_LABEL} value={model.notRunning.value} note={model.notRunning.note} />
            <KPICard label="Est. Savings Opportunity" value={DEMO_KPIS.savingsRealized} delta={DEMO_KPIS.savingsDelta} prefix="$" />
          </>
        ) : (
          <>
            <KPICard label={realKpis.totalSpend.label} value={realKpis.totalSpend.value} note={realKpis.totalSpend.note} accent unmeasured={notConnected} />
            <KPICard label="Cost Per Resource"  value={realKpis.costPerResource.value} note={realKpis.costPerResource.note} unmeasured={notConnected} />
            <KPICard label={NOT_RUNNING_LABEL} value={realKpis.idleCost.value}        note={realKpis.idleCost.note} unmeasured={notConnected} />
            <KPICard label="Est. Savings Opportunity" value={realKpis.savings.value}   note={realKpis.savings.note} unmeasured={notConnected} />
          </>
        )}
      </div>

      {notConnected && <NotConnectedCard />}

      {/* No AWS account: everything below waits for a connection (PR4b). */}
      {!notConnected && (<>
      {/* ── CHARTS ── */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 mb-5">

        {/* Stacked Bar */}
        <div style={{ background: '#fff', border: '1.5px solid #e5e7eb', borderRadius: '12px', padding: '20px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
            <div>
              <p className="text-ui font-semibold text-ink" style={{ margin: 0 }}>Spend breakdown</p>
              <p className="text-meta text-ink-muted" style={{ margin: '2px 0 0' }}>Monthly cost by service · Last 6 months{isDemoActive ? '' : ` · ${TREND_TOTALS_NOTE}`}</p>
            </div>
            <select value={barGrouping} onChange={e => setBarGrouping(e.target.value as any)} className="text-label font-normal text-ink-body" style={{ background: '#f9fafb', border: '1px solid #e5e7eb', padding: '5px 9px', borderRadius: '6px', cursor: 'pointer' }}>
              <option value="service">By Service</option>
              <option value="region">By Region</option>
              <option value="team">By Team</option>
            </select>
          </div>
          {barData.length > 0 ? (
            <>
              <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '12px' }}>
                {Object.entries(barColors).map(([name, color]) => (
                  <span key={name} className="text-meta text-ink-body" style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                    <span style={{ width: '8px', height: '8px', borderRadius: '2px', background: color, display: 'inline-block' }} />{name}
                  </span>
                ))}
                {barHasUpdating && (
                  <span className="text-meta text-ink-muted" style={{ display: 'flex', alignItems: 'center', gap: '5px' }} data-testid="bars-updating-legend">
                    <span style={{ width: '8px', height: '8px', borderRadius: '2px', background: `rgba(156, 163, 175, ${UPDATING_BAR_OPACITY})`, display: 'inline-block' }} />{STILL_UPDATING_LEGEND}
                  </span>
                )}
              </div>
              <ResponsiveContainer width="100%" height={240}>
                <BarChart data={barData} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" />
                  <XAxis dataKey="month" tick={CHART_TICK} axisLine={{ stroke: '#e5e7eb' }} tickLine={false} />
                  <YAxis tick={CHART_TICK} axisLine={false} tickLine={false} tickFormatter={v => formatAxisDollar(v, maxBarStack)} />
                  <Tooltip content={<CustomBarTooltip />} />
                  {Object.entries(barColors).map(([name, color]) => (
                    <Bar key={name} dataKey={name} stackId="a" fill={color} radius={name === 'Other' ? [3, 3, 0, 0] : [0, 0, 0, 0]}>
                      {/* A month Cost Explorer is still updating: the same color, lighter. */}
                      {barData.map((row, i) => <Cell key={`${name}-${i}`} fillOpacity={row.updating === true ? UPDATING_BAR_OPACITY : 1} />)}
                    </Bar>
                  ))}
                </BarChart>
              </ResponsiveContainer>
              {barNotReportedNote && <p className="text-meta text-ink-muted" style={{ margin: '8px 0 0' }} data-testid="bars-not-reported">{barNotReportedNote}</p>}
            </>
          ) : (
            <div style={{ padding: '48px 0', textAlign: 'center' }}>
              <p className="text-meta text-ink-muted">
                {!isDemoActive && realCostTrendError
                  ? (ceNotReady ? STATUS_COST_EXPLORER_NOT_READY : 'The spend trend could not be retrieved from AWS Cost Explorer.')
                  : barCurrencyNotUsd ? COST_CURRENCY_NOT_SHOWN_TEXT
                  : 'No cost trend data available yet'}
              </p>
            </div>
          )}
        </div>

        {/* Scatter Plot */}
        <div style={{ background: '#fff', border: '1.5px solid #e5e7eb', borderRadius: '12px', padding: '20px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
            <div>
              <p className="text-ui font-semibold text-ink" style={{ margin: 0 }}>
                {RUNNING_STATE_HEADING} vs cost
                <RunningStateInfoBadge />
              </p>
              <p className="text-meta text-ink-muted" style={{ margin: '2px 0 0' }}>Quadrant analysis · {scatterData.length} priced resource{scatterData.length !== 1 ? 's' : ''}{model.unplotted > 0 ? ` · ${model.unplotted} not plotted (no price, not running, or no direct charge)` : ''}</p>
              <p className="text-meta text-ink-muted" style={{ margin: '2px 0 0' }} data-testid="utilization-note">{UTILIZATION_NOTE}</p>
            </div>
            <select value={scatterFilter} onChange={e => setScatterFilter(e.target.value as any)} aria-label="Quadrant" className="text-label font-normal text-ink-body" style={{ background: '#f9fafb', border: '1px solid #e5e7eb', padding: '5px 9px', borderRadius: '6px', cursor: 'pointer' }}>
              <option value="all">All resources</option>
              {(['at-risk', 'low-roi', 'strategic', 'efficient'] as const).map(q => (
                <option key={q} value={q}>{QUADRANT_LABELS[q]}</option>
              ))}
            </select>
          </div>
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '12px' }}>
            {Object.entries(QUADRANT_LABELS).map(([q, label]) => (
              <span key={q} className="text-meta text-ink-body" style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: QUADRANT_COLORS[q], display: 'inline-block' }} />{label}
              </span>
            ))}
          </div>
          <ResponsiveContainer width="100%" height={240}>
            <ScatterChart margin={{ top: 4, right: 4, left: 0, bottom: 20 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#f3f4f6" />
              <XAxis type="number" dataKey="x" name="cost" domain={[0, 'auto']} padding={{ left: 20 }} tick={CHART_TICK} axisLine={{ stroke: '#e5e7eb' }} tickLine={false} tickFormatter={v => formatAxisDollar(v, maxScatterX)} label={{ value: 'Monthly cost (priced resources)', position: 'insideBottom', offset: -12, ...CHART_TICK }} />
              <YAxis type="number" dataKey="y" name={RUNNING_STATE_HEADING} domain={[0, 100]} ticks={RUNNING_STATE_TICKS} tick={CHART_TICK} tickFormatter={runningStateBandLabel} axisLine={false} tickLine={false} width={64} />
              <ZAxis range={[60, 60]} />
              <Tooltip cursor={{ strokeDasharray: '3 3', stroke: '#e5e7eb' }} content={<CustomScatterTooltip />} />
              <ReferenceLine x={20000} stroke="#e5e7eb" strokeDasharray="4 4" />
              <ReferenceLine y={65}    stroke="#e5e7eb" strokeDasharray="4 4" />
              {scatterByQ.map(({ q, data }) => (
                <Scatter key={q} name={QUADRANT_LABELS[q]} data={data} fill={QUADRANT_COLORS[q]} fillOpacity={0.85} />
              ))}
            </ScatterChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* ── QUADRANT SUMMARY ── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        {[
          { q: 'at-risk',   icon: '⚠', sub: 'Not running; check whether it is still needed',                 cta: '/cost-optimization', ctaLabel: 'Fix now →'  },
          { q: 'low-roi',   icon: '↓',  sub: 'Not running at a higher estimated cost; check whether it is needed', cta: '/cost-optimization', ctaLabel: 'Review →'   },
          { q: 'strategic', icon: '★',  sub: 'Running at a higher estimated cost',                             cta: '/infrastructure',    ctaLabel: 'Monitor →'  },
          { q: 'efficient', icon: '✓',  sub: 'Running at a lower estimated cost',                              cta: '/infrastructure',    ctaLabel: 'View →'     },
        ].map(({ q, icon, sub, cta, ctaLabel }) => {
          const title = QUADRANT_LABELS[q]
          const count = scatterData.filter(d => d.q === q).length
          const color = QUADRANT_COLORS[q]
          return (
            <div key={q} style={{ background: '#fff', border: `1.5px solid ${color}33`, borderLeft: `3px solid ${color}`, borderRadius: '10px', padding: '14px 16px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
                <span className="text-ui" style={{ color }}>{icon}</span>
                <span className="text-ui font-semibold text-ink">{title}</span>
                <span className="text-label font-semibold tabular-nums" style={{ marginLeft: 'auto', color, background: color + '22', padding: '1px 7px', borderRadius: '100px' }}>{count}</span>
              </div>
              <p className="text-meta text-ink-muted" style={{ marginBottom: '10px' }}>{sub}</p>
              <Link href={cta} className="text-label font-semibold" style={{ color, textDecoration: 'none' }}>{ctaLabel}</Link>
            </div>
          )
        })}
      </div>

      {/* ── NEW SECTION 1: TOP WASTEFUL RESOURCES ── */}
      <div style={{ background: '#fff', border: '1.5px solid #e5e7eb', borderRadius: '12px', padding: '20px', marginBottom: '20px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
          <div>
            <p className="text-ui font-semibold text-ink" style={{ margin: 0 }}>Top wasteful resources</p>
            <p className="text-meta text-ink-muted" style={{ margin: '2px 0 0' }}>Ranked by recoverable savings · Immediate action recommended</p>
          </div>
          <Link href="/cost-optimization" className="text-label font-semibold text-violet-600" style={{ textDecoration: 'none', display: 'flex', alignItems: 'center', gap: '4px' }}>
            Fix all → 
          </Link>
        </div>

        {/* Desktop table */}
        <div className="hidden sm:block overflow-x-auto">
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid #f3f4f6' }}>
                {['Resource', 'Type', 'Region', 'Monthly Cost', RUNNING_STATE_HEADING, 'Issue', 'Potential Savings', ''].map(h => (
                  <th key={h} className="text-label font-semibold text-ink-muted uppercase tracking-[0.04em]" style={{ padding: '8px 12px', textAlign: h === 'Monthly Cost' || h === 'Potential Savings' ? 'right' : 'left' }}>
                    {h}
                    {h === RUNNING_STATE_HEADING && <RunningStateInfoBadge />}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {wastefulResources.map((r, i) => (
                <tr key={i} style={{ borderBottom: '1px solid #f3f4f6' }}>
                  <td className="text-ui font-medium text-ink" style={{ padding: '12px' }}>{r.name}</td>
                  <td style={{ padding: '12px' }}>
                    <span className="text-label font-semibold text-violet-600" style={{ background: '#7c3aed22', padding: '2px 7px', borderRadius: '4px' }}>{r.type}</span>
                  </td>
                  <td className="text-meta text-ink-muted font-mono" style={{ padding: '12px' }}>{r.region}</td>
                  <td className={`text-ui tabular-nums ${r.cost.kind === 'priced' ? 'font-semibold text-ink' : 'text-ink-muted'}`} style={{ padding: '12px', textAlign: 'right' }} title={inventoryCostExplanation(r.cost)} data-testid="wasteful-cost" data-cost-kind={r.cost.kind}>{inventoryCostText(r.cost)}</td>
                  <td style={{ padding: '12px' }}>
                    <span className="text-label font-semibold text-ink-body" data-testid="wasteful-state">{r.state}</span>
                  </td>
                  <td className="text-meta text-ink-warning" style={{ padding: '12px' }}>{r.issue}</td>
                  <td className={`text-ui font-semibold tabular-nums ${r.savings != null ? 'text-ink-success' : 'text-ink-muted'}`} style={{ padding: '12px', textAlign: 'right' }}>
                    {r.savings != null ? `-$${r.savings.toLocaleString()}/mo` : '—'}
                  </td>
                  <td style={{ padding: '12px' }}>
                    <Link href="/cost-optimization" className="text-label font-semibold text-violet-600" style={{ textDecoration: 'none', background: '#7C3AED22', padding: '4px 10px', borderRadius: '6px' }}>Fix →</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Mobile cards */}
        <div className="sm:hidden flex flex-col gap-3">
          {wastefulResources.map((r, i) => (
            <div key={i} style={{ background: '#f9fafb', border: '1px solid #e5e7eb', borderRadius: '8px', padding: '12px' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                <span className="text-ui font-semibold text-ink">{r.name}</span>
                <span className="text-label font-semibold text-violet-600" style={{ background: '#7c3aed22', padding: '2px 7px', borderRadius: '4px' }}>{r.type}</span>
              </div>
              <p className="text-meta text-ink-warning" style={{ marginBottom: '8px' }}>{r.issue}</p>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span className="text-meta text-ink-body tabular-nums" title={inventoryCostExplanation(r.cost)} data-testid="wasteful-cost-mobile">{r.cost.kind === 'priced' ? `${inventoryCostText(r.cost)}/mo` : inventoryCostText(r.cost)}</span>
                <span className={`text-label font-semibold tabular-nums ${r.savings != null ? 'text-ink-success' : 'text-ink-muted'}`}>
                  {r.savings != null ? `Save $${r.savings}/mo` : 'Savings —'}
                </span>
                <Link href="/cost-optimization" className="text-label font-semibold text-violet-600" style={{ textDecoration: 'none' }}>Fix →</Link>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* ── NEW SECTION 2: COST ANOMALIES ── */}
      <div style={{ background: '#fff', border: '1.5px solid #e5e7eb', borderRadius: '12px', padding: '20px', marginBottom: '20px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
          <div>
            <p className="text-ui font-semibold text-ink" style={{ margin: 0 }}>Recent cost anomalies</p>
            <p className="text-meta text-ink-muted" style={{ margin: '2px 0 0' }}>Unusual cost spikes detected in the last 7 days</p>
          </div>
          <Link href="/anomalies" className="text-label font-semibold text-violet-600" style={{ textDecoration: 'none' }}>
            View all →
          </Link>
        </div>
        {anomalies.length > 0 ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {anomalies.map((a, i) => {
              const color = SEVERITY_COLORS[a.severity] ?? SEVERITY_COLORS.medium
              return (
                <div key={i} style={{ background: '#f9fafb', border: `1px solid ${color}33`, borderLeft: `3px solid ${color}`, borderRadius: '8px', padding: '14px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
                    <span className="text-label font-semibold uppercase tracking-[0.04em]" style={{ color, background: color + '22', padding: '2px 7px', borderRadius: '4px' }}>{a.severity}</span>
                    <span className="text-meta text-ink-muted">{a.date}</span>
                  </div>
                  <p className="text-ui font-semibold text-ink" style={{ marginBottom: '4px' }}>{a.service}</p>
                  <p className="text-meta text-ink-muted" style={{ marginBottom: '8px' }}>{a.detail}</p>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span className="text-label font-semibold" style={{ color, background: color + '22', padding: '2px 7px', borderRadius: '4px' }}>{a.type}</span>
                    <span className="text-ui font-semibold tabular-nums" style={{ color }}>{a.delta >= 0 ? '+' : ''}{a.delta}%</span>
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div style={{ padding: '32px 0', textAlign: 'center' }}>
            <p className="text-meta text-ink-muted">
              {/* Real mode: this section reads the legacy /api/anomalies, which no detector feeds, so an
                  empty response is not evidence that no anomalies exist -- never claim their absence.
                  Spend anomalies are on the Anomalies page. */}
              {isDemoActive
                ? 'No cost anomalies detected'
                : realAnomaliesError
                  ? 'Anomalies could not be retrieved.'
                  : <>Spend anomalies aren&apos;t listed here. See the <Link href="/anomalies" className="text-violet-600 underline">Anomalies page</Link>.</>}
            </p>
          </div>
        )}
      </div>

      {/* ── NEW SECTION 3: RUNNING STATE BY SERVICE ── */}
      <div style={{ background: '#fff', border: '1.5px solid #e5e7eb', borderRadius: '12px', padding: '20px', marginBottom: '20px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
          <div>
            <p className="text-ui font-semibold text-ink" style={{ margin: 0 }}>
              {RUNNING_STATE_HEADING} by service
              <RunningStateInfoBadge />
            </p>
            <p className="text-meta text-ink-muted" style={{ margin: '2px 0 0' }}>How many resources in each service are stopped or starting, with their priced cost</p>
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {serviceEfficiency.map((s, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <span className="text-meta text-ink-body" style={{ width: '170px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 0 }}>{s.name}</span>
              <span className="text-meta text-ink-body tabular-nums" style={{ flex: 1, minWidth: 0 }} data-testid="service-running-state">{s.state}</span>
              <span className="text-meta text-ink-muted tabular-nums" style={{ minWidth: '70px', textAlign: 'right', flexShrink: 0 }} title={s.cost.note} data-testid="service-efficiency-cost">{s.cost.amount !== null ? `${s.cost.value}/mo` : s.cost.value}</span>
            </div>
          ))}
        </div>
      </div>

      {/* ── PRO GATE ── */}
      {!isDemoActive && !plan.isPro && (
        <div style={{ background: '#f9fafb', border: '1.5px solid #e5e7eb', borderRadius: '12px', padding: '32px', textAlign: 'center', marginTop: '8px' }}>
          <p className="text-ui font-semibold text-ink" style={{ marginBottom: '8px' }}>Full Efficiency Analysis — Optimization Engine plan</p>
          <p className="text-meta text-ink-muted" style={{ marginBottom: '16px' }}>Upgrade to unlock the full running-state and cost quadrant drill-down.</p>
          <Link href="/settings/billing/upgrade" className="text-ui font-semibold text-white" style={{ background: '#7C3AED', padding: '10px 24px', borderRadius: '8px', textDecoration: 'none' }}>
            See plans
          </Link>
        </div>
      )}
      </>)}
      </>)}

    </div>
  )
}