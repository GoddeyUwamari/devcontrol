import { PoolClient } from 'pg'
import { pool } from '../config/database'
import { currentConnectionIdentity } from './aws-connection-fence'
import {
  ObservabilityReadinessService,
  type AlertCoverageMeasured,
} from './observability-readiness.service'
import { CloudWatchService }
  from './cloudwatch.service'
import awsCostService from './aws-cost.service'
import { anyPointNotUsd, COST_CURRENCY_NOT_SHOWN_TEXT } from './cost-currency'
import type { ContextDataState, SpendProvenance } from './ai-context-contract'
import { ANOMALY_DETECTION_ACTIVE } from './anomaly-detection.service'
import { anomalyDetectionState, type AnomalyDetectionState } from './cost-anomalies/detection-state'
import { formatSavingsCurrency } from '../utils/formatSavingsCurrency'

/** The cost component's basis sentence (without its period), as written into its reason. */
export const COST_BILLED_BASIS = 'Based on AWS Cost Explorer billed spend for the last 30 days'
/** The cost component with no usable billed spend (fix round 1, ruling 5): no score, out of the overall score. */
export const COST_INSUFFICIENT_DATA = 'Insufficient data'
export const COST_INSUFFICIENT_DATA_REASON =
  'Insufficient data: AWS Cost Explorer has no usable billed spend for the last 30 days, so cost is not included in the overall score.'
/** The same state when that spend is not all in USD (FD-7). */
export const COST_CURRENCY_REASON = `${COST_CURRENCY_NOT_SHOWN_TEXT} Cost is not included in the overall score.`
/** Cost Intelligence's window (app/(app)/costs/cost-intelligence.ts trendWindow/trendSummary): the last 30 points of the 30d trend. */
export const COST_SPEND_WINDOW_DAYS = 30

/**
 * Billed spend for the trailing 30 days, exactly as Cost Intelligence sums it: the last 30 points
 * of the 30d trend, days Cost Explorer has not reported (reportState 'not_reported') adding
 * nothing. null when no day in the window is reported -- no usable amount, never $0.
 */
export function trailing30DaySpend(points: readonly { total: number; reportState?: string }[]): { total: number; reportedDays: number } | null {
  const reported = points.slice(-COST_SPEND_WINDOW_DAYS).filter((p) => p.reportState !== 'not_reported' && Number.isFinite(p.total))
  if (reported.length === 0) return null
  return { total: reported.reduce((sum, p) => sum + p.total, 0), reportedDays: reported.length }
}
import { RiskTrackingService }
  from './risk-tracking.service'
import { CostRecommendationsRepository }
  from '../repositories/cost-recommendations.repository'
import { awsErrorForLog } from '../utils/aws-error-log'

// ── Types ────────────────────────────────

export interface ComponentScore {
  score: number
  label: string
  detail: string
  severity: 'critical' | 'high'
    | 'medium' | 'healthy'
  delta: number | null
  status: 'good' | 'warning' | 'risk'
  // true only when this component has a real
  // computed result behind it (a completed scan,
  // a stored score, non-null readiness) — false
  // for every error/fallback path so callers can
  // tell "bad score" apart from "no data yet"
  ready: boolean
  // The spend the cost score stands on: AWS Cost Explorer billed spend for the
  // trailing 30 days when usable (placeholder-costs F-13 as amended), never the
  // inventory sum. Only on the cost component; absent with no usable amount.
  monthlySpend?: number
  // 'actual' whenever monthlySpend is present; absent otherwise.
  costSource?: SpendProvenance
  // Evidence state behind this component's score, in the shared
  // ContextDataState vocabulary: 'available' only when nothing is missing,
  // 'partial' when the score stands on incomplete evidence (reason lists every
  // limitation), 'unavailable'/'error' whenever ready is false. Never changes
  // the score itself.
  state: ContextDataState
  reason: string | null
}

/**
 * The observability component's score is null whenever nothing was measured
 * (never 0 from a failure), and a 'partial' state means it measures EC2/RDS
 * alert coverage only.
 */
export interface ObservabilityComponentScore
  extends Omit<ComponentScore, 'score'> {
  score: number | null
  // What the score measured, as numbers (readiness `measured`); only with a score.
  measured?: AlertCoverageMeasured
}

/**
 * The cost component's score is null when AWS Cost Explorer has no usable
 * billed spend: insufficientData is then true, it reads "Insufficient data",
 * and the overall score is computed without it (fix round 1, ruling 5).
 */
export interface CostComponentScore
  extends Omit<ComponentScore, 'score'> {
  score: number | null
  insufficientData?: boolean
  // Whether the live spend-anomaly detector is checking the connected
  // account (cost-anomalies/detection-state.ts). Decides the anomaly
  // limitation below; never changes the score.
  anomalyDetection?: AnomalyDetectionState
}

/**
 * The cost component's anomaly limitation for each detector state (dashboard
 * launch fixes item 1): none when the live detector is checking the connected
 * account; otherwise what is true. The legacy constant ANOMALY_DETECTION_ACTIVE
 * still decides only the anomaly_detections reads and the score blend.
 */
export const ANOMALY_LIMITATION: Record<AnomalyDetectionState, string | null> = {
  on: null,
  collecting: 'Anomaly checks are collecting history',
  not_run: "Anomaly checks haven't run yet",
  off: 'Anomaly checks not yet active',
  // Item 3's wording for the same plan rule (the dashboard row's "Not on your plan"); no upsell.
  not_on_plan: 'Anomaly detection is not on your plan',
  unknown: "Anomaly check status couldn't be read",
}

export interface SystemDriver {
  id: string
  type: 'cost' | 'security'
    | 'observability'
  severity: 'critical' | 'high'
    | 'medium' | 'low'
  message: string
  consequence: string
  impact_score: number
  action: {
    label: string
    path: string
  }
}

export interface TopAction {
  message: string
  consequence: string
  path: string
  severity: 'critical' | 'high'
    | 'medium'
}

export interface SystemIntelligenceResult {
  system_score: number | null
  // 'partial' when system_score is computed from any partial component;
  // composite_reason then lists each partial component's reason (cost,
  // security, alert coverage order). null alongside a null system_score.
  composite_state: Extract<ContextDataState, 'available' | 'partial'> | null
  composite_reason: string | null
  status: 'Healthy' | 'Stable'
    | 'Degraded' | 'At Risk' | 'Pending'
  components: {
    cost: CostComponentScore
    security: ComponentScore
    observability: ObservabilityComponentScore
  }
  top_action: TopAction | null
  top_drivers: SystemDriver[]
  computed_at: string
}

// ── Service ──────────────────────────────

export class SystemIntelligenceService {
  private readinessService =
    new ObservabilityReadinessService()
  private cloudWatchService =
    new CloudWatchService()
  private riskTrackingService =
    new RiskTrackingService(pool)
  private costRecommendationsRepository =
    new CostRecommendationsRepository()

  // getSystemIntelligence() result cache -- see the public method below for
  // full cache-semantics rationale. Single-process (PM2 fork_mode) in-memory
  // Map, same pattern as AWSCostService.monthlyCostCache/monthlyCostInFlight
  // and CloudWatchService's metricsCache.
  private intelligenceCache: Map<string, { result: SystemIntelligenceResult; timestamp: number }> = new Map()
  private static readonly INTELLIGENCE_CACHE_TTL = 2 * 60 * 1000
  private intelligenceInFlight: Map<string, Promise<SystemIntelligenceResult>> = new Map()

  // ── Cost Score ───────────────────────

  private async computeCostScore(
    organizationId: string
  ): Promise<CostComponentScore> {
    try {
      // Savings aggregate and active-opportunity count -- reused from the same
      // canonical source the Dashboard's Savings Actions card and the cost-
      // recommendations API read (cost-recommendations.repository.ts::getStats()),
      // instead of this service independently re-running the same
      // SUM(potential_savings) WHERE status='ACTIVE' query.
      const recommendationStats = await this.costRecommendationsRepository.getStats(organizationId)
      const totalSavings = recommendationStats.total_potential_savings
      const totalOpps = recommendationStats.active_recommendations

      // Has a cost analysis ever completed for this org? cost_recommendations row
      // count alone can't distinguish "never analyzed" from "analyzed, found
      // nothing" — this flag (set by awsResourceDiscovery.ts::discoverAllResources)
      // is the real readiness signal.
      const scanResult = await pool.query(
        `SELECT 1 FROM resource_discovery_jobs
         WHERE organization_id = $1 AND cost_analysis_completed = true
         LIMIT 1`,
        [organizationId]
      )

      // Active cost anomalies -- only read while anomaly detection is running.
      // With detection off, no anomaly_detections row is evidence of anything,
      // so the anomaly term is left out of the score entirely (below).
      let anomalyCount = 0
      if (ANOMALY_DETECTION_ACTIVE) {
        const anomalyResult = await pool.query(
          `SELECT COUNT(*) as count
           FROM anomaly_detections
           WHERE organization_id = $1
             AND type ILIKE '%cost%'
             AND status = 'active'`,
          [organizationId]
        )
        anomalyCount = parseInt(anomalyResult.rows[0]?.count ?? '0')
      }

      const costAnalysisRan = (scanResult.rowCount ?? 0) > 0

      // The live detector's state for the connected account: only the limitation
      // sentence reads it (the score below does not). The legacy flag, when on,
      // keeps its own behaviour: no limitation.
      const anomalyDetection: AnomalyDetectionState = ANOMALY_DETECTION_ACTIVE ? 'on' : await anomalyDetectionState(organizationId)

      // Spend = AWS Cost Explorer billed spend for the trailing 30 days -- the
      // same window Cost Intelligence uses (the last 30 points of the 30d
      // trend; days Cost Explorer has not reported add nothing) -- when Cost
      // Explorer has a usable amount (placeholder-costs F-13, amended in fix
      // round 1). Otherwise the component reads "Insufficient data" and leaves
      // the overall score. Never the inventory sum.
      let monthlySpend: number | undefined
      let costSource: SpendProvenance | undefined
      let spendCurrencyNotUsd = false
      try {
        const trend = await awsCostService.fetchCostTrend(organizationId, '30d')
        // Not all in USD (FD-7): no usable spend, so insufficient data with that reason.
        spendCurrencyNotUsd = anyPointNotUsd(trend.slice(-COST_SPEND_WINDOW_DAYS))
        const trailing = spendCurrencyNotUsd ? null : trailing30DaySpend(trend)
        if (trailing !== null) {
          monthlySpend = trailing.total
          costSource = 'actual'
        }
      } catch {
        // No Cost Explorer result: insufficient data, never a fallback figure.
      }

      // Scoring model — continuous weighted-coverage-ratio, same shape as
      // Security's riskScoring.ts:
      // every term is a real ratio scaled to 0–100, combined with fixed
      // weights. No base value with bolted-on flat bonuses/penalties.
      const hasSpendData = monthlySpend !== undefined && monthlySpend > 0

      // Cost efficiency ratio: what fraction of the dollars under
      // consideration (spend + identified waste) are NOT flagged as waste.
      // Same shape as Security's (1 - bad/total)*100 sub-scores. Unlike the
      // old wasteVsSpend/20 formula, this is never capped at a ratio of 1 —
      // waste at 1x spend (ratio=0.5 → 50) and waste at 50x spend
      // (ratio≈0.02 → 2) land in meaningfully different places instead of
      // both hitting the same ceiling.
      const costEfficiencyRatio =
        hasSpendData && monthlySpend !== undefined
          ? (monthlySpend / (monthlySpend + totalSavings)) * 100
          : 0

      // Anomaly score: deduct-from-100 with a floor, same shape as
      // Security's complianceScore (100 - weighted finding counts). Floors
      // naturally at 5+ active cost anomalies instead of an arbitrary early
      // cap like the old min(anomalyCount*5, 10).
      const anomalyScore =
        Math.max(0, 100 - anomalyCount * 20)

      // No usable spend means the efficiency ratio above is meaningless
      // (nothing to divide by): there is no score at all -- "Insufficient
      // data" -- and the component leaves the overall score (fix round 1,
      // ruling 5; no neutral 50). While anomaly detection is off, the score is
      // the efficiency ratio alone -- no substituted or default anomaly value.
      const score: number | null =
        !hasSpendData
          ? null
          : ANOMALY_DETECTION_ACTIVE
            ? Math.round(
                costEfficiencyRatio * 0.75 +
                anomalyScore * 0.25
              )
            : Math.round(costEfficiencyRatio)

      const detail =
        !hasSpendData
          ? costAnalysisRan
            ? COST_INSUFFICIENT_DATA
            : 'No cost scan run yet'
          // "Never show $0" (ruling Q6): the shared formatter, so a total under $1 shows cents ("$0.08/mo"),
          // never "$0/mo estimated savings identified".
          : totalSavings > 0
            ? `${formatSavingsCurrency(totalSavings)}/mo estimated savings identified · ${totalOpps} opportunities`
            // A completed scan with nothing active is not evidence of no savings:
            // a check may have failed or lacked data, and that is not recorded yet.
            : costAnalysisRan
              ? totalOpps > 0
                ? `${totalOpps} active opportunit${totalOpps !== 1 ? 'ies' : 'y'} · no estimated savings figure`
                : 'Cost scan ran · per-check results are not yet recorded'
              : 'No cost scan run yet'

      const severity =
        score === null ? 'medium'
        : score >= 80 ? 'healthy'
        : score >= 65 ? 'medium'
        : score >= 50 ? 'high'
        : 'critical'

      // What the score above does not stand on -- labels only. A partial reason
      // also names the basis the score does stand on (the run-rate estimate).
      const limitations = [
        ANOMALY_LIMITATION[anomalyDetection],
      ].filter((l): l is string => typeof l === 'string')
      const reasonSentences = [COST_BILLED_BASIS, ...limitations]

      return {
        score,
        label: 'Cost Efficiency',
        detail,
        severity,
        delta: null,
        status:
          score === null ? 'warning'
          : score >= 75 ? 'good'
          : score >= 55 ? 'warning'
          : 'risk',
        ready: costAnalysisRan,
        anomalyDetection,
        ...(monthlySpend !== undefined ? { monthlySpend } : {}),
        ...(costSource !== undefined ? { costSource } : {}),
        ...(!costAnalysisRan
          ? { state: 'unavailable' as const, reason: 'No cost scan has completed yet.' }
          : score === null
            ? { state: 'unavailable' as const, insufficientData: true, reason: spendCurrencyNotUsd ? COST_CURRENCY_REASON : COST_INSUFFICIENT_DATA_REASON }
          : limitations.length > 0
            ? { state: 'partial' as const, reason: reasonSentences.map(l => `${l}.`).join(' ') }
            : { state: 'available' as const, reason: null }),
      }
    } catch (err) {
      console.error(
        '[Intelligence] Cost score error:',
        awsErrorForLog(err)
      )
      return {
        score: 0,
        label: 'Cost Efficiency',
        detail: 'Cost score unavailable — please try again shortly',
        severity: 'critical',
        delta: null,
        status: 'risk',
        ready: false,
        state: 'error',
        reason: 'The cost score could not be computed.',
      }
    }
  }

  // ── Security Score ───────────────────

  private async computeSecurityScore(
    organizationId: string
  ): Promise<ComponentScore> {
    let client: PoolClient | undefined
    try {
      client = await pool.connect()

      // Session-scoped (is_local = false): this same `client` is threaded through
      // calculateCurrentRiskScore -> getStats (~10 sequential queries) and the
      // anomaly lookup below, with no wrapping BEGIN/COMMIT — a `true` (local)
      // value would revert before the first RLS-protected query ever ran, silently
      // zeroing out aws_resources/resource_discovery_jobs results on whatever
      // connection the pool handed back next. Same fix as a1f894b / 3687608.
      await client.query(
        "SELECT set_config('app.current_organization_id', $1, false)",
        [organizationId]
      )

      // Live risk score — same computation and readiness signal
      // (resource_discovery_jobs.compliance_scan_completed, via
      // AWSResourcesRepository.getStats().scan_completed) that backs
      // risk-tracking.service.ts / the Security Posture dashboard card.
      const riskScore =
        await this.riskTrackingService
          .calculateCurrentRiskScore(
            organizationId,
            client
          )

      // Critical anomalies -- only read while anomaly detection is running,
      // exactly like the cost component's count above. With detection off no
      // anomaly_detections row is evidence of anything, and since the retired
      // 15-minute job no longer ages 'active' rows out, an old row would
      // otherwise read as "critical issue active" forever (anomalies PR-1
      // review S-3).
      let criticalAnomalies = 0
      if (ANOMALY_DETECTION_ACTIVE) {
        const anomalyResult =
          await client.query(
            `SELECT COUNT(*) as count
             FROM anomaly_detections
             WHERE organization_id = $1
               AND severity = 'critical'
               AND status = 'active'`,
            [organizationId]
          )
        criticalAnomalies = parseInt(anomalyResult.rows[0]?.count ?? '0')
      }

      // Get critical account security findings — without this, criticalIssues
      // only reflected anomaly_detections, so "No critical issues" could show
      // in the detail string even while real critical findings existed and
      // were already dragging riskScore.score down.
      const criticalFindingsResult =
        await client.query(
          `SELECT COUNT(*) as count
           FROM account_security_findings
           WHERE organization_id = $1
             AND severity = 'critical'
             AND status = 'active'`,
          [organizationId]
        )

      const criticalIssues = criticalAnomalies + parseInt(
        criticalFindingsResult.rows[0]
          ?.count ?? '0'
      )

      // No separate penalty here: criticalIssues (anomalies + account_security_findings)
      // is now detail-string-only. Account findings already penalize riskScore.score
      // upstream via RiskTrackingService.calculateCurrentRiskScore -> combineSeverityCounts,
      // so subtracting criticalIssues * 5 here would double-weight them. The old anomaly-only
      // penalty is gone too, since criticalIssues no longer isolates anomalies as a signal
      // that isn't already in the score.
      const score =
        Math.round(riskScore.score)

      return {
        score,
        label: 'Security Posture',
        detail: criticalIssues > 0
          ? `${criticalIssues} critical issue${criticalIssues !== 1 ? 's' : ''} active · Score ${score}/100`
          : `Score ${score}/100 · No critical issues`,
        severity:
          score >= 80 ? 'healthy'
          : score >= 65 ? 'medium'
          : score >= 50 ? 'high'
          : 'critical',
        delta: null,
        status:
          score >= 80 ? 'good'
          : score >= 60 ? 'warning'
          : 'risk',
        // isPreliminary is true until compliance scanning + orphaned-resource
        // detection have actually run for this org — mirrors costAnalysisRan.
        ready: !riskScore.isPreliminary,
        ...(riskScore.isPreliminary
          ? { state: 'unavailable' as const, reason: 'Compliance scanning and orphaned-resource detection have not completed yet.' }
          : { state: 'available' as const, reason: null }),
      }
    } catch (err) {
      console.error(
        '[Intelligence] Security score error:',
        err
      )
      return {
        score: 0,
        label: 'Security Posture',
        detail: 'Security score unavailable — please try again shortly',
        severity: 'critical',
        delta: null,
        status: 'risk',
        ready: false,
        state: 'error',
        reason: 'The security score could not be computed.',
      }
    } finally {
      client?.release()
    }
  }

  // ── Observability Score ──────────────

  private async computeObservabilityScore(
    organizationId: string
  ): Promise<ObservabilityComponentScore> {
    const readiness =
      await this.readinessService
        .getReadiness(organizationId)

    const notMeasured = (
      state: ContextDataState,
      detail: string,
      reason: string | null
    ): ObservabilityComponentScore => ({
      score: null,
      label: 'Observability',
      detail,
      severity: 'critical',
      delta: null,
      status: 'risk',
      ready: false,
      state,
      reason,
    })

    // connected:false is reserved for "no account row"; a credential or
    // evidence failure arrives as a result with state 'error'.
    if (!readiness) {
      return notMeasured('unavailable', 'No AWS account connected', 'no AWS account is connected')
    }
    const score = readiness.readiness_score
    if (score === null) {
      return notMeasured(
        readiness.state,
        readiness.state === 'error'
          ? 'Observability evidence could not be retrieved'
          : 'Alert coverage not measurable yet',
        readiness.reason
      )
    }

    return {
      score,
      label: 'Observability',
      detail: `Alert coverage ${score}% · EC2/RDS only`,
      severity:
        score >= 80 ? 'healthy'
        : score >= 65 ? 'medium'
        : score >= 50 ? 'high'
        : 'critical',
      delta: null,
      status:
        score >= 80
          ? 'good'
          : score >= 60
            ? 'warning'
            : 'risk',
      ready: true,
      state: readiness.state,
      reason: readiness.reason,
      ...(readiness.measured ? { measured: readiness.measured } : {}),
    }
  }

  // ── Top Drivers ──────────────────────

  private buildDrivers(
    cost: CostComponentScore,
    security: ComponentScore,
    observability: ObservabilityComponentScore
  ): SystemDriver[] {
    const drivers: SystemDriver[] = []

    if (cost.ready && cost.score !== null && cost.status !== 'good') {
      const costScore = cost.score
      drivers.push({
        id: 'cost-efficiency',
        type: 'cost',
        severity:
          costScore < 50 ? 'high'
          : 'medium',
        message: cost.detail,
        consequence:
          costScore < 50
            ? 'Significant ongoing waste is reducing budget available for growth'
            : 'Cost inefficiency is reducing system score and budget runway',
        impact_score: Math.round(
          (100 - costScore) * 0.30
        ),
        action: {
          label: 'Review savings',
          path: '/costs/cost-optimization',
        },
      })
    }

    if (security.ready && security.status !== 'good') {
      const securitySeverity =
        security.score < 50
          ? 'critical'
          : security.score < 70
            ? 'high'
            : 'medium'
      const securityConsequence =
        securitySeverity === 'critical'
          ? 'Critical security gaps expose infrastructure to breach risk'
          : securitySeverity === 'high'
            ? 'Security gaps may expose infrastructure to risk'
            : 'Security posture needs attention'
      drivers.push({
        id: 'security-posture',
        type: 'security',
        severity: securitySeverity,
        message: security.detail,
        consequence: securityConsequence,
        impact_score: Math.round(
          (100 - security.score) * 0.40
        ),
        action: {
          label: 'Review security',
          path: '/security',
        },
      })
    }

    if (observability.ready && observability.score !== null && observability.status !== 'good') {
      const obsScore = observability.score
      drivers.push({
        id: 'observability-readiness',
        type: 'observability',
        severity:
          obsScore < 50
            ? 'high'
            : 'medium',
        message: observability.detail,
        consequence:
          obsScore < 50
            ? 'Incidents on resources without an actionable alarm may go undetected'
            : 'Some discovered resources have no actionable alarm',
        impact_score: Math.round(
          (100 - obsScore) * 0.30
        ),
        action: {
          label: 'Fix coverage gaps',
          path: '/observability/alert-history',
        },
      })
    }

    return drivers
      .sort((a, b) =>
        b.impact_score - a.impact_score
      )
      .slice(0, 3)
  }

  // ── Top Action ───────────────────────

  private buildTopAction(
    drivers: SystemDriver[]
  ): TopAction | null {
    if (drivers.length === 0) return null
    const top = drivers[0]
    return {
      message: top.message,
      consequence: top.consequence,
      path: top.action.path,
      severity: top.severity as any,
    }
  }

  // ── Status mapping ───────────────────

  private scoreToStatus(
    score: number
  ): SystemIntelligenceResult['status'] {
    if (score >= 85) return 'Healthy'
    if (score >= 70) return 'Stable'
    if (score >= 50) return 'Degraded'
    return 'At Risk'
  }

  // ── Public method ────────────────────

  /**
   * Canonical, cached entry point -- the single computation both
   * observability.routes.ts (Infrastructure page) and ai-summary.service.ts
   * (Dashboard) call through, so they read the same number within the same
   * short window instead of two independently-computed values on different
   * staleness windows (previously: Infrastructure page always fresh,
   * Dashboard bound to ai-summary's own 4h cache).
   *
   * 2-minute TTL, keyed by organizationId only -- see intelligenceCache above.
   * Only a fully-ready result (system_score != null) is cached as a normal
   * positive entry: a null/Pending result means at least one component isn't
   * ready yet (still scanning, or that component's own error-fallback), which
   * can resolve within seconds, so caching it for the full TTL would make a
   * freshly-completed scan invisible until a stale "Pending" entry expired.
   * A rejected computation (e.g. computeObservabilityScore throwing) is never
   * cached either, and propagates to the caller exactly as it did before this
   * cache existed.
   *
   * The cached result object is shared by reference across cache hits for the
   * same org (never cloned per read) -- the same convention already used by
   * AWSCostService.monthlyCostCache/CloudWatchService.metricsCache elsewhere
   * in this codebase. No current consumer mutates the result it receives.
   */
  async getSystemIntelligence(
    organizationId: string
  ): Promise<SystemIntelligenceResult> {
    // AWS connect PR B: the cache and in-flight entries are keyed by organization AND
    // connection identity, read before the lookup (none: null), so an answer computed
    // for one connection is never served for another, and an old computation that
    // finishes after a change only fills the old connection's entry. When the
    // connection can't be read (e.g. more than one eligible account) nothing is
    // cached or joined: the answer is computed on its own.
    let identity: string | null
    try {
      identity = await currentConnectionIdentity(pool, organizationId)
    } catch {
      return this.computeSystemIntelligenceUncached(organizationId)
    }
    const key = JSON.stringify([organizationId, identity])

    const cached = this.intelligenceCache.get(key)
    if (cached && Date.now() - cached.timestamp < SystemIntelligenceService.INTELLIGENCE_CACHE_TTL) {
      return cached.result
    }

    const inFlight = this.intelligenceInFlight.get(key)
    if (inFlight) {
      return inFlight
    }

    const computePromise = this.computeSystemIntelligenceUncached(organizationId)
      .then((result) => {
        if (result.system_score !== null) {
          this.intelligenceCache.set(key, { result, timestamp: Date.now() })
        }
        return result
      })
      .finally(() => {
        this.intelligenceInFlight.delete(key)
      })

    this.intelligenceInFlight.set(key, computePromise)
    return computePromise
  }

  private async computeSystemIntelligenceUncached(
    organizationId: string
  ): Promise<SystemIntelligenceResult> {
    const [cost, security, observability] =
      await Promise.all([
        this.computeCostScore(
          organizationId
        ),
        this.computeSecurityScore(
          organizationId
        ),
        this.computeObservabilityScore(
          organizationId
        ),
      ])

    // Cost with insufficient data leaves the overall score; the remaining
    // weights are rescaled (security 40/70, alert coverage 30/70).
    const costIncluded = cost.ready && cost.score !== null
    const costExcluded = cost.insufficientData === true && cost.score === null
    const allReady =
      (costIncluded || costExcluded) &&
      security.ready &&
      observability.ready

    let system_score: number | null = null
    let composite_state: SystemIntelligenceResult['composite_state'] = null
    let composite_reason: string | null = null
    let status: SystemIntelligenceResult['status'] = 'Pending'

    if (allReady && observability.score !== null) {
      system_score = costIncluded && cost.score !== null
        ? Math.round(
            cost.score * 0.30 +
            security.score * 0.40 +
            observability.score * 0.30
          )
        : Math.round(
            (security.score * 0.40 +
              observability.score * 0.30) / 0.70
          )
      status = this.scoreToStatus(system_score)
      // Partial when ANY component's evidence is partial; the score above is
      // unchanged either way. Each partial component names its own reason, so
      // no limitation is attributed to another component.
      const partialReasons = ([
        ['Cost', cost],
        ['Security', security],
        ['Alert Coverage', observability],
      ] as const)
        .filter(([, component]) => component.state === 'partial')
        .map(([name, component]) => {
          const reason = component.reason ?? 'evidence is incomplete'
          return `${name}: ${reason.endsWith('.') ? reason : `${reason}.`}`
        })
      if (costExcluded) {
        partialReasons.unshift(`Cost: ${cost.reason ?? COST_INSUFFICIENT_DATA_REASON} The score is weighted over Security and Alert Coverage only.`)
      }
      if (partialReasons.length > 0) {
        composite_state = 'partial'
        composite_reason = partialReasons.join(' ')
      } else {
        composite_state = 'available'
      }
    }

    const top_drivers =
      this.buildDrivers(
        cost,
        security,
        observability
      )

    const top_action =
      this.buildTopAction(top_drivers)

    return {
      system_score,
      composite_state,
      composite_reason,
      status,
      components: {
        cost,
        security,
        observability,
      },
      top_action,
      top_drivers,
      computed_at:
        new Date().toISOString(),
    }
  }
}

// Canonical shared instance -- observability.routes.ts and ai-summary.service.ts
// both import this singleton (instead of each instantiating their own) so the
// intelligenceCache above is actually shared between them. Same pattern as
// aws-cost.service.ts's `export default new AWSCostService()`.
export default new SystemIntelligenceService()
