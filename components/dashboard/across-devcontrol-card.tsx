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
import { complianceRowChip, complianceRowFacts, type ComplianceFact, COMPLIANCE_HREF, DORA_METRICS_HREF, doraRowChip, doraRowText, MONITORING_HREF, monitoringRowParts } from '@/app/(app)/dashboard/acrossDevControl'
import { UNAVAILABLE } from '@/app/(app)/dashboard/dashboardCompliance'

export const ACROSS_DEVCONTROL_TITLE = 'Across DevControl'
export const DORA_METRICS_TITLE = 'DORA metrics'

const CHIP_TONE: Record<'success' | 'warning' | 'danger', { color: string; className: string }> = {
  success: { color: 'var(--app-color-ink-success-strong)', className: 'bg-[var(--bg-success)]' },
  warning: { color: 'var(--app-color-ink-warning-strong)', className: 'bg-[var(--bg-warning)]' },
  danger: { color: 'var(--app-color-ink-danger-strong)', className: 'bg-[var(--bg-danger)]' },
}

/**
 * One row as the mock lays it out: icon, small category label and title; the summary;
 * a status chip where the row has one; the arrow link. Desktop: three columns. Phone:
 * the summary under the title, the chip and arrow on the right.
 */
function Row({ icon: Icon, category, title, href, linkLabel, testId, demo = false, chip, children }: {
  icon: LucideIcon
  category: string
  title: string
  href: string
  linkLabel: string
  testId: string
  demo?: boolean
  chip?: { label: string; tone: 'success' | 'warning' | 'danger' } | null
  children: ReactNode
}) {
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[200px_minmax(0,1fr)_auto] gap-x-4 gap-y-1 items-center py-3.5 border-b border-border last:border-b-0" data-testid={testId}>
      <div className="flex items-center gap-2.5 min-w-0 col-start-1 row-start-1">
        <span className="w-[30px] h-[30px] rounded-lg flex items-center justify-center shrink-0 bg-violet-100">
          <Icon size={16} strokeWidth={DASHBOARD_ICON_STROKE} aria-hidden="true" className="text-ink-accent" />
        </span>
        <div className="flex flex-col min-w-0">
          <span className="hidden sm:block text-label uppercase tracking-[0.06em] text-ink-muted" data-testid={`${testId}-category`}>{category}</span>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-ui font-semibold text-ink m-0">{title}</h3>
            {demo && <DemoTag />}
          </div>
        </div>
      </div>
      <div className="col-span-2 row-start-2 pl-10 sm:pl-0 sm:col-span-1 sm:col-start-2 sm:row-start-1 min-w-0 text-meta text-ink-muted leading-snug" data-testid={`${testId}-status`}>{children}</div>
      <div className="col-start-2 row-start-1 sm:col-start-3 flex items-center gap-2.5 justify-self-end">
        {chip && (
          <span className={`text-label font-semibold px-2 py-0.5 rounded-full whitespace-nowrap ${CHIP_TONE[chip.tone].className}`} style={{ color: CHIP_TONE[chip.tone].color }} data-testid={`${testId}-chip`}>
            {chip.label}
          </span>
        )}
        <Link href={href} className="text-ui font-semibold no-underline whitespace-nowrap inline-flex items-center justify-center min-h-11 min-w-6" style={{ color: 'var(--text-accent)' }} aria-label={linkLabel}>
          →
        </Link>
      </div>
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
  const { text, chip } = monitoringRowParts(view)
  return (
    <Row icon={Activity} category="Observability" title="Monitoring" href={MONITORING_HREF} linkLabel="Open monitoring" testId="across-monitoring" chip={chip}>
      <div ref={ref} data-state={view.kind === 'line' ? view.line : 'results'}>{text}</div>
    </Row>
  )
}

/** DORA metrics (renamed from Engineering health): the plan-required state below Pro, where GET /api/metrics/dora is never requested. */
function DoraRow({ isDemoActive, demoText }: { isDemoActive: boolean; demoText: string | null }) {
  const { planRequired, failed, loaded, noneRecorded, realRows, lastDeploySucceeded } = useEngineeringHealth(isDemoActive)
  const chip = doraRowChip({ isDemoActive, loaded, failed, lastDeploySucceeded })
  const figures = doraRowText(realRows, planRequired, chip !== null)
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
    <Row icon={Rocket} category="DevOps" title={DORA_METRICS_TITLE} href={DORA_METRICS_HREF} linkLabel="Open DORA metrics" testId="across-dora" demo={isDemoActive} chip={chip}>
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
  /** The configured custom frameworks' count (real mode): "N custom framework(s)" when above 0. */
  customFrameworksCount?: number | null
  /** The resource-compliance High count (real mode, loaded): the row's red "N High" pill when above 0 (launch fix 5). Omitted: no pill. */
  highCount?: number | null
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
  // The mock's one summary line: "Resource compliance … · SOC 2 readiness: … · N custom framework(s)",
  // from the same facts and states (a loading fact keeps its skeleton, a failed one "Unavailable").
  const byKey = Object.fromEntries(facts.map((f) => [f.key, f])) as Record<ComplianceFact['key'], ComplianceFact>
  const count = props.customFrameworksCount
  const countText = !props.customFrameworksError && typeof count === 'number' && count > 0 ? `${count} custom framework${count === 1 ? '' : 's'}` : null
  const parts: Array<{ fact: ComplianceFact; label: string | null; text: string | null }> = [
    { fact: byKey['resource-compliance'], label: 'Resource compliance', text: byKey['resource-compliance'].text },
    { fact: byKey.soc2, label: 'SOC 2 readiness:', text: byKey.soc2.text },
    { fact: byKey['custom-frameworks'], label: countText && byKey['custom-frameworks'].text !== null ? null : 'Custom frameworks:', text: byKey['custom-frameworks'].text === null ? null : countText ?? byKey['custom-frameworks'].text },
  ]
  return (
    <Row icon={ListChecks} category="Security" title="Compliance" href={COMPLIANCE_HREF} linkLabel="Open compliance" testId="across-compliance" demo={props.demo} chip={props.demo ? null : complianceRowChip(props.highCount)}>
      <p className="m-0">
        {parts.map(({ fact, label, text }, i) => (
          <span key={fact.key}>
            {i > 0 && <span aria-hidden="true"> · </span>}
            <span data-testid={`across-compliance-${fact.key}`}>
              {label && <span className="font-medium text-ink">{label}</span>}
              {label && text !== null && ' '}
              {text === null ? <Skeleton className="h-3 w-24 inline-block align-middle" /> : <span>{text}</span>}
            </span>
          </span>
        ))}
      </p>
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
  customFrameworksCount?: number | null
  /** Resource compliance's High count, once loaded (null while loading, failed or not reported). */
  complianceHighCount?: number | null
}) {
  // The mock: the section label outside the card, then one card of rows.
  return (
    <section className="mb-6 flex flex-col gap-3" data-testid="across-devcontrol" aria-labelledby="across-devcontrol-title">
      <h2 id="across-devcontrol-title" className="text-label uppercase tracking-[0.08em] text-ink-muted m-0">{ACROSS_DEVCONTROL_TITLE}</h2>
      <ul className="list-none m-0 px-5 py-1.5 bg-[var(--surface-2)] rounded-2xl border border-border">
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
          customFrameworksCount={props.customFrameworksCount}
          highCount={props.complianceHighCount}
          demo={props.isDemoActive}
        />
      </ul>
    </section>
  )
}
