/**
 * SLO 3A — pure SLI/error-budget methodology. No AWS or database imports on purpose:
 * this module is the one place the actual math lives, so cloudwatch.service.ts,
 * slo.service.ts, and any future consumer (frontend, a report, an alert) all go through
 * the exact same formulas instead of each re-deriving slightly different ones. See the
 * completed 3A audit's §21 ("API / Calculation Separation") for why this boundary
 * exists.
 *
 * Methodology, stated once here rather than scattered across call sites:
 *
 *   - ec2_availability: observed = EC2 uptime% from CloudWatch StatusCheckFailed
 *     (Average over the window). This is a control-plane status-check signal, NOT
 *     application-level uptime — DevControl has no visibility into whether the
 *     workload running on the instance is itself healthy.
 *   - alb_latency_avg: observed = ALB TargetResponseTime (Average over the window), in
 *     milliseconds. This is an AVERAGE, never a percentile — there is no p95/p99
 *     computation anywhere in this codebase's CloudWatch layer, so none is claimed here.
 *   - alb_error_rate / lambda_error_rate: observed = HTTP 5xx / Lambda function errors
 *     as a percentage of requests/invocations over the window.
 *
 * Error budget only applies to the three percentage-based SLIs, and only because their
 * `target_value` is defined as a required SUCCESS rate (e.g. 99.9 = 99.9% of requests
 * must succeed). For those three:
 *
 *   allowed_failure_rate  = 1 - target / 100                        (a fraction, e.g. 0.001)
 *   observed_failure_rate = 1 - observedSuccessPercent / 100
 *   consumed_fraction     = observed_failure_rate / allowed_failure_rate
 *   remaining_fraction    = 1 - consumed_fraction
 *
 * consumed_fraction can exceed 1 (and remaining_fraction can go negative) when the SLO
 * is breached — that is reported as-is, never clamped to look better than it is.
 *
 * alb_latency_avg has NO error budget: a single-window average latency figure cannot
 * support a ratio-based failure-budget calculation the way a percentage-of-successful-
 * requests figure can (there's no "fraction of requests that were too slow" without
 * per-request data this codebase doesn't collect). Its evaluation is a direct
 * observed <= target comparison only. `errorBudget.applicable` is false for this SLI,
 * always — never a fabricated number.
 */

export type SloResourceType = 'ec2' | 'load-balancer' | 'lambda'
export type SloIndicator = 'ec2_availability' | 'alb_latency_avg' | 'alb_error_rate' | 'lambda_error_rate'
export type SloWindow = '24h' | '7d'
export type SloUnit = 'percent' | 'ms'

export const SLI_RESOURCE_TYPE: Record<SloIndicator, SloResourceType> = {
  ec2_availability: 'ec2',
  alb_latency_avg: 'load-balancer',
  alb_error_rate: 'load-balancer',
  lambda_error_rate: 'lambda',
}

export const SLI_UNIT: Record<SloIndicator, SloUnit> = {
  ec2_availability: 'percent',
  alb_latency_avg: 'ms',
  alb_error_rate: 'percent',
  lambda_error_rate: 'percent',
}

export const SUPPORTED_SLIS = Object.keys(SLI_RESOURCE_TYPE) as SloIndicator[]
export const SUPPORTED_WINDOWS: SloWindow[] = ['24h', '7d']

export type SloEvaluationStatus =
  | 'healthy'
  | 'breached'
  | 'insufficient_data'
  | 'resource_not_found'
  | 'aws_not_connected'
  // Multi-region PR-5b (locked mock board 4; founder rulings at lock):
  //   check_failed                a REQUIRED CloudWatch query of this SLI failed: no result for the window
  //                               (never Healthy, never 0, never insufficient_data)
  //   resource_ambiguous          more than one resource has this id and type: none picked, no read (FD-B)
  //   not_checked_outside_region  the resource is in another region while multi-region is OFF: no read (FD-3)
  //   not_checked_region_not_recorded  the resource has no recorded region: no read, ON and OFF (review L-8)
  | 'check_failed'
  | 'resource_ambiguous'
  | 'not_checked_outside_region'
  | 'not_checked_region_not_recorded'

/** PR-5b: how one CloudWatch query ended (cloudwatch-metric-batch.util.ts QueryOutcome, restated: no AWS import here). */
export type SloQueryOutcome = 'complete' | 'empty' | 'access_denied' | 'throttled' | 'query_failed'

/**
 * PR-5b (lock record: required metrics per SLI; review M-5): the metric keys (cloudwatch.service.ts
 * capability keys) each SLI's value is computed from. Only these decide check_failed: an unrelated
 * metric's failure (an ALB error-rate SLO's latency query) never invalidates the SLI.
 */
export const SLI_REQUIRED_METRICS: Record<SloIndicator, readonly string[]> = {
  ec2_availability: ['statusCheckFailed'],
  lambda_error_rate: ['invocations', 'errors'],
  alb_error_rate: ['requestSum', 'errorSum'],
  alb_latency_avg: ['latencySec'],
}

/** PR-5b: whether a required query of `sli` failed (a required key with no recorded outcome measured nothing). */
export function sliQueryFailed(sli: SloIndicator, outcomes: Readonly<Record<string, SloQueryOutcome>>): boolean {
  return SLI_REQUIRED_METRICS[sli].some((key) => outcomes[key] !== 'complete' && outcomes[key] !== 'empty')
}

export interface SloErrorBudget {
  applicable: boolean
  allowedFailureRate: number | null
  observedFailureRate: number | null
  consumedFraction: number | null
  remainingFraction: number | null
}

export interface SloEvaluationResult {
  status: SloEvaluationStatus
  observedValue: number | null
  targetValue: number
  unit: SloUnit
  errorBudget: SloErrorBudget
  /**
   * Multi-region PR-5a (FD-C), additive: present only when the SLO's CloudWatch reads were made
   * (SloResourceObservation.region / homeRegion): the region they were made in (null: the home
   * region's client) and the home region. The Operational Health SLO row counts the SLOs checked
   * outside the home region from them.
   */
  resourceRegion?: string | null
  homeRegion?: string
  /**
   * PR-5b (FD-B), resource_ambiguous only: the regions the same-named resources were found in (home region
   * first), so the card can name them. Never an account claim.
   */
  ambiguousRegions?: string[]
}

/**
 * PR-5a (FD-C): the evaluation with where its reads were made, when they were made. PR-5b: also on
 * not_checked_outside_region (no read; the card names the region). Consumers that count reads keep
 * reading only the statuses of a read (Operational Health's SLO_READ_STATUSES).
 */
export function withReadRegion(
  evaluation: SloEvaluationResult,
  observation: { region?: string | null; homeRegion?: string } | null
): SloEvaluationResult {
  return observation && typeof observation.homeRegion === 'string'
    ? { ...evaluation, resourceRegion: observation.region ?? null, homeRegion: observation.homeRegion }
    : evaluation
}

const NOT_APPLICABLE_BUDGET: SloErrorBudget = {
  applicable: false,
  allowedFailureRate: null,
  observedFailureRate: null,
  consumedFraction: null,
  remainingFraction: null,
}

/**
 * The single "is this healthy" comparison, unit-aware:
 *   - percent SLIs: observed must be >= target (a required success rate).
 *   - ms SLIs: observed must be <= target (a maximum allowed latency).
 */
function isHealthy(unit: SloUnit, observedValue: number, targetValue: number): boolean {
  return unit === 'ms' ? observedValue <= targetValue : observedValue >= targetValue
}

/**
 * Error budget for a percentage-based SLI only. Callers must not invoke this for
 * alb_latency_avg — validated by the sli parameter's type, and by the DB CHECK
 * constraint (slo_definitions_target_value_valid) that keeps target in (0, 100)
 * exclusive, which guarantees allowedFailureRate is always strictly between 0 and 1
 * here (no division-by-zero case to guard).
 */
export function computeErrorBudget(
  sli: Exclude<SloIndicator, 'alb_latency_avg'>,
  observedSuccessPercent: number,
  targetPercent: number
): SloErrorBudget {
  const allowedFailureRate = 1 - targetPercent / 100
  const observedFailureRate = 1 - observedSuccessPercent / 100
  const consumedFraction = observedFailureRate / allowedFailureRate
  return {
    applicable: true,
    allowedFailureRate,
    observedFailureRate,
    consumedFraction,
    remainingFraction: 1 - consumedFraction,
  }
}

/**
 * Raw per-resource observation shape expected from
 * CloudWatchService.evaluateResourceForSlo — duplicated here (rather than imported)
 * to keep this module free of any dependency on the AWS-facing service, per the
 * calculation/AWS-call separation this module exists to enforce.
 */
export interface SloRawObservation {
  resourceExists: boolean
  monitored: boolean
  uptime: number | null
  avgLatencyMs: number | null
  errorRatePercent: number | null
  /** PR-5b: how each query of the read ended, by metric key; absent when no read was made. */
  queryOutcomes?: Record<string, SloQueryOutcome>
  /** PR-5b: several matches, no read; their regions. */
  ambiguousRegions?: string[]
  /** PR-5b: another region while multi-region is OFF, no read. */
  notCheckedOutsideRegion?: true
  /** PR-5b review L-8: no recorded region, no read (ON and OFF). */
  notCheckedRegionNotRecorded?: true
  /** PR-P2b: the org has a connection, but its role couldn't be used just now or at all: no read. */
  connectionNotUsed?: true
}

/**
 * Turns a raw CloudWatch-derived observation into a fully classified SLO evaluation.
 * This is the one function that decides healthy vs. breached vs. every "we don't
 * actually know" state — never called with AWS/DB access itself, so it's trivially
 * unit-testable against constructed observations.
 */
export function evaluateSlo(
  sli: SloIndicator,
  targetValue: number,
  awsConnected: boolean,
  observation: SloRawObservation | null
): SloEvaluationResult {
  const unit = SLI_UNIT[sli]

  if (!awsConnected || observation === null) {
    return { status: 'aws_not_connected', observedValue: null, targetValue, unit, errorBudget: NOT_APPLICABLE_BUDGET }
  }

  // PR-P2b: connected, so never aws_not_connected; nothing was read, so nothing else is known.
  if (observation.connectionNotUsed) {
    return { status: 'check_failed', observedValue: null, targetValue, unit, errorBudget: NOT_APPLICABLE_BUDGET }
  }

  if (!observation.resourceExists) {
    return { status: 'resource_not_found', observedValue: null, targetValue, unit, errorBudget: NOT_APPLICABLE_BUDGET }
  }

  // PR-5b (FD-B): several matches, none picked, nothing read: distinct from not found (zero matches).
  if (observation.ambiguousRegions) {
    return { status: 'resource_ambiguous', observedValue: null, targetValue, unit, errorBudget: NOT_APPLICABLE_BUDGET, ambiguousRegions: [...observation.ambiguousRegions] }
  }

  // PR-5b (FD-3): skipped by scope while OFF, nothing read: never a failure and never "no data".
  if (observation.notCheckedOutsideRegion) {
    return { status: 'not_checked_outside_region', observedValue: null, targetValue, unit, errorBudget: NOT_APPLICABLE_BUDGET }
  }

  // PR-5b review L-8: no recorded region, nothing read (ON and OFF): not checked, never a failure.
  if (observation.notCheckedRegionNotRecorded) {
    return { status: 'not_checked_region_not_recorded', observedValue: null, targetValue, unit, errorBudget: NOT_APPLICABLE_BUDGET }
  }

  // PR-5b (F4, M-5): a failed REQUIRED query of this SLI is check_failed, decided BEFORE the
  // insufficient_data test, so a failure never reads as "no data", Healthy or 0.
  if (observation.queryOutcomes && sliQueryFailed(sli, observation.queryOutcomes)) {
    return { status: 'check_failed', observedValue: null, targetValue, unit, errorBudget: NOT_APPLICABLE_BUDGET }
  }

  const rawValue =
    sli === 'ec2_availability' ? observation.uptime :
    sli === 'alb_latency_avg' ? observation.avgLatencyMs :
    observation.errorRatePercent // alb_error_rate | lambda_error_rate

  // PR-5b (M-5): no `!observation.monitored` gate any more: an ALB row is monitored only when its
  // latency answered, which an error-rate SLI does not read. Its own value decides.
  if (rawValue === null) {
    return { status: 'insufficient_data', observedValue: null, targetValue, unit, errorBudget: NOT_APPLICABLE_BUDGET }
  }

  if (sli === 'alb_latency_avg') {
    const status = isHealthy(unit, rawValue, targetValue) ? 'healthy' : 'breached'
    return { status, observedValue: rawValue, targetValue, unit, errorBudget: NOT_APPLICABLE_BUDGET }
  }

  // Percent-based SLIs: convert error-rate SLIs to a success-percent so
  // computeErrorBudget() and isHealthy() have one uniform "higher is better" shape.
  const observedSuccessPercent = sli === 'ec2_availability' ? rawValue : 100 - rawValue
  const status = isHealthy(unit, observedSuccessPercent, targetValue) ? 'healthy' : 'breached'
  const errorBudget = computeErrorBudget(sli, observedSuccessPercent, targetValue)

  return { status, observedValue: observedSuccessPercent, targetValue, unit, errorBudget }
}
