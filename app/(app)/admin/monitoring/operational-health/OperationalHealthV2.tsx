'use client'

import { useState } from 'react'
import { usePlan } from '@/lib/hooks/use-plan'
import { SEE_PLANS } from '@/lib/plan/tier-required'
import { NotConnectedCard } from '@/components/aws/not-connected'
import type { MonitoringRange, PlanInfo } from './observabilityTypes'
import { bannerView, headerView, isNotConnected, monitorView, tilesView, typeCards } from './operationalHealthModel'
import { DEFAULT_RANGE } from './operationalHealthCopy'
import { useOperationalHealthData } from './useOperationalHealthData'
import { explorerTypesInPlan, resourceExplorerEvidence } from './discoveryEvidence'
import { useCheckAgainRole } from './useCheckAgainRole'
import { useCurrentRole } from '@/lib/hooks/use-current-role'
import { canManageBillingRole } from '@/lib/plan/tier-required'
import { useSloSummary } from './useSloSummary'
import { HealthHeader } from './HealthHeader'
import { HealthBanner } from './HealthBanner'
import { HealthTiles } from './HealthTiles'
import { TypeCards } from './TypeCards'
import { WhatWeMonitor } from './WhatWeMonitor'
import { RelatedLinks } from './RelatedLinks'
import { ResourceTable } from './ResourceTable'
import { tableView } from './resourceTableModel'
import { ActiveAlarms } from './ActiveAlarms'
import { alarmsListView } from './alarmsListModel'
import { ResponseTimeChart } from './ResponseTimeChart'
import { responseTimeView } from './responseTimeModel'

/**
 * The Operational Health page (NEXT_PUBLIC_OBSERVABILITY_V2), on every plan. Reads
 * GET /api/observability/resources and /alarms (useOperationalHealthData) and,
 * on Enterprise, GET /api/slos/evaluate once (useSloSummary). Never the legacy
 * /api/cloudwatch/* or /api/prometheus/* routes. O1: the top of the page; O2:
 * the Resource checks table; O3a: the Active alarms list (the same alarms answer
 * and retry as the tile); O3b: the load balancer response-time chart under the table
 * (from the same resources answer; nothing when no load balancer has data).
 */
export default function OperationalHealthV2() {
  const [range, setRange] = useState<MonitoringRange>(DEFAULT_RANGE)
  const { resources, alarms, coverage, busy, refresh, retryAlarms, table, tableSource, setTable } = useOperationalHealthData(range)
  const planHook = usePlan()
  const role = useCurrentRole()
  // D11 (A6): who may go to billing from a held SLO row (the hold reason is the SLO refusal's own).
  const plan: PlanInfo = { status: planHook.status, tier: planHook.tier, canManageBilling: canManageBillingRole(role) }
  const { slo, retry: retrySlo } = useSloSummary(plan)

  // ECS, EKS, DynamoDB and Aurora: whether the home region's Resource Explorer search is proven complete
  // (discoveryEvidence.ts), from the same coverage answer the Services page reads. The banner and table only
  // weigh it when the plan's discovery lists those types.
  const explorer = resourceExplorerEvidence(resources.state === 'ok' && resources.data.status === 'ok' ? resources.data.inventory_capped : null, coverage)
  const explorerForPage = explorerTypesInPlan(plan) ? explorer : null
  // A refused search's fix names Check again for the owner only (the Connect AWS page's rule); the role is read
  // only while that reason can show.
  const checkAgain = useCheckAgainRole(explorerForPage?.state === 'incomplete' && explorerForPage.gap === 'denied')
  // EKS health truth (FD-5 / FD-6): the EKS row's discovery freshness and extended-support note, from the same answer.
  const eksDiscovery = coverage.state === 'ok' ? (coverage.data.eks_discovery ?? null) : null
  const monitor = monitorView(resources, alarms, slo, plan, SEE_PLANS, explorer, checkAgain, eksDiscovery)
  // PR3: no AWS account. No banner; the shared not-connected card sits below the tiles (header, tiles, card, What we
  // monitor, as the other not-connected pages). The header keeps its title and description, the tiles their "—",
  // What we monitor its rows; Active alarms and Resource checks have nothing to list.
  const notConnected = isNotConnected(resources)
  // A new range starts the table at page 1; the search and filter are kept.
  const onRange = (next: MonitoringRange) => {
    setRange(next)
    setTable({ page: 1 })
  }
  return (
    // The app's standard page width and gutters (as Infrastructure and Security), so the pages line up.
    <main data-testid="health-page" className="mx-auto flex max-w-[1320px] flex-col gap-5 px-4 py-6 sm:px-6 sm:py-8 lg:px-14 lg:py-10">
      <HealthHeader view={headerView(resources, alarms)} range={range} onRange={onRange} onRefresh={refresh} busy={busy} notConnected={notConnected} />
      {!notConnected && <HealthBanner banner={bannerView(resources, alarms, explorerForPage)} onRetry={refresh} />}
      <HealthTiles tiles={tilesView(resources, alarms)} onRetry={refresh} onRetryAlarms={retryAlarms} notConnected={notConnected} />
      {notConnected && <NotConnectedCard />}
      {!notConnected && <ActiveAlarms view={alarmsListView(alarms, resources)} onRetry={retryAlarms} />}
      <TypeCards cards={typeCards(resources, explorer)} />
      {!notConnected && <ResourceTable view={tableView(tableSource.source, tableSource.query, undefined, resources, explorerForPage)} query={table} onQuery={setTable} onRetry={refresh} />}
      <ResponseTimeChart view={responseTimeView(resources)} />
      <WhatWeMonitor groups={monitor.groups} planNote={monitor.planNote} seePlans={SEE_PLANS} onRetryAlarms={retryAlarms} onRetrySlo={retrySlo} notConnected={notConnected} />
      <RelatedLinks />
    </main>
  )
}
