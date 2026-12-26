/**
 * The Anomalies row of "What this scan covers" and its Data freshness line
 * (dashboard launch fixes item 3; founder rulings Dec 3), from the existing
 * GET /api/cost-anomalies list (costAnomaliesService.list, the Anomalies
 * page's request) and nothing else: no backend change.
 *
 * - Below the plan that includes anomaly detection (the Anomalies page's own
 *   gate: a known plan, Pro or above; or the API's 402): the row, chip
 *   "Not on your plan", "Unusual daily spend by service". No link, no upsell.
 * - Detector off (503 COST_ANOMALIES_NOT_ENABLED): no row and no line, no claim.
 * - Plan unknown, demo, or still loading: no row.
 * - Any other failure: the row with no chip, "Unavailable" (as the Alerts row).
 * - Otherwise the connected account's coverage only (connectedCoverage, as the
 *   Anomalies page header), with the page's own state (pageState):
 *   checked: "Unusual daily AWS spend by service · N services checked, N open · daily"
 *   (Partly checked, plus "Last check didn't finish · …" when a run failed after the last success);
 *   collecting: Partly checked, the history it has and needs;
 *   not checked: no successful run yet; or the latest check was refused because the
 *   amounts are not all in USD (FD-7): the approved text, no counts.
 *   "N open" = open anomaly rows (groups) in the last 30 finished days, as the page's summary.
 * - Freshness: "checked daily · last run <when>", <when> = the latest detection
 *   run's finish time in local time (formatLocalWhen, as the other lines). No line
 *   when that check was refused for its currency: it checked nothing.
 */
import type { AnomalyList } from '@/lib/services/cost-anomalies.service'
import { isNotEnabled, statusOf } from '@/lib/services/cost-anomalies.service'
import { formatLocalWhen } from '@/lib/utils/localTime'
import { connectedCoverage, currencyRefused, finishedThrough, lastFailure, pageState, servicesChecked, summaryOf } from '../anomalies/anomalies-model'
import { COST_CURRENCY_NOT_SHOWN_TEXT, shortDay } from '../costs/cost-display'
import type { ScanCoverageRow } from './scanCoverage'

export const ANOMALIES_LABEL = 'Anomalies'
export const ANOMALIES_NOT_ON_PLAN_LINE = 'Unusual daily spend by service'
export const ANOMALIES_CADENCE = 'daily'

export type AnomalyPlan = 'unknown' | 'included' | 'not_included'

export interface AnomalyCoverage {
  row: ScanCoverageRow | null
  /** The Data freshness line's text, or null for no line. */
  freshness: string | null
}

const NONE: AnomalyCoverage = { row: null, freshness: null }

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

export function anomalyCoverage(i: {
  isDemoActive: boolean
  plan: AnomalyPlan
  list: AnomalyList | undefined
  error: unknown
  connectedAccountId: string | null
  now: number
}): AnomalyCoverage {
  if (i.isDemoActive || i.plan === 'unknown') return NONE
  const row = (status: ScanCoverageRow['status'], lines: string[]): ScanCoverageRow => ({ key: 'anomalies', label: ANOMALIES_LABEL, status, lines })

  if (i.plan === 'not_included' || (i.error && statusOf(i.error) === 402)) {
    return { row: row('not_on_plan', [ANOMALIES_NOT_ON_PLAN_LINE]), freshness: null }
  }
  if (i.error) return isNotEnabled(i.error) ? NONE : { row: row(null, ['Unavailable']), freshness: null }
  if (!i.list) return NONE

  const coverage = connectedCoverage(i.list.coverage, i.connectedAccountId)
  const runs = coverage.map((c) => c.lastDetection?.finishedAt).filter((t): t is string => !!t).sort()
  const lastRun = runs.length ? formatLocalWhen(runs[runs.length - 1], i.now) : null
  const freshness = lastRun ? `checked ${ANOMALIES_CADENCE} · last run ${lastRun}` : null
  const failed = lastFailure(coverage) !== null

  // Refused, not unfinished: earlier results and counts may come from the same amounts.
  if (currencyRefused(coverage)) return { row: row('not_checked', [COST_CURRENCY_NOT_SHOWN_TEXT]), freshness: null }

  const state = pageState(coverage)
  if (state.kind === 'not_checked') {
    return { row: row('not_checked', [failed ? "The last anomaly check didn't finish" : "Anomaly checks haven't run yet"]), freshness }
  }
  if (state.kind === 'collecting') {
    return {
      row: row('partial', [state.startsAround === null
        ? 'Collecting history: no finished days with spend yet'
        : `Collecting history: ${state.historyDays} of ${state.requiredDays} days · checks start around ${shortDay(state.startsAround)}`]),
      freshness,
    }
  }

  const through = finishedThrough(coverage)
  const services = servicesChecked(coverage)
  const open = through && i.connectedAccountId ? summaryOf(i.list.days, i.connectedAccountId, through).openGroups : 0
  const checked = [
    'Unusual daily AWS spend by service',
    [services !== null ? plural(services, 'service checked', 'services checked') : null, `${open} open`].filter(Boolean).join(', '),
    ANOMALIES_CADENCE,
  ].join(' · ')
  return {
    row: row(failed ? 'partial' : 'checked', [checked, ...(failed && through ? [`Last check didn't finish · results through ${shortDay(through)}`] : [])]),
    freshness,
  }
}
