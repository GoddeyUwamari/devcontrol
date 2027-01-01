import type { CostAnalysisCheck } from '@/lib/services/cost-recommendations.service'
import { rightsizingRunClass } from '@/lib/ec2-rightsizing-run'
import type { EmptyGap, NoRecommendation } from './rightsizingCopy'

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0
type Checks = readonly CostAnalysisCheck[] | null | undefined

const recordOf = (checks: Checks) => checks?.find((check) => check.rule_id === 'ec2_rightsizing' || check.issue === 'EC2 Rightsizing')?.ec2_rightsizing

/** The two counts of a run that read AWS's records; null when either is missing or unreadable (never taken as 0). No instances: nothing to count. */
function countsOf(checks: Checks): NoRecommendation | null {
  const record = recordOf(checks)
  if (record?.state === 'no_instances') return { tooNew: 0, notCovered: 0 }
  const tooNew = record?.excluded?.too_new
  const notCovered = record?.not_flagged?.no_recommendation
  return isCount(tooNew) && isCount(notCovered) ? { tooNew, notCovered } : null
}

/** The run's instances AWS has no recommendation for, by the two reasons it records; null when there are none, they aren't readable, or AWS's records weren't read in full. */
export function noRecommendationOf(checks: Checks): NoRecommendation | null {
  const counts = rightsizingRunClass(checks) === 'ran' ? countsOf(checks) : null
  return counts && counts.tooNew + counts.notCovered > 0 ? counts : null
}

/**
 * What a run that completed every check and found nothing new can conclude, by its EC2 rightsizing check:
 *   null        every check passed, as without that check
 *   EmptyGap    something wasn't checked, and the page says what
 *   'unproven'  the run doesn't say whether it was checked, or its counts are missing or unreadable (ON-8 review, L-2): no conclusion
 */
export function emptyGapOf(checks: Checks): EmptyGap | 'unproven' | null {
  switch (rightsizingRunClass(checks)) {
    case 'not_read': return { kind: 'not_read' }
    case 'incomplete': return { kind: 'still_analysing' }
    case 'ran': {
      if (!countsOf(checks)) return 'unproven'
      const missing = noRecommendationOf(checks)
      return missing && { kind: 'no_recommendation', ...missing }
    }
    // A failed check makes the run partial, so this is never asked; no conclusion if it is.
    case 'failed': case 'unproven': return 'unproven'
    case null: return null
  }
}
