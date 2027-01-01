import type { AwsFigureKind } from '@/lib/aws-figure'

/**
 * EC2 rightsizing's strings on Cost Optimization (C4b-on ON-8). Each is founder-locked, under the ID beside it:
 * the locked mock (round 8, inventory ids) or the locked copy addendum v1 (A, C, B, L), in US spelling (founder ruling
 * on8-5), or founder ruling on8-4 (Jan 1 2027). Don't reword one here.
 * Shown only from data the server sends while the EC2 rightsizing gate is on.
 */

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many)

// ── The account notice ──
export const NOTICE_TITLE = 'EC2 rightsizing' // notice-title
export const NOTICE_PLAN = 'EC2 rightsizing is included on the Pro plan and above.' // n-plan
export const NOTICE_PLAN_DOWNGRADED = 'Earlier EC2 rightsizing findings are hidden and come back if you move to Pro.' // n-plan-down
export const noticeRegion = (region: string) => `AWS Compute Optimizer isn't available in your home region, ${region}, so EC2 rightsizing can't run for this account.` // n-region
export const NOTICE_UPDATE = 'EC2 rightsizing needs an updated connection. Your connection keeps working; only this check is skipped.' // n-update
export const NOTICE_UPDATE_ACTION = 'Update your stack to enable AWS rightsizing' // n-update
export const NOTICE_POLICIES = "Your role's policies don't match DevControl's current set, so EC2 rightsizing is skipped." // n-notcapable
export const NOTICE_POLICIES_ACTION = "View your role's policies" // n-notcapable
export const noticeDenied = (until: string) => `AWS refused DevControl's read, so EC2 rightsizing wasn't checked. DevControl tries again after ${until} or when your role changes.` // n-denied
export const noticeHold = (time: string, reason: string, until: string) => `DevControl couldn't complete the EC2 rightsizing check at ${time} (${reason}). It tries again after ${until}.` // n-hold
export const HOLD_REASON_TEXT = {
  rate_limited: 'AWS limited the request rate',
  timeout: 'the request to AWS timed out',
  too_many_resources: 'the account has more instances than DevControl reads in one check',
  error: 'an unexpected error',
} as const // n-hold
export const noticeCouldntCheck = (time: string) => `EC2 rightsizing couldn't be checked when DevControl last checked (${time}). DevControl tries again at the next scan.` // n-couldnt
export const noticeNotEnrolled = (until: string) => `AWS Compute Optimizer is off for this AWS account, so there are no recommendations to read. DevControl only reads them and never turns it on. An account admin can turn it on in the AWS Compute Optimizer console. After it's on, DevControl looks again after ${until}; AWS can take up to 24 hours to produce recommendations.` // n-notenrolled
export const noticeNotEnrolledNoHold = (time: string) => `AWS Compute Optimizer was off for this AWS account when DevControl last checked (${time}), so there were no recommendations to read. DevControl only reads them and never turns it on. An account admin can turn it on in the AWS Compute Optimizer console. DevControl looks again when the next eligible scan runs; AWS can take up to 24 hours to produce recommendations.` // A5
export const NOTICE_TURNING_ON = 'AWS is turning on Compute Optimizer for this account. AWS can take up to 24 hours to produce recommendations.' // n-pending
export const NOTICE_ENROLLMENT_FAILED = "AWS reports that turning on Compute Optimizer didn't finish for this account. Check it in the AWS Compute Optimizer console." // n-failed
export const NOTICE_STILL_ANALYSING = 'AWS Compute Optimizer was turned on recently and may still be analyzing this account. AWS can take up to 24 hours to produce recommendations.' // n-notready
export const NOTICE_NOT_CHECKED = 'DevControl will check EC2 rightsizing when the next eligible scan runs.' // n-notchecked
export const noticeShownFrom = (date: string) => `Findings from ${date} are shown.` // n-shownfrom
export const OWNER_SOONER = 'An owner can click Check again on Connect AWS to look sooner.' // n-owner-sooner
export const OWNER_SOONER_ACTION = 'Check again on Connect AWS' // n-owner-sooner
export const NON_OWNER_SOONER = 'An organization owner can check again sooner on Connect AWS.' // n-nonowner-sooner

// ── The Coverage card's note ──
export const COVERAGE_PLAN = 'EC2 rightsizing is included on Pro and above.' // cov-plan
export const COVERAGE_NOT_RUNNING = 'EC2 rightsizing isn’t running for this account.' // cov-notrunning
export const COVERAGE_WAITING = 'EC2 rightsizing is running; AWS hasn’t produced recommendations yet.' // cov-running-wait
export const COVERAGE_RETRY = 'EC2 rightsizing is running; its last check didn’t finish.' // cov-running-retry
export const COVERAGE_NOT_CHECKED = "EC2 rightsizing hasn't been checked for this connection yet." // cov-notchecked

// ── A finding's AWS figure ──
export const FIGURE_LABEL: Record<AwsFigureKind, string> = {
  after: 'AWS estimate, after your discounts', // fig-after
  ondemand: 'AWS estimate, On-Demand rates', // fig-ondemand
}
export const NO_SAVING: Record<AwsFigureKind, string> = {
  after: 'AWS estimates no saving after your discounts', // A1
  ondemand: 'AWS estimates no saving at On-Demand rates', // A2
}
export const NO_AWS_FIGURE = 'No AWS figure' // fig-none
export const NO_AWS_FIGURE_IN_USD = 'No AWS figure in USD' // fig-nonusd
const SOURCE_TEXT: Readonly<Record<string, string>> = {
  PublicPricing: 'public pricing', CostExplorerRightsizing: 'Cost Explorer data', CostOptimizationHub: 'Cost Optimization Hub data',
}
/** No "based on" clause without a source this page knows. */
const basedOn = (source: string | null) => (source !== null && Object.prototype.hasOwnProperty.call(SOURCE_TEXT, source) ? `, based on ${SOURCE_TEXT[source]}` : '')
export const figureBasis = (source: string | null) => `AWS's figure${basedOn(source)}. Not a DevControl estimate, not confirmed savings, and not added to DevControl's totals. If Reserved Instances or Savings Plans cover this instance, actual savings may differ.` // fig-basis
export const idleAwsUnder = (kind: AwsFigureKind, figure: string, source: string | null) => `${FIGURE_LABEL[kind]}: ${figure}. AWS's figure${basedOn(source)}, not a DevControl estimate and not added to any total.` // idle-aws-under
export const IDLE_DEFAULT_NO_TOTAL = "DevControl doesn't know this instance type's price, so this finding adds nothing to DevControl's totals." // idle-default-total

// ── What each check found ──
export const SIGNALS_TITLE = 'What each check found' // sig-title
export const CHECKS_DISAGREE = 'Checks disagree' // chip
export const SIGNAL_LOW_ACTIVITY = 'DevControl: low activity every day for 30 days' // sig-dev-idle
const NO_METRICS = "DevControl: couldn't check (its CloudWatch metrics couldn't be read)" // sig-dev-cloudwatch
/** By the low-activity check's own reason (backend low-activity-evaluation.ts). */
export const SIGNAL_DEVCONTROL: Readonly<Record<string, string>> = {
  cpu_peak: 'DevControl: not low activity (its CPU peaked above 10% in the last 30 days)', // sig-dev-cpu_peak
  network: 'DevControl: not low activity (its network traffic was above 5 MB on some days)', // sig-dev-network
  load_balancer: "DevControl: not checked for low activity (it's registered with a load balancer)", // sig-dev-load_balancer
  auto_scaling: "DevControl: not checked for low activity (it's in an Auto Scaling group)", // sig-dev-auto_scaling
  too_new_or_restarted: "DevControl: couldn't check (it started or restarted less than 30 days ago)", // sig-dev-too_new_or_restarted
  cloudwatch_failed: NO_METRICS,
  cloudwatch_incomplete: NO_METRICS,
  topology_unreadable: "DevControl: couldn't check (its load balancer or Auto Scaling membership couldn't be read)", // sig-dev-topology_unreadable
}
export const SIGNAL_AWS_IDLE = 'AWS Compute Optimizer: idle' // sig-aws-idle
export const signalAwsOver = (type: string, figure: string | null) => `AWS Compute Optimizer: over-provisioned, recommends ${type}${figure ? ` (AWS estimate ${figure}, not added to any total)` : ''}` // sig-aws-over

// ── A finding that came back after a dismissal ──
export const reopenedRecommendation = (now: string, was: string) => `Back after you dismissed it: AWS now recommends ${now} (was ${was}).` // reopened-rec
export const reopenedType = (now: string, was: string) => `Back after you dismissed it: this instance is now ${now} (was ${was}).` // reopened-type
export const reopenedKind = (now: string, was: string) => `Back after you dismissed it: AWS now reports it ${now} (was ${was}).` // reopened-kind
export const KIND_TEXT: Readonly<Record<string, string>> = { idle: 'idle', over_provisioned: 'over-provisioned' } // reopened-kind
export const backOn = (date: string) => `Back ${date}` // back-on

// ── The page's totals, disclaimer and empty state ──
/** The disclaimer's first sentence where a finding can carry AWS's figure; its second sentence is unchanged. */
export const DISCLAIMER_WITH_AWS = "Savings figures are estimated potential savings, not confirmed AWS billing savings. They're DevControl's estimates, except where a finding labels its figure as an AWS estimate." // disclaimer
/** The savings card's line and the Summary's bullet. */
export const awsFiguresLine = (count: number) => (count === 1
  ? "AWS's estimate on 1 finding is shown on that finding and isn't added to any total."
  : `AWS's estimates on ${count} findings are shown on those findings and aren't added to any total.`) // aws-bullet

/** The latest run's instances without an AWS recommendation, by the only two reasons it records. */
export interface NoRecommendation { tooNew: number; notCovered: number }
const without = (count: number) => `${count} instance${plural(count, " doesn't", "s don't")} have an AWS Compute Optimizer recommendation`

export function noRecommendationSummary({ tooNew, notCovered }: NoRecommendation): string {
  const first = without(tooNew + notCovered)
  if (notCovered === 0) return `${first} (too new for AWS to analyze).` // A9a
  if (tooNew === 0) return `${first}.` // A9b
  return `${first}. ${tooNew} of them ${plural(tooNew, 'is', 'are')} too new for AWS to analyze.` // on8-4
}
function noRecommendationSentence({ tooNew, notCovered }: NoRecommendation): string {
  const first = without(tooNew + notCovered)
  if (notCovered === 0) return `${first} because ${plural(tooNew, "it's", "they're")} too new for AWS to analyze (it needs about 30 hours of metrics).` // A9a
  if (tooNew === 0) return `${first}.` // A9b
  return `${first}: ${tooNew} ${plural(tooNew, 'is', 'are')} too new for AWS to analyze (it needs about 30 hours of metrics), and AWS has no recommendation for ${notCovered} other${plural(notCovered, '', 's')}.` // on8-4
}

export const NOTHING_IN_WHAT_WAS_CHECKED = 'Nothing to act on in what DevControl could check' // empty-heading
const OTHER_CHECKS = "DevControl's other checks found nothing to act on."
const ON_A_SCHEDULE = 'DevControl runs the checks again on a schedule and lists anything new here.'
/** Why the latest run can't say every check passed. */
export type EmptyGap = { kind: 'not_read' } | { kind: 'still_analysing' } | ({ kind: 'no_recommendation' } & NoRecommendation)
/** `unchecked`: resourcesNotFullyChecked with its services, or null when the run has none (A8). */
export function emptyBodyWithGap(gap: EmptyGap, unchecked: string | null): string {
  const sentences = gap.kind === 'not_read'
    ? [OTHER_CHECKS, "EC2 rightsizing wasn't checked in the last analysis."] // A6
    : gap.kind === 'still_analysing'
      ? [OTHER_CHECKS, 'AWS Compute Optimizer was turned on recently and may still be analyzing this account, so EC2 rightsizing results may be incomplete.'] // A7
      : [noRecommendationSentence(gap), OTHER_CHECKS] // empty-body
  return [...sentences, ...(unchecked ? [`${unchecked}.`] : []), ON_A_SCHEDULE].join(' ')
}

// ── One run's EC2 rightsizing check, in words (the result banner; addendum section 6) ──
const RUN_STATE_SENTENCE: Readonly<Record<string, string>> = {
  not_available_in_region: "EC2 rightsizing wasn't checked: AWS Compute Optimizer isn't available in the home region used for this analysis.", // C-1
  not_enrolled: 'EC2 rightsizing wasn\'t checked: AWS Compute Optimizer was off for this AWS account when DevControl last looked. An account admin can turn it on in the AWS Compute Optimizer console.', // C-2
  enrollment_pending: "EC2 rightsizing wasn't checked: AWS was still turning on Compute Optimizer for this account.", // C-3
  enrollment_failed: "EC2 rightsizing wasn't checked: AWS reported that turning on Compute Optimizer didn't finish for this account.", // C-4
  update_connection: "EC2 rightsizing wasn't checked: your connection needed an update when DevControl last checked your role.", // C-5
  not_capable: "EC2 rightsizing wasn't checked: your role's policies didn't match DevControl's current set when DevControl last checked them.", // C-6
  active_not_ready: 'AWS Compute Optimizer was turned on recently and may still be analyzing this account, so EC2 rightsizing results may be incomplete.', // C-7
}
const NOT_RECORDED = "This analysis didn't record whether EC2 rightsizing was checked"
const RUN_STATE_NOT_RECORDED = `${NOT_RECORDED}.` // C-8
/** The sentence for a run whose rightsizing check has a gap: by its recorded state, C-8 for none or one this page doesn't know. */
export const rightsizingRunSentence = (state: string | null) =>
  (state !== null && Object.prototype.hasOwnProperty.call(RUN_STATE_SENTENCE, state) ? RUN_STATE_SENTENCE[state] : RUN_STATE_NOT_RECORDED)

// ── The "Last analysis" line ──
export const ONE_CHECK_DIDNT_RUN = "1 check didn't run" // L-1
export const RESULTS_MAY_BE_INCOMPLETE = 'EC2 rightsizing results may be incomplete' // L-2
/** C-8 as one part of a " · " line, so without its full stop (founder decision copy-4, Jan 1 2027). */
export const RIGHTSIZING_NOT_RECORDED = NOT_RECORDED
