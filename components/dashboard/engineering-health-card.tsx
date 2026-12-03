import { useQuery } from '@tanstack/react-query'
import { formatDistanceToNow } from 'date-fns'
import { Code2, TrendingUp, TrendingDown } from 'lucide-react'
import { DASHBOARD_ICON_STROKE } from './icon-stroke'
import { useAuth } from '@/lib/contexts/auth-context'
import { usePlan } from '@/lib/hooks/use-plan'
import { PLAN_ENTITLEMENTS } from '@/lib/plan/entitlements'
import { PlanRequiredNotice } from '@/components/plan/plan-required-notice'
import { deploymentsService } from '@/lib/services/deployments.service'
import { doraMetricsService } from '@/lib/services/dora-metrics.service'
import { deploymentStatusDisplay } from '@/lib/deployments/status'
import { Num } from '@/components/ui/typography'

interface DoraRow {
  label: string
  value: string
  /** Demo-only decorative delta — never populated in real mode. */
  delta?: { direction: 'up' | 'down'; label: string; good: boolean }
}

interface EngineeringHealthCardProps {
  isDemoActive: boolean
  doraRows: DoraRow[]
}

const WINDOW = '30d'
export const WINDOW_LABEL = 'Last 30 days'
/** D2's form, opened on the Deployments page (lib/navigation-config.ts uses the same path). */
export const RECORD_DEPLOYMENT_HREF = '/deployments?record=1'

/**
 * Real mode reads the organization's own deployment records through the same
 * two endpoints the Deployments and DORA pages use, over the last 30 days:
 * deployment frequency and change failure rate from GET /api/metrics/dora, the
 * last finished deployment from GET /api/deployments/stats. Lead time and
 * time to restore are not tracked and are never estimated. A value that has
 * not loaded, or could not be, is a dash -- never a zero. Deployments with no
 * finished outcome (anything but success / failed) are never counted as
 * finished; when any were recorded in the window the card says how many
 * (d3-build.md §1.7, D3-D4). DevControl records deployments; it does not run
 * them, so the empty state offers the "Record a deployment" form.
 * Demo mode keeps the existing demonstration metrics, laid out as a compact
 * 4-up stat grid.
 *
 * DORA metrics (deployment frequency, change failure rate) are on the plan in
 * PLAN_ENTITLEMENTS.doraMetrics. Below it those two figures are replaced by
 * the upgrade state and GET /api/metrics/dora is never requested; the last
 * deploy, from GET /api/deployments/stats, is shown on every plan. Until the
 * plan is known the DORA figures are not requested either.
 */
/**
 * The card's data, shared with the Dashboard's "Across DevControl" DORA metrics row (PR A):
 * the same two queries under the same organization-keyed cache entries, so the row and the
 * card never compute the figures twice or differently.
 */
export function useEngineeringHealth(isDemoActive: boolean) {
  const { organization } = useAuth()
  const plan = usePlan()
  const doraOnPlan = plan.hasEntitlement('doraMetrics')
  const planRequired = !isDemoActive && plan.lacksEntitlement('doraMetrics')
  const statsEnabled = !isDemoActive && !!organization?.id
  const doraEnabled = statsEnabled && doraOnPlan

  // Keyed by organization, like every tenant-data query on the dashboard, so
  // one organization's cached values can never be shown to another.
  const dora = useQuery({
    queryKey: ['engineering-health-dora', organization?.id, WINDOW],
    queryFn: () => doraMetricsService.getDORAMetrics({ dateRange: WINDOW }),
    enabled: doraEnabled,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const stats = useQuery({
    queryKey: ['engineering-health-deployment-stats', organization?.id, WINDOW],
    queryFn: () => deploymentsService.getStats({ dateRange: WINDOW }),
    enabled: statsEnabled,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  })

  const doraData = dora.data?.success ? dora.data.data : undefined
  const statsData = stats.data
  const failed = plan.status === 'error' || (doraOnPlan && dora.isError && !doraData) || (stats.isError && !statsData)
  // Below the plan the DORA figures are not part of the card, so the last deploy alone completes it.
  const loaded = !!statsData && (planRequired || !!doraData)
  // Known to have no deployment at all -- only ever from a loaded answer.
  const noneRecorded = statsData?.organization_has_deployments === false

  // Formatted exactly as the DORA page formats them: one decimal, "/day" and "%".
  const frequency = doraData?.deploymentFrequency.value
  const failureRate = doraData?.changeFailureRate.value
  const lastDeployment = statsData?.last_deployment ?? null
  // Rows in the window with no finished outcome: 'deploying' and any other status (D3-D2).
  const withoutResult = statsData ? Math.max(0, statsData.total - statsData.success - statsData.failed) : 0
  const realRows = [
    {
      key: 'deploys-per-day',
      label: 'Deployment frequency',
      value: typeof frequency === 'number' ? `${frequency.toFixed(1)}/day` : '—',
      // Nothing finished: the value is a dash, so no measured "0 successful" under it.
      sub: doraData && doraData.deployments.finished > 0
        ? `${doraData.deployments.successful} successful · ${WINDOW_LABEL.toLowerCase()}`
        : WINDOW_LABEL,
    },
    {
      key: 'change-failure-rate',
      label: 'Change failure rate',
      value: typeof failureRate === 'number' ? `${failureRate.toFixed(1)}%` : '—',
      sub: !doraData
        ? WINDOW_LABEL
        : doraData.deployments.finished > 0
          ? `${doraData.deployments.failed} of ${doraData.deployments.finished} finished failed`
          : 'No finished deployments in this window',
    },
    {
      key: 'last-deploy',
      label: 'Last deploy',
      value: lastDeployment ? formatDistanceToNow(new Date(lastDeployment.deployed_at), { addSuffix: true }) : '—',
      sub: lastDeployment
        ? deploymentStatusDisplay(lastDeployment.status, null).label
        : statsData ? 'No finished deployment recorded' : '',
    },
  ]
  // The latest finished deployment succeeded (the Dashboard's DORA row pill, launch fix 5): only a loaded 'success'.
  const lastDeploySucceeded = lastDeployment?.status === 'success'
  return { planRequired, failed, loaded, noneRecorded, withoutResult, realRows, lastDeploySucceeded }
}

export function EngineeringHealthCard({ isDemoActive, doraRows }: EngineeringHealthCardProps) {
  const { planRequired, failed, loaded, noneRecorded, withoutResult, realRows } = useEngineeringHealth(isDemoActive)

  return (
    // Real mode is a short card, so it keeps its own compact height instead
    // of stretching to Recent Activity's; demo mode fills the row.
    <div className={`bg-[var(--surface-2)] rounded-2xl border border-border p-5 ${isDemoActive ? 'h-full' : 'self-start'}`} data-testid="engineering-health-card">
      <div className={`flex items-center flex-wrap justify-between gap-x-3 gap-y-1 ${isDemoActive ? 'mb-4' : 'mb-3'}`}>
        <div className="flex items-center gap-2.5">
          <Code2 size={17} strokeWidth={DASHBOARD_ICON_STROKE} style={{ color: 'var(--text-accent)' }} />
          <h3 className="text-section text-ink">Engineering Health</h3>
        </div>
        <a href="/app/dora-metrics" className="text-label font-semibold no-underline flex items-center gap-1 whitespace-nowrap" style={{ color: 'var(--text-accent)' }}>
          View details →
        </a>
      </div>

      {isDemoActive ? (
        <div className="grid grid-cols-2 gap-4">
          {doraRows.map(({ label, value, delta }) => {
            const DeltaIcon = delta?.direction === 'up' ? TrendingUp : TrendingDown
            return (
              <div key={label}>
                <div className="text-section text-ink leading-none mb-1.5"><Num>{value}</Num></div>
                <p className="text-label font-normal text-ink-muted leading-snug mb-1.5">{label}</p>
                {delta && (
                  <div className="flex items-center gap-1" style={{ color: delta.good ? 'var(--text-success)' : 'var(--text-danger)' }}>
                    <DeltaIcon size={12} />
                    <span className="text-label font-semibold">{delta.label}</span>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : noneRecorded ? (
        <p className="text-ui text-ink-muted leading-relaxed m-0" data-testid="engineering-health-empty">
          No deployments recorded ·{' '}
          <a href={RECORD_DEPLOYMENT_HREF} className="font-semibold no-underline whitespace-nowrap" style={{ color: 'var(--text-accent)' }} data-testid="engineering-health-record">
            Record a deployment →
          </a>
        </p>
      ) : (
        <div data-testid="engineering-health-metrics" data-state={failed ? 'error' : loaded ? 'loaded' : 'loading'}>
          <div className="grid grid-cols-3 gap-4">
            {planRequired && (
              <PlanRequiredNotice requiredTier={PLAN_ENTITLEMENTS.doraMetrics} testId="engineering-health-plan" className="col-span-2" />
            )}
            {realRows.filter(({ key }) => !planRequired || key === 'last-deploy').map(({ key, label, value, sub }) => (
              <div key={key} data-testid={`engineering-health-${key}`}>
                <div className="text-section text-ink leading-none mb-1.5"><Num>{value}</Num></div>
                <p className="text-label font-normal text-ink-muted leading-snug m-0">{label}</p>
                {sub && <p className="text-label font-normal text-ink-muted leading-snug m-0 mt-0.5">{sub}</p>}
              </div>
            ))}
          </div>
          {withoutResult > 0 && (
            <p className="text-meta text-ink-muted leading-relaxed m-0 mt-3" data-testid="engineering-health-without-result">
              {withoutResult} {withoutResult === 1 ? 'deployment' : 'deployments'} recorded without a result · {WINDOW_LABEL.toLowerCase()}
            </p>
          )}
          {(!planRequired || failed) && (
            <p className={`text-meta text-ink-muted leading-relaxed m-0 ${withoutResult > 0 ? 'mt-1' : 'mt-3'}`} data-testid="engineering-health-note">
              {failed ? 'Deployment metrics could not be loaded. ' : ''}{planRequired ? '' : 'Lead time and time to restore: not tracked'}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
