import type { CheckFailureReason, CostRunResult } from '@/lib/services/cost-recommendations.service'
import type { ScanBannerTone } from '@/components/ui/scan-status-banner'
import type { AnalysisSource } from './costOptimizationStatus'
import type { CostScanState } from './costScanState'
import { rightsizingStateClass, type RightsizingRunClass } from '@/lib/ec2-rightsizing-run'
import { ONE_CHECK_DIDNT_RUN, RESULTS_MAY_BE_INCOMPLETE, RIGHTSIZING_NOT_RECORDED, rightsizingRunSentence } from './rightsizingCopy'

/**
 * Cost Optimization's scan strings. The page has ONE banner: the result of a
 * "Run cost analysis" run the current user started (founder-locked behaviour,
 * Nov 23, with the Stage A rulings 1-9). Scheduled runs never produce a
 * banner; their failures and gaps show on the "Last analysis" line instead.
 * Every number comes from the run's own record (CostRunResult); nothing here
 * is a literal count.
 */

export const SOURCE_LABEL: Record<AnalysisSource, string> = {
  scheduled: 'Scheduled analysis',
  manual: 'Manual cost analysis',
}

/**
 * The weekly summary email's partial-analysis sentence is pinned to this text
 * (connect-aws/__tests__/weekly-email-health-copy.test.ts). The page itself no
 * longer shows it: a run with gaps is the amber result banner or the Last
 * analysis line.
 */
export const PARTIAL_MESSAGE = "Some cost checks didn't complete, so these results may be incomplete."

export const STATUS_UNAVAILABLE_TITLE = "Couldn't load analysis status"
export const UNAVAILABLE = 'Unavailable'
export const STATS_UNAVAILABLE_NOTE = "Totals couldn't load. This doesn't mean there are no savings."
export const TRY_AGAIN = 'Try again'
/** The result banner's × (the locked mock's label). */
export const CLOSE_BANNER = 'Close'

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many)

// ── The result banner ──

export const RUN_RUNNING = 'Cost analysis running. This can take a few minutes.'
export const RESULT_COMPLETE_TITLE = 'Cost analysis complete'
export const RESULT_GAPS_TITLE = 'Cost analysis completed with gaps'
export const RESULT_FAILED_TITLE = "Cost analysis didn't finish"
export const GAPS_UP_TO_DATE = 'Findings from the completed checks are up to date.'
/** Founder ruling 4: only for a failure known to happen before anything was written (the server says which). */
export const FINDINGS_UNCHANGED = "Your existing findings haven't changed."
export const RESULT_FAILED_FALLBACK = "The analysis didn't complete."
export const NO_NEW_OPPORTUNITIES = 'No new opportunities'
export const NO_OPPORTUNITIES_FOUND = 'No opportunities found'

/** Founder ruling 3. */
export const FAILURE_REASON_TEXT: Record<CheckFailureReason, string> = {
  permissions: 'missing permissions',
  rate_limited: 'AWS rate limiting',
  timeout: 'a timeout',
  too_many_resources: 'too many resources to list',
  error: 'an unexpected error',
}
const REASON_ORDER: readonly CheckFailureReason[] = ['permissions', 'rate_limited', 'timeout', 'too_many_resources', 'error']

export const seeNewOpportunities = (count: number) => `See the new ${plural(count, 'opportunity', 'opportunities')}`

/** "EC2, EBS and RDS": commas, so the names don't run into the sub-line's " · " parts. */
export function serviceList(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** "<M> checks run across EC2, EBS and RDS" (no "across" when no service is known). */
export function checksRunPart(checks: number, services: readonly string[]): string {
  const run = `${checks} check${plural(checks, '', 's')} run`
  return services.length > 0 ? `${run} across ${serviceList(services)}` : run
}

/**
 * Founder ruling 2: one clause per reason, largest count first, at most two,
 * then "and other reasons". `failed` is the run's failed-check count (for a
 * run recorded before reasons existed, the only thing known).
 */
export function couldntRunSentence(failedChecks: CostRunResult['failedChecks'], failed: number): string {
  const groups = [...failedChecks]
    .filter((group) => group.count > 0)
    .sort((a, b) => b.count - a.count || REASON_ORDER.indexOf(a.reason) - REASON_ORDER.indexOf(b.reason))
  const lead = (count: number) => `${count} check${plural(count, '', 's')} couldn't run`
  if (groups.length === 0) return `${lead(failed)}.`
  const [first, second] = groups
  const firstClause = `${lead(first.count)} because of ${FAILURE_REASON_TEXT[first.reason]}`
  if (groups.length === 1) return `${firstClause}.`
  const secondClause = `${second.count} because of ${FAILURE_REASON_TEXT[second.reason]}`
  if (groups.length === 2) return `${firstClause} and ${secondClause}.`
  return `${firstClause}, ${secondClause}, and other reasons.`
}

/** Resource-level gaps (fix round S-2): "4 resources couldn't be fully checked" (no trailing period). */
export function resourcesNotFullyChecked(count: number): string {
  return `${count} resource${plural(count, '', 's')} couldn't be fully checked`
}

/** Founder ruling 9: the banner has its own Try again button, so the reason's trailing "Try again." goes (banner only). */
export function withoutTrailingTryAgain(message: string): string {
  return message.replace(/\s*(Try again|Run it again)\.\s*$/, '').trim()
}

export interface ResultBannerContent {
  tone: ScanBannerTone
  title: string
  description: string
  /** "See the new opportunity" / "…opportunities": scrolls to Opportunities. */
  link?: string
  /** Try again: starts a new manual run. */
  retry?: boolean
}

/**
 * What the run's EC2 rightsizing check left open, or null (read in full, or no such check). A check that failed records
 * no state, and is already counted in "N checks couldn't run": no gap of its own, or the same check would be told twice.
 * It is the one that failed when every check that didn't run is in failedChecks.
 */
function rightsizingGapOf(result: CostRunResult, failed: number): Exclude<RightsizingRunClass, 'ran' | 'failed'> | null {
  const state = result.ec2RightsizingState
  if (state === undefined) return null
  if (state === null && failed > 0 && result.checksTotal - result.checksRan <= failed) return null
  const runClass = rightsizingStateClass(state)
  return runClass === 'ran' || runClass === 'failed' ? null : runClass
}

/** The finished run's banner: green, amber, grey or red, from the run's own results (never hard-coded counts). */
export function resultBannerContent(result: CostRunResult): ResultBannerContent {
  if (result.state === 'failed' || result.state === 'interrupted') {
    const reason = withoutTrailingTryAgain(result.message || RESULT_FAILED_FALLBACK)
    const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`
    return {
      tone: 'danger',
      title: RESULT_FAILED_TITLE,
      description: result.findingsUnchanged ? `${sentence} ${FINDINGS_UNCHANGED}` : sentence,
      retry: true,
    }
  }
  // Amber for check-level gaps (partial), resource-level gaps (some resources couldn't be fully checked;
  // founder ruling, fix round S-2), or both, combined: neither is hidden. Green only with neither.
  // Never green either when the run's EC2 rightsizing check isn't proven to have read AWS's records in full (ON-7, H-1):
  // grey, with an information icon, when an account state is the only gap (nothing failed), else amber (addendum
  // section 7). The server's checksRan already leaves out a check that read nothing.
  const unchecked = result.unknownResourceCount ?? 0
  // Nor when a check failed or didn't run, whatever `state` says: a completed result that still carries one is amber too
  // (ON-8 review, L-1). The counts can be all that shows it, since the parser drops a failure reason it doesn't know.
  const failed = result.failedChecks.reduce((sum, group) => sum + group.count, 0)
  const anyFailed = result.state === 'partial' || failed > 0
  const rightsizingGap = rightsizingGapOf(result, failed)
  if (anyFailed || unchecked > 0 || rightsizingGap !== null || result.checksRan < result.checksTotal) {
    const sentences = [`${result.checksRan} of ${result.checksTotal} check${plural(result.checksTotal, '', 's')} ran.`]
    if (anyFailed) {
      sentences.push(couldntRunSentence(result.failedChecks, Math.max(0, result.checksTotal - result.checksRan)))
    }
    if (unchecked > 0) sentences.push(`${resourcesNotFullyChecked(unchecked)}.`)
    if (rightsizingGap !== null) sentences.push(rightsizingRunSentence(result.ec2RightsizingState ?? null))
    sentences.push(GAPS_UP_TO_DATE)
    const onlyAccountState = !anyFailed && unchecked === 0 && (rightsizingGap === 'not_read' || rightsizingGap === 'incomplete')
    return { tone: onlyAccountState ? 'neutral' : 'warning', title: RESULT_GAPS_TITLE, description: sentences.join(' ') }
  }
  // Every check ran and every resource was evaluated. A count the run didn't record is left out, never shown as 0.
  const parts = [checksRunPart(result.checksRan, result.services)]
  const { newCount, stillOpen, openCount } = result
  if (newCount !== null && newCount > 0) {
    parts.push(`${newCount} new opportunit${plural(newCount, 'y', 'ies')} found`)
    if (stillOpen !== null && stillOpen > 0) parts.push(`${stillOpen} still open from earlier`)
  } else if (newCount === 0) {
    if (openCount === 0) parts.push(NO_OPPORTUNITIES_FOUND)
    else {
      parts.push(NO_NEW_OPPORTUNITIES)
      if (stillOpen !== null && stillOpen > 0) parts.push(`${stillOpen} still open from earlier`)
    }
  }
  return {
    tone: 'success',
    title: RESULT_COMPLETE_TITLE,
    description: parts.join(' · '),
    ...(newCount !== null && newCount > 0 ? { link: seeNewOpportunities(newCount) } : {}),
  }
}

// ── The "Last analysis" line (founder ruling 1a): a scheduled run's failure or gaps, never a banner ──

/**
 * "· didn't finish" for a failed or interrupted run; for a finished run, its gaps, as the banner judges them
 * (fix round S-2): "2 checks couldn't run", "4 resources couldn't be fully checked", or both
 * ("2 checks couldn't run · 4 resources couldn't be fully checked"); null when it had none.
 */
export function lastAnalysisProblem(
  scan: Pick<CostScanState, 'key' | 'failedChecks' | 'uncheckedResources'>,
  /** Copy bundle item 1d: which types couldn't be fully checked ("(S3: 2, RDS: 1)", costOptimizationCopy uncheckedByService). */
  uncheckedDetail: string | null = null,
): string | null {
  if (scan.key === 'failed' || scan.key === 'interrupted') return "didn't finish"
  const finished = scan.key === 'partial' || scan.key.startsWith('completed')
  if (!finished) return null
  const parts: string[] = []
  if (scan.key === 'partial') {
    const n = scan.failedChecks
    parts.push(n !== null && n > 0 ? `${n} check${plural(n, '', 's')} couldn't run` : "some checks couldn't run")
  }
  const unchecked = scan.uncheckedResources
  if (unchecked !== null && unchecked > 0) parts.push(uncheckedDetail ? `${resourcesNotFullyChecked(unchecked)} ${uncheckedDetail}` : resourcesNotFullyChecked(unchecked))
  return parts.length > 0 ? parts.join(' · ') : null
}

/**
 * After it, in grey: what the finished run's EC2 rightsizing check left open without failing (addendum L-1, L-2; C-8 for
 * a run that doesn't say what the check did, founder decision copy-4). Null for a failed check, which
 * lastAnalysisProblem already counts, and for a run without the check.
 */
export function lastAnalysisRightsizingNote(scan: Pick<CostScanState, 'key'>, runClass: RightsizingRunClass | null): string | null {
  if (scan.key !== 'partial' && !scan.key.startsWith('completed')) return null
  switch (runClass) {
    case 'not_read': return ONE_CHECK_DIDNT_RUN
    case 'incomplete': return RESULTS_MAY_BE_INCOMPLETE
    case 'unproven': return RIGHTSIZING_NOT_RECORDED
    default: return null
  }
}

// ── The Run cost analysis button (item 5) ──
export const RUN_COST_ANALYSIS = 'Run cost analysis'
export const RUNNING_ANALYSIS = 'Running analysis…'
