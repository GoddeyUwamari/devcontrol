/**
 * The Dashboard's one "Analysis notes" line under the cost opportunity (PR A,
 * design §5). Each part comes from a live source the Cost Optimization page
 * already reads, in that page's own wording, and is left out when its data is
 * missing (never "0 resources couldn't be fully checked"):
 *
 * 1. "N resources couldn't be fully checked": the latest run's
 *    unknown_resource_count (deriveCostScanState), only for a finished run.
 * 2. Log groups below the reporting floor: the latest run's unused CloudWatch
 *    log group check (logGroupsBelowFloorLine).
 * 3. "N active cost checks across M service categories": the optimization
 *    rules catalog summary (implementedCount; categories with implementedCount > 0).
 * 4. The last analysis time and source, with "didn't finish" for a failed or
 *    interrupted run (Cost Optimization's Last analysis line).
 *
 * Pure and in its own module (a Next.js page may export only its component).
 */
import { formatDistance } from 'date-fns'
import type { CostAnalysisRun, OptimizationRuleSummary } from '@/lib/services/cost-recommendations.service'
import type { CostScanState } from '../cost-optimization/costScanState'
import { resourcesNotFullyChecked } from '../cost-optimization/costScanBanner'
import { LAST_ANALYSIS, LAST_ANALYSIS_SOURCE } from '../cost-optimization/costOptimizationCopy'
import { logGroupsBelowFloorLine } from '../cost-optimization/logGroupSummary'

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many)

const finished = (key: CostScanState['key']) => key === 'partial' || key.startsWith('completed')

/** "12 active cost checks across 7 service categories", or null without a usable catalog. */
export function activeChecksPart(summary: OptimizationRuleSummary | undefined | null): string | null {
  if (!summary || !Array.isArray(summary.services)) return null
  const checks = summary.implementedCount
  const categories = summary.services.filter((s) => typeof s.implementedCount === 'number' && s.implementedCount > 0).length
  if (!(typeof checks === 'number' && checks > 0) || categories === 0) return null
  return `${checks} active cost ${plural(checks, 'check', 'checks')} across ${categories} service ${plural(categories, 'category', 'categories')}`
}

/** "Last analysis 3 hours ago (scheduled)", "… · didn't finish", or null without a finished time and source. */
export function lastAnalysisPart(scan: Pick<CostScanState, 'key' | 'completedAt' | 'source'>, now: number = Date.now()): string | null {
  if (!scan.completedAt || !scan.source) return null
  const at = new Date(scan.completedAt)
  if (Number.isNaN(at.getTime())) return null
  const problem = scan.key === 'failed' || scan.key === 'interrupted' ? " · didn't finish" : ''
  return `${LAST_ANALYSIS} ${formatDistance(at, now, { addSuffix: true })} (${LAST_ANALYSIS_SOURCE[scan.source]})${problem}`
}

export function analysisNotes(i: {
  scan: CostScanState
  /** The latest run of the 'all' runs list (manual and scheduled), the same run the scan state reads. */
  latestRun: CostAnalysisRun | undefined
  rules: OptimizationRuleSummary | undefined | null
  /** The clock for "3 hours ago"; defaults to the time of the call, as Cost Optimization's formatDistanceToNow. */
  now?: number
}): string[] {
  const parts: string[] = []
  const unchecked = i.scan.uncheckedResources
  if (finished(i.scan.key) && typeof unchecked === 'number' && unchecked > 0) parts.push(resourcesNotFullyChecked(unchecked))
  const belowFloor = finished(i.scan.key) ? logGroupsBelowFloorLine(i.latestRun?.checks) : null
  // One line of " · " parts: the sentence's own full stop goes.
  if (belowFloor) parts.push(belowFloor.replace(/\.$/, ''))
  const checks = activeChecksPart(i.rules)
  if (checks) parts.push(checks)
  const last = lastAnalysisPart(i.scan, i.now)
  if (last) parts.push(last)
  return parts
}
