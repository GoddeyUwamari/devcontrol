'use client'

/**
 * /anomalies (Anomalies PR-2, mock-v3).
 *
 *   plan loading / error         the app's plan states
 *   below Pro                    today's page (its plan lock), unchanged: no
 *                                /api/cost-anomalies request is made
 *   Pro: GET /api/cost-anomalies
 *     503 NOT_ENABLED (flag off) today's production page, unchanged
 *                                (LegacyAnomaliesPage)
 *     402 TIER_REQUIRED          today's plan lock, with the server's gate
 *     other failure              header + "Couldn't load" with Try again
 *     answered, no AWS account   header + the shared not-connected card
 *     answered                   the new page (AnomaliesView)
 */
import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { usePlan } from '@/lib/hooks/use-plan'
import { useAuth } from '@/lib/contexts/auth-context'
import { PlanLoadingState, WorkspaceLoadError } from '@/components/plan/plan-status'
import { tierRequiredOf } from '@/lib/plan/tier-required'
import awsAccountsService from '@/lib/services/aws-accounts.service'
import { NotConnectedCard } from '@/components/aws/not-connected'
import costAnomaliesService, { isNotEnabled } from '@/lib/services/cost-anomalies.service'
import LegacyAnomaliesPage from './LegacyAnomaliesPage'
import { connectedAccountKeyOf } from './anomalies-model'
import { AnomaliesView, listKey } from './components/AnomaliesView'

function Header() {
  return (
    <div className="mb-5">
      <h1 className="m-0 mb-1 text-title font-semibold tracking-[-0.01em] text-ink">Anomaly Detection</h1>
      <p className="m-0 text-ui leading-[1.5] text-ink-muted">Unusual daily AWS spend, by service, from your measured data</p>
    </div>
  )
}

const FRAME = 'mx-auto box-border min-h-screen max-w-[1320px] bg-[var(--app-page-bg)] px-4 pb-8 pt-6 md:px-14 md:pb-14 md:pt-9'

export default function AnomaliesPage() {
  const plan = usePlan()
  // Only a known Pro-or-above plan asks the API; unknown is never treated as free.
  const isPro = plan.isKnown && plan.isPro
  // Copy bundle item 4: both organization-scoped queries are keyed by the organization's id, the dashboard's keys
  // (['aws-accounts', orgId], ['cost-anomalies', 'list', orgId]), so a switch never shows the previous one's answer.
  const orgId = useAuth().organization?.id ?? null

  // The dashboard's query and cache entry (organization-keyed); invalidating ['aws-accounts'] still reaches it.
  const { data: awsAccounts, isError: accountsError } = useQuery({
    queryKey: ['aws-accounts', orgId],
    queryFn: awsAccountsService.getAccountsAndConnection,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    enabled: plan.isKnown && orgId !== null,
  })

  const list = useQuery({
    queryKey: listKey(orgId),
    queryFn: costAnomaliesService.list,
    enabled: isPro && orgId !== null,
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  })

  const accounts = useMemo(() => {
    const rows = awsAccounts?.accounts ?? []
    const connected = awsAccounts?.connection === 'connected' ? rows.find((a) => a.status === 'active') ?? null : null
    const connectedAccountId = connectedAccountKeyOf(list.data?.coverage, connected?.account_id ?? null)
    const nicknames = new Map(rows.map((a) => [a.account_id, a.nickname] as const))
    if (connected && connectedAccountId !== null) nicknames.set(connectedAccountId, connected.nickname)
    return { nicknames, connectedAccountId }
  }, [awsAccounts, list.data])

  if (plan.status === 'loading') return <PlanLoadingState />
  if (plan.status === 'error') return <WorkspaceLoadError onRetry={plan.retry} />
  // Below Pro: today's page decides everything (lock, not-connected), exactly as before.
  if (!isPro) return <LegacyAnomaliesPage />

  if (list.isError && isNotEnabled(list.error)) return <LegacyAnomaliesPage />
  const required = list.isError ? tierRequiredOf(list.error) : null
  if (required) return <LegacyAnomaliesPage tierRequired={required} />

  const connectionLoading = awsAccounts === undefined && !accountsError
  if (orgId === null || list.isLoading || connectionLoading) return <PlanLoadingState />

  if (list.isError || !list.data) {
    return (
      <div className={FRAME}>
        <Header />
        <section role="alert" className="rounded-xl border border-[#E2E8F0] bg-white px-6 py-[22px]" data-testid="anomalies-error">
          <p className="m-0 mb-1 text-ui font-semibold text-ink">Couldn&apos;t load anomalies</p>
          <p className="m-0 mb-3 text-meta text-ink-muted">The request didn&apos;t complete. Nothing was changed.</p>
          <button type="button" onClick={() => list.refetch()} className="min-h-11 cursor-pointer rounded-lg border border-[#E2E8F0] bg-white px-4 text-meta font-medium text-slate-700 hover:bg-[#F8FAFC]">
            Try again
          </button>
        </section>
      </div>
    )
  }

  if (awsAccounts?.connection === 'not_connected') {
    return (
      <div className={FRAME}>
        <Header />
        <NotConnectedCard />
      </div>
    )
  }

  return <AnomaliesView list={list.data} accounts={accounts} />
}
