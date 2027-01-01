import type { CostAnalysisCheck } from '@/lib/services/cost-recommendations.service'
import { rightsizingRunClass } from '@/lib/ec2-rightsizing-run'
import type { EmptyGap, NoRecommendation } from './rightsizingCopy'

const countOf = (value: unknown) => (typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0)

/** The run's instances AWS has no recommendation for, by the two reasons it records; null when there are none, or AWS's records weren't read in full. */
export function noRecommendationOf(checks: readonly CostAnalysisCheck[] | null | undefined): NoRecommendation | null {
  if (!checks || rightsizingRunClass(checks) !== 'ran') return null
  const counts = checks.find((check) => check.rule_id === 'ec2_rightsizing' || check.issue === 'EC2 Rightsizing')?.ec2_rightsizing
  const tooNew = countOf(counts?.excluded?.too_new)
  const notCovered = countOf(counts?.not_flagged?.no_recommendation)
  return tooNew + notCovered > 0 ? { tooNew, notCovered } : null
}

/**
 * What a run that completed every check and found nothing new can conclude, by its EC2 rightsizing check:
 *   null        every check passed, as without that check
 *   EmptyGap    something wasn't checked, and the page says what
 *   'unproven'  the run doesn't say whether it was checked: no conclusion
 */
export function emptyGapOf(checks: readonly CostAnalysisCheck[] | null | undefined): EmptyGap | 'unproven' | null {
  switch (rightsizingRunClass(checks)) {
    case 'not_read': return { kind: 'not_read' }
    case 'incomplete': return { kind: 'still_analysing' }
    case 'ran': {
      const missing = noRecommendationOf(checks)
      return missing && { kind: 'no_recommendation', ...missing }
    }
    // A failed check makes the run partial, so this is never asked; no conclusion if it is.
    case 'failed': case 'unproven': return 'unproven'
    case null: return null
  }
}
