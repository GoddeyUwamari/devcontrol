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
import type { InfrastructureResource } from '@/lib/types'
import { isNotRunning } from './idle'
import type { AnomalyDetection } from '@/types/anomaly.types'
import { describeSavingsTotal } from '@/lib/savings-basis'
import { PAGE_SUBTITLE_CLASS, PAGE_TITLE_CLASS } from '@/components/ui/typography'
import { CHART_TICK } from '@/lib/chart-theme'
import { describeSpend, formatUsd, roundCents } from '../cost-display'
import Link from 'next/link'
import { isNotReportedYet, isStillUpdating, STILL_UPDATING_LEGEND, stillUpdatingTooltip, TREND_TOTALS_NOTE, unreportedTrendNote, type CostReportState } from '@/lib/cost-trend-basis'

/** Fill opacity of a month AWS Cost Explorer is still updating: the same colors, lighter. */
const UPDATING_BAR_OPACITY = 0.45
/** Row flags in barData that are not amounts. */
const BAR_FLAG_KEYS: ReadonlySet<string> = new Set(['month', 'notReported', 'updating'])

// ── Demo data ─────────────────────────────────────────────────────────────────

const DEMO_KPIS = {
  totalSpend:      94280,
  totalSpendDelta: -12.4,
  costPerResource: 48.20,
  costPerDelta:    -8.3,
  idleCost:        11340,
  idleDelta:       +3.2,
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

const DEMO_SCATTER_DATA = [
  { x: 18000, y: 82,  name: 'prod-ec2-1',    q: 'strategic' },
  { x: 22000, y: 71,  name: 'rds-primary',   q: 'strategic' },
  { x: 26000, y: 88,  name: 'cdn-cluster',   q: 'strategic' },
  { x: 14000, y: 38,  name: 'dev-ec2',       q: 'at-risk'   },
  { x: 10000, y: 45,  name: 'staging-rds',   q: 'at-risk'   },
  { x: 8000,  y: 28,  name: 's3-archive',    q: 'at-risk'   },
  { x: 24000, y: 55,  name: 'lambda-api',    q: 'low-roi'   },
  { x: 16000, y: 62,  name: 'elb-prod',      q: 'low-roi'   },
  { x: 30000, y: 91,  name: 'k8s-cluster',   q: 'efficient' },
  { x: 28000, y: 84,  name: 'aurora-db',     q: 'efficient' },
  { x: 32000, y: 78,  name: 'cloudfront',    q: 'efficient' },
]

const DEMO_WASTEFUL_RESOURCES = [
  { name: 'analytics-warehouse',      type: 'RDS',    region: 'us-west-2', cost: 2341.60, efficiency: 22, issue: 'Oversized · avg 8% CPU',        savings: 937  },
  { name: 'production-postgres-primary', type: 'RDS', region: 'us-east-1', cost: 1876.30, efficiency: 31, issue: 'Reserved Instance available',    savings: 751  },
  { name: 'production-kubernetes',    type: 'EKS',    region: 'us-east-1', cost: 1456.20, efficiency: 28, issue: 'Over-provisioned node group',    savings: 582  },
  { name: 'payment-processor',        type: 'EC2',    region: 'us-east-1', cost: 1243.20, efficiency: 35, issue: 'Idle 60% of the time',           savings: 497  },
  { name: 'production-postgres-replica', type: 'RDS', region: 'us-east-1', cost: 938.15,  efficiency: 41, issue: 'Replica rarely read from',       savings: 375  },
]

const DEMO_ANOMALIES = [
  { service: 'payment-processor', type: 'EC2',    delta: +178, severity: 'critical', date: 'Apr 13', detail: 'Lambda invocation spike' },
  { service: 'analytics-worker',  type: 'EC2',    delta: +94,  severity: 'high',     date: 'Apr 12', detail: 'CPU overload detected'   },
  { service: 'rds-prod-primary',  type: 'RDS',    delta: +67,  severity: 'high',     date: 'Apr 11', detail: 'Unusual query volume'     },
  { service: 's3-data-lake',      type: 'S3',     delta: +43,  severity: 'medium',   date: 'Apr 10', detail: 'Storage growth spike'     },
]

const DEMO_SERVICE_EFFICIENCY = [
  { name: 'k8s-cluster',      score: 91, cost: 30000, type: 'EKS'    },
  { name: 'cdn-cluster',      score: 88, cost: 26000, type: 'CF'     },
  { name: 'prod-ec2-1',       score: 82, cost: 18000, type: 'EC2'    },
  { name: 'aurora-db',        score: 84, cost: 28000, type: 'RDS'    },
  { name: 'cloudfront',       score: 78, cost: 32000, type: 'CDN'    },
  { name: 'rds-primary',      score: 71, cost: 22000, type: 'RDS'    },
  { name: 'elb-prod',         score: 62, cost: 16000, type: 'ELB'    },
  { name: 'lambda-api',       score: 55, cost: 24000, type: 'Lambda' },
  { name: 'staging-rds',      score: 45, cost: 10000, type: 'RDS'    },
  { name: 'dev-ec2',          score: 38, cost: 14000, type: 'EC2'    },
  { name: 's3-archive',       score: 28, cost: 8000,  type: 'S3'     },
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

const QUADRANT_LABELS: Record<string, string> = {
  'strategic': 'Strategic',
  'efficient': 'Efficient',
  'at-risk':   'At Risk',
  'low-roi':   'Low ROI',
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

function deriveEfficiencyScore(r: InfrastructureResource): number {
  if (r.status === 'stopped') return 15
  if (r.status === 'pending') return 35
  const cost = r.costPerMonth ?? 0
  if (cost > 1000) return 85
  if (cost > 500)  return 70
  if (cost > 200)  return 55
  if (cost > 50)   return 40
  return 25
}

function deriveQuadrant(cost: number, efficiency: number): string {
  const highCost = cost > 15000
  const highEff  = efficiency > 65
  if (highCost  && highEff)  return 'strategic'
  if (!highCost && highEff)  return 'efficient'
  if (highCost  && !highEff) return 'low-roi'
  return 'at-risk'
}

function efficiencyColor(score: number): string {
  if (score >= 75) return '#16a34a'
  if (score >= 50) return '#f59e0b'
  return '#ef4444'
}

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

// Same fix for the per-service cost label, decided independently per value
// since list rows can span very different cost scales.
function formatServiceCost(cost: number): string {
  if (cost < 1000) {
    return '$' + (Number.isInteger(cost) ? cost : cost.toFixed(2)) + '/mo'
  }
  return '$' + (cost / 1000).toFixed(1) + 'K/mo'
}

// deriveEfficiencyScore() is a cost-tier heuristic, not a real utilization metric —
// shown to real accounts only via quadrant placement (see deriveQuadrant), never as
// a displayed percentage. This is the explanation surfaced in its place.
const EFFICIENCY_UNAVAILABLE_TOOLTIP =
  "Efficiency analysis available after enabling CloudWatch metrics. We'll calculate utilization, identify over-provisioned resources, and recommend right-sizing opportunities."

function EfficiencyInfoBadge() {
  return (
    <span
      title={EFFICIENCY_UNAVAILABLE_TOOLTIP}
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

// Sums resources observed stopped or pending (idle.ts), each at its inventory
// estimate, which for EC2 and RDS is the running rate whatever the state
// (backend awsResourceDiscovery estimateEC2Cost/estimateRDSCost). So it is
// neither "idle" nor what AWS bills for a stopped instance.
const NOT_RUNNING_LABEL = 'Stopped or Starting Resources'
const NOT_RUNNING_CAVEAT = 'Estimated at running rates; AWS charges less while instances are stopped.'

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

const CustomScatterTooltip = ({ active, payload, isDemoActive }: any) => {
  if (!active || !payload?.length) return null
  const d = payload[0]?.payload
  if (!d) return null
  return (
    <div style={{ background: '#fff', border: '1px solid #e5e7eb', borderRadius: '8px', padding: '10px 14px', boxShadow: '0 4px 12px rgba(0,0,0,0.08)' }}>
      <p className="text-label font-semibold text-ink" style={{ marginBottom: '4px' }}>{d.name}</p>
      <p className="text-meta text-ink-body">Cost: ${(d.x / 1000).toFixed(1)}K/mo</p>
      {isDemoActive && <p className="text-meta text-ink-body">Efficiency: {d.y}%</p>}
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
      return all.filter(r => (r.resourceType as string) !== 'AWS_COST_TOTAL')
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
  const { data: realCostTrend = [], isError: realCostTrendError } = useQuery<Array<{ date: string; compute: number; storage: number; database: number; network: number; other: number; total: number; lineItems?: number; reportState?: CostReportState; provisional?: boolean }>>({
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

  // ── Derived real data ──
  // Source B — still used for cost-per-resource (no source-A equivalent exists for
  // an average across discovered resources) and the scatter/wasteful/efficiency
  // sections below, none of which this fix is scoped to touch.
  const realTotalSpend = resources.reduce((s, r) => s + (r.costPerMonth ?? 0), 0)
  const realIdleCost   = resources.filter(isNotRunning).reduce((s, r) => s + (r.costPerMonth ?? 0), 0)
  const realCostPerRes = resources.length > 0 ? realTotalSpend / resources.length : 0
  // Source A — the Total Spend KPI, with its provenance (see costSummary above).
  const realSpend = describeSpend(costSummary?.spend, { isLoading: costSummaryLoading, isError: costSummaryError })

  // Real-mode KPI cards. No period-over-period deltas are computed for real data,
  // so none is shown (a 0 here used to render as a fabricated "0% vs previous").
  // Resource-based figures are inventory estimates (costPerMonth), labeled as such;
  // a failed request is "—", never $0.
  const inventoryNote = resourcesLoading ? 'Loading…'
    : resourcesError ? 'Could not be retrieved'
    : 'Estimate from resource inventory'
  const savingsTotal = describeSavingsTotal(savingsStats ?? null)
  const realKpis = {
    totalSpend: { label: realSpend.label, value: realSpend.value, note: realSpend.sub },
    costPerResource: {
      value: resourcesLoading || resourcesError || resources.length === 0 ? '—' : formatUsd(realCostPerRes),
      note: !resourcesLoading && !resourcesError && resources.length === 0 ? 'No discovered resources' : inventoryNote,
    },
    idleCost: { value: resourcesLoading || resourcesError ? '—' : formatUsd(realIdleCost), note: resourcesLoading || resourcesError ? inventoryNote : NOT_RUNNING_CAVEAT },
    // "Never show $0" (lib/savings-basis.ts describeSavingsTotal): a firm total keeps this tile's figure and note;
    // otherwise the shared words ("Up to $X/mo · upper bound only", "No dollar estimate", "None found") and line.
    // This page doesn't read the analysis state, so "None found" says only what is true: nothing is open.
    savings: savingsLoading || savingsError || savingsTotal.kind === 'unavailable'
      ? { value: '—', note: savingsLoading ? 'Loading…' : 'Could not be retrieved' }
      : savingsTotal.kind === 'firm'
        ? { value: savingsTotal.amount, note: 'Estimated monthly savings from recommendations' }
        : { value: savingsTotal.value, note: savingsTotal.kind === 'none_found' ? 'No open recommendations' : savingsTotal.lines[0] ?? '' },
  }

  // ── Scatter data ──
  const scatterData = isDemoActive
    ? DEMO_SCATTER_DATA
    : resources.map(r => {
        const cost = r.costPerMonth ?? 0
        const eff  = deriveEfficiencyScore(r)
        return {
          x:    Math.round(cost),
          y:    eff,
          name: (r as any).serviceName || r.serviceId?.slice(0, 12) || 'Unknown',
          q:    deriveQuadrant(cost, eff),
        }
      })

  // Decides whether the X-axis ticks render as "$XK" or plain dollars (see formatAxisDollar).
  const maxScatterX = scatterData.reduce((max, d) => Math.max(max, d.x), 0)

  const filteredScatter = scatterFilter === 'all' ? scatterData : scatterData.filter(d => d.q === scatterFilter)
  const scatterByQ = ['strategic', 'efficient', 'at-risk', 'low-roi'].map(q => ({
    q, data: filteredScatter.filter(d => d.q === q),
  }))

  // ── Wasteful resources ──
  const wastefulResources = isDemoActive
    ? DEMO_WASTEFUL_RESOURCES
    : resources
        .filter(r => deriveEfficiencyScore(r) < 50)
        .sort((a, b) => (b.costPerMonth ?? 0) - (a.costPerMonth ?? 0))
        .slice(0, 5)
        .map(r => ({
          name:       (r as any).serviceName || r.serviceId?.slice(0, 16) || 'Unknown',
          type:       (r.resourceType as string)?.toUpperCase() ?? '—',
          region:     r.awsRegion || '—',
          cost:       r.costPerMonth ?? 0,
          efficiency: deriveEfficiencyScore(r),
          issue:      isNotRunning(r) ? 'Resource not running' : 'Efficiency analysis not available',
          // No per-resource cost_recommendations data is fetched on this page (only
          // aggregate stats via costRecommendationsService.getStats() below) — null
          // rather than a fabricated 40%-of-cost heuristic.
          savings:    null as number | null,
        }))

  // ── Service efficiency ──
  const serviceEfficiency = isDemoActive
    ? DEMO_SERVICE_EFFICIENCY
    : (() => {
        const map: Record<string, { cost: number; scores: number[] }> = {}
        resources.forEach(r => {
          const key = (r as any).serviceName || r.resourceType || 'Unknown'
          if (!map[key]) map[key] = { cost: 0, scores: [] }
          map[key].cost += r.costPerMonth ?? 0
          map[key].scores.push(deriveEfficiencyScore(r))
        })
        return Object.entries(map)
          .map(([name, { cost, scores }]) => ({
            name,
            score: Math.round(scores.reduce((a, b) => a + b, 0) / scores.length),
            cost:  Math.round(cost),
            type:  '',
          }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 11)
      })()

  const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

  const barColors = isDemoActive ? DEMO_SERVICE_COLORS : REAL_SERVICE_COLORS
  // A month Cost Explorer has not reported yet keeps its label with no bar and
  // says so (DAY1-D14); its zeros are never a measured $0.
  const barNotReportedNote = isDemoActive ? null : unreportedTrendNote(realCostTrend, 'month')
  const barHasUpdating = !isDemoActive && realCostTrend.some(isStillUpdating)
  const barData: Array<Record<string, string | number | boolean>> = isDemoActive
    ? DEMO_BAR_DATA
    : realCostTrend.map(p => ({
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
      ['Month', ...cols, 'Total'],
      ...barData.filter(d => !d.notReported).map(d => [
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
          <p className={PAGE_SUBTITLE_CLASS}>Resource efficiency, spend breakdown, and cost-to-value analysis across your AWS environment.</p>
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

      {connectionLoading ? <NotConnectedLoading tiles={4} /> : (<>

      {/* ── KPI CARDS ── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        {isDemoActive ? (
          <>
            <KPICard label="Total Spend"        value={DEMO_KPIS.totalSpend}                   delta={DEMO_KPIS.totalSpendDelta} prefix="$" accent />
            <KPICard label="Cost Per Resource"  value={DEMO_KPIS.costPerResource.toFixed(2)}   delta={DEMO_KPIS.costPerDelta}    prefix="$" />
            <KPICard label={NOT_RUNNING_LABEL} value={DEMO_KPIS.idleCost}                     delta={DEMO_KPIS.idleDelta}       prefix="$" note={NOT_RUNNING_CAVEAT} />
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
                  ? 'The spend trend could not be retrieved from AWS Cost Explorer.'
                  : 'No cost trend data available yet'}
              </p>
            </div>
          )}
        </div>

        {/* Scatter Plot */}
        <div style={{ background: '#fff', border: '1.5px solid #e5e7eb', borderRadius: '12px', padding: '20px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
            <div>
              <p className="text-ui font-semibold text-ink" style={{ margin: 0 }}>Resource efficiency vs cost</p>
              <p className="text-meta text-ink-muted" style={{ margin: '2px 0 0' }}>Quadrant analysis · {isDemoActive ? '11' : scatterData.length} resources</p>
            </div>
            <select value={scatterFilter} onChange={e => setScatterFilter(e.target.value as any)} className="text-label font-normal text-ink-body" style={{ background: '#f9fafb', border: '1px solid #e5e7eb', padding: '5px 9px', borderRadius: '6px', cursor: 'pointer' }}>
              <option value="all">All resources</option>
              <option value="at-risk">At Risk only</option>
              <option value="efficient">Efficient only</option>
              <option value="strategic">Strategic only</option>
              <option value="low-roi">Low ROI only</option>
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
              <XAxis type="number" dataKey="x" name="cost" domain={[0, 'auto']} padding={{ left: 20 }} tick={CHART_TICK} axisLine={{ stroke: '#e5e7eb' }} tickLine={false} tickFormatter={v => formatAxisDollar(v, maxScatterX)} label={{ value: 'Monthly cost', position: 'insideBottom', offset: -12, ...CHART_TICK }} />
              <YAxis type="number" dataKey="y" name="efficiency" domain={[0, 100]} tick={isDemoActive ? CHART_TICK : false} axisLine={false} tickLine={false} tickFormatter={v => v + '%'} label={isDemoActive ? { value: 'Efficiency', angle: -90, position: 'insideLeft', ...CHART_TICK } : undefined} />
              <ZAxis range={[60, 60]} />
              <Tooltip cursor={{ strokeDasharray: '3 3', stroke: '#e5e7eb' }} content={<CustomScatterTooltip isDemoActive={isDemoActive} />} />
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
          { q: 'at-risk',   icon: '⚠', title: 'At Risk',   sub: 'High cost, low efficiency — act now',     cta: '/cost-optimization', ctaLabel: 'Fix now →'  },
          { q: 'low-roi',   icon: '↓',  title: 'Low ROI',   sub: 'Spending high, returns not justified',    cta: '/cost-optimization', ctaLabel: 'Review →'   },
          { q: 'strategic', icon: '★',  title: 'Strategic', sub: 'High value, high cost — justified spend', cta: '/infrastructure',    ctaLabel: 'Monitor →'  },
          { q: 'efficient', icon: '✓',  title: 'Efficient', sub: 'Low cost, high efficiency — keep going',  cta: '/infrastructure',    ctaLabel: 'View →'     },
        ].map(({ q, icon, title, sub, cta, ctaLabel }) => {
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
                {['Resource', 'Type', 'Region', 'Monthly Cost', 'Efficiency', 'Issue', 'Potential Savings', ''].map(h => (
                  <th key={h} className="text-label font-semibold text-ink-muted uppercase tracking-[0.04em]" style={{ padding: '8px 12px', textAlign: h === 'Monthly Cost' || h === 'Potential Savings' ? 'right' : 'left' }}>
                    {h}
                    {h === 'Efficiency' && !isDemoActive && <EfficiencyInfoBadge />}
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
                  <td className="text-ui font-semibold text-ink tabular-nums" style={{ padding: '12px', textAlign: 'right' }}>${r.cost.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
                  <td style={{ padding: '12px' }}>
                    {isDemoActive ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <div style={{ flex: 1, height: '4px', background: '#f3f4f6', borderRadius: '2px', minWidth: '60px' }}>
                          <div style={{ width: `${r.efficiency}%`, height: '100%', borderRadius: '2px', background: efficiencyColor(r.efficiency) }} />
                        </div>
                        <span className="text-label font-semibold tabular-nums" style={{ minWidth: '28px', color: efficiencyColor(r.efficiency) }}>{r.efficiency}%</span>
                      </div>
                    ) : (
                      <span className="text-label font-semibold text-ink-muted">—</span>
                    )}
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
                <span className="text-meta text-ink-body tabular-nums">${r.cost.toFixed(0)}/mo</span>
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
              {/* Real mode: no anomaly detector is connected, so an empty response is not
                  evidence that no anomalies exist -- never claim their absence. */}
              {isDemoActive
                ? 'No cost anomalies detected'
                : realAnomaliesError
                  ? 'Anomalies could not be retrieved.'
                  : 'Cost anomaly detection is not currently available.'}
            </p>
          </div>
        )}
      </div>

      {/* ── NEW SECTION 3: EFFICIENCY SCORE BY SERVICE ── */}
      <div style={{ background: '#fff', border: '1.5px solid #e5e7eb', borderRadius: '12px', padding: '20px', marginBottom: '20px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px' }}>
          <div>
            <p className="text-ui font-semibold text-ink" style={{ margin: 0 }}>
              Efficiency score by service
              {!isDemoActive && <EfficiencyInfoBadge />}
            </p>
            <p className="text-meta text-ink-muted" style={{ margin: '2px 0 0' }}>How well each service is utilizing its allocated resources</p>
          </div>
          {isDemoActive && (
            <div style={{ display: 'flex', gap: '12px' }}>
              {[['#16a34a', '75%+'], ['#f59e0b', '50–74%'], ['#ef4444', '<50%']].map(([color, label]) => (
                <span key={label} className="text-meta text-ink-body" style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <span style={{ width: '8px', height: '8px', borderRadius: '2px', background: color as string, display: 'inline-block' }} />{label}
                </span>
              ))}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {serviceEfficiency.map((s, i) => (
            <div key={i} style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <span className="text-meta text-ink-body" style={{ width: '170px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flexShrink: 0 }}>{s.name}</span>
              <div style={{ flex: 1, height: '6px', background: '#f3f4f6', borderRadius: '3px', overflow: 'hidden' }}>
                {isDemoActive && (
                  <div style={{ width: `${s.score}%`, height: '100%', borderRadius: '3px', background: efficiencyColor(s.score), transition: 'width 0.4s ease' }} />
                )}
              </div>
              <span className="text-label font-semibold tabular-nums" style={{ width: '36px', textAlign: 'right', flexShrink: 0, color: isDemoActive ? efficiencyColor(s.score) : '#9ca3af' }}>{isDemoActive ? `${s.score}%` : '—'}</span>
              <span className="text-meta text-ink-muted tabular-nums" style={{ width: '70px', textAlign: 'right', flexShrink: 0 }}>{formatServiceCost(s.cost)}</span>
            </div>
          ))}
        </div>
      </div>

      {/* ── PRO GATE ── */}
      {!isDemoActive && !plan.isPro && (
        <div style={{ background: '#f9fafb', border: '1.5px solid #e5e7eb', borderRadius: '12px', padding: '32px', textAlign: 'center', marginTop: '8px' }}>
          <p className="text-ui font-semibold text-ink" style={{ marginBottom: '8px' }}>Full Efficiency Analysis — Optimization Engine plan</p>
          <p className="text-meta text-ink-muted" style={{ marginBottom: '16px' }}>Upgrade to unlock detailed resource efficiency scoring and quadrant drill-down.</p>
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