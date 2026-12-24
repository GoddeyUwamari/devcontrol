/**
 * The whole result set's check results, tallied, for a GET /api/cloudwatch/metrics page that holds only
 * part of it: the Dashboard's Monitoring row names what couldn't be checked, and a page can't say what
 * the rows beyond it are. Pure.
 *
 * One entry per distinct result, in fleet order, with only what the frontend words a result from
 * (checkResultLabel): the wording stays in one place. Rows left out of healthSummary (countedOnDashboard
 * false: another region or account) are left out here too.
 */
import type { CloudWatchServiceHealth } from './cloudwatch.service'
import { isCouldntCheckRow } from './couldnt-check-row'

export interface CheckResultTally {
  resourceType: CloudWatchServiceHealth['resourceType']
  status: CloudWatchServiceHealth['status']
  monitored: boolean
  /** Whether the row reports an uptime (EC2's status-check path, not its CPU fallback). */
  hasUptime: boolean
  couldntCheck: boolean
  ecs?: { state: string; stateReason: string }
  count: number
}

/**
 * Null when nothing counted couldn't be checked, or when the page already holds every row: the response
 * is then exactly what it was (D4, PB-2: additive, only on failure).
 */
export function partialPageCheckResults(services: CloudWatchServiceHealth[], shown: number): CheckResultTally[] | null {
  if (shown >= services.length) return null
  const counted = services.filter((s) => s.countedOnDashboard !== false)
  if (!counted.some(isCouldntCheckRow)) return null
  const tallies = new Map<string, CheckResultTally>()
  for (const s of counted) {
    const result = {
      resourceType: s.resourceType,
      status: s.status,
      monitored: s.monitored,
      hasUptime: s.uptime !== null,
      couldntCheck: isCouldntCheckRow(s),
      ...(s.ecs ? { ecs: { state: s.ecs.state, stateReason: s.ecs.stateReason } } : {}),
    }
    const key = JSON.stringify(result)
    const tally = tallies.get(key)
    if (tally) tally.count += 1
    else tallies.set(key, { ...result, count: 1 })
  }
  return [...tallies.values()]
}
