'use client'

import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useDemoMode } from '@/components/demo/demo-mode-toggle'
import { useSalesDemo } from '@/lib/demo/sales-demo-data'
import { DashboardHero } from '@/components/dashboard/dashboard-hero'
import { DashboardUnconnectedPreview } from '@/components/dashboard/dashboard-unconnected-preview'
import { RecommendedActionBanner } from '@/components/dashboard/recommended-action-banner'
import { DashboardMetricCard } from '@/components/dashboard/dashboard-metric-card'
import { CostTrendsCard } from '@/components/dashboard/cost-trends-card'
import { CostOpportunitySection, type CostOpportunityView } from '@/components/dashboard/cost-opportunity-card'
import { SecurityFindingsCard } from '@/components/dashboard/security-findings-card'
import { AcrossDevControlCard } from '@/components/dashboard/across-devcontrol-card'
import { ScanCoverageCard } from '@/components/dashboard/scan-coverage-card'
import { DashboardFooter } from '@/components/dashboard/dashboard-footer'
import { RecentActivityCard } from '@/components/dashboard/recent-activity-card'
import { DataFreshnessCard } from '@/components/dashboard/data-freshness-card'
import { useSoc2Readiness } from '@/lib/hooks/useSoc2Readiness'
import { useComplianceFrameworks } from '@/lib/hooks/useComplianceFrameworks'
import { useAccountSecurityFindings } from '@/lib/hooks/useAccountSecurityFindings'
import { useCostSummary, useUtcDay } from '@/lib/hooks/useCostSummary'
import { useSystemIntelligence } from '@/lib/hooks/useSystemIntelligence'
import { useActivityFeed } from '@/lib/hooks/useActivityFeed'
import { accountSecurityFindingsService } from '@/lib/services/account-security-findings.service'
import { awsResourcesService } from '@/lib/services/aws-resources.service'
import { platformStatsService } from '@/lib/services/platform-stats.service'
import { monitoringService } from '@/lib/services/monitoring.service'
import awsServicesService, { type ServicesCoverage } from '@/lib/services/aws-services.service'
import { costRecommendationsService } from '@/lib/services/cost-recommendations.service'
import { computeDashboardAwsGates } from './dashboardAwsGates'
import { anyPointNotUsd } from '@/lib/cost-trend-basis'
import { computeAwsConnectionState } from './dashboardAwsConnection'
import { parseAwsConnection, parseConnectionHealth, type AwsAccountsAndConnection } from '@/lib/services/aws-accounts.service'
import { computeDashboardSpendCard, DEMO_SPEND_CHANGE_LINE } from './dashboardSpendCard'
import { dataFreshnessSegments, headerStatusLine, serviceStatusView } from './dashboardFreshness'
import { useNowEachLocalDay } from '../services/useNowEachLocalDay'
import { computeSecurityEvidence, computeSecurityHealthKpi, resourceComplianceLine, resourceIssueCount, SECURITY_STATUS_BADGE, securityKpiCaption, securityOpenCountsBadge, securityScopeCaption, securityScoreBand } from './securityHealthKpi'
import { postureCompositionCaption, postureStatusLabel } from '@/lib/infrastructure-posture'
import { usePlan } from '@/lib/hooks/use-plan'
import costAnomaliesService from '@/lib/services/cost-anomalies.service'
import { anomalyCoverage } from './anomalyCoverage'
import { postureBreakdownLabel } from './postureBreakdown'
import { EvidenceSection } from '@/components/dashboard/evidence-info'
import { describePostureComponent, POSTURE_COMPONENT_ORDER, PostureEvidence } from '@/components/dashboard/posture-evidence'
import { toneStatusKind } from '@/components/dashboard/evidence-badge'
import type { PlatformDashboardStats, CostRecommendation } from '@/lib/types'
import { useWebSocket } from '@/lib/hooks/useWebSocket'
import { toast } from 'sonner'
import { NONE_FOUND, NONE_FOUND_PARTIAL } from '@/lib/savings-basis'
import { ACTUAL_SPEND_LABEL, ESTIMATED_RUN_RATE_LABEL } from '../costs/cost-display'
import { deriveCostScanState } from '../cost-optimization/costScanState'
import type { CostReportState } from '@/lib/cost-trend-basis'
import { useAuth } from '@/lib/contexts/auth-context'
import { useCurrentRole } from '@/lib/hooks/use-current-role'
import { DollarSign, ShieldCheck, Gauge } from 'lucide-react'
import { computeRecommendedAction } from './recommendedAction'
import { pickCostOpportunity, PRIORITY_BADGE } from './costOpportunity'
import { analysisNotes } from './analysisNotes'
import { complianceFacts } from './dashboardCompliance'
import { partlyCheckedLink } from './regionPartial'
import { scanCoverageRows } from './scanCoverage'
import { lastCompletedScanIso } from '@/lib/scan-time'
import { formatLocalWhen } from '@/lib/utils/localTime'
import { sparklinePath, spendSparkline as spendSparklineOf } from './spendSparkline'

type CostRange = '7d' | '30d' | '90d' | '6mo' | '1yr'

type TrendPoint = { date: string; compute: number; storage: number; database: number; network: number; other: number; total: number; netTotal?: number | null; lineItems?: number; reportState?: CostReportState; provisional?: boolean; currencyNotUsd?: true }

// Precise (always-2-decimal) currency display for exact dollar figures like
// current spend -- same Intl.NumberFormat convention already used for money
// elsewhere in this app (e.g. app/(app)/invoices/page.tsx's formatCurrency).
const currencyFormatter = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

// Demo mode's sample figures (labelled "Demo data, sample figures" in the header and
// tagged "Demo" on each card). In demo mode no real query runs, so they never mix.
const DEMO_DASHBOARD_STATS = {
  monthlyAwsCost: 12847,
}
const DEMO_FINDING_COUNTS = { critical: 1, high: 3, medium: 5, low: 0 }

const SERVICE_COLORS: Record<string, string> = {
  'Compute (EC2, Lambda, ECS)': '#3B82F6',
  'Storage (S3, EBS)': '#06B6D4',
  'Database (RDS, DynamoDB)': '#8B5CF6',
  'Network (Data Transfer)': '#F59E0B',
  'Other Services': '#94A3B8',
}

function generateCostBreakdownData() {
  return [
    { name: 'Compute (EC2, Lambda, ECS)', value: 5200, change: 12, color: SERVICE_COLORS['Compute (EC2, Lambda, ECS)'] },
    { name: 'Storage (S3, EBS)', value: 3800, change: -5, color: SERVICE_COLORS['Storage (S3, EBS)'] },
    { name: 'Database (RDS, DynamoDB)', value: 2400, change: 8, color: SERVICE_COLORS['Database (RDS, DynamoDB)'] },
    { name: 'Network (Data Transfer)', value: 1200, change: 3, color: SERVICE_COLORS['Network (Data Transfer)'] },
    { name: 'Other Services', value: 247, change: -2, color: SERVICE_COLORS['Other Services'] },
  ]
}

// The demo's DORA figures (Across DevControl › DORA metrics), as the former card showed them.
const DEMO_DORA_ROWS = [
  { label: 'Deployment frequency', value: '4.2/day' },
  { label: 'Lead time for changes', value: '2.4 hours' },
  { label: 'Change failure rate', value: '8.3%' },
  { label: 'Mean time to recovery', value: '36 min' },
]
const DEMO_DORA_TEXT = DEMO_DORA_ROWS.map(({ label, value }) => `${value} ${label.toLowerCase()}`).join(' · ')

// The demo's one opportunity, as the former EC2 card showed it.
const DEMO_OPPORTUNITY: CostOpportunityView = {
  state: 'card',
  card: { resourceType: 'EC2', serviceLine: 'EC2 · 2 findings', count: 2, severity: 'LOW', priority: PRIORITY_BADGE.LOW, title: 'Review EC2 instances', figure: { kind: 'firm', cents: 0.48, text: '$0.48/mo' } },
}

/** The tile titles, in sentence case (PR A); the Costs page keeps its own labels. */
const SPEND_TILE_TITLE: Record<string, string> = {
  [ACTUAL_SPEND_LABEL]: 'Month-to-date spend',
  [ESTIMATED_RUN_RATE_LABEL]: 'Estimated monthly run-rate',
}
const SECURITY_TILE_TITLE = 'Security posture'
const INFRASTRUCTURE_TILE_TITLE = 'Infrastructure posture'
/** The Infrastructure tile's breakdown labels where the mock words them differently (sentence case); the panel keeps its own. */

type CostTrendResponse = { points: TrendPoint[]; otherServices: string[] }

/** GET /api/platform/costs/trend for one range: the cost trend chart's request (and the spend sparkline's, at 30d). */
async function fetchCostTrend(range: CostRange): Promise<CostTrendResponse> {
  const token = document.cookie.split(';').find(c => c.trim().startsWith('auth-token='))?.split('=')[1] || localStorage.getItem('accessToken')
  const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080'}/api/platform/costs/trend?range=${range}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: 'include',
  })
  // A failed request is an error, not an empty (zero-spend) series.
  if (!res.ok) throw new Error('The AWS Cost Explorer trend could not be retrieved')
  const json = await res.json()
  return {
    points: Array.isArray(json.data) ? json.data : [],
    otherServices: Array.isArray(json.otherServices) ? json.otherServices.filter((s: unknown): s is string => typeof s === 'string') : [],
  }
}

export default function DashboardPage() {
  const { organization } = useAuth()
  const { socket, isConnected: liveUpdates } = useWebSocket()
  const queryClient = useQueryClient()
  const demoMode = useDemoMode()
  const { enabled: salesDemoMode } = useSalesDemo()
  const isDemoActive = demoMode || salesDemoMode

  const lastWsUpdateRef = useRef<Record<string, number>>({})
  const [costDateRange, setCostDateRange] = useState<CostRange>('7d')

  // Open account-finding counts by severity (GET /account-findings/stats, PR B: open
  // findings only, Critical included; dismissed and accepted-risk findings are not
  // counted) and the resource stats, via their own org-scoped endpoints, which every
  // plan can read -- not the Pro-gated /api/risk-score/trend, whose 402 made lower plans
  // see a false "No open account-level findings" state. The security score is a separate
  // read (System Intelligence's security component), so these counts never explain it.
  // Keyed by organization so an in-session org switch (router.refresh() only)
  // can never show the previous organization's cached counts.
  const { data: accountFindingStats, isLoading: accountFindingStatsLoading, isError: accountFindingStatsFailed } = useQuery({
    queryKey: ['account-security-findings-stats', organization?.id],
    queryFn: () => accountSecurityFindingsService.getStats(),
    enabled: !isDemoActive && !!organization?.id,
    staleTime: 5 * 60 * 1000,
    refetchInterval: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const { data: resourceStats, isLoading: resourceStatsLoading, isError: resourceStatsFailed } = useQuery({
    queryKey: ['aws-resources-stats', organization?.id],
    queryFn: () => awsResourcesService.getStats(),
    enabled: !isDemoActive && !!organization?.id,
    staleTime: 5 * 60 * 1000,
    refetchInterval: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  })
  // The open findings themselves (banner and Security findings): the Security page's own
  // full, unlimited list and cache entry (useAccountSecurityFindings(undefined, ...)), never
  // `?limit`, which returns the newest rows rather than the most severe.
  const { data: accountFindings, isLoading: accountFindingsQueryLoading, isError: accountFindingsQueryFailed } = useAccountSecurityFindings(undefined, !isDemoActive && !!organization?.id)
  // A disabled query (no organization yet) isn't "loading" to TanStack Query --
  // count that as loading too, so the card never flashes a false empty state.
  const securityFindingsLoading = !isDemoActive && (!organization?.id || accountFindingStatsLoading || resourceStatsLoading)
  const accountFindingsLoading = !isDemoActive && (!organization?.id || accountFindingsQueryLoading)
  // A failed request with nothing to show renders "Unavailable", never the empty
  // state. (A failed background refetch keeps showing the last successful data.)
  const findingsError = !isDemoActive && accountFindingStatsFailed && accountFindingStats === undefined
  const accountFindingsError = !isDemoActive && accountFindingsQueryFailed && accountFindings === undefined
  const resourceComplianceError = !isDemoActive && resourceStatsFailed && resourceStats === undefined

  // Every tenant-data query below is keyed by organization (same pattern as the
  // two queries above) so one organization's cache entry can never be served to
  // another, and disabled until the organization is known.
  // Cost data is also keyed by the UTC day (DAY1-D10): after 00:00 UTC a page
  // left open asks for the new period, never showing yesterday's entry as today's.
  const utcDay = useUtcDay()
  const { data: stats, isLoading: statsQueryLoading } = useQuery<PlatformDashboardStats>({
    queryKey: ['platform-dashboard-stats', organization?.id, utcDay],
    queryFn: platformStatsService.getDashboardStats,
    // AWS cost data changes slowly — long staleTime/gcTime avoids re-hitting Cost Explorer
    // (billed per API call) on every render/tab-switch.
    staleTime: 4 * 60 * 60 * 1000, gcTime: 24 * 60 * 60 * 1000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && !!organization?.id,
  })
  // Same reasoning as securityFindingsLoading: a query disabled only because the
  // organization isn't known yet still counts as loading, so the AWS gates and the
  // connection state never act on "no stats" before the stats could be fetched.
  const statsLoading = statsQueryLoading || (!isDemoActive && !organization?.id)

  // The spend KPI's figure and month-over-month comparison, as evidence sections
  // (actual Cost Explorer / inventory estimate / unavailable / error) -- the same
  // endpoint the Costs page reads. `stats` above still drives the AWS connection
  // gates and the connection state; this never feeds them.
  const { data: costSummary, isLoading: costSummaryQueryLoading, isError: costSummaryError } = useCostSummary(organization?.id, {
    staleTime: 4 * 60 * 60 * 1000, gcTime: 24 * 60 * 60 * 1000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && !!organization?.id,
  })
  const costSummaryLoading = costSummaryQueryLoading || (!isDemoActive && !organization?.id)

  const { data: systemHealth } = useQuery({
    queryKey: ['system-health'],
    queryFn: () => monitoringService.getSystemHealth(),
    staleTime: 60_000, refetchInterval: 300_000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive,
  })

  // Scan coverage: the same request and cache entry as the Security and
  // Infrastructure overviews ("Last scan" in the header, the partly-checked link,
  // What this scan covers and the freshness row).
  const { data: coverage } = useQuery<ServicesCoverage>({
    queryKey: ['services-coverage', organization?.id],
    queryFn: () => awsServicesService.getCoverage(),
    enabled: !isDemoActive && !!organization?.id,
    retry: false, refetchOnWindowFocus: false,
  })
  // Resource checks' CloudWatch capture time, once the Monitoring row has loaded (DB-D9).
  const [cloudwatchCapturedAt, setCloudwatchCapturedAt] = useState<number | null>(null)
  // The viewer's "today", for "today, 6:02 PM" / "yesterday, …" (re-read at local midnight).
  const now = useNowEachLocalDay(!isDemoActive)

  // Same authoritative cost_recommendations boundary /costs and /cost-optimization
  // already consume, via costRecommendationsService -- no independent fetch/transform.
  const { data: costRecsRaw, isLoading: costRecsLoading, isError: costRecsFailed, refetch: refetchCostRecs } = useQuery<CostRecommendation[]>({
    queryKey: ['cost-recommendations', organization?.id],
    queryFn: () => costRecommendationsService.getAll({ status: 'ACTIVE' }),
    staleTime: 60_000, refetchInterval: 300_000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && !!organization?.id,
  })

  // Server-computed aggregate (same SUM /costs and /costs/efficiency use via
  // getStats()) rather than a client-side reduce over costRecsRaw.
  const { data: costRecStats, isLoading: costRecStatsLoading, isError: costRecStatsFailed, refetch: refetchCostRecStats } = useQuery({
    queryKey: ['cost-recommendations-stats', organization?.id],
    queryFn: costRecommendationsService.getStats,
    staleTime: 60_000, refetchInterval: 300_000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && !!organization?.id,
  })

  // Cost analysis runs, manual and scheduled (source 'all'), read through
  // deriveCostScanState exactly as Cost Optimization reads them (its key
  // ['cost-analysis-runs', 'all', 5], here with the organization appended). A
  // discovery job is read only when the organization has no run row at all.
  const { data: analysisRuns, isError: analysisRunsFailed, refetch: refetchAnalysisRuns } = useQuery({
    queryKey: ['cost-analysis-runs', 'all', 5, organization?.id],
    queryFn: () => costRecommendationsService.getAnalysisRuns(5, 'all'),
    staleTime: 60_000, refetchInterval: 300_000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && !!organization?.id,
  })
  const { data: discoveryJobs, isError: discoveryJobsFailed, refetch: refetchDiscoveryJobs } = useQuery({
    queryKey: ['discovery-jobs', organization?.id],
    queryFn: () => awsResourcesService.getDiscoveryJobs(5),
    staleTime: 60_000, refetchInterval: 300_000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && !!organization?.id,
  })
  // The optimization rules catalog ("N active cost checks across M service categories"),
  // the same endpoint Costs and Cost Optimization read, keyed by organization here.
  const { data: optimizationRules } = useQuery({
    queryKey: ['optimization-rules', organization?.id],
    queryFn: () => costRecommendationsService.getOptimizationRules(),
    staleTime: 60 * 60 * 1000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && !!organization?.id,
  })

  useEffect(() => {
    if (!socket) return
    const WS_DEBOUNCE_MS = 5_000
    const shouldUpdate = (key: string) => {
      const now = Date.now()
      if (now - (lastWsUpdateRef.current[key] ?? 0) < WS_DEBOUNCE_MS) return false
      lastWsUpdateRef.current[key] = now
      return true
    }
    const invalidateAll = () => {
      queryClient.invalidateQueries({ queryKey: ['platform-dashboard-stats'] })
      queryClient.invalidateQueries({ queryKey: ['platform-cost-summary'] })
      queryClient.invalidateQueries({ queryKey: ['activity-feed'] })
    }
    // No 'metrics:costs' handler: the backend no longer emits it (it was a
    // platform-wide figure, not this organization's), and costs come only from
    // this organization's own cost endpoints.
    socket.on('alert:created', (data) => {
      if (!shouldUpdate('alert:created')) return
      toast.error(`New ${data.severity} Alert`, { description: data.message })
      invalidateAll()
    })
    socket.on('deployment:started', (data) => {
      if (!shouldUpdate('deployment:started')) return
      toast.info(`Deployment started: ${data.serviceName}`, { description: `Environment: ${data.environment} | By: ${data.deployedBy}` })
      invalidateAll()
    })
    // Sent when someone records a finished deployment (Deployments page):
    // DevControl didn't run it, and there is no duration or log to show.
    socket.on('deployment:completed', (data) => {
      if (!shouldUpdate('deployment:completed')) return
      const isSuccess = data.status === 'success'
      toast[isSuccess ? 'success' : 'error'](`Deployment recorded: ${data.serviceName}`, { description: isSuccess ? 'Succeeded' : 'Failed' })
      invalidateAll()
    })
    socket.on('service:health', (data) => {
      if (!shouldUpdate('service:health')) return
      if (data.status !== 'healthy') toast.warning(`Service ${data.serviceName} is ${data.status}`, { description: `Health score: ${data.healthScore}%` })
      invalidateAll()
    })
    return () => {
      socket.off('alert:created')
      socket.off('deployment:started'); socket.off('deployment:completed'); socket.off('service:health')
    }
  }, [socket, queryClient])

  const { data: awsAccounts, isError: awsAccountsError } = useQuery<AwsAccountsAndConnection>({
    queryKey: ['aws-accounts', organization?.id],
    queryFn: async () => {
      const token = document.cookie.split(';').find(c => c.trim().startsWith('auth-token='))?.split('=')[1] || localStorage.getItem('accessToken')
      const res = await fetch(`${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080'}/api/aws/accounts`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        credentials: 'include'
      })
      // A failed request is an error, not an organization with no accounts.
      if (!res.ok) throw new Error('The AWS accounts could not be retrieved')
      const json = await res.json()
      if (!Array.isArray(json?.data)) throw new Error('The AWS accounts response was not a list')
      // The server's own connection state (parseAwsConnection), never the row count.
      // `connection.health` (AWS connect PR D1) for the chip; null from a server without it.
      return { accounts: json.data, connection: parseAwsConnection(json.connection, json.data), health: parseConnectionHealth(json.connection) }
    },
    // One retry, so a single transient failure is not reported as "couldn't check".
    staleTime: 30000, retry: 1,
    enabled: !!organization?.id,
  })

  // connected / unconnected / unknown / loading. A failed accounts request with
  // no earlier result is "unknown", never "unconnected". (A failed background
  // refetch keeps the last successful list.)
  const awsConnection = computeAwsConnectionState({
    isDemoActive,
    connection: awsAccounts?.connection,
    connectionFailed: awsAccountsError && awsAccounts === undefined,
  })
  const isAwsConnected = awsConnection === 'connected'

  // Launch fixes item 3: the Anomalies row and freshness line, from the Anomalies page's own request
  // (costAnomaliesService.list) under the dashboard's organization-keyed form of its key: the page's
  // invalidations of ['cost-anomalies', 'list'] reach it by prefix. The page's plan gate: a known plan, Pro or above.
  const plan = usePlan()
  const anomalyPlan = !plan.isKnown ? 'unknown' as const : plan.isPro ? 'included' as const : 'not_included' as const
  const { data: anomalyList, error: anomalyError } = useQuery({
    queryKey: ['cost-anomalies', 'list', organization?.id],
    queryFn: costAnomaliesService.list,
    enabled: !!organization?.id && !isDemoActive && isAwsConnected && anomalyPlan === 'included',
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  })
  const connectedAccountId = isAwsConnected ? awsAccounts?.accounts.find((a) => a.status === 'active')?.account_id ?? null : null
  // Only an owner can connect AWS. The role is the access token's claim (display
  // only); until it is known, or if it is absent, the non-owner version is shown.
  const isOwner = useCurrentRole() === 'owner'
  // Compact severity breakdown for resource compliance — only rendered when the
  // backend has real counts to show; never fabricated when data is absent.
  const formatSeverityCounts = (counts?: { critical: number; high: number; medium: number; low: number } | null) => {
    if (!counts) return null
    const parts: string[] = []
    if (counts.critical > 0) parts.push(`${counts.critical} Critical`)
    if (counts.high > 0) parts.push(`${counts.high} High`)
    if (counts.medium > 0) parts.push(`${counts.medium} Medium`)
    if (counts.low > 0) parts.push(`${counts.low} Low`)
    return parts.length > 0 ? parts.join(' · ') : null
  }
  const resourceComplianceBreakdown = formatSeverityCounts(resourceStats?.compliance_stats?.by_severity)

  const { hasBillingData, hasServicesOnly, isBillingSyncing, showRecommendationSections } =
    computeDashboardAwsGates({ isDemoActive, isAwsConnected, statsLoading, stats })

  // The cost trend: the points (each with its unclamped netTotal, PR B1) and the range's
  // services folded into "Other" (otherServices, PR B2). Its own key: the Efficiency page
  // keeps the plain points list under ['cost-trend', '6mo', org, day].
  const { data: costTrendData, isLoading: costTrendLoading, isError: costTrendError } = useQuery<CostTrendResponse>({
    queryKey: ['cost-trend', 'dashboard', costDateRange, organization?.id, utcDay],
    queryFn: () => fetchCostTrend(costDateRange),
    // Cost Explorer is billed per API call and this data doesn't change minute-to-minute —
    // cache aggressively per range so switching 7d/30d/90d/6mo/1yr tabs reuses prior fetches.
    staleTime: 4 * 60 * 60 * 1000, gcTime: 24 * 60 * 60 * 1000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive && hasBillingData && !!organization?.id,
  })
  // The spend tile's sparkline (the last 14 complete days' nets, spendSparkline.ts, launch fix 9): the
  // chart's own 30D entry (same key, same request; the backend's 30d is today-30 .. today, served from
  // its cached 90d series), so it crosses month boundaries with no request of its own. Billed spend only.
  const billedSpend = !isDemoActive && costSummary?.spend?.provenance === 'actual'
  const { data: monthTrendData } = useQuery<CostTrendResponse>({
    queryKey: ['cost-trend', 'dashboard', '30d', organization?.id, utcDay],
    queryFn: () => fetchCostTrend('30d'),
    staleTime: 4 * 60 * 60 * 1000, gcTime: 24 * 60 * 60 * 1000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: billedSpend && hasBillingData && !!organization?.id,
  })
  // Not all in USD (FD-7): no line and no note; the tile itself says why.
  const sparkline = billedSpend && monthTrendData && !anyPointNotUsd(monthTrendData.points) ? spendSparklineOf(monthTrendData.points, utcDay) : null
  const spendSparkline = sparkline === null ? null
    : sparkline.kind === 'line' ? { path: sparklinePath(sparkline.values), caption: sparkline.caption }
    : { note: sparkline.note }
  const costTrend = costTrendData?.points ?? []

  // Real mode: the backend's month-to-date vs same-days-last-month comparison, never
  // computed here from whichever trend range is selected.
  const spendCard = isDemoActive ? null : computeDashboardSpendCard({ costSummary, isLoading: costSummaryLoading, isError: costSummaryError })

  // Canonical System Intelligence score for the Infrastructure posture tile --
  // same endpoint/cache the Infrastructure page reads.
  const { data: systemIntelligence, isLoading: systemIntelligenceLoading } = useSystemIntelligence(organization?.id, !isDemoActive)

  // Security posture tile: the canonical System Intelligence security component's
  // own score + status (see computeSecurityHealthKpi) -- not the overall
  // status, and not the Pro-gated /api/risk-score/trend.
  const securityKpi = computeSecurityHealthKpi({
    isDemoActive,
    hasOrganization: !!organization?.id,
    isLoading: systemIntelligenceLoading,
    securityComponent: systemIntelligence?.components?.security,
  })

  // Real-data-only, hidden in demo mode.
  const { data: activityFeedData, isLoading: activityFeedLoading, isError: activityFeedError } = useActivityFeed(organization?.id, !isDemoActive)

  // SOC 2 readiness and custom compliance frameworks — same hooks the Security /
  // Compliance pages themselves use, so the Compliance row never runs a second,
  // divergent calculation of either (dashboardCompliance.ts).
  const { data: soc2Criteria, isLoading: soc2Loading, error: soc2QueryError } = useSoc2Readiness(isAwsConnected)
  const { frameworks: customFrameworks, loading: customFrameworksLoading, error: customFrameworksFetchError } = useComplianceFrameworks()
  const { soc2Error, customFrameworksError, soc2Subtext, customFrameworksSubtext } = complianceFacts({
    isDemoActive, isAwsConnected, soc2Criteria, soc2QueryError, customFrameworks, customFrameworksFetchError,
  })

  // DevControl's own /health check (API + database), not the customer's AWS:
  // Operational / Degraded (a 500 with the database disconnected) / Unavailable
  // / Checking… (DB-D7), now a line in Data freshness.
  const serviceStatus = serviceStatusView(systemHealth, now, isDemoActive)

  // ── Recommended action (recommendedAction.ts) ──
  const findingCounts = accountFindingStats?.bySeverity
  const recommendedAction = isDemoActive ? null : computeRecommendedAction({
    findings: { data: accountFindings, isLoading: accountFindingsLoading, isError: accountFindingsError },
    findingCounts: { data: findingCounts, isLoading: !isDemoActive && (!organization?.id || accountFindingStatsLoading), isError: findingsError },
    costRecommendations: { data: costRecsRaw, isLoading: !organization?.id || costRecsLoading, isError: costRecsFailed && costRecsRaw === undefined },
    activeCostCount: { data: costRecStats?.activeRecommendations, isLoading: !organization?.id || costRecStatsLoading, isError: costRecStatsFailed && costRecStats === undefined },
  })

  // ── Cost-saving opportunities: one card + the analysis notes line ──
  const costScan = deriveCostScanState({
    connection: { data: awsAccounts?.connection, isError: awsAccountsError && awsAccounts === undefined },
    runs: { data: analysisRuns, isError: analysisRunsFailed && analysisRuns === undefined },
    jobs: { data: discoveryJobs, isError: discoveryJobsFailed && discoveryJobs === undefined },
    isAnalyzing: false,
  })
  const opportunityCard = costRecsRaw ? pickCostOpportunity(costRecsRaw, costRecStats) : null
  const opportunityView: CostOpportunityView = isDemoActive ? DEMO_OPPORTUNITY
    : (costRecsFailed && costRecsRaw === undefined) || (costRecStatsFailed && costRecStats === undefined) ? { state: 'unavailable' }
    : !organization?.id || costRecsLoading || costRecStatsLoading ? { state: 'loading' }
    : opportunityCard ? { state: 'card', card: opportunityCard }
    // Nothing open: the finished analysis's own words ("None found", or "in the checks that ran").
    : { state: 'none', text: costScan.key === 'partial' ? NONE_FOUND_PARTIAL : costScan.key.startsWith('completed') ? NONE_FOUND : null }
  // The section's Retry, shown on its error state only: the former savings header's refetch, unchanged.
  const retryCostOpportunity = () => { void refetchCostRecStats(); void refetchCostRecs(); void refetchAnalysisRuns(); void refetchDiscoveryJobs() }
  const notes = isDemoActive ? [] : analysisNotes({ scan: costScan, latestRun: analysisRuns?.[0], rules: optimizationRules?.summary })

  // ── Infrastructure posture tile ──
  // The canonical System Intelligence score (30/40/30, or security and alert coverage
  // only without cost data), never an approximation; "Calculating…" until it is ready.
  const displayedHealthScore = isDemoActive ? 87 : (systemIntelligence?.system_score ?? null)
  // Badge: the canonical status (scoreToStatus) in posture words (postureStatusLabel).
  const displayedHealthStatus = isDemoActive ? 'Healthy' : (systemIntelligence?.status ?? null)
  const postureBadgeLabel = postureStatusLabel(displayedHealthStatus)
  const infraHealthBadge = displayedHealthScore === null || postureBadgeLabel === null ? undefined
    : displayedHealthStatus === 'Healthy' ? { label: postureBadgeLabel, color: 'var(--text-success)' }
    : displayedHealthStatus === 'Stable' ? { label: postureBadgeLabel, color: 'var(--text-success)' }
    : displayedHealthStatus === 'Degraded' ? { label: postureBadgeLabel, color: 'var(--text-warning)' }
    : { label: postureBadgeLabel, color: 'var(--text-danger)' }

  // The backend's composite_state, read as-is: the frontend never derives it.
  const postureIsPartial = !isDemoActive && displayedHealthScore !== null && systemIntelligence?.composite_state === 'partial'
  const postureValue = displayedHealthScore !== null
    ? String(displayedHealthScore)
    : (!isDemoActive && (systemIntelligenceLoading || !organization?.id)) ? 'Calculating…' : '—'
  const postureComponents = isDemoActive ? undefined : systemIntelligence?.components
  // PR1: cost with insufficient data is out of the composite; the composition line says so.
  const reweightedCaption = postureComponents?.cost && postureComponents.cost.score == null ? postureCompositionCaption(postureComponents) : null

  // One resource compliance input set for the Security posture panel, the findings
  // summary and the Compliance row, all read through resourceComplianceLine().
  const resourceComplianceInputs = {
    complianceBreakdown: resourceComplianceBreakdown,
    complianceCountsReported: !!resourceStats?.compliance_stats?.by_severity,
    resourceScanCompleted: resourceStats?.scan_completed,
    resourceComplianceError,
  }
  const securityEvidence = computeSecurityEvidence({
    isDemoActive,
    isLoading: securityFindingsLoading,
    findingCounts,
    findingsError,
    ...resourceComplianceInputs,
    securityComponent: systemIntelligence?.components?.security,
  })

  // One face caption per tile, each from data already loaded here;
  // null (omitted) whenever its data is loading, failed, or absent.
  const resourceIssues = resourceIssueCount({ bySeverity: resourceStats?.compliance_stats?.by_severity, resourceComplianceError })
  // "1 Critical · 3 High open" from the open counts, while any exist, in place of the
  // tier badge (SECURITY_STATUS_BADGE itself is unchanged: other pages use it). It is a
  // count of open findings beside the score, never the score's explanation.
  const openCounts = isDemoActive ? DEMO_FINDING_COUNTS : (findingsError ? undefined : findingCounts)
  const openCountsBadge = securityOpenCountsBadge(openCounts, securityKpi.score !== null)
  // The face caption leaves out the Critical and High counts while the badge shows them (once on the tile).
  const securityCaption = securityKpiCaption({
    isDemoActive,
    isLoading: securityFindingsLoading,
    findingCounts,
    findingsError,
    resourceIssues,
    resourceScanCompleted: resourceStats?.scan_completed,
    resourceComplianceError,
    criticalHighInBadge: openCountsBadge !== null,
  })
  // The mock's red "N High open" pill when only High findings are open (a Critical keeps its tone).
  const securityBadge = openCountsBadge ? { ...openCountsBadge, ...(openCounts && openCounts.critical === 0 ? { appearance: 'high' as const } : {}) } : (securityKpi.badge ? { label: securityKpi.badge.label, color: securityKpi.badge.color, status: toneStatusKind(securityKpi.badge.color), testId: 'security-status' } : null)
  const findingsSummary = isDemoActive
    ? securityScopeCaption({ findingCounts: DEMO_FINDING_COUNTS, findingsError: false, resourceIssues: null })
    : securityFindingsLoading ? null : securityScopeCaption({ findingCounts, findingsError, resourceIssues })

  // The workspace name, or nothing (no "your organization" stand-in).
  const orgName = isDemoActive ? 'WayUP Technology' : (organization?.displayName || organization?.name || null)

  // "Last scan finished <time> · runs every 6 hours": Services' scan line and the cadence rule.
  const headerLine = isDemoActive ? null : headerStatusLine({ coverage, now })
  // PR-4: "Some regions partly checked", or (flag off, founder 2a + 1a) "Home region partly checked".
  const partlyChecked = isDemoActive ? null : partlyCheckedLink(coverage)
  const anomalies = anomalyCoverage({ isDemoActive, plan: anomalyPlan, list: anomalyList, error: anomalyError, connectedAccountId, now })
  const freshness = isDemoActive ? [] : dataFreshnessSegments({
    costSummary, costSummaryError, coverage, cloudwatchCapturedAt, serviceCheckedAt: systemHealth?.lastUpdate, serviceStatus, anomalies: anomalies.freshness, now,
  })
  const scanRows = isDemoActive ? [] : scanCoverageRows({
    coverage,
    securityReason: systemIntelligence?.components?.security?.reason,
    resourceScanCompleted: resourceStats?.scan_completed,
    resourceComplianceError,
    // The spend tile's own face caption, so the two never word the same fact differently.
    costSource: spendCard?.caption,
    costSpend: costSummary?.spend,
    costScopePending: costSummary?.billingScopePending === true,
    scanTime: coverage ? formatLocalWhen(lastCompletedScanIso(coverage), now) : null,
    intelligence: { loading: systemIntelligenceLoading || !organization?.id, components: systemIntelligence?.components },
    anomalies: anomalies.row,
  })

  const spendTitle = spendCard ? (SPEND_TILE_TITLE[spendCard.label] ?? spendCard.label) : SPEND_TILE_TITLE[ACTUAL_SPEND_LABEL]

  // Top spacing is the app's page-top token (24 / 32 / 40 px) in every state. Phone bottom
  // padding 96 px (Option B, Dec 7): at least the floating assistant button (56 px) + 16 px, so
  // the last card scrolls fully clear of it; sm and up unchanged.
  return (
    <div className="px-4 pt-page-top pb-24 sm:px-6 sm:pb-8 lg:px-14 lg:pb-10 max-w-[1400px] mx-auto min-h-screen bg-[var(--app-page-bg)] dark:bg-[var(--surface-1)]">

      {/* The unconnected preview is its own hero (headline, the way to connect, a labelled sample). */}
      {awsConnection !== 'unconnected' && (
        <DashboardHero
          awsConnection={awsConnection}
          awsHealth={isDemoActive ? null : awsAccounts?.health?.state ?? null}
          orgName={orgName}
          statusLine={headerLine}
          partlyCheckedHref={partlyChecked?.href ?? null}
          partlyCheckedLabel={partlyChecked?.label}
          isDemoActive={isDemoActive}
          liveUpdates={liveUpdates}
        />
      )}

      {/* Only when AWS is known to be unconnected -- never while loading or unknown. */}
      {awsConnection === 'unconnected' && <DashboardUnconnectedPreview canConnectAws={isOwner} />}
      {awsConnection === 'unknown' && (
        <p className="text-meta text-ink-muted mb-6" data-testid="aws-connection-line" data-state="unknown">
          Couldn&apos;t check your AWS connection. Refresh to try again.
        </p>
      )}

      {statsLoading ? null : isAwsConnected && (
        <>
          {(hasServicesOnly || isBillingSyncing) && (
            <div className="bg-[var(--bg-warning)] border border-[var(--border-warning)] rounded-xl px-5 py-3 mb-6 flex items-center gap-3" data-testid="billing-sync-banner">
              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: 'var(--fill-warning)' }} />
              <span className="text-meta" style={{ color: 'var(--app-color-ink-warning-strong)' }}>
                {hasServicesOnly
                  ? 'Historical billing data is still syncing. Infrastructure scanning and security analysis are fully operational — cost totals will be available within 24–48 hours.'
                  : 'Billing sync in progress (24–48h) — infrastructure and security data are ready now.'}
              </span>
            </div>
          )}

          {/* ── RECOMMENDED ACTION: the one most urgent open item ── */}
          <RecommendedActionBanner action={recommendedAction} />

          {/* ── SCORE TILES ── */}
          {/* Equal heights come from the grid's stretch, not fixed pixel heights. */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 mb-6" data-testid="kpi-row">
            <DashboardMetricCard
              icon={DollarSign}
              iconColor="var(--text-success)"
              iconBackground="var(--bg-success)"
              label={spendTitle}
              value={spendCard ? spendCard.value : currencyFormatter.format(DEMO_DASHBOARD_STATS.monthlyAwsCost)}
              changeLine={
                spendCard
                  ? (spendCard.trend ? { label: spendCard.trend.label, direction: spendCard.trend.direction, testId: 'spend-change' } : undefined)
                  : DEMO_SPEND_CHANGE_LINE
              }
              caption={spendCard?.caption}
              secondaryCaption={spendCard?.previousMonth}
              sparkline={spendSparkline}
              demo={isDemoActive}
              info={spendCard?.evidence ? {
                align: 'start',
                content: (
                  <>
                    <EvidenceSection heading="Source">
                      <p className="m-0">{spendCard.evidence.source}</p>
                    </EvidenceSection>
                    <EvidenceSection heading="Comparison">
                      <p className="m-0">{spendCard.evidence.comparison}</p>
                    </EvidenceSection>
                  </>
                ),
              } : undefined}
              link={{ href: '/costs', label: 'Open costs' }}
            />

            <DashboardMetricCard
              icon={ShieldCheck}
              iconColor="var(--text-accent)"
              iconBackground="var(--bg-accent)"
              label={SECURITY_TILE_TITLE}
              value={securityKpi.value}
              valueSuffix={securityKpi.score === null ? undefined : '/ 100'}
              badges={securityBadge ? [securityBadge] : undefined}
              caption={securityCaption}
              demo={isDemoActive}
              // The mock's bar on a light slate track, 6 px; its colour from the Security page's score bands (launch fix 10).
              progress={securityKpi.score === null || !securityKpi.badge ? undefined : {
                value: securityKpi.score,
                fillClassName: securityScoreBand(securityKpi.score).fillClassName,
                trackClassName: 'h-1.5 bg-slate-100',
                ariaValueText: `${securityKpi.score} of 100, ${securityKpi.badge.label}`,
              }}
              info={isDemoActive ? undefined : {
                content: (
                  <>
                    <EvidenceSection heading="Active findings">
                      <ul className="list-none m-0 p-0">
                        {securityEvidence.findings.map((line) => <li key={line}>{line}</li>)}
                        {securityEvidence.resourceCompliance && <li>{securityEvidence.resourceCompliance}</li>}
                      </ul>
                    </EvidenceSection>
                    {securityEvidence.evaluation && (
                      <EvidenceSection heading="Evaluation">
                        <p className="m-0">{securityEvidence.evaluation}</p>
                      </EvidenceSection>
                    )}
                  </>
                ),
              }}
              link={{ href: '/security', label: 'Open security findings' }}
            />

            <DashboardMetricCard
              icon={Gauge}
              iconColor="var(--text-accent)"
              iconBackground="var(--bg-accent)"
              label={INFRASTRUCTURE_TILE_TITLE}
              value={postureValue}
              valueSuffix={displayedHealthScore === null ? undefined : '/ 100'}
              // The mock: "Partial" alone when the composite is partial, otherwise the tier badge; never both.
              // No progress bar on this tile (founder-approved removal).
              badges={postureIsPartial
                ? [{ label: 'Partial', color: 'var(--text-secondary)', testId: 'posture-partial', appearance: 'partial' as const }]
                : infraHealthBadge ? [{ label: infraHealthBadge.label, color: infraHealthBadge.color, status: toneStatusKind(infraHealthBadge.color), testId: 'posture-status' }] : []}
              demo={isDemoActive}
              info={{
                content: <PostureEvidence components={postureComponents} statusBadge={SECURITY_STATUS_BADGE} />,
              }}
              link={{ href: '/infrastructure', label: 'Open infrastructure' }}
            >
              {/* The component breakdown, inside the tile (the former Infrastructure posture section's tiles). */}
              {postureComponents && (
                <div className="mt-3" data-testid="posture-breakdown">
                  {/* The mock's rows: the label (with the cost component's own limitation, when its reason states one)
                      on the left, the plain value on the right; no per-row chips, no "/100", no weights (the
                      response carries none). */}
                  <ul className="list-none m-0 p-0 flex flex-col gap-1">
                    {POSTURE_COMPONENT_ORDER.map((key) => {
                      const d = describePostureComponent(key, postureComponents[key], SECURITY_STATUS_BADGE)
                      // Launch fixes items 1-2: the cost row's detector state, the alert coverage row's scope and count.
                      const label = postureBreakdownLabel(key, postureComponents)
                      return (
                        <li key={key} className="flex items-center justify-between gap-2 text-label font-normal" data-testid={`posture-breakdown-${key}`}>
                          <span className="text-ink-muted">{label}</span>
                          <span className={d.score === null ? 'text-ink-muted' : 'font-semibold text-ink tabular-nums'}>
                            {d.score !== null ? d.scoreText : d.missingText}
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                  {reweightedCaption && <p className="text-meta text-ink-muted leading-snug m-0 mt-2" data-testid="posture-reweighted">{reweightedCaption}</p>}
                </div>
              )}
            </DashboardMetricCard>
          </div>

          {/* ── COST-SAVING OPPORTUNITIES ── */}
          {/* Derived from cost_recommendations, not AWS billing data -- shown as soon as
              the initial discovery scan has run once, independent of hasBillingData/
              hasServicesOnly (the separate, much slower 24-48h Cost Explorer billing
              sync). */}
          {showRecommendationSections && (
            <CostOpportunitySection view={opportunityView} notes={notes} isDemoActive={isDemoActive} onRetry={retryCostOpportunity} activeCount={isDemoActive ? null : costRecStats?.activeRecommendations} />
          )}

          {/* ── EVIDENCE ROW: AWS cost trend + Security findings ── */}
          <div className="grid grid-cols-1 lg:grid-cols-5 gap-6 mb-6" data-testid="evidence-row">
            <div className="lg:col-span-3 min-w-0">
              <CostTrendsCard
                isDemoActive={isDemoActive}
                hasBillingData={hasBillingData}
                costTrend={costTrend}
                costTrendLoading={costTrendLoading}
                costTrendError={costTrendError}
                demoBreakdownData={generateCostBreakdownData()}
                demoTotalCost={DEMO_DASHBOARD_STATS.monthlyAwsCost}
                dateRange={costDateRange}
                onDateRangeChange={setCostDateRange}
                otherServices={costTrendData?.otherServices ?? []}
              />
            </div>
            <div className="lg:col-span-2 min-w-0">
              <SecurityFindingsCard
                findings={accountFindings}
                isLoading={accountFindingsLoading}
                isError={accountFindingsError}
                summary={findingsSummary}
                isDemoActive={isDemoActive}
              />
            </div>
          </div>

          {/* ── ACROSS DEVCONTROL: Monitoring, DORA metrics, Compliance ── */}
          {/* Monitoring's resource checks are requested only once scrolled into view, and
              watched only after everything above has loaded: their loading skeletons are
              shorter, and would otherwise pull the row into view on page load. */}
          <AcrossDevControlCard
            isDemoActive={isDemoActive}
            organizationId={organization?.id}
            aboveLoaded={!costSummaryLoading && !securityFindingsLoading && !systemIntelligenceLoading && !accountFindingsLoading}
            onCapturedAt={setCloudwatchCapturedAt}
            demoDoraText={DEMO_DORA_TEXT}
            soc2Subtext={soc2Subtext}
            soc2Loading={!isDemoActive && soc2Loading}
            soc2Error={soc2Error}
            resourceComplianceStatus={resourceComplianceLine(resourceComplianceInputs)}
            resourceComplianceLoading={securityFindingsLoading}
            customFrameworksSubtext={customFrameworksSubtext}
            customFrameworksLoading={!isDemoActive && customFrameworksLoading}
            customFrameworksError={customFrameworksError}
            customFrameworksCount={isDemoActive ? null : customFrameworks.length}
            complianceHighCount={isDemoActive || securityFindingsLoading || resourceComplianceError ? null : (resourceStats?.compliance_stats?.by_severity?.high ?? null)}
          />

          {/* ── WHAT THIS SCAN COVERS (left) · RECENT ACTIVITY (right), then DATA FRESHNESS (full width) ── */}
          {/* Launch fix 4: Data freshness is its own full-width card below the two, its lines in two
              columns at desktop (lg); phone (one column, DOM order): What this scan covers, Recent
              activity, then Data freshness, the last card. All three are real-data-only (absent in demo mode). */}
          {!isDemoActive && (
            <>
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6 items-start" data-testid="coverage-activity-row">
                <div className="min-w-0" data-testid="coverage-column">
                  <ScanCoverageCard rows={scanRows} />
                </div>
                <div className="min-w-0" data-testid="activity-column">
                  <RecentActivityCard isDemoActive={isDemoActive} data={activityFeedData} isLoading={activityFeedLoading} isError={activityFeedError} />
                </div>
              </div>
              <DataFreshnessCard segments={freshness} serviceStatus={serviceStatus} className="mb-6" />
            </>
          )}

          <DashboardFooter />
        </>
      )}
    </div>
  )
}
