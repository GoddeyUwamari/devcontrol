'use client'

import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import awsServicesService, { type ServicesCoverage } from '@/lib/services/aws-services.service'
import { incompleteScanText, scanFailureText } from '@/lib/scan-failure'
import { accountSecurityFindingsService, type AccountSecurityFinding } from '@/lib/services/account-security-findings.service'
import { awsResourcesService } from '@/lib/services/aws-resources.service'
import { anomalyService } from '@/lib/services/anomaly.service'
import { riskScoreService, type RiskScore, type RiskScoreTrendResponse } from '@/lib/services/risk-score.service'
import { useAuth } from '@/lib/contexts/auth-context'
import { useCurrentRole } from '@/lib/hooks/use-current-role'
import { usePlan } from '@/lib/hooks/use-plan'
import { holdReasonOf402 } from '@/lib/plan/billing-hold-copy'
import { FRAMEWORK_SCANS_LIMIT, useFrameworkEvaluations } from '@/lib/compliance/useFrameworkEvaluations'
import { useNowEachLocalDay } from '../../services/useNowEachLocalDay'
import { SCAN_BUSY_TEXT, scanBusyAfter } from '../../services/scanBusy'
import { describeSecurity, type ResourceFindingsSource, type ResourceWithIssues, type SecLoadable } from './securityModel'
import { PAGE_COPY } from './securityCopy'
import { SecurityHeader } from './SecurityHeader'
import { StatusBanner } from './StatusBanner'
import { SecurityTiles, UnmeasuredSecurityTiles } from './SecurityTiles'
import { ConnectAwsHeaderButton, HeaderActionLoading, NotConnectedCard, NotConnectedLoading } from '@/components/aws/not-connected'
import { FindingsList } from './FindingsList'
import { ScoreTrend } from './ScoreTrend'
import { SecurityChecked } from './SecurityChecked'
import { Frameworks } from './Frameworks'
import { BottomLinks } from './BottomLinks'

/** The scans read limit (carried item 2), shared with the Compliance page through lib/compliance. */
export { FRAMEWORK_SCANS_LIMIT }
/** Below Pro, the needs-attention list's page cap (plan §9.2 item 5). */
export const ATTENTION_LIMIT = 100
/** While a scan is running, coverage is read again this often (as the Infrastructure Overview). */
export const SCAN_RUNNING_REFETCH_MS = 60_000

const QUERY_OPTIONS = { retry: false, refetchOnWindowFocus: false } as const

const statusOf = (error: unknown) => (error as { response?: { status?: number } } | null)?.response?.status

/** A 402 is "on a higher plan" only where the route is plan-gated; any other failure is an error. */
function loadable<T>(q: { data?: T; isError: boolean; error: unknown }, planGated = false): SecLoadable<T> {
  if (q.data !== undefined) return { status: 'ready', data: q.data }
  if (!q.isError) return { status: 'loading' }
  return planGated && statusOf(q.error) === 402 ? { status: 'plan' } : { status: 'error' }
}

/** Pro reads every resource's current issues; below Pro (402) the needs-attention list instead. */
async function readResourceFindings(): Promise<ResourceFindingsSource> {
  try {
    const resources = await awsResourcesService.getComplianceIssues() as ResourceWithIssues[]
    return { kind: 'full', resources }
  } catch (error) {
    if (statusOf(error) !== 402) throw error
    const page = await awsServicesService.getServices({ needs_attention: true, page: 1, limit: ATTENTION_LIMIT })
    return { kind: 'attention', services: page.services }
  }
}

const CAN_SYNC = ['owner', 'admin', 'member']

/**
 * The Security Overview (NEXT_PUBLIC_SECURITY_V2). Database reads only: no /api/observability/* and no
 * AWS call on render. Demo mode never reaches this module (SEC/page.tsx renders the legacy page first).
 */
export default function SecurityOverviewV2() {
  const queryClient = useQueryClient()
  const { organization } = useAuth()
  const orgId = organization?.id ?? null
  const enabled = !!orgId
  const role = useCurrentRole()
  const plan = usePlan()
  const now = useNowEachLocalDay(true)
  const [syncing, setSyncing] = useState(false)

  const scoreQuery = useQuery<RiskScore>({ queryKey: ['security-v2', orgId, 'score'], queryFn: () => riskScoreService.getCurrent(), enabled, ...QUERY_OPTIONS })
  const trendQuery = useQuery<RiskScoreTrendResponse>({ queryKey: ['security-v2', orgId, 'trend'], queryFn: () => riskScoreService.getTrend('30d'), enabled, ...QUERY_OPTIONS })
  // The same key (and cache entry) as the Infrastructure Overview's account findings.
  const accountQuery = useQuery<AccountSecurityFinding[]>({ queryKey: ['account-security-findings', orgId], queryFn: () => accountSecurityFindingsService.getActive(), enabled, ...QUERY_OPTIONS })
  const resourceQuery = useQuery<ResourceFindingsSource>({ queryKey: ['security-v2', orgId, 'resource-findings'], queryFn: readResourceFindings, enabled, ...QUERY_OPTIONS })
  const coverageQuery = useQuery<ServicesCoverage>({
    queryKey: ['services-coverage', orgId],
    queryFn: () => awsServicesService.getCoverage(),
    enabled, ...QUERY_OPTIONS,
    refetchInterval: (query: { state: { data?: ServicesCoverage } }) => (query.state.data?.scan_in_progress ? SCAN_RUNNING_REFETCH_MS : false),
    refetchIntervalInBackground: false,
  })
  // Frameworks and runs, polled while a run is active, and starting a run in place (shared with Compliance).
  const { query: frameworksQuery, evaluation, overlay } = useFrameworkEvaluations(['security-v2', orgId, 'frameworks', FRAMEWORK_SCANS_LIMIT], enabled, now)
  const anomaliesQuery = useQuery<{ active: number }>({ queryKey: ['security-v2', orgId, 'anomaly-stats'], queryFn: () => anomalyService.getStats(), enabled, ...QUERY_OPTIONS })

  const view = describeSecurity({
    score: loadable(scoreQuery, true),
    trend: loadable(trendQuery, true),
    accountFindings: loadable(accountQuery),
    resourceFindings: loadable(resourceQuery),
    coverage: loadable(coverageQuery),
    frameworks: loadable(frameworksQuery, true),
    anomalies: loadable(anomaliesQuery),
  }, now, overlay)

  const handleSync = async () => {
    setSyncing(true)
    try {
      const result = await awsServicesService.discoverServices()
      await Promise.all([
        ['security-v2', orgId], ['services-coverage', orgId], ['account-security-findings'], ['account-security-findings-stats'],
        // Not ['system-intelligence']: a refresh of that key could request /api/observability/intelligence.
        ['services-stats'], ['risk-score-current'], ['risk-score-trend'], ['anomaly-stats'],
      ].map((queryKey) => queryClient.invalidateQueries({ queryKey })))
      const incomplete = incompleteScanText(result)
      if (incomplete) toast.warning(incomplete)
      else toast.success(PAGE_COPY.syncComplete(result.discovered, result.updated))
    } catch (error) {
      // Flag-on prep (item 4): a busy answer, or a request cut while the scan goes on, is never "Scan failed".
      if (await scanBusyAfter(error, queryClient, orgId)) {
        toast.warning(SCAN_BUSY_TEXT)
        return
      }
      const status = statusOf(error)
      toast.error(status === 403 ? PAGE_COPY.syncForbidden
        : status === 402 ? PAGE_COPY.syncLimit
        : status === 429 ? PAGE_COPY.syncRateLimited
        : scanFailureText(error))
    } finally {
      setSyncing(false)
    }
  }

  // Unknown (null on the first render) fails closed: disabled, no reason shown until the role is read.
  const syncBlockedReason = role === null ? null : CAN_SYNC.includes(role) ? null : PAGE_COPY.viewerCantSync

  // PR2 empty states: until coverage answers, grey blocks only; with no account connected, the shared card.
  // A failed coverage read is neither: today's page, unchanged.
  const loading = !coverageQuery.data && !coverageQuery.isError
  const notConnected = !!coverageQuery.data && !coverageQuery.data.account.connected

  return (
    <main className="mx-auto flex max-w-[1240px] flex-col gap-6 px-4 py-6 sm:px-6">
      <SecurityHeader
        scan={view.scan}
        syncing={syncing}
        canSync={role !== null && CAN_SYNC.includes(role)}
        blockedReason={syncBlockedReason}
        onSync={handleSync}
        altAction={loading ? <HeaderActionLoading /> : notConnected ? <ConnectAwsHeaderButton /> : undefined}
      />
      {loading ? <NotConnectedLoading tiles={4} /> : notConnected ? (<>
        <UnmeasuredSecurityTiles />
        <NotConnectedCard />
        <BottomLinks />
      </>) : (<>
      <StatusBanner banner={view.banner} notChecked={view.notChecked} />
      <SecurityTiles
        tiles={view.tiles}
        anomaliesError={anomaliesQuery.isError}
        onRetryScore={() => scoreQuery.refetch()}
        onRetryAnomalies={() => anomaliesQuery.refetch()}
      />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <FindingsList view={view} role={role} orgId={orgId} />
        <div className="flex min-w-0 flex-col gap-6">
          <ScoreTrend trend={view.trend} />
          <SecurityChecked lines={view.checked} />
          <Frameworks
            view={view.frameworks}
            role={role}
            starting={evaluation.starting}
            problems={evaluation.problems}
            holdReasons={evaluation.holdReasons}
            planHoldReason={plan.holdReasonFor('enterprise')}
            cardHoldReason={holdReasonOf402(frameworksQuery.error) ?? plan.holdReasonFor('enterprise')}
            onStart={evaluation.start}
          />
        </div>
      </div>
      <BottomLinks />
      </>)}
    </main>
  )
}
