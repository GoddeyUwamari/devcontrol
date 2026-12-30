'use client'

import { Suspense, useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import awsServicesService, { type AWSServicesPage, type AWSServicesStats, type ServicesCoverage } from '@/lib/services/aws-services.service'
import { incompleteScanText, scanFailureText } from '@/lib/scan-failure'
import { accountSecurityFindingsService, type AccountSecurityFinding } from '@/lib/services/account-security-findings.service'
import { costRecommendationsService } from '@/lib/services/cost-recommendations.service'
import { infrastructureService } from '@/lib/services/infrastructure.service'
import type { RecommendationStats } from '@/lib/types'
import { useAuth } from '@/lib/contexts/auth-context'
import { useCostSummary } from '@/lib/hooks/useCostSummary'
import { usePlan } from '@/lib/hooks/use-plan'
import { useBillingSummary } from '@/lib/hooks/use-billing-summary'
import { useHeldBillingAction } from '@/lib/hooks/use-held-billing-action'
import { heldMessageOfBody, holdReasonOf402 } from '@/lib/plan/billing-hold-copy'
import { Download } from 'lucide-react'
import { ExportReportsDialog } from '@/components/aws-resources/ExportReportsDialog'
import { PlanRequiredNotice } from '@/components/plan/plan-required-notice'
import { PLAN_ENTITLEMENTS } from '@/lib/plan/entitlements'
import { useDemoMode } from '@/components/demo/demo-mode-toggle'
import { useSalesDemo } from '@/lib/demo/sales-demo-data'
import { DELETION_DETECTION_PAUSED_TEXT, hasDeletionDetectionPaused } from '@/components/aws/discovery-warning-notice'
import { isServicesV2Enabled } from '../../services/servicesV2Flag'
import { isServicesCoverageM6Enabled } from '../../services/servicesCoverageM6Flag'
import { useNowEachLocalDay } from '../../services/useNowEachLocalDay'
import { SCAN_BUSY_TEXT, scanBusyAfter } from '../../services/scanBusy'
import { describeOverview, OVERVIEW_COPY, type Loadable } from './overviewModel'
import { OverviewHeader, type SyncState } from './OverviewHeader'
import { ConnectAwsHeaderButton, HeaderActionLoading, NotConnectedCard, NotConnectedLoading } from '@/components/aws/not-connected'
import { PlanBanners } from './PlanBanners'
import { RegionNotice } from './RegionNotice'
import { KpiTiles, UnmeasuredKpiTiles } from './KpiTiles'
import { AttentionReview } from './AttentionReview'
import { WhatWeChecked } from './WhatWeChecked'
import { CostByService } from './CostByService'
import { OwnershipGaps } from './OwnershipGaps'

/** While a scan is running, coverage is read again this often (as the Services page, M6). */
export const SCAN_RUNNING_REFETCH_MS = 60_000
/** Rows read for the attention table: the API's page cap, so the hidden cost order covers up to 100 (§3.5). */
export const ATTENTION_LIMIT = 100

/** The legacy query keys a Sync invalidates on /infrastructure (INF/page.tsx:323-340), kept so other pages stay right. */
const LEGACY_SYNC_KEYS = [
  ['infrastructure'], ['infrastructure-all'], ['services-stats'], ['cost-recommendations-count'], ['system-intelligence'],
  ['top-actions'], ['platform-dashboard-stats'], ['cost-recommendations-stats'], ['risk-score-trend'], ['risk-score-current'],
  ['account-security-findings'], ['account-security-findings-stats'],
]

const QUERY_OPTIONS = { retry: false, refetchOnWindowFocus: false } as const

function loadable<T>(q: { data?: T; isError: boolean }): Loadable<T> {
  if (q.data !== undefined) return { status: 'ready', data: q.data }
  return q.isError ? { status: 'error' } : { status: 'loading' }
}

const is402 = (error: unknown) => (error as { response?: { status?: number } } | null)?.response?.status === 402

function OverviewBody({ orgId }: { orgId: string | null }) {
  const queryClient = useQueryClient()
  const plan = usePlan()
  const { isFree, isStarter, isPro } = plan
  // Resource inventory export, as on the legacy resource table: the existing dialog and
  // POST /api/aws-resources/export (PLAN_ENTITLEMENTS.resourceInventoryExport). Below it
  // the button shows the upgrade state instead of opening the dialog.
  const exportPlanRequired = plan.lacksEntitlement('resourceInventoryExport')
  const [exportOpen, setExportOpen] = useState(false)
  const [exportPlanShown, setExportPlanShown] = useState(false)
  const realMode = !!orgId
  const now = useNowEachLocalDay(true)
  const [sync, setSync] = useState<SyncState>('idle')
  const [inTabWarnings, setInTabWarnings] = useState<string[]>([])
  const [syncLimit, setSyncLimit] = useState(false)
  // D11: the Scan now 402 carried a billing-hold reason (details.reason).
  const [syncLimitHeld, setSyncLimitHeld] = useState(false)

  // V1–V6 (§4, §17.10): database reads, except the cost summary, which reads the
  // shared 4-hour Cost Explorer cache. Nothing here calls /api/observability/*.
  const coverageQuery = useQuery<ServicesCoverage>({
    queryKey: ['services-coverage', orgId],
    queryFn: () => awsServicesService.getCoverage(),
    enabled: realMode, ...QUERY_OPTIONS,
    // Read again every minute only while a scan is running, and not while the tab is hidden.
    refetchInterval: (query: { state: { data?: ServicesCoverage } }) => (query.state.data?.scan_in_progress ? SCAN_RUNNING_REFETCH_MS : false),
    refetchIntervalInBackground: false,
  })
  const statsQuery = useQuery<AWSServicesStats>({
    queryKey: ['services-stats', orgId],
    queryFn: () => awsServicesService.getStats(),
    enabled: realMode, ...QUERY_OPTIONS,
  })
  const attentionQuery = useQuery<AWSServicesPage>({
    queryKey: ['infra-overview-attention', orgId],
    queryFn: () => awsServicesService.getServices({ needs_attention: true, page: 1, limit: ATTENTION_LIMIT }),
    enabled: realMode, ...QUERY_OPTIONS,
  })
  const accountFindingsQuery = useQuery<AccountSecurityFinding[]>({
    queryKey: ['account-security-findings', orgId],
    queryFn: () => accountSecurityFindingsService.getActive(),
    enabled: realMode, ...QUERY_OPTIONS,
  })
  // The same query (and cache entry) as the Dashboard's and Services' spend,
  // keyed by organization and UTC day (DAY1-D10).
  const costQuery = useCostSummary(orgId, { enabled: realMode, ...QUERY_OPTIONS })
  const savingsQuery = useQuery<RecommendationStats>({
    queryKey: ['cost-recommendations-stats', orgId],
    queryFn: () => costRecommendationsService.getStats(),
    enabled: realMode, ...QUERY_OPTIONS,
  })
  // V7 (§17.5, Q-R4): read once per mount only for its 402 (resource limit);
  // the body is never read.
  const limitQuery = useQuery<null>({
    queryKey: ['infra-overview-limit', orgId],
    queryFn: async () => { await infrastructureService.getAll(); return null },
    enabled: realMode, ...QUERY_OPTIONS, refetchOnReconnect: false,
  })
  const limitReached = is402(limitQuery.error) || syncLimit
  // Multi-region PR-6 (G-7): the Free banner names rows kept from an earlier plan; the count comes from the
  // billing summary, read on the stored Free plan only. A failed read: no sentence.
  const billingSummary = useBillingSummary(orgId, realMode && !!isFree)
  const retainedNotOnPlan = !!isFree && (billingSummary.data?.usage?.awsResources?.notCountedNotOnPlan ?? 0) > 0
  // D11 (mock InfraHeld): held = the server's entitlementHold or a 402's own hold reason. The summary is read
  // only while held (Update billing, and the held-row count for the Starter hold line).
  const held = plan.billingHold === true || holdReasonOf402(limitQuery.error) !== null || syncLimitHeld
  const heldBilling = useHeldBillingAction(orgId, realMode && held)
  const heldRows = heldBilling.summary?.usage?.awsResources ? heldBilling.summary.usage.awsResources.notCountedBillingHold ?? 0 : null

  const view = describeOverview({
    coverage: loadable(coverageQuery),
    stats: loadable(statsQuery),
    attention: loadable(attentionQuery),
    accountFindings: loadable(accountFindingsQuery),
    costSummary: loadable(costQuery),
    savings: loadable(savingsQuery),
    inTabWarnings,
    regionsLinkAvailable: isServicesV2Enabled() && isServicesCoverageM6Enabled(),
  }, now)

  useEffect(() => {
    if (sync !== 'complete') return
    const t = setTimeout(() => setSync('idle'), 3000)
    return () => clearTimeout(t)
  }, [sync])

  const handleSync = async () => {
    try {
      setSync('syncing')
      const result = await awsServicesService.discoverServices()
      setInTabWarnings(result.warnings ?? [])
      await Promise.all([
        ...[
          ['services-coverage', orgId], ['services-stats', orgId], ['infra-overview-attention', orgId],
          ['account-security-findings', orgId], ['cost-recommendations-stats', orgId], ['infra-overview-limit', orgId],
        ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
        ...LEGACY_SYNC_KEYS.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      ])
      const incomplete = incompleteScanText(result)
      if (incomplete) toast.warning(incomplete)
      else toast.success(OVERVIEW_COPY.scanFinishedToast(result.discovered, result.updated))
      if (hasDeletionDetectionPaused(result.warnings)) toast.warning(DELETION_DETECTION_PAUSED_TEXT)
      setSync(incomplete ? 'idle' : 'complete')
    } catch (error) {
      // Flag-on prep (item 4): a busy answer, or a request cut while the scan goes on, is never "Scan failed".
      if (await scanBusyAfter(error, queryClient, orgId)) {
        toast.warning(SCAN_BUSY_TEXT)
        setSync('idle')
        return
      }
      if (is402(error)) setSyncLimit(true)
      // D11 FD-8: a 402 that carries a billing-hold reason gets the hold's sentence; every other
      // failure, any other 402 included, says what the server said (lib/scan-failure.ts).
      const heldMessage = holdReasonOf402(error) !== null ? heldMessageOfBody((error as { response?: { data?: unknown } }).response?.data) : null
      if (heldMessage !== null) {
        setSyncLimitHeld(true)
        toast.error(heldMessage)
      } else {
        toast.error(scanFailureText(error))
      }
      setSync('idle')
    }
  }

  const connectedish = view.mode !== 'no-account'
  // PR2 empty states: until coverage answers, grey blocks only; with no account, the shared card only.
  const loading = view.mode === 'loading'
  const notConnected = view.mode === 'no-account'
  return (
    // Operational Health's width and padding (redesign R4); sections 24 px apart, the larger ones 32 px.
    <main className="mx-auto flex w-full max-w-[1320px] flex-col gap-4 px-4 py-6 sm:gap-6 sm:px-6 sm:py-8 lg:px-14 lg:py-10">
      <OverviewHeader
        status={view.header.status}
        now={now}
        coverageError={view.mode === 'coverage-error'}
        onRetry={() => coverageQuery.refetch()}
        showSync={view.header.showSync && !loading}
        scanRunning={view.header.scanRunning}
        sync={sync}
        onSync={handleSync}
        altAction={loading ? <HeaderActionLoading /> : notConnected ? <ConnectAwsHeaderButton /> : null}
        secondary={realMode && (
          <button
            type="button"
            onClick={() => (exportPlanRequired ? setExportPlanShown(true) : setExportOpen(true))}
            data-testid="overview-export-button"
            className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-ui font-semibold text-slate-900 hover:bg-slate-50 sm:w-auto"
          >
            <Download size={14} aria-hidden="true" /> Export inventory
          </button>
        )}
        below={realMode && exportPlanRequired && exportPlanShown && (
          <PlanRequiredNotice requiredTier={PLAN_ENTITLEMENTS.resourceInventoryExport} testId="overview-export-plan-required" />
        )}
      />
      {loading ? <NotConnectedLoading tiles={4} /> : notConnected ? (<>
        <UnmeasuredKpiTiles />
        <NotConnectedCard />
      </>) : (<>
        <PlanBanners
          limitReached={limitReached} isFree={!!isFree} isStarter={!!isStarter} isPro={!!isPro} held={held} retainedNotOnPlan={retainedNotOnPlan}
          heldRows={heldRows}
          updateBilling={heldBilling.canUpdateBilling ? { onClick: heldBilling.onUpdateBilling, busy: heldBilling.busy } : null}
        />
        {view.notice && <RegionNotice notice={view.notice} />}
        {connectedish && view.tiles && <KpiTiles tiles={view.tiles} now={now} />}
        {connectedish && view.attention && <div className="sm:mt-2"><AttentionReview view={view.attention} now={now} onRetry={() => { attentionQuery.refetch(); accountFindingsQuery.refetch() }} /></div>}
        <div className="grid grid-cols-1 gap-4 sm:mt-2 lg:grid-cols-3 lg:gap-5">
          <WhatWeChecked view={view.checked} now={now} />
          {connectedish && view.ownership && <OwnershipGaps ownership={view.ownership} />}
        </div>
        {connectedish && view.costByService && <div className="sm:mt-2"><CostByService view={view.costByService} now={now} /></div>}
      </>)}
      {realMode && !exportPlanRequired && (
        <ExportReportsDialog open={exportOpen} onOpenChange={setExportOpen} totalResources={statsQuery.data?.total ?? 0} />
      )}
    </main>
  )
}

/**
 * The Infrastructure Overview (NEXT_PUBLIC_INFRA_OVERVIEW_V2). Demo and sales
 * demo render the legacy page it is given (Q17). `?resource=<id>` from the
 * command palette is sent on to the same resource on Services & Ownership
 * (§17.4) before anything here is fetched.
 */
function InfrastructureOverview({ demoFallback }: { demoFallback: React.ReactNode }) {
  const demoMode = useDemoMode()
  const salesDemoMode = useSalesDemo((state) => state.enabled)
  const isDemoActive = demoMode || salesDemoMode
  const { organization } = useAuth()
  const router = useRouter()
  const resource = useSearchParams()?.get('resource') ?? null
  const redirect = !isDemoActive && !!resource

  useEffect(() => {
    if (redirect) router.replace(`/services?resource=${encodeURIComponent(resource!)}`)
  }, [redirect, resource, router])

  if (isDemoActive) return <>{demoFallback}</>
  if (redirect) return null
  return <OverviewBody orgId={organization?.id ?? null} />
}

export default function InfrastructureOverviewV2({ demoFallback }: { demoFallback: React.ReactNode }) {
  return (
    <Suspense fallback={<div className="py-8 text-center text-ui text-slate-600">Loading…</div>}>
      <InfrastructureOverview demoFallback={demoFallback} />
    </Suspense>
  )
}
