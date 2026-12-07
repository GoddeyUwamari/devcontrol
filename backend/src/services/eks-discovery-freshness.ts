/**
 * EKS discovery freshness and the extended-support consistency signal, for
 * GET /api/services/coverage's additive `eks_discovery` block (EKS health truth, FD-5 / FD-6).
 * Read from the database only: no AWS call.
 *
 * FD-5: Operational Health may say "No EKS clusters found" only on a successful discovery
 * newer than EKS_NONE_FOUND_MAX_AGE_SECONDS. This module supplies the time of the last
 * successful EKS discovery and whether it is stale; the page keeps its own completeness
 * rule (discoveryEvidence.ts) and adds this bound (UI wording comes later, from a mock).
 *
 * A successful EKS discovery is a completed discovery job whose resource types included
 * `eks` and that carries none of EKS_DISCOVERY_GAP_WARNINGS. Conservative on purpose: any
 * code that might mean the home region's Resource Explorer search (EKS's only listing) didn't
 * run in full disqualifies the job, including a Resource Explorer code from another region
 * (multi-region flag on), so the time can only be too old, never too new.
 *
 * FD-6: the cost scan's EKS extended-support check lists the home region's clusters with
 * eks:ListClusters (cost-optimization.service.ts detectEksExtendedSupport) and stores the
 * count of names it evaluated. Compared with the home region's discovered EKS rows, a
 * difference is exposed as `extended_support_mismatch`. A consistency signal ONLY: equal
 * counts never prove discovery complete, and nothing here or in the evaluator reads it
 * as such.
 */
import { ISSUE_EKS_EXTENDED_SUPPORT } from '../config/optimization-rules'
import {
  DISCOVERY_WARNINGS,
  DISCOVERY_WARNING_SCAN_DEADLINE,
  jobWarnings,
  type DiscoveryWarning,
} from './discovery-warnings'

/** FD-5: "None found" expires 24 h after the last successful EKS discovery. */
export const EKS_NONE_FOUND_MAX_AGE_SECONDS = 24 * 60 * 60

/**
 * Every discovery warning except scan_deadline (documented as a step AFTER the regions:
 * IAM, compliance, orphan detection, cost analysis; what the regions found is kept). Each
 * of the others may mean the Resource Explorer search, or the region it ran in, did not
 * finish: no index, no default view, refused, throttled, failed, cut off, lease lost,
 * connection changed, a region incomplete or never started, a listing cut off.
 */
export const EKS_DISCOVERY_GAP_WARNINGS: readonly DiscoveryWarning[] = DISCOVERY_WARNINGS.filter((code) => code !== DISCOVERY_WARNING_SCAN_DEADLINE)

/** How many recent completed EKS jobs are read (at the 6 h cadence, ~12 days: far past the 24 h bound). */
export const EKS_DISCOVERY_JOBS_READ = 50

export interface EksDiscoveryFreshness {
  /** The newest successful EKS discovery's completion time; null when none among the jobs read. */
  last_successful_at: Date | null
  /** No successful EKS discovery within EKS_NONE_FOUND_MAX_AGE_SECONDS (database clock). */
  stale: boolean
  /**
   * FD-6, present only when a completed cost scan recorded the extended-support check's
   * listing: whether its count of home-region clusters differs from the discovered ones.
   */
  extended_support_mismatch?: boolean
  /** With extended_support_mismatch: the two counts compared, and when the cost scan finished. */
  extended_support_check?: { listed: number; discovered: number; checked_at: Date }
}

export interface EksJobRow {
  completed_at: Date | null
  warnings: unknown
  error_message: string | null
}

/** The newest job (rows are newest first) with no gap warning: its completion time. */
export function lastSuccessfulEksDiscovery(jobs: readonly EksJobRow[]): Date | null {
  for (const job of jobs) {
    if (!(job.completed_at instanceof Date)) continue
    const warnings = jobWarnings(job.warnings, job.error_message)
    if (warnings.some((code) => EKS_DISCOVERY_GAP_WARNINGS.includes(code))) continue
    return job.completed_at
  }
  return null
}

export function isEksDiscoveryStale(lastSuccessfulAt: Date | null, dbNow: Date): boolean {
  if (lastSuccessfulAt === null) return true
  return dbNow.getTime() - lastSuccessfulAt.getTime() > EKS_NONE_FOUND_MAX_AGE_SECONDS * 1000
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0

export function eksDiscoveryFreshnessOf(input: {
  jobs: readonly EksJobRow[]
  dbNow: Date
  discovered: number
  extendedSupport: { listed: unknown; checked_at: Date | null } | null
}): EksDiscoveryFreshness {
  const lastSuccessfulAt = lastSuccessfulEksDiscovery(input.jobs)
  const check = input.extendedSupport
  const comparable = check !== null && isCount(check.listed) && check.checked_at instanceof Date
  return {
    last_successful_at: lastSuccessfulAt,
    stale: isEksDiscoveryStale(lastSuccessfulAt, input.dbNow),
    ...(comparable
      ? {
          extended_support_mismatch: check.listed !== input.discovered,
          extended_support_check: { listed: check.listed as number, discovered: input.discovered, checked_at: check.checked_at as Date },
        }
      : {}),
  }
}

interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>
}

/**
 * One read for the organization: its recent completed EKS discovery jobs, the database
 * clock, its home-region EKS rows (not terminated: the rows the evaluator reads), and the
 * newest completed cost scan's extended-support listing count (a completed check only).
 */
export async function readEksDiscoveryFreshness(db: Queryable, orgId: string, homeRegion: string): Promise<EksDiscoveryFreshness> {
  const { rows } = await db.query(
    `SELECT now() AS db_now,
            COALESCE((
              SELECT json_agg(json_build_object('completed_at', j.completed_at, 'warnings', j.warnings, 'error_message', j.error_message)
                              ORDER BY j.completed_at DESC NULLS LAST, j.created_at DESC, j.id DESC)
                FROM (SELECT ej.completed_at, ej.created_at, ej.id, ej.error_message, to_jsonb(ej) -> 'warnings' AS warnings
                        FROM resource_discovery_jobs ej
                       WHERE ej.organization_id = $1 AND ej.status = 'completed' AND 'eks' = ANY(ej.resource_types)
                       ORDER BY ej.completed_at DESC NULLS LAST, ej.created_at DESC, ej.id DESC
                       LIMIT $3) j
            ), '[]'::json) AS jobs,
            (SELECT COUNT(*) FROM aws_resources r
              WHERE r.organization_id = $1 AND r.resource_type = 'eks' AND r.status <> 'terminated' AND r.region = $2)::int AS discovered,
            es.listed, es.checked_at
       FROM (SELECT 1) one
       LEFT JOIN LATERAL (
         SELECT c.value -> 'eks_extended_support' -> 'evaluated' AS listed, r.completed_at AS checked_at
           FROM cost_analysis_runs r
           CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.checks) = 'array' THEN r.checks ELSE '[]'::jsonb END) c
          WHERE r.organization_id = $1 AND r.completed_at IS NOT NULL
            AND c.value ->> 'issue' = $4 AND c.value ->> 'outcome' = 'complete'
            AND c.value ? 'eks_extended_support'
          ORDER BY r.completed_at DESC, r.created_at DESC
          LIMIT 1
       ) es ON true`,
    [orgId, homeRegion, EKS_DISCOVERY_JOBS_READ, ISSUE_EKS_EXTENDED_SUPPORT]
  )
  const row = rows[0]
  const toDate = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as string))
  const jobs: EksJobRow[] = (Array.isArray(row.jobs) ? row.jobs : []).map((job: any) => ({
    completed_at: toDate(job.completed_at),
    warnings: job.warnings,
    error_message: typeof job.error_message === 'string' ? job.error_message : null,
  }))
  return eksDiscoveryFreshnessOf({
    jobs,
    dbNow: row.db_now instanceof Date ? row.db_now : new Date(row.db_now),
    discovered: row.discovered,
    extendedSupport: row.checked_at === null || row.checked_at === undefined ? null : { listed: row.listed, checked_at: toDate(row.checked_at) },
  })
}
