'use client'

import { Suspense, useState, useEffect } from 'react'
import dynamic from 'next/dynamic'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { useQueryClient } from '@tanstack/react-query'
import { useQuery } from '@tanstack/react-query'
import {
  Server, Database, HardDrive, Zap, Globe, Network,
  RefreshCw, ArrowRight, Sparkles, Check, Plus, AlertTriangle, Download,
} from 'lucide-react'
import { toast } from 'sonner'
import { infrastructureService } from '@/lib/services/infrastructure.service'
import { costRecommendationsService } from '@/lib/services/cost-recommendations.service'
import { useAuth } from '@/lib/contexts/auth-context'
import { useCostSummary } from '@/lib/hooks/useCostSummary'
import awsServicesService from '@/lib/services/aws-services.service'
import { incompleteScanText, scanFailureText } from '@/lib/scan-failure'
import type { InfrastructureResource, ResourceType } from '@/lib/types'
import { useDemoMode } from '@/components/demo/demo-mode-toggle'
import { useSalesDemo } from '@/lib/demo/sales-demo-data'
import { DELETION_DETECTION_PAUSED_TEXT, hasDeletionDetectionPaused } from '@/components/aws/discovery-warning-notice'
import { usePlan } from '@/lib/hooks/use-plan'
import { PLAN_COUNT_COPY } from '@/lib/plan/plan-count-copy'
import { heldMessageOfBody, holdReasonOf402 } from '@/lib/plan/billing-hold-copy'
import { useHeldBillingAction } from '@/lib/hooks/use-held-billing-action'
import { ExportReportsDialog } from '@/components/aws-resources/ExportReportsDialog'
import { APP_CARD } from '@/components/ui/app-card'
import { PlanRequiredNotice } from '@/components/plan/plan-required-notice'
import { PLAN_ENTITLEMENTS } from '@/lib/plan/entitlements'
import { cn, formatSavingsCurrency, formatSavingsTotal } from '@/lib/utils'
import { DEFAULT_PRICE_SUFFIX, describeSavingsTotal, isDefaultPriceEstimate, rankBySavings, savingsFigure, type SavingsBasisKind } from '@/lib/savings-basis'
import { formatCalculatedAgo } from './calculatedAgo'
import { describeAttentionCard } from './attentionCard'
import { largestEstimatedCosts, largestEstimatedCostsCoverage } from './costByResource'
import { byPricedAmountDesc, describeInventoryTotal, withInventoryCost, INVENTORY_PRICE_BASIS, inventoryCostExplanation, inventoryCostText, LAMBDA_PRICE_BASIS, NO_PRICE_VIEW, type InventoryCostView } from '@/lib/inventory-cost-display'
import { isRunningOrNormalState, isStoppedOrPendingState, lifecycleStateLabel } from './stateLabel'
import { describeSpend } from '../costs/cost-display'
import { INFRASTRUCTURE_POSTURE_LABEL, POSTURE_COMPONENT_LABELS, posturePartialCaption, postureStatusLabel } from '@/lib/infrastructure-posture'
import { isInfraOverviewV2Enabled } from './infraOverviewV2Flag'

// Loaded only when the flag is on, so the legacy page never loads it.
const InfrastructureOverviewV2 = dynamic(() => import('./overview/InfrastructureOverviewV2'))

const resourceTypeConfig: Record<string, { icon: any; color: string; bg: string }> = {
  ec2:        { icon: Server,    color: '#3B82F6', bg: '#EFF6FF' },
  lambda:     { icon: Zap,       color: '#D97706', bg: '#FFFBEB' },
  rds:        { icon: Database,  color: '#059669', bg: '#F0FDF4' },
  s3:         { icon: HardDrive, color: '#0EA5E9', bg: '#F0F9FF' },
  elb:        { icon: Globe,     color: '#64748B', bg: '#F8FAFC' },
  cloudfront: { icon: Globe,     color: '#64748B', bg: '#F8FAFC' },
  vpc:        { icon: Network,   color: '#64748B', bg: '#F8FAFC' },
  default:    { icon: Server,    color: '#64748B', bg: '#F8FAFC' },
}

const CANONICAL_SYSTEM_STATUSES: readonly string[] = ['Healthy', 'Stable', 'Degraded', 'At Risk']

// User-facing names for the three Infrastructure Posture components, keyed by
// the canonical component/driver type -- the same labels the component-score
// tiles on this page show.
const COMPONENT_LABELS: Record<string, string> = POSTURE_COMPONENT_LABELS

const DROPDOWN_PILLS: { key: string; label: string; items: { value: string | null; label: string }[] }[] = [
  {
    key: 'all', label: 'All',
    items: [
      { value: null,            label: 'All Resources' },
      { value: 'ec2',           label: 'EC2'           },
      { value: 'ecs',           label: 'ECS'           },
      { value: 'lambda',        label: 'Lambda'        },
      { value: 'eks',           label: 'EKS'           },
      { value: 'rds',           label: 'RDS'           },
      { value: 'aurora',        label: 'Aurora'        },
      { value: 'dynamodb',      label: 'DynamoDB'      },
      { value: 'elasticache',   label: 'ElastiCache'   },
      { value: 's3',            label: 'S3'            },
      { value: 'vpc',           label: 'VPC'           },
      { value: 'load-balancer', label: 'Load Balancer' },
      { value: 'cloudfront',    label: 'CloudFront'    },
      { value: 'api-gateway',   label: 'API Gateway'   },
      { value: 'sqs',           label: 'SQS'           },
      { value: 'sns',           label: 'SNS'           },
    ],
  },
  {
    key: 'compute', label: 'Compute',
    items: [
      { value: 'ec2',    label: 'EC2'    },
      { value: 'ecs',    label: 'ECS'    },
      { value: 'lambda', label: 'Lambda' },
      { value: 'eks',    label: 'EKS'    },
    ],
  },
  {
    key: 'database', label: 'Database',
    items: [
      { value: 'rds',         label: 'RDS'         },
      { value: 'aurora',      label: 'Aurora'      },
      { value: 'dynamodb',    label: 'DynamoDB'    },
      { value: 'elasticache', label: 'ElastiCache' },
    ],
  },
  {
    key: 'storage', label: 'Storage',
    items: [{ value: 's3', label: 'S3' }],
  },
  {
    key: 'networking', label: 'Networking',
    items: [
      { value: 'vpc',           label: 'VPC'          },
      { value: 'load-balancer', label: 'Load Balancer'},
      { value: 'cloudfront',    label: 'CloudFront'   },
      { value: 'api-gateway',   label: 'API Gateway'  },
    ],
  },
  {
    key: 'messaging', label: 'Messaging',
    items: [
      { value: 'sqs', label: 'SQS' },
      { value: 'sns', label: 'SNS' },
    ],
  },
]

// Demo costs are what the backend pricing rule could produce for these rows (placeholder-costs
// PR 2, item 3): EC2 (OS and tenancy not recorded), S3 and anything outside us-east-1 have no
// price; a us-east-1 MySQL db.r5.xlarge is its list price x 730 hours, and a us-east-1 x86_64
// Lambda function is its usage at list price before the free tier.
const DEMO_RDS_PRICED: InventoryCostView = { kind: 'priced', amount: 350.40, basis: INVENTORY_PRICE_BASIS, detail: 'instance hours only; excludes storage, I/O and backups' }
const DEMO_LAMBDA_PRICED: InventoryCostView = { kind: 'priced', amount: 156.30, basis: LAMBDA_PRICE_BASIS, detail: 'requests and duration from 30 days of CloudWatch usage' }

const DEMO_RESOURCES: InfrastructureResource[] = [
  { id: 'r1', serviceId: 'svc-1', serviceName: 'api-gateway',         resourceType: 'ec2',    awsId: 'i-0a1b2c3d4e5f',    awsRegion: 'us-east-1', status: 'running', cost: NO_PRICE_VIEW, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  { id: 'r2', serviceId: 'svc-2', serviceName: 'auth-service',        resourceType: 'ec2',    awsId: 'arn:aws:ecs:auth',   awsRegion: 'us-east-1', status: 'running', cost: NO_PRICE_VIEW, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  { id: 'r3', serviceId: 'svc-3', serviceName: 'payment-processor',   resourceType: 'lambda', awsId: 'payment-fn-prod',    awsRegion: 'us-west-2', status: 'running', cost: NO_PRICE_VIEW,  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  { id: 'r4', serviceId: 'svc-4', serviceName: 'notification-service',resourceType: 'lambda', awsId: 'notify-fn-prod',     awsRegion: 'us-east-1', status: 'running', cost: DEMO_LAMBDA_PRICED, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  { id: 'r5', serviceId: 'svc-5', serviceName: 'analytics-worker',    resourceType: 'ec2',    awsId: 'i-9z8y7x6w5v',      awsRegion: 'eu-west-1', status: 'running', cost: NO_PRICE_VIEW, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  { id: 'r6', serviceId: 'svc-1', serviceName: 'api-gateway',         resourceType: 'rds',    awsId: 'rds-prod-01',        awsRegion: 'us-east-1', status: 'running', cost: DEMO_RDS_PRICED, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  { id: 'r7', serviceId: 'svc-2', serviceName: 'auth-service',        resourceType: 's3',     awsId: 'auth-assets-bucket', awsRegion: 'us-east-1', status: null,      cost: NO_PRICE_VIEW,  createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  { id: 'r8', serviceId: 'svc-3', serviceName: 'payment-processor',   resourceType: 'rds',    awsId: 'rds-payments-01',    awsRegion: 'us-west-2', status: 'pending', cost: NO_PRICE_VIEW, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
]

/**
 * One resource's cost cell (placeholder-costs PR 2, C1): a priced figure with its basis under
 * it, or the rule's words in grey. Never "$0.00" for a missing price.
 */
function InventoryCostCell({ cost, className = '' }: { cost: InventoryCostView; className?: string }) {
  const priced = cost.kind === 'priced'
  return (
    <span className={className ? `flex flex-col ${className}` : 'flex flex-col'} title={inventoryCostExplanation(cost)} data-testid="inventory-cost-cell" data-cost-kind={cost.kind}>
      <span className={priced ? 'text-sm font-bold text-slate-900' : 'text-xs font-semibold text-slate-500'}>{inventoryCostText(cost)}</span>
      {priced && <span className="text-[11px] text-slate-500 leading-tight">{cost.basis}</span>}
    </span>
  )
}

async function fetchSystemIntelligence(): Promise<any | null> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('accessToken') : null
  if (!token) return null
  try {
    const res = await fetch(
      `${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080'}/api/observability/intelligence`,
      { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' }
    )
    if (!res.ok) return null
    const json = await res.json()
    return json.data ?? null
  } catch { return null }
}

async function fetchTopActions(): Promise<any[] | null> {
  const token = typeof window !== 'undefined' ? localStorage.getItem('accessToken') : null
  if (!token) return null
  try {
    const [recs, anomalyRes] = await Promise.all([
      // Source C — cost_recommendations, replacing the dead /api/cost-optimization/results
      // endpoint (unmounted on the backend; always 404'd, so costActions was always empty
      // for real accounts before this fix).
      costRecommendationsService.getAll({ status: 'ACTIVE' }),
      fetch(`${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080'}/api/anomalies`, { headers: { Authorization: `Bearer ${token}` }, credentials: 'include' }),
    ])
    const anomalyData = anomalyRes.ok ? await anomalyRes.json() : { anomalies: [] }
    const costActions = rankBySavings(recs)
      .slice(0, 3)
      .map((r) => {
        // "Never show $0" (lib/savings-basis.ts savingsFigure): an estimate above $0 is summed into the
        // header's recoverable total, a ceiling is shown apart as "up to", a recorded sub-cent amount reads
        // "less than $0.01/mo" (never summed), and anything else is no dollar amount at all.
        const fig = savingsFigure(r)
        return {
        id: r.id, title: r.issue || 'Cost optimization available',
        // Kept raw (not rounded per-item) so totalRecoverable below sums to the same
        // figure as the backend-aggregated intelWaste/recommendationStats total — round
        // only at display time. null: no dollar figure.
        savings: fig.kind === 'none' ? null : fig.amount,
        savingsKind: fig.kind === 'none' ? null : fig.kind as SavingsBasisKind,
        subCent: fig.kind !== 'none' && fig.subCent,
        // The default figure for an unpriced instance type is labelled, never shown as a known price.
        defaultPrice: isDefaultPriceEstimate(r),
        // No risk or urgency label: nothing computes one. A rank is list order only.
        // PR 3d-2 (D10): the resource's own region; the segment is left out without one (never a literal).
        subtitle: `${r.resourceName ?? 'Resource'}${r.awsRegion ? ` · ${r.awsRegion}` : ''} · cost leakage active`,
        type: 'cost' as const,
      }})
    const reliabilityActions = (anomalyData.anomalies ?? anomalyData ?? [])
      .filter((a: any) => a.severity === 'critical' || a.severity === 'high')
      .slice(0, 1)
      .map((a: any) => ({
        id: a.id ?? 'anomaly-0', title: a.title ?? a.message ?? 'Reliability issue detected',
        savings: null, savingsKind: null,
        subtitle: `${a.resourceName ?? a.resource ?? 'Resource'} · ${a.impact ?? 'potential downtime risk'}`,
        type: 'reliability' as const,
      }))
    return [...reliabilityActions, ...costActions].slice(0, 4)
  } catch { return null }
}

export default function InfrastructurePage() {
  const legacy = (
    <Suspense fallback={<div className="py-12 text-center text-sm text-gray-500">Loading...</div>}>
      <InfrastructureContent />
    </Suspense>
  )
  if (!isInfraOverviewV2Enabled()) return legacy
  return <InfrastructureOverviewV2 demoFallback={legacy} />
}

function InfrastructureContent() {
  const queryClient = useQueryClient()
  const searchParams = useSearchParams()
  const targetResourceId = searchParams.get('resource')

  // Re-render once a minute so the "Calculated … ago" text doesn't go stale
  // while the page stays open -- same 60s cadence as components/ui/
  // last-synced.tsx. Only forces a render: no refetch, no cache invalidation.
  // The tick carries no time itself; each render passes a fresh `new Date()`
  // to formatCalculatedAgo, so a newly fetched computed_at is never compared
  // against a stale "now".
  const [, setRelativeTimeTick] = useState(0)
  useEffect(() => {
    const interval = setInterval(() => setRelativeTimeTick((tick) => tick + 1), 60_000)
    return () => clearInterval(interval)
  }, [])

  const [selectedType,  setSelectedType]  = useState<string | null>(null)
  const [openDropdown,  setOpenDropdown]  = useState<string | null>(null)

  useEffect(() => {
    const close = () => setOpenDropdown(null)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [])

  const demoMode     = useDemoMode()
  const salesDemoMode = useSalesDemo((state) => state.enabled)
  const isDemoActive  = demoMode || salesDemoMode
  const plan = usePlan()
  const { isFree, isStarter, isPro } = plan
  // Resource inventory export: POST /api/aws-resources/export, on the plan in
  // PLAN_ENTITLEMENTS.resourceInventoryExport. Below it the button shows the
  // upgrade state instead of opening the dialog.
  const exportPlanRequired = plan.lacksEntitlement('resourceInventoryExport')
  const [exportOpen,        setExportOpen]        = useState(false)
  const [exportPlanShown,   setExportPlanShown]   = useState(false)
  const FREE_RESOURCE_TYPES = ['ec2', 'rds', 's3', 'EC2', 'RDS', 'S3']
  const STARTER_RESOURCE_TYPES = [
    'ec2', 'rds', 's3', 'lambda', 'eks', 'ecs', 'elb', 'alb',
    'cloudfront', 'dynamodb', 'elasticache', 'sqs', 'sns', 'route53', 'vpc',
    'EC2', 'RDS', 'S3', 'Lambda', 'EKS', 'ECS', 'ELB', 'ALB',
    'CloudFront', 'DynamoDB', 'ElastiCache', 'SQS', 'SNS', 'Route53', 'VPC',
  ]

  const [showUpgradePrompt, setShowUpgradePrompt] = useState(false)
  // D11: the Sync AWS 402 carried a billing-hold reason (details.reason).
  const [syncLimitHeld,     setSyncLimitHeld]     = useState(false)
  const [isSyncing,         setIsSyncing]         = useState(false)
  const [syncComplete,      setSyncComplete]      = useState(false)
  const [hoveredCard,       setHoveredCard]       = useState<string | null>(null)
  const [statusFilter,      setStatusFilter]      = useState<string | null>(null)
  const [showAllResources,  setShowAllResources]  = useState(false)
  const [issueFilter,       setIssueFilter]       = useState<string>('all')
  const [sortOrder,         setSortOrder]         = useState<string>('impact')

  const { data: resources = [], isLoading, isError, error, refetch } = useQuery({
    queryKey: ['infrastructure', selectedType],
    queryFn: async () => {
      const all = await infrastructureService.getAll(selectedType ? { resourceType: selectedType as ResourceType } : undefined)
      // Every row's cost re-read through the rule result's validator (PR 2): never a stray figure.
      const filtered = all.filter(r => (r.resourceType as string) !== 'AWS_COST_TOTAL').map(withInventoryCost)
      if (isFree) return filtered.filter(r => FREE_RESOURCE_TYPES.includes(r.resourceType as string))
      if (isStarter && !isPro) return filtered.filter(r => STARTER_RESOURCE_TYPES.includes(r.resourceType as string))
      return filtered
    },
    enabled: !isDemoActive,
  })

  useEffect(() => {
    if (isError && (error as any)?.response?.status === 402) setShowUpgradePrompt(true)
  }, [isError, error])

  useEffect(() => {
    if (!targetResourceId || isLoading) return
    const el = document.getElementById(`resource-${targetResourceId}`)
    if (!el) return
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    el.style.transition = 'background-color 0.3s ease'
    el.style.backgroundColor = '#EDE9FE'
    el.style.boxShadow = '0 0 0 2px #7C3AED'
    setTimeout(() => { el.style.backgroundColor = ''; el.style.boxShadow = '' }, 2000)
  }, [targetResourceId, isLoading])

  const { data: allResources = [] } = useQuery({
    queryKey: ['infrastructure-all'],
    queryFn: async () => {
      const all = await infrastructureService.getAll()
      // Every row's cost re-read through the rule result's validator (PR 2): never a stray figure.
      const filtered = all.filter(r => (r.resourceType as string) !== 'AWS_COST_TOTAL').map(withInventoryCost)
      if (isFree) return filtered.filter(r => FREE_RESOURCE_TYPES.includes(r.resourceType as string))
      if (isStarter && !isPro) return filtered.filter(r => STARTER_RESOURCE_TYPES.includes(r.resourceType as string))
      return filtered
    },
    enabled: !isDemoActive,
  })

  const { data: recommendationsCount = 0 } = useQuery({
    queryKey: ['cost-recommendations-count'],
    queryFn: costRecommendationsService.getActiveCount,
    enabled: !isDemoActive,
  })

  const { data: recommendationStats, isLoading: savingsLoading, isError: savingsError } = useQuery({
    queryKey: ['cost-recommendations-stats'],
    queryFn: costRecommendationsService.getStats,
    enabled: !isDemoActive,
  })

  // Source A — same call Dashboard/costs pages use for live spend. Feeds the Monthly
  // Cost KPI so it agrees with Dashboard instead of summing infrastructure_resources (B).
  // The month-to-date figure with its month state (DAY1-D12): no billed days
  // yet is "—", never $0.00.
  const { organization } = useAuth()
  // D11 (mock InfraHeld; legacy keeps its own classes): held = the server's entitlementHold or a 402's own hold
  // reason. The billing summary is read only while held (Update billing; the Starter hold line's count).
  const held = plan.billingHold === true || holdReasonOf402(error) !== null || syncLimitHeld
  const heldBilling = useHeldBillingAction(organization?.id, !isDemoActive && held)
  const heldRows = heldBilling.summary?.usage?.awsResources ? heldBilling.summary.usage.awsResources.notCountedBillingHold ?? 0 : null
  const { data: costSummary, isLoading: costSummaryLoading, isError: costSummaryError } = useCostSummary(organization?.id, {
    staleTime: 4 * 60 * 60 * 1000, gcTime: 24 * 60 * 60 * 1000,
    refetchOnWindowFocus: false, refetchOnMount: false, retry: false,
    enabled: !isDemoActive,
  })

  const { data: systemIntelligence, isLoading: intelLoading } = useQuery({
    queryKey: ['system-intelligence'],
    queryFn: fetchSystemIntelligence,
    enabled: !isDemoActive,
  })

  const { data: topActionsData } = useQuery({
    queryKey: ['top-actions'],
    queryFn: fetchTopActions,
    enabled: !isDemoActive,
  })

  const { data: apiStats, isLoading: statsLoading, isError: statsError } = useQuery({
    queryKey: ['services-stats'],
    queryFn: awsServicesService.getStats,
    enabled: !isDemoActive,
  })

  const handleSyncAWS = async () => {
    if (isDemoActive) {
      setIsSyncing(true)
      await new Promise(r => setTimeout(r, 2000))
      setIsSyncing(false); setSyncComplete(true)
      setTimeout(() => setSyncComplete(false), 3000)
      return
    }
    try {
      setIsSyncing(true)
      const result = await awsServicesService.discoverServices()
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['infrastructure'] }),
        queryClient.invalidateQueries({ queryKey: ['infrastructure-all'] }),
        queryClient.invalidateQueries({ queryKey: ['services-stats'] }),
        queryClient.invalidateQueries({ queryKey: ['cost-recommendations-count'] }),
        queryClient.invalidateQueries({ queryKey: ['system-intelligence'] }),
        queryClient.invalidateQueries({ queryKey: ['top-actions'] }),
        queryClient.invalidateQueries({ queryKey: ['platform-dashboard-stats'] }),
        queryClient.invalidateQueries({ queryKey: ['platform-cost-summary'] }),
        queryClient.invalidateQueries({ queryKey: ['cost-recommendations-stats'] }),
        // A scan can flip compliance_scan_completed, which changes isPreliminary —
        // without this, the security score stays on its pre-scan cached value for
        // up to staleTime (5 min).
        queryClient.invalidateQueries({ queryKey: ['risk-score-trend'] }),
        queryClient.invalidateQueries({ queryKey: ['risk-score-current'] }),
        // Discovery is the only place account_security_findings gets written
        // (security groups + IAM scan) — without this the Security page stays
        // stale until its own 5-minute refetchInterval fires.
        queryClient.invalidateQueries({ queryKey: ['account-security-findings'] }),
        queryClient.invalidateQueries({ queryKey: ['account-security-findings-stats'] }),
      ])
      const incomplete = incompleteScanText(result)
      if (incomplete) toast.warning(incomplete)
      else toast.success(`Sync complete — ${result.discovered} resources discovered`)
      if (hasDeletionDetectionPaused(result.warnings)) toast.warning(DELETION_DETECTION_PAUSED_TEXT)
      if (!incomplete) { setSyncComplete(true); setTimeout(() => setSyncComplete(false), 3000) }
    } catch (error) {
      // D11 FD-8: a 402 that carries a billing-hold reason gets the hold's sentence; every other
      // failure, any other 402 included, says what the server said (lib/scan-failure.ts).
      const heldMessage = holdReasonOf402(error) !== null ? heldMessageOfBody((error as { response?: { data?: unknown } }).response?.data) : null
      if (heldMessage !== null) {
        setSyncLimitHeld(true)
        toast.error(heldMessage)
        return
      }
      toast.error(scanFailureText(error))
    } finally {
      setIsSyncing(false)
    }
  }

  const displayResources = isDemoActive ? DEMO_RESOURCES : resources

  const filteredResources = displayResources.filter((r: InfrastructureResource) => {
    if (selectedType && r.resourceType !== selectedType) return false
    if (statusFilter === 'active')  return isRunningOrNormalState(r.resourceType, r.status)
    if (statusFilter === 'warning') return isStoppedOrPendingState(r.resourceType, r.status)
    return true
  })

  const effectiveResources =
    !isDemoActive && filteredResources.length === 0 && selectedType === null && statusFilter === null && allResources.length > 0
      ? allResources
      : filteredResources

  const demoTotal        = DEMO_RESOURCES.length
  // Demo tile: priced figures only, with K of N (the same rule the real inventory follows).
  const demoInventoryTotal = describeInventoryTotal(DEMO_RESOURCES.map((r) => r.cost))
  const demoActive       = DEMO_RESOURCES.filter(r => r.status === 'running').length
  const demoWarning      = DEMO_RESOURCES.filter(r => r.status === 'pending' || r.status === 'stopped').length
  const totalResources   = isDemoActive ? demoTotal      : (statsLoading ? null : (apiStats?.total          ?? 0))
  // Source A — the same figure Dashboard/costs pages use, labeled by its costSource:
  // Cost Explorer month-to-date spend, or an inventory run-rate that is never called spend.
  const spendDisplay = describeSpend(costSummary?.spend, { isLoading: costSummaryLoading, isError: costSummaryError, costExplorerCode: costSummary?.costExplorerCode })
  // A failed stats request is unknown (null -> "—"), never 0.
  const activeCount      = isDemoActive ? demoActive     : (statsLoading || (statsError && !apiStats) ? null : (apiStats?.healthy         ?? 0))
  const warningCount     = isDemoActive ? demoWarning    : (statsLoading || (statsError && !apiStats) ? null : (apiStats?.needs_attention ?? 0))

  // The red card counts resources that need attention, and says why they are counted
  // (see attentionCard.ts). It says "critical" only when a Critical finding exists.
  const attentionCard = isDemoActive
    ? { label: 'Critical Issues', reasonLine: null as string | null, action: 'Resolve now →' }
    : describeAttentionCard(warningCount, apiStats?.findings_by_severity, apiStats?.attention_reasons)

  const DEMO_INTELLIGENCE = {
    // 73 is 'Stable' under the canonical overall thresholds (scoreToStatus:
    // >=85 Healthy, >=70 Stable, >=50 Degraded, else At Risk).
    system_score: 73, status: 'Stable',
    composite_state: 'partial',
    composite_reason: 'Cost: Anomaly checks not yet active. Alert Coverage: Measures EC2 and RDS alert coverage only.',
    top_action: { message: 'Over-provisioned compute + unused storage', consequence: '', path: '/costs/cost-optimization', severity: 'high' },
    top_drivers: [],
    components: {
      cost:          { score: 55, detail: '$2,039/mo savings identified', status: 'warning', state: 'partial', reason: 'Anomaly checks not yet active.' },
      security:      { score: 87, detail: 'No critical issues',           status: 'good',    state: 'available', reason: null },
      observability: { score: 65, detail: 'Alert coverage 65% · EC2/RDS only', status: 'warning', state: 'partial', reason: 'Measures EC2 and RDS alert coverage only.' },
    },
  }

  // Real-account failures (loading, missing token, non-OK response, thrown error — see
  // fetchSystemIntelligence above) must never render as DEMO_INTELLIGENCE. `intel` is only
  // ever the demo object in demo mode; otherwise it's the real API payload or null.
  const intel            = isDemoActive ? DEMO_INTELLIGENCE : (systemIntelligence ?? null)
  const intelReady       = isDemoActive || (intel != null && intel.system_score != null)
  const EMPTY_INTEL_COMPONENTS = {
    cost:          { score: 0, detail: '', status: 'unknown' },
    security:      { score: 0, detail: '', status: 'unknown' },
    observability: { score: 0, detail: '', status: 'unknown' },
  }
  const intelComponents  = intel?.components ?? EMPTY_INTEL_COMPONENTS
  const intelScore       = intel?.system_score ?? 0
  // The overall System Intelligence status. The backend's values are
  // Healthy/Stable/Degraded/At Risk/Pending -- not the component-level
  // good/warning/risk this line used to compare against, which never matched
  // and left every ready score labelled "Calculating". Only a genuinely
  // not-ready result (Pending, or no ready score) reads "Calculating". The
  // status itself is unchanged; postureStatusLabel only picks its display
  // words, since this posture score is not a health measurement.
  const intelStatus      = intelReady && CANONICAL_SYSTEM_STATUSES.includes(intel?.status) ? (postureStatusLabel(intel.status) ?? 'Calculating') : 'Calculating'
  const intelTopAction   = typeof intel?.top_action === 'string' ? intel.top_action : intel?.top_action?.message ?? 'Analyzing your infrastructure…'
  const intelCostScore   = intelComponents.cost.score
  const intelSecScore    = intelComponents.security.score
  const intelObsScore    = intelComponents.observability.score
  // The composite is partial when built on any partial component;
  // posturePartialCaption shows the backend's composite_reason, which names
  // each partial component with its own reason. Each chip below reads its own
  // component's state -- never another component's.
  const intelPartialReason = intelReady ? posturePartialCaption(intel) : null
  const isPartial        = (key: 'cost' | 'security' | 'observability') => intelReady && intelComponents[key]?.state === 'partial'
  // Score impact is the backend's own top_drivers[0].impact_score --
  // round((100 - component score) x that component's 30/40/30 weight): the
  // most the Infrastructure Posture score can gain if that component reaches 100. A calculated
  // maximum, not a forecast, so no time window is attached, and nothing is
  // recomputed here. top_drivers[0] is the same driver top_action (the
  // "Primary Issue") is built from. Hidden when there's no valid driver --
  // including demo mode, whose demo object has no drivers.
  const topDriver        = intelReady ? intel?.top_drivers?.[0] : undefined
  const topDriverLabel   = topDriver ? COMPONENT_LABELS[topDriver.type] : undefined
  const topDriverImpact  = topDriverLabel && typeof topDriver?.impact_score === 'number' && Number.isFinite(topDriver.impact_score) && topDriver.impact_score > 0
    ? topDriver.impact_score
    : null
  // When this System Intelligence result was calculated (the backend's
  // computed_at), relative to now -- see formatCalculatedAgo for the clock-skew
  // handling. Omitted when absent, unparseable, or implausibly in the future.
  const intelCalculatedAgo = intelReady ? formatCalculatedAgo(intel?.computed_at, new Date()) : null
  // "Never show $0" (lib/savings-basis.ts describeSavingsTotal), ruling Q4: the open findings' total from /stats.
  // A failed or missing stats read is 'unavailable' ("—"), never a $0 figure.
  const formatSavings = (val: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(val)
  const savingsTotal     = describeSavingsTotal(savingsError ? null : recommendationStats, { format: formatSavings })
  // "$X/mo active waste" only with a figure (ruling Q4): an estimate total, or every open figure an upper bound.
  const intelWasteLine   = isDemoActive ? `${formatSavingsCurrency(1060)}/mo active waste`
    : savingsTotal.kind === 'firm' ? `${formatSavingsTotal(recommendationStats!.totalPotentialSavings, recommendationStats!.estimatedFindings)}/mo active waste`
    : savingsTotal.kind === 'upper_bound_only' ? `Up to ${formatSavingsCurrency(recommendationStats!.potentialSavingsCeiling)}/mo active waste · upper bound`
    : null
  const scoreCirc        = 144.5
  const scoreOffset      = intelScore > 0 ? scoreCirc - (intelScore / 100) * scoreCirc : scoreCirc
  const scoreChip        = (score: number) => ({ color: score >= 80 ? '#065F46' : '#92400E', bg: score >= 80 ? '#D1FAE5' : '#FEF3C7' })

  const DEMO_TOP_ACTIONS: { id: string; rank: string; type: 'cost' | 'reliability'; title: string; savings: number | null; savingsKind?: SavingsBasisKind | null; subCent?: boolean; defaultPrice?: boolean; sub: string }[] = [
    { id: 'demo-1', rank: '01', type: 'cost'        as const, title: 'Remove unattached Elastic IPs',            savings: 11,   sub: '3 unattached addresses · us-east-1'                                 },
    { id: 'demo-2', rank: '02', type: 'reliability' as const, title: 'Investigate CloudFront latency warnings',   savings: null, sub: 'production-cdn · potential downtime risk · degraded user experience' },
    { id: 'demo-3', rank: '03', type: 'cost'        as const, title: 'Remove unused EBS volumes',                 savings: 320,  sub: '6 unattached volumes · us-east-1 · no impact to workloads'          },
    { id: 'demo-4', rank: '04', type: 'cost'        as const, title: 'Review low-activity EC2 instances',         savings: 580,  sub: 'analytics-warehouse · us-east-1 · low CPU and network for 30 days'   },
  ]

  const displayTopActions = isDemoActive
    ? DEMO_TOP_ACTIONS
    : (topActionsData ?? []).map((a, i) => ({
        id: a.id, rank: String(i + 1).padStart(2, '0'),
        type: a.type, title: a.title, savings: a.savings, savingsKind: a.savingsKind, subCent: a.subCent === true, defaultPrice: a.defaultPrice === true, sub: a.subtitle,
      }))

  // Demo figures are illustrative estimates; a real action counts only as what its
  // savings_basis says. Ceilings never enter totalRecoverable.
  const actionKind = (a: { savings: number | null; savingsKind?: SavingsBasisKind | null }) => (isDemoActive ? 'estimate' : a.savingsKind ?? null)
  // A priced change: an estimate above $0 (a recorded sub-cent amount is shown, never counted or summed).
  const isPricedAction = (a: { savings: number | null; savingsKind?: SavingsBasisKind | null; subCent?: boolean }) =>
    actionKind(a) === 'estimate' && a.subCent !== true && typeof a.savings === 'number' && a.savings > 0
  const pricedActions = displayTopActions.filter(isPricedAction)
  const totalRecoverable = pricedActions.reduce((sum, a) => sum + a.savings!, 0)
  // Ruling Q4: the header counts ALL recommended (cost) changes, priced or not, and names the priced
  // count next to any recoverable total, so it never implies every recommendation is priced. No action
  // is labelled "zero-risk": only Idle EC2 stop / unattached-volume delete have a real rollback path
  // (remediation.service.ts); RDS downgrade, EIP delete, and RI purchase recommendations don't, and
  // nothing on this page changes AWS anyway.
  const optimizationCount = displayTopActions.filter(a => a.type === 'cost').length
  const pricedCount = pricedActions.length
  const displayRecommendationsCount = isDemoActive ? 3 : recommendationsCount
  // Recoverable Savings (ruling Q4): the firm total in cents, or the shared words; "—" while loading, on a
  // stats error, and when nothing is open but no finding was ever recorded (no scan is known to have run).
  const neverRecorded = !isDemoActive && savingsTotal.kind === 'none_found' && (recommendationStats?.totalRecommendations ?? 0) === 0
  const potentialSavingsValue = isDemoActive
    ? '$1,697/mo'
    : savingsLoading || neverRecorded ? '—'
    : savingsTotal.kind === 'firm' ? savingsTotal.amount
    : savingsTotal.value
  const savingsFirm = isDemoActive || savingsTotal.kind === 'firm'
  const potentialSavingsLine = isDemoActive || savingsTotal.kind === 'firm' ? 'Approve to capture savings'
    : savingsLoading || savingsTotal.kind === 'unavailable' ? ''
    : neverRecorded ? 'Run scan to identify savings'
    : savingsTotal.kind === 'none_found' ? 'No open opportunities'
    : savingsTotal.lines[0] ?? ''

  // Per-resource list-price estimates, one row per resource -- not billed spend
  // and not per AWS service (see costByResource.ts).
  const largestCosts = largestEstimatedCosts(isDemoActive ? DEMO_RESOURCES : allResources)
  const largestCostsCoverage = largestEstimatedCostsCoverage(isDemoActive ? DEMO_RESOURCES : allResources)

  const regionCount = new Set(displayResources.map((r: InfrastructureResource) => r.awsRegion)).size

  const tableResources = (() => {
    let rows = [...effectiveResources]
    if (issueFilter === 'Reliability Risk') rows = rows.filter(r => isStoppedOrPendingState(r.resourceType, r.status))
    else if (issueFilter === 'Healthy')     rows = rows.filter(r => r.status === 'running')
    // Stopped or pending first, then priced figures (largest first); a resource with no price
    // sorts after them, never as $0 (placeholder-costs PR 2, C3).
    if (sortOrder === 'impact') rows = rows.sort((a, b) => {
      const aRisk = isStoppedOrPendingState(a.resourceType, a.status)
      const bRisk = isStoppedOrPendingState(b.resourceType, b.status)
      if (aRisk !== bRisk) return aRisk ? -1 : 1
      return byPricedAmountDesc(a.cost, b.cost)
    })
    else if (sortOrder === 'cost-high') rows = rows.sort((a, b) => byPricedAmountDesc(a.cost, b.cost))
    else if (sortOrder === 'status')    rows = rows.sort((a, b) => (a.status ?? '').localeCompare(b.status ?? ''))
    return rows
  })()

  return (
    <div className="px-4 py-6 sm:px-6 sm:py-8 lg:px-14 lg:py-10 max-w-[1320px] mx-auto min-h-screen bg-[var(--app-page-bg)] overflow-x-hidden">

      {/* UPGRADE PROMPT */}
      {showUpgradePrompt && (
        <div className="flex items-center justify-between bg-amber-50 border border-amber-400 rounded-xl px-5 py-3.5 mb-6 gap-4">
          <div className="flex items-center gap-2.5">
            <span className="text-lg">⚠️</span>
            <span className="text-sm font-medium text-amber-800">{held ? PLAN_COUNT_COPY.infraOverLimitHold : PLAN_COUNT_COPY.infraOverLimit}</span>
          </div>
          {/* D11 (Q4): while held, Update billing for the owner, nothing for anyone else; never "Upgrade plan". */}
          {!held ? (
            <a href="/settings/billing/upgrade" className="shrink-0 text-[13px] font-semibold text-white bg-amber-600 rounded-md px-4 py-1.5 whitespace-nowrap no-underline">
              Upgrade plan
            </a>
          ) : heldBilling.canUpdateBilling ? (
            <button type="button" data-action="open-customer-portal" onClick={heldBilling.onUpdateBilling} disabled={heldBilling.busy} className="shrink-0 text-[13px] font-semibold text-white bg-amber-600 rounded-md px-4 py-1.5 whitespace-nowrap">
              {PLAN_COUNT_COPY.updateBilling}
            </button>
          ) : null}
        </div>
      )}

      {/* PAGE HEADER */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between mb-8">
        <div className="flex-1">
          <h1 className="text-2xl font-bold text-slate-900 tracking-tight mb-1.5">AWS System Intelligence</h1>
          <p className="text-xs text-slate-500 font-medium leading-relaxed">Visibility into cost, health, and risk across your AWS infrastructure.</p>

          {/* Mobile-only action buttons */}
          <div className="flex gap-2 mt-4 sm:hidden">
            <button
              onClick={handleSyncAWS}
              disabled={isSyncing}
              className={`flex-1 flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-xs font-semibold border transition-all ${syncComplete ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-slate-500 border-slate-200'}`}
            >
              {isSyncing ? <><RefreshCw size={14} className="animate-spin" /> Syncing...</>
                : syncComplete ? <><Check size={14} /> Done</>
                : <><RefreshCw size={14} /> Sync AWS</>}
            </button>
            {/* A link to the recommendations page, whose Resolve/Dismiss record a decision: nothing here changes AWS. */}
            <a href="/cost-optimization" className="flex-1 flex items-center justify-center gap-1.5 bg-violet-700 text-white px-3 py-2.5 rounded-lg text-xs font-bold no-underline">
              Review recommendations <ArrowRight size={13} />
            </a>
          </div>
        </div>

        {/* Desktop-only action buttons */}
        <div className="hidden sm:flex gap-3 shrink-0">
          <button
            onClick={handleSyncAWS}
            disabled={isSyncing}
            className={`flex items-center gap-2 px-5 py-2.5 rounded-lg text-sm font-semibold border transition-all ${syncComplete ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white text-slate-500 border-slate-200'}`}
          >
            {isSyncing ? <><RefreshCw size={15} className="animate-spin" /> Syncing AWS...</>
              : syncComplete ? <><Check size={15} /> Sync Complete</>
              : !isDemoActive && allResources.length === 0 ? <><RefreshCw size={15} /> Scan My AWS for Cost & Risk</>
              : <><RefreshCw size={15} /> Sync AWS</>}
          </button>
          <a href="/cost-optimization" className="flex items-center gap-1.5 bg-violet-700 text-white px-4 py-2.5 rounded-lg text-xs font-bold no-underline">
            Review recommendations <ArrowRight size={13} />
          </a>
        </div>
      </div>

      {isFree && !isDemoActive && (
        <div className="mb-5 flex items-center justify-between bg-violet-50 border border-violet-200 rounded-xl px-5 py-3">
          <p className="text-sm text-violet-800 font-medium">
            Visibility shows EC2, EBS, RDS and S3.
            <span className="text-slate-500 font-normal ml-1">Cost Control adds 12 more types (16 in total).</span>
          </p>
          <Link href="/settings/billing/upgrade" className="text-xs font-semibold text-white bg-violet-700 px-4 py-1.5 rounded-lg no-underline shrink-0 ml-4">
            Upgrade →
          </Link>
        </div>
      )}
      {/* D11 (Q5, M-8): while held, the Starter banner is the locked hold line when rows are held (its Update
          billing only when the amber prompt isn't shown), otherwise hidden. */}
      {isStarter && !isPro && !isDemoActive && held && (heldRows ?? 0) > 0 && (
        <div data-testid="infra-hold-line" className="mb-5 flex items-center justify-between bg-blue-50 border border-blue-200 rounded-xl px-5 py-3">
          <p className="text-sm text-blue-800 font-medium">
            {PLAN_COUNT_COPY.holdLine(heldRows ?? 0)}
            {!showUpgradePrompt && heldBilling.canUpdateBilling && <>{' '}<button type="button" data-action="open-customer-portal" onClick={heldBilling.onUpdateBilling} disabled={heldBilling.busy} className="whitespace-nowrap font-medium text-violet-700 underline">{PLAN_COUNT_COPY.updateBilling}</button></>}
          </p>
        </div>
      )}
      {isStarter && !isPro && !isDemoActive && !held && (
        <div className="mb-5 flex items-center justify-between bg-blue-50 border border-blue-200 rounded-xl px-5 py-3">
          <p className="text-sm text-blue-800 font-medium">
            Cost Control shows all 16 supported resource types.
          </p>
          <Link href="/settings/billing/upgrade" className="text-xs font-semibold text-white bg-blue-600 px-4 py-1.5 rounded-lg no-underline shrink-0 ml-4">
            See plans
          </Link>
        </div>
      )}

      {/* SYSTEM INTELLIGENCE STRIP */}
      <div className="bg-white rounded-xl border border-slate-200 border-l-4 border-l-violet-700 px-6 py-5 mb-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        {intelReady ? (
        <div className="flex flex-col lg:flex-row lg:items-center gap-5 flex-wrap">

          {/* Score ring */}
          <div className="flex items-center gap-3">
            <div className="relative w-[54px] h-[54px] shrink-0">
              <svg width="54" height="54" viewBox="0 0 54 54">
                <circle cx="27" cy="27" r="23" fill="none" stroke="#F1F5F9" strokeWidth="5"/>
                <circle cx="27" cy="27" r="23" fill="none" stroke="#7C3AED" strokeWidth="5"
                  strokeDasharray="144.5" strokeDashoffset={scoreOffset}
                  strokeLinecap="round" transform="rotate(-90 27 27)"/>
              </svg>
              <span className="absolute inset-0 flex items-center justify-center text-[13px] font-bold text-slate-900">{intelScore}</span>
            </div>
            <div>
              <p className="text-xs font-bold uppercase tracking-widest text-slate-500 mb-1">{INFRASTRUCTURE_POSTURE_LABEL}</p>
              <p className="text-base font-bold text-slate-900 mb-0.5">{intelStatus}</p>
              <p data-testid="system-score-basis" className="text-xs text-slate-500">Composite of cost, security, and alert coverage — not a measure of uptime, performance, or resource health</p>
              {intelPartialReason && <p data-testid="system-score-partial" className="text-xs font-medium text-amber-700">{intelPartialReason}</p>}
              {intelCalculatedAgo && <p className="text-xs text-slate-500">Calculated {intelCalculatedAgo}</p>}
            </div>
          </div>

          <div className="hidden lg:block w-px h-11 bg-slate-200 shrink-0" />

          {/* Primary Issue */}
          <div>
            <p className="text-xs font-bold uppercase tracking-widest text-slate-500 mb-1">Primary Issue</p>
            <p className="text-sm font-semibold text-slate-900 mb-0.5">{intelTopAction}</p>
            {/* An upper bound is not waste found for sure: neutral, red only for a firm figure (review N-7). */}
            {intelWasteLine && <p className={`text-xs font-bold ${!isDemoActive && savingsTotal.kind === 'upper_bound_only' ? 'text-slate-500' : 'text-red-600'}`} data-testid="intel-active-waste">{intelWasteLine}</p>}
          </div>

          {topDriverImpact !== null && (
            <>
              <div className="hidden lg:block w-px h-11 bg-slate-200 shrink-0" />

              {/* Score Impact -- calculated maximum from the canonical top driver */}
              <div data-testid="score-impact">
                <p className="text-xs font-bold uppercase tracking-widest text-slate-500 mb-1">Score Impact</p>
                <p className="text-base font-bold text-violet-700 mb-0.5">Up to +{topDriverImpact} pts</p>
                <p className="text-xs text-slate-500">if {topDriverLabel} reaches 100</p>
              </div>
            </>
          )}

          <div className="hidden lg:block w-px h-11 bg-slate-200 shrink-0" />

          {/* Component scores */}
          <div className="grid grid-cols-3 gap-2.5">
            {[
              // Cost with no usable billed spend has no score (placeholder-costs fix round 1, ruling 5).
              { key: 'cost',          label: COMPONENT_LABELS.cost,          value: intelCostScore == null ? 'Insufficient data' : `${intelCostScore}/100`, chip: intelCostScore == null ? { color: '#475569', bg: '#F1F5F9' } : scoreChip(intelCostScore), partial: isPartial('cost') },
              { key: 'security',      label: COMPONENT_LABELS.security,      value: `${intelSecScore}/100`,  chip: scoreChip(intelSecScore),  partial: isPartial('security') },
              // Alert coverage is a coverage percentage, not a 0-100 grade.
              { key: 'observability', label: COMPONENT_LABELS.observability, value: `${intelObsScore}%`,     chip: scoreChip(intelObsScore),  partial: isPartial('observability') },
            ].map(({ key, label, value, chip, partial }) => (
              <div key={label} className="text-center">
                <p className="text-xs font-bold uppercase tracking-wider text-slate-500 mb-1">{label}</p>
                <span className="text-xs font-bold px-2.5 py-0.5 rounded-full" style={{ color: chip.color, background: chip.bg }}>{value}</span>
                {partial && <p data-testid={`${key}-partial`} className="text-xs font-medium text-amber-700 mt-1">Partial</p>}
              </div>
            ))}
          </div>
        </div>
        ) : (
        <div data-testid="intel-not-ready" className="flex flex-col gap-1">
          <p className="text-xs font-bold uppercase tracking-widest text-slate-500 mb-1">{INFRASTRUCTURE_POSTURE_LABEL}</p>
          <p className="text-base font-bold text-slate-900 mb-0.5">{intelLoading ? 'Calculating…' : 'Not yet available'}</p>
          <p className="text-xs text-slate-500">
            {intelLoading ? 'Analyzing your infrastructure — this can take a minute.' : 'Run a sync to generate your Infrastructure Posture score.'}
          </p>
        </div>
        )}

        <a href="/ai-reports" className="text-xs font-bold text-violet-700 no-underline flex items-center gap-1 whitespace-nowrap shrink-0">
          Full report <ArrowRight size={11} />
        </a>
      </div>

      {/* LARGEST ESTIMATED COSTS -- per-resource list-price estimates */}
      {largestCosts.length > 0 && (
        <div data-testid="largest-estimated-costs" className="bg-white border border-gray-200 rounded-lg px-5 py-4 mb-6">
          <div className="flex items-center justify-between mb-3.5">
            <span className="text-xs font-semibold tracking-widest text-gray-500 uppercase">Largest estimated costs (by resource)</span>
            <span className="text-xs text-gray-500" data-testid="largest-estimated-costs-basis">Est. monthly · {largestCostsCoverage.basis} · {largestCostsCoverage.coverage}</span>
          </div>
          <div className="flex flex-col gap-2.5">
            {largestCosts.map((row) => (
              <div key={row.id} className="flex items-center gap-3 py-1">
                <span className="w-20 sm:w-40 text-xs sm:text-sm text-gray-900 overflow-hidden text-ellipsis whitespace-nowrap shrink-0">{row.name}</span>
                <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                  <div className="h-full bg-violet-700 rounded-full" style={{ width: `${row.barWidth}%` }} />
                </div>
                <span className="w-16 sm:w-20 text-right text-xs sm:text-sm font-semibold text-gray-900 shrink-0" title={`${row.basis}; ${row.detail}`}>{inventoryCostText({ kind: 'priced', amount: row.cost, basis: row.basis, detail: row.detail })}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 5 KPI CARDS */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 sm:gap-5 mb-7">

        {/* Total Resources */}
        <div className={`${APP_CARD} bg-white p-4 sm:p-8`}>
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-4">Total Resources</p>
          <div className="text-3xl sm:text-4xl font-bold text-slate-900 tracking-tight leading-none mb-2">{statsLoading && !isDemoActive ? '—' : (totalResources ?? '—')}</div>
          <p className="text-[13px] text-slate-500 leading-relaxed">{isDemoActive ? 'Across all regions' : regionCount > 0 ? `Across ${regionCount} region${regionCount !== 1 ? 's' : ''}` : 'Across all regions'}</p>
        </div>

        {/* Monthly Cost */}
        <div className={`${APP_CARD} bg-white p-4 sm:p-8`}>
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-4" data-testid="infrastructure-spend-label">{isDemoActive ? 'Est. monthly (priced resources)' : spendDisplay.label}</p>
          <div className="text-3xl sm:text-4xl font-bold text-slate-900 tracking-tight leading-none mb-2" data-testid="infrastructure-spend-value">
            {isDemoActive ? demoInventoryTotal.value : spendDisplay.value}
          </div>
          <p className="text-[13px] text-slate-500 leading-relaxed">{isDemoActive ? demoInventoryTotal.note : spendDisplay.sub}</p>
        </div>

        {/* Healthy */}
        <div
          className={cn(APP_CARD, 'bg-white p-4 sm:p-8 transition-colors cursor-pointer', (hoveredCard === 'active' || statusFilter === 'active') && 'border-violet-700')}
          onMouseEnter={() => setHoveredCard('active')}
          onMouseLeave={() => setHoveredCard(null)}
          onClick={() => setStatusFilter(statusFilter === 'active' ? null : 'active')}
        >
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-widest mb-4">{isDemoActive ? 'Healthy' : 'No Flagged Issues'}</p>
          <div className="text-3xl sm:text-4xl font-bold text-emerald-600 tracking-tight leading-none mb-2">{statsLoading && !isDemoActive ? '—' : (activeCount ?? '—')}</div>
          <p className="text-[13px] text-slate-500 leading-relaxed mb-0.5">{isDemoActive ? 'Running normally' : 'Not stopped, failed, or flagged'}</p>
          <p className="text-xs text-gray-500">Click to filter</p>
        </div>

        {/* Critical Issues */}
        <div
          className={`bg-white rounded-xl p-4 sm:p-8 border-l-[3px] border-l-red-600 transition-colors cursor-pointer ${hoveredCard === 'warning' || statusFilter === 'warning' ? 'border border-violet-700' : 'border border-red-200'}`}
          onMouseEnter={() => setHoveredCard('warning')}
          onMouseLeave={() => setHoveredCard(null)}
          onClick={() => setStatusFilter(statusFilter === 'warning' ? null : 'warning')}
        >
          <p className="text-xs font-semibold text-red-600 uppercase tracking-widest mb-4" data-testid="infrastructure-attention-label">{attentionCard.label}</p>
          <div className="text-3xl sm:text-4xl font-bold text-red-600 tracking-tight leading-none mb-2" data-testid="infrastructure-attention-count">{statsLoading && !isDemoActive ? '—' : (warningCount ?? '—')}</div>
          <p className="text-[13px] text-slate-500 leading-relaxed mb-0.5" data-testid="infrastructure-attention-reasons">
            {isDemoActive ? '1 cost inefficiency · 1 reliability risk' : attentionCard.reasonLine ?? 'Stopped, failed, or flagged by a finding or cost recommendation'}
          </p>
          <p className="text-xs text-red-600 font-medium">{attentionCard.action}</p>
        </div>

        {/* Recoverable Savings */}
        <div className="col-span-2 lg:col-span-1 bg-white rounded-xl p-4 sm:p-8 border border-emerald-200">
          <p className="text-xs font-semibold text-emerald-600 uppercase tracking-widest mb-4">Recoverable Savings</p>
          <div className={savingsFirm ? 'text-3xl sm:text-4xl font-bold text-green-600 tracking-tight leading-none mb-2' : 'text-xl sm:text-2xl font-bold text-slate-500 tracking-tight leading-none mb-2'} data-testid="recoverable-savings-value">{potentialSavingsValue}</div>
          <p className="text-xs text-slate-500 mb-1">
            {/* Real mode shows no share: monthly savings over a month-to-date (or
                estimated) amount is not a percentage of spend. */}
            {isDemoActive ? '18% of total spend' : ''}
          </p>
          <p className="text-[13px] text-slate-500 leading-relaxed">
            {potentialSavingsLine}
          </p>
          {savingsFirm && (
            <a href="/cost-optimization" className="text-xs font-semibold text-emerald-600 no-underline inline-flex items-center gap-1 mt-1.5">
              Review opportunities →
            </a>
          )}
        </div>
      </div>

      {/* TOP ACTIONS */}
      <div className="bg-white border border-slate-200 rounded-xl px-6 py-5 mb-4">
        <div className="flex items-center justify-between mb-3.5">
          <div>
            <p className="text-xs font-bold uppercase tracking-widest text-slate-500 mb-0.5">Top Actions</p>
            <p className="text-[13px] text-slate-500">
              Ranked by impact · {optimizationCount} recommended changes ready
              {pricedCount > 0 && <> · <strong className="text-emerald-600">{formatSavingsCurrency(totalRecoverable)}/mo recoverable from {pricedCount} priced change{pricedCount === 1 ? '' : 's'}</strong></>}
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-2.5">
          {displayTopActions.map((action) => (
            <div
              key={action.id}
              className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-4 py-3 rounded-lg border"
              style={{ background: '#F8FAFC', borderColor: '#F1F5F9' }}
            >
              <div className="flex items-center gap-3.5">
                <span className="text-xs font-bold text-slate-500 min-w-[16px]">{action.rank}</span>
                <div>
                  <p className="text-sm font-semibold text-slate-900 mb-0.5">
                    {action.title}
                    {action.type === 'cost' && (
                      action.savings == null || actionKind(action) === null ? <span className="text-slate-500 font-semibold"> — no dollar estimate</span>
                      : action.subCent ? <span className="text-slate-500 font-semibold"> — less than $0.01/mo{actionKind(action) === 'ceiling' ? ' (upper bound)' : ''}</span>
                      : actionKind(action) === 'estimate' ? <span className="text-emerald-600 font-bold"> — save {formatSavingsCurrency(action.savings)}/mo{action.defaultPrice ? <span className="text-slate-500 font-semibold"> {DEFAULT_PRICE_SUFFIX}</span> : null}</span>
                      : <span className="text-emerald-600 font-bold"> — up to {formatSavingsCurrency(action.savings)}/mo</span>
                    )}
                  </p>
                  <p className="text-xs text-slate-500">{action.sub}</p>
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0 flex-wrap sm:flex-nowrap">
                {/* Both are links: a cost action opens the recommendations page, a reliability one the anomalies page. */}
                <a href={action.type === 'cost' ? '/cost-optimization' : '/anomalies'} className="bg-transparent text-slate-500 border border-slate-200 rounded-md px-3 py-1 text-xs font-semibold no-underline sm:w-auto w-full text-center">Review →</a>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* RESOURCE TABLE */}
      <div className={`${APP_CARD} bg-white overflow-hidden`}>

        {/* Table header + filters */}
        <div className="px-7 py-5 border-b border-slate-100">
          <div className="flex items-center justify-between mb-3.5">
            <div>
              {isDemoActive
                ? <p className="text-[13px] text-gray-500">{DEMO_RESOURCES.length} resources (demo data)</p>
                : (totalResources !== null && (totalResources as number) > 0)
                  ? <p className="text-[13px] text-gray-500">{effectiveResources.length} of {totalResources ?? allResources.length} resources</p>
                  : <p className="text-[13px] text-gray-500">0 resources</p>}
            </div>
            {!isDemoActive && (
              <div className="flex flex-col items-end gap-1.5">
                <button
                  type="button"
                  onClick={() => (exportPlanRequired ? setExportPlanShown(true) : setExportOpen(true))}
                  data-testid="inventory-export-button"
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-200 bg-white text-slate-700 cursor-pointer hover:bg-slate-50"
                >
                  <Download size={13} /> Export inventory
                </button>
                {exportPlanRequired && exportPlanShown && (
                  <PlanRequiredNotice requiredTier={PLAN_ENTITLEMENTS.resourceInventoryExport} testId="inventory-export-plan-required" />
                )}
              </div>
            )}
          </div>
          <div className="flex gap-2 mb-3">
            <select value={issueFilter} onChange={(e) => setIssueFilter(e.target.value)} className="text-xs font-semibold text-gray-700 border border-gray-200 rounded-full px-3 py-1 bg-white cursor-pointer">
              <option value="all">View by state ▾</option>
              <option value="Reliability Risk">Stopped or pending</option>
              <option value="Healthy">Running</option>
            </select>
            <select value={sortOrder} onChange={(e) => setSortOrder(e.target.value)} className="text-xs font-semibold text-gray-700 border border-gray-200 rounded-full px-3 py-1 bg-white cursor-pointer">
              <option value="impact">Sort: Impact ▾</option>
              <option value="cost-high">Sort: Cost (High)</option>
              <option value="status">Sort: Status</option>
            </select>
          </div>
          <div className="flex gap-2 flex-wrap">
            {DROPDOWN_PILLS.map((pill) => {
              const isActive = pill.key === 'all' ? selectedType === null : pill.items.some(i => i.value === selectedType)
              const isOpen   = openDropdown === pill.key
              return (
                <div key={pill.key} className="relative">
                  <button
                    onClick={(e) => { e.stopPropagation(); setOpenDropdown(isOpen ? null : pill.key) }}
                    className={`flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border transition-all ${isActive ? 'bg-violet-700 text-white border-transparent' : 'bg-white text-gray-700 border-gray-200'}`}
                  >
                    {pill.label} <span className="text-xs opacity-70">▼</span>
                  </button>
                  {isOpen && (
                    <div onMouseDown={(e) => e.stopPropagation()} className="absolute top-[calc(100%+6px)] left-0 bg-white border border-gray-200 rounded-lg shadow-lg z-50 min-w-[160px] overflow-hidden">
                      {pill.items.map((item) => {
                        const isSel = item.value === null ? selectedType === null : item.value === selectedType
                        return (
                          <button
                            key={item.value ?? '__all__'}
                            onClick={() => { setSelectedType(item.value); setOpenDropdown(null) }}
                            className={`block w-full text-left px-4 py-2 text-[13px] border-none bg-transparent cursor-pointer hover:bg-gray-50 ${isSel ? 'text-violet-700 font-semibold' : 'text-gray-700 font-normal'}`}
                          >
                            {item.label}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>

        {/* Column headers — desktop only */}
        <div className="hidden sm:grid grid-cols-[2fr_90px_150px_150px_110px_110px] px-7 py-2.5 bg-slate-50 border-b border-slate-100">
          {['Resource', 'Type', 'AWS ID', 'State', 'Region', 'Est. monthly'].map(col => (
            <span key={col} className="text-xs font-semibold text-slate-500 uppercase tracking-wider">{col}</span>
          ))}
        </div>

        {/* Rows */}
        {isLoading && !isDemoActive ? (
          <div className="py-12 text-center">
            <RefreshCw size={20} className="text-slate-400 mx-auto mb-3" />
            <p className="text-sm text-slate-500">Loading resources...</p>
          </div>
        ) : !isDemoActive && effectiveResources.length === 0 ? (
          <div className="px-4 py-16 text-center">
            <div className="w-12 h-12 rounded-xl bg-slate-50 flex items-center justify-center mx-auto mb-4">
              <Server size={22} className="text-slate-400" />
            </div>
            <p className="text-sm font-semibold text-slate-900 mb-1.5">No infrastructure data yet</p>
            <p className="text-sm text-slate-500 mb-5 leading-relaxed max-w-md mx-auto">
              Connect your AWS account to find cost leaks, security risks and low-activity resources after your first scan.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-w-sm mx-auto mb-6 text-left">
              {['💸 Low-activity EC2 instances', '💾 Unattached EBS volumes', '🔒 Open security groups', '📦 S3 buckets without lifecycle rules'].map(item => (
                <div key={item} className="text-[13px] text-slate-500 bg-slate-50 rounded-lg px-3 py-2.5 border border-slate-100">{item}</div>
              ))}
            </div>
            <p className="text-xs text-gray-500 mb-4">Read-only access · No changes to your infrastructure</p>
            <button onClick={handleSyncAWS} className="bg-violet-700 text-white px-6 py-2.5 rounded-lg text-sm font-semibold border-none cursor-pointer inline-flex items-center gap-2">
              <RefreshCw size={14} /> Scan My AWS for Cost &amp; Risk
            </button>
          </div>
        ) : (
          (showAllResources ? tableResources : tableResources.slice(0, 8)).map((r: InfrastructureResource) => {
            const typeConf = resourceTypeConfig[r.resourceType?.toLowerCase() as string] || resourceTypeConfig.default
            const Icon = typeConf.icon
            const isReliabilityRisk = r.status === 'pending' || r.status === 'stopped'
            // The row's status is the resource's discovered AWS lifecycle state
            // (running/stopped/pending, or an EBS volume's own state), shown
            // as-is in the State column: this table has no health, error-rate,
            // availability, or findings evidence, so it never says "Healthy",
            // "Critical", or "Cost Waste". A resource with no lifecycle state (an
            // S3 bucket, an SNS topic, a VPC, or one whose state was not read)
            // has a null status and shows "—", never "running".
            const statusLabel = lifecycleStateLabel(r.resourceType as string, r.status)
            const statusColor = isReliabilityRisk ? '#fff' : '#475569'
            const statusBg    = isReliabilityRisk ? '#DC2626' : '#F1F5F9'
            const rowBg       = isReliabilityRisk ? '#FFF5F5' : '#FFFFFF'
            const rowBorder   = isReliabilityRisk ? '#FEE2E2' : '#F8FAFC'
            const issueLabel  = isReliabilityRisk ? `⚠ Not running · AWS lifecycle state: ${r.status}` : null

            return (
              <div key={r.id} id={`resource-${r.id}`}>
                {/* Mobile card */}
                <div data-testid="resource-card-mobile" className="sm:hidden p-4 rounded-xl border mb-2.5" style={{ background: rowBg, borderColor: rowBorder }}>
                  <div className={`flex items-center gap-2.5 ${issueLabel ? 'mb-1.5' : 'mb-2.5'}`}>
                    <div className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0" style={{ background: typeConf.bg }}>
                      <Icon size={14} style={{ color: typeConf.color }} />
                    </div>
                    <p className="flex-1 text-sm font-semibold text-slate-900 overflow-hidden text-ellipsis whitespace-nowrap">{r.serviceName || r.serviceId?.slice(0, 8) || 'Unknown'}</p>
                    <span className="text-xs font-bold px-2 py-0.5 rounded-full shrink-0" style={{ background: statusBg, color: statusColor }}>{statusLabel}</span>
                  </div>
                  {issueLabel && (
                    <p className="text-xs font-semibold mb-2.5" style={{ color: '#DC2626' }}>
                      {issueLabel}
                      {isReliabilityRisk && <a href={`/anomalies?resource=${r.awsId}`} className="ml-2 font-bold underline" style={{ color: '#DC2626' }}>Investigate →</a>}
                    </p>
                  )}
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-bold px-2 py-0.5 rounded" style={{ background: typeConf.bg, color: typeConf.color }}>{(r.resourceType as string)?.toUpperCase() ?? '—'}</span>
                    <span className="text-xs text-slate-500 font-mono">{r.awsRegion || '—'}</span>
                    <InventoryCostCell cost={r.cost} className="ml-auto text-right" />
                  </div>
                </div>

                {/* Desktop row */}
                <div
                  data-testid="resource-row-desktop"
                  className="hidden sm:grid grid-cols-[2fr_90px_150px_150px_110px_110px] px-7 py-3.5 border-b items-center transition-colors mb-3"
                  style={{ background: rowBg, borderColor: rowBorder }}
                >
                  <div className="flex items-center gap-2.5">
                    <div className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0" style={{ background: typeConf.bg }}>
                      <Icon size={14} style={{ color: typeConf.color }} />
                    </div>
                    <div>
                      <p className="text-sm font-semibold text-slate-900 mb-0.5">{r.serviceName || r.serviceId?.slice(0, 8) || 'Unknown'}</p>
                      {issueLabel
                        ? <p className="text-xs font-bold" style={{ color: '#DC2626' }}>
                            {issueLabel}
                            {isReliabilityRisk && <a href={`/anomalies?resource=${r.awsId}`} className="ml-2 font-bold underline text-xs" style={{ color: '#DC2626' }}>Investigate →</a>}
                          </p>
                        : <p className="text-xs text-slate-500">Added {new Date(r.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</p>}
                    </div>
                  </div>
                  <span className="text-xs font-bold px-2 py-0.5 rounded w-fit" style={{ background: typeConf.bg, color: typeConf.color }}>{(r.resourceType as string)?.toUpperCase() ?? '—'}</span>
                  <span className="text-xs text-slate-500 font-mono overflow-hidden text-ellipsis whitespace-nowrap block">{r.awsId || '—'}</span>
                  <span className="text-xs font-bold px-2 py-0.5 rounded-full w-fit" style={{ background: statusBg, color: statusColor }}>{statusLabel}</span>
                  <span className="text-[13px] text-slate-500 font-mono">{r.awsRegion || '—'}</span>
                  <InventoryCostCell cost={r.cost} />
                </div>
              </div>
            )
          })
        )}

        {tableResources.length > 8 && (
          <div className="px-7 py-3.5 border-t border-slate-100 text-center">
            <button
              onClick={() => setShowAllResources(prev => !prev)}
              className="bg-transparent text-violet-700 border border-violet-200 rounded-lg px-6 py-2 text-xs font-bold cursor-pointer inline-flex items-center gap-1.5"
            >
              {showAllResources ? 'Show less ↑' : `${tableResources.length - 8} more resources ↓`}
            </button>
          </div>
        )}
      </div>

      {!isDemoActive && !exportPlanRequired && (
        <ExportReportsDialog
          open={exportOpen}
          onOpenChange={setExportOpen}
          totalResources={totalResources ?? allResources.length}
        />
      )}
    </div>
  )
}