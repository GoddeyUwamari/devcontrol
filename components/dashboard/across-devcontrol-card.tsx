'use client'

import { useEffect, type ReactNode } from 'react'
import Link from 'next/link'
import { Activity, ListChecks, Rocket, type LucideIcon } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { Skeleton } from '@/components/ui/skeleton'
import { PlanRequiredNotice } from '@/components/plan/plan-required-notice'
import { PLAN_ENTITLEMENTS } from '@/lib/plan/entitlements'
import { useInViewOnce, useResourceChecks } from '@/lib/hooks/useResourceChecks'
import { resourceChecksView } from './resource-checks-section'
import { RECORD_DEPLOYMENT_HREF, useEngineeringHealth } from './engineering-health-card'
import { DemoTag } from './demo-tag'
import { complianceRowFacts, COMPLIANCE_HREF, DORA_METRICS_HREF, doraRowText, MONITORING_HREF, monitoringRowText } from '@/app/(app)/dashboard/acrossDevControl'
import { UNAVAILABLE } from '@/app/(app)/dashboard/dashboardCompliance'

export const ACROSS_DEVCONTROL_TITLE = 'Across DevControl'
export const DORA_METRICS_TITLE = 'DORA metrics'

function Row({ icon: Icon, title, href, linkLabel, testId, demo = false, children }: {
  icon: LucideIcon
  title: string
  href: string
  linkLabel: string
  testId: string
  demo?: boolean
  children: ReactNode
}) {
  return (
    <li className="flex items-start gap-3 py-3 border-b border-border last:border-b-0" data-testid={testId}>
      <span className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 bg-[var(--bg-accent)]">
        <Icon size={15} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" style={{ color: 'var(--text-accent)' }} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-ui font-semibold text-ink m-0">{title}</h3>
          {demo && <DemoTag />}
        </div>
        <div className="text-meta text-ink-muted leading-snug mt-0.5" data-testid={`${testId}-status`}>{children}</div>
      </div>
      <Link href={href} className="text-label font-semibold no-underline whitespace-nowrap shrink-0 py-1" style={{ color: 'var(--text-accent)' }} aria-label={linkLabel}>
        Open →
      </Link>
    </li>
  )
}

/**
 * Monitoring: the resource checks, requested only once the row scrolls into view (watched
 * only after the sections above have loaded, so their skeletons cannot pull it into view),
 * at the same cache entry as /admin/monitoring. Not in demo mode (no check results are invented).
 */
function MonitoringRow({ organizationId, aboveLoaded, onCapturedAt }: {
  organizationId: string | null | undefined
  aboveLoaded: boolean
  onCapturedAt?: (capturedAtMs: number | null) => void
}) {
  const [ref, inView] = useInViewOnce<HTMLDivElement>(aboveLoaded)
  const state = useResourceChecks(inView, organizationId)
  const view = resourceChecksView(state)
  const capturedAtMs = view.kind === 'results' && view.capturedAt ? view.capturedAt.getTime() : null
  useEffect(() => { onCapturedAt?.(capturedAtMs) }, [capturedAtMs, onCapturedAt])
  return (
    <Row icon={Activity} title="Monitoring" href={MONITORING_HREF} linkLabel="Open monitoring" testId="across-monitoring">
      <div ref={ref} data-state={view.kind === 'line' ? view.line : 'results'}>{monitoringRowText(view)}</div>
    </Row>
  )
}

/** DORA metrics (renamed from Engineering health): the plan-required state below Pro, where GET /api/metrics/dora is never requested. */
function DoraRow({ isDemoActive, demoText }: { isDemoActive: boolean; demoText: string | null }) {
  const { planRequired, failed, loaded, noneRecorded, realRows } = useEngineeringHealth(isDemoActive)
  const figures = doraRowText(realRows, planRequired)
  let status: ReactNode
  if (isDemoActive) status = demoText
  else if (noneRecorded) {
    status = (
      <span data-testid="across-dora-empty">
        No deployments recorded ·{' '}
        <Link href={RECORD_DEPLOYMENT_HREF} className="font-semibold no-underline whitespace-nowrap" style={{ color: 'var(--text-accent)' }} data-testid="across-dora-record">
          Record a deployment →
        </Link>
      </span>
    )
  } else if (failed) status = 'Deployment metrics could not be loaded'
  else if (!loaded) status = 'Loading…'
  else status = figures ?? 'No finished deployment recorded'
  return (
    <Row icon={Rocket} title={DORA_METRICS_TITLE} href={DORA_METRICS_HREF} linkLabel="Open DORA metrics" testId="across-dora" demo={isDemoActive}>
      {planRequired && <PlanRequiredNotice requiredTier={PLAN_ENTITLEMENTS.doraMetrics} testId="across-dora-plan" className="mb-1" />}
      <span data-state={isDemoActive ? 'demo' : noneRecorded ? 'none' : failed ? 'error' : loaded ? 'loaded' : 'loading'}>{status}</span>
    </Row>
  )
}

/** The Compliance row (exported for the Security page's regression test, app/(app)/security/__tests__/page.test.tsx). */
export function ComplianceRow(props: {
  soc2Subtext: string
  soc2Loading: boolean
  soc2Error: boolean
  resourceComplianceStatus: string
  resourceComplianceLoading: boolean
  customFrameworksSubtext: string
  customFrameworksLoading: boolean
  customFrameworksError: boolean
  demo: boolean
}) {
  // A failed request is "Unavailable", never that fact's empty or not-evaluated text.
  const facts = complianceRowFacts({
    soc2Text: props.soc2Error ? UNAVAILABLE : props.soc2Subtext,
    soc2Loading: props.soc2Loading,
    resourceComplianceText: props.resourceComplianceStatus,
    resourceComplianceLoading: props.resourceComplianceLoading,
    customFrameworksText: props.customFrameworksError ? UNAVAILABLE : props.customFrameworksSubtext,
    customFrameworksLoading: props.customFrameworksLoading,
  })
  return (
    <Row icon={ListChecks} title="Compliance" href={COMPLIANCE_HREF} linkLabel="Open compliance" testId="across-compliance" demo={props.demo}>
      <ul className="list-none m-0 p-0 flex flex-col gap-0.5">
        {facts.map((fact) => (
          <li key={fact.key} className="flex flex-wrap items-center gap-x-1" data-testid={`across-compliance-${fact.key}`}>
            <span className="font-medium text-ink">{fact.label}:</span>
            {fact.text === null ? <Skeleton className="h-3 w-24 inline-block" /> : <span>{fact.text}</span>}
          </li>
        ))}
      </ul>
    </Row>
  )
}

/**
 * Across DevControl (PR A, design §7): one card of compact rows, live status
 * only (never a site map): Monitoring, DORA metrics and Compliance.
 */
export function AcrossDevControlCard(props: {
  isDemoActive: boolean
  organizationId: string | null | undefined
  /** False while sections above are still loading and can still move the Monitoring row. */
  aboveLoaded: boolean
  onCapturedAt?: (capturedAtMs: number | null) => void
  /** Demo only: the sample DORA figures' line. */
  demoDoraText?: string | null
  soc2Subtext: string
  soc2Loading: boolean
  soc2Error: boolean
  resourceComplianceStatus: string
  resourceComplianceLoading: boolean
  customFrameworksSubtext: string
  customFrameworksLoading: boolean
  customFrameworksError: boolean
}) {
  return (
    <section className="bg-[var(--surface-2)] rounded-2xl border border-border p-5 mb-6" data-testid="across-devcontrol" aria-labelledby="across-devcontrol-title">
      <h2 id="across-devcontrol-title" className="text-section text-ink m-0 mb-1">{ACROSS_DEVCONTROL_TITLE}</h2>
      <ul className="list-none m-0 p-0">
        {!props.isDemoActive && <MonitoringRow organizationId={props.organizationId} aboveLoaded={props.aboveLoaded} onCapturedAt={props.onCapturedAt} />}
        <DoraRow isDemoActive={props.isDemoActive} demoText={props.demoDoraText ?? null} />
        <ComplianceRow
          soc2Subtext={props.soc2Subtext}
          soc2Loading={props.soc2Loading}
          soc2Error={props.soc2Error}
          resourceComplianceStatus={props.resourceComplianceStatus}
          resourceComplianceLoading={props.resourceComplianceLoading}
          customFrameworksSubtext={props.customFrameworksSubtext}
          customFrameworksLoading={props.customFrameworksLoading}
          customFrameworksError={props.customFrameworksError}
          demo={props.isDemoActive}
        />
      </ul>
    </section>
  )
}
