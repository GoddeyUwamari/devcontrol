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
 * `eks`, whose regions include the CURRENT home region, and that carries none of
 * EKS_DISCOVERY_GAP_WARNINGS. Fix round 4 (F2): a job records the regions it scanned
 * (resource_discovery_jobs.regions: the home region at the time for a home-region scan,
 * awsResourceDiscovery.ts openDiscoveryJob; the regions started for a multi-region scan), so a
 * scan of the former home region never counts as fresh for the new one; a job with no regions
 * recorded never counts either. Conservative on purpose: any code that might mean the home
 * region's Resource Explorer search (EKS's only listing) didn't run in full disqualifies the
 * job, so the time can only be too old, never too new.
 *
 * Resource Explorer codes (RESOURCE_EXPLORER_CODES: no_index, no_view, denied, throttled,
 * failed) count only when they are the home region's (founder ruling RR-M2, Nov 21, the rule
 * the frontend already follows: app/(app)/services/coverage.ts homeRegionWarnings). A job's
 * warnings are ONE list shared by every region it scanned, so (lastSuccessfulEksDiscovery):
 *   1. any other gap warning disqualifies the job, as before;
 *   2. a job whose regions are only the home region (a home-region scan, the multi-region
 *      flag off included): any Resource Explorer code disqualifies it. aws_account_regions is
 *      not consulted: with the flag off the home row can read ok with no code even when the
 *      search had no view;
 *   3. a job that scanned other regions too: a Resource Explorer code is ignored only when it
 *      is proven not the home region's: the home region's aws_account_regions row, for the
 *      current connection's AWS account, was written by this job (last_scan_started_at =
 *      the job's started_at, as recordRegionScanStatus writes it) and its last_error_code is
 *      not a Resource Explorer code. A region whose own result is ok records its Resource
 *      Explorer warning as its code (awsResourceDiscovery.ts scanRegions); one whose result
 *      is not ok also leaves a gap warning of another kind on the job (region_incomplete, or
 *      discovery_listing_truncated / deletion_detection_paused_truncated_index for a cut-off
 *      listing), which rule 1 already counts. No row, a row a later job has written since, or
 *      a row carrying a Resource Explorer code: the job stays disqualified.
 *
 * FD-6: the cost scan's EKS extended-support check lists the home region's clusters with
 * eks:ListClusters (cost-optimization.service.ts detectEksExtendedSupport) and stores the
 * count of names it evaluated, with the verdict counts for each. Compared with the home
 * region's discovered EKS rows, a difference is exposed as `extended_support_mismatch`. A
 * consistency signal ONLY: diagnostic evidence, never a health result. Equal counts never
 * prove discovery complete, and nothing reads the flag into a health count, a cluster's
 * status, the Dashboard's totals or a scan's completeness (a guard test pins who imports this).
 *
 * Fix round 1 (R5), fail safe. A cost scan is compared only when:
 *   - it was created after the current AWS connection was made (aws_accounts.connected_at,
 *     written once when the connection row is inserted); with no such time, nothing is compared;
 *   - its stored counts account for every cluster it listed (each listed name ends in exactly
 *     one verdict bucket); otherwise nothing is compared.
 * Then each listed cluster is one of:
 *   - positively identified as not comparable: an EKS connected cluster or an Outposts cluster
 *     (excluded.connected / excluded.outposts_local: DescribeCluster returned its
 *     connectorConfig / outpostConfig, for a cluster whose account, region and name were verified
 *     first). Fix round 4 (F1, Option 5): any such cluster makes the whole comparison's
 *     comparability unknown, so no mismatch is asserted;
 *   - comparable: DescribeCluster identified it as a regular cluster of this account and region
 *     (flagged, not flagged, or a version-level couldn't check);
 *   - of unknown comparability: not described (describe_failed), deleted since the listing
 *     (not_found), being deleted (deleting), an identity that doesn't match the scan
 *     (identity_mismatch), or a status the check doesn't evaluate (cluster_status: CREATING,
 *     UPDATING, PENDING, FAILED; a new cluster may not be indexed yet).
 * With no identified exclusion, the discovered count is consistent with any number between
 * `comparable` and `comparable + not_comparable`; only a count outside that range is a mismatch,
 * so a cluster of unknown comparability never contributes to one.
 */
import { ISSUE_EKS_EXTENDED_SUPPORT } from '../config/optimization-rules'
import {
  DISCOVERY_WARNINGS,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_INDEX,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW,
  DISCOVERY_WARNING_SCAN_DEADLINE,
  RESOURCE_EXPLORER_FAILURE_CODES,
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

/**
 * The Resource Explorer codes: counted only when they are the home region's (RR-M2; see the
 * module comment). Each is also a region's last_error_code when it was that region's.
 */
export const RESOURCE_EXPLORER_CODES: readonly DiscoveryWarning[] = [
  DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_INDEX,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW,
  ...RESOURCE_EXPLORER_FAILURE_CODES,
]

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
  /**
   * With extended_support_mismatch: the counts compared, and when the cost scan finished.
   *   listed                ListClusters names the check evaluated (home region)
   *   excluded_identified   connected + Outposts clusters, positively identified (left out)
   *   comparable            clusters DescribeCluster identified as regular clusters here
   *   unknown_comparability clusters whose comparability couldn't be established (never a mismatch)
   *   discovered            home-region EKS rows, not terminated
   */
  extended_support_check?: {
    listed: number
    excluded_identified: number
    comparable: number
    unknown_comparability: number
    discovered: number
    checked_at: Date
  }
}

export interface EksJobRow {
  completed_at: Date | null
  warnings: unknown
  error_message: string | null
  /** The regions the job scanned (resource_discovery_jobs.regions). Absent: treated as home-only. */
  regions?: unknown
  /** The job's started_at, as UTC text to the microsecond (startedKey); null when it has none. */
  started_key?: string | null
}

/**
 * The current home region's aws_account_regions row, for the current connection's AWS account:
 * which scan last wrote it (its last_scan_started_at, as startedKey text) and that scan's code.
 */
export interface HomeRegionRow {
  started_key: string | null
  last_error_code: string | null
}

/** The current home region and its row (null: no row, or no AWS account to read it for). */
export interface HomeRegionEvidence {
  region: string
  row: HomeRegionRow | null
}

/**
 * Rule 3 (RR-M2): whether the job's Resource Explorer codes are proven not the home region's.
 * Only for a job that scanned a region other than the home region, and only when the home
 * region's row was written by this job with a code that is not a Resource Explorer code.
 */
function resourceExplorerCodesNotHome(job: EksJobRow, home: HomeRegionEvidence | undefined): boolean {
  if (home === undefined) return false
  const regions = Array.isArray(job.regions) ? job.regions : []
  // Rule 2: a home-region-only scan never consults the row.
  if (!regions.some((region) => region !== home.region)) return false
  const row = home.row
  if (row === null) return false
  if (typeof job.started_key !== 'string' || typeof row.started_key !== 'string') return false
  if (row.started_key !== job.started_key) return false
  return !(RESOURCE_EXPLORER_CODES as readonly string[]).includes(row.last_error_code ?? '')
}

/**
 * The newest job (rows are newest first) with no gap warning that counts: its completion time.
 * Without `home`, every Resource Explorer code counts (the strict rule).
 */
export function lastSuccessfulEksDiscovery(jobs: readonly EksJobRow[], home?: HomeRegionEvidence): Date | null {
  for (const job of jobs) {
    if (!(job.completed_at instanceof Date)) continue
    const gaps = jobWarnings(job.warnings, job.error_message).filter((code) => EKS_DISCOVERY_GAP_WARNINGS.includes(code))
    // Rule 1: any gap warning that is not a Resource Explorer code.
    if (gaps.some((code) => !RESOURCE_EXPLORER_CODES.includes(code))) continue
    // Rules 2 and 3: a Resource Explorer code, unless proven not the home region's.
    if (gaps.length > 0 && !resourceExplorerCodesNotHome(job, home)) continue
    return job.completed_at
  }
  return null
}

export function isEksDiscoveryStale(lastSuccessfulAt: Date | null, dbNow: Date): boolean {
  if (lastSuccessfulAt === null) return true
  return dbNow.getTime() - lastSuccessfulAt.getTime() > EKS_NONE_FOUND_MAX_AGE_SECONDS * 1000
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0

/**
 * The stored extended-support verdict buckets (EksExtendedSupportCheckCounts), by what each says
 * about comparing that cluster with discovery. Every bucket the detector writes is listed here
 * exactly once; a stored count with a bucket missing, an extra bucket, or a total that doesn't
 * equal `evaluated` is not compared at all.
 */
export const EXTENDED_SUPPORT_COMPARABILITY = {
  excluded_identified: [['excluded', 'connected'], ['excluded', 'outposts_local']],
  comparable: [
    ['flagged'],
    ['not_flagged', 'standard_support'],
    ['not_flagged', 'upgrade_policy_standard'],
    ['couldnt_check', 'version_missing'],
    ['couldnt_check', 'version_not_listed'],
    ['couldnt_check', 'version_conflict'],
    ['couldnt_check', 'version_status_unrecognised'],
    ['couldnt_check', 'dates_contradict_status'],
    ['couldnt_check', 'unsupported_version'],
    ['couldnt_check', 'upgrade_policy_unknown'],
  ],
  unknown_comparability: [
    ['excluded', 'deleting'],
    ['excluded', 'not_found'],
    ['couldnt_check', 'describe_failed'],
    ['couldnt_check', 'identity_mismatch'],
    ['couldnt_check', 'cluster_status'],
  ],
} as const satisfies Record<string, ReadonlyArray<readonly [string] | readonly [string, string]>>

type ComparabilityCounts = { listed: number; excluded_identified: number; comparable: number; unknown_comparability: number }

/** The stored check's counts by comparability, or null when they don't account for every listed cluster. */
export function extendedSupportComparabilityOf(stored: unknown): ComparabilityCounts | null {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return null
  const counts = stored as Record<string, unknown>
  if (!isCount(counts.evaluated)) return null
  const read = (path: readonly string[]): number | null => {
    const value = path.length === 1 ? counts[path[0]] : (counts[path[0]] as Record<string, unknown> | null | undefined)?.[path[1]]
    return isCount(value) ? value : null
  }
  const sum = (paths: ReadonlyArray<readonly string[]>): number | null => {
    let total = 0
    for (const path of paths) {
      const value = read(path)
      if (value === null) return null
      total += value
    }
    return total
  }
  // Every nested bucket the stored counts carry must be one this table classifies.
  const known = new Set(Object.values(EXTENDED_SUPPORT_COMPARABILITY).flat().map((path) => path.join('.')))
  for (const group of ['not_flagged', 'couldnt_check', 'excluded']) {
    const value = counts[group]
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    if (Object.keys(value).some((key) => !known.has(`${group}.${key}`))) return null
  }
  const excluded = sum(EXTENDED_SUPPORT_COMPARABILITY.excluded_identified)
  const comparable = sum(EXTENDED_SUPPORT_COMPARABILITY.comparable)
  const unknown = sum(EXTENDED_SUPPORT_COMPARABILITY.unknown_comparability)
  if (excluded === null || comparable === null || unknown === null) return null
  if (excluded + comparable + unknown !== counts.evaluated) return null
  return { listed: counts.evaluated, excluded_identified: excluded, comparable, unknown_comparability: unknown }
}

/**
 * A mismatch only when the discovered count is outside what the comparable clusters allow.
 * Fix round 4 (F1, founder ruling Dec 8, Option 5): when the scan excluded any verified connected
 * or Outposts cluster (excluded_identified; judgeEksCluster verifies the account, region and name
 * before classifying one), comparability is unknown: Resource Explorer may or may not index those
 * clusters, and the stored counts carry no identity to tell (counts only, by contract). Never a
 * mismatch then, in either direction.
 */
export function isExtendedSupportMismatch(counts: Pick<ComparabilityCounts, 'excluded_identified' | 'comparable' | 'unknown_comparability'>, discovered: number): boolean {
  if (counts.excluded_identified > 0) return false
  return discovered < counts.comparable || discovered > counts.comparable + counts.unknown_comparability
}

export function eksDiscoveryFreshnessOf(input: {
  jobs: readonly EksJobRow[]
  /** The current home region and its row (RR-M2); absent: every Resource Explorer code counts. */
  home?: HomeRegionEvidence
  dbNow: Date
  discovered: number
  /**
   * The newest completed cost scan created after the current connection was made (the SQL
   * filters on it); null when there is none or the connection time isn't known.
   */
  extendedSupport: { counts: unknown; checked_at: Date | null } | null
}): EksDiscoveryFreshness {
  const lastSuccessfulAt = lastSuccessfulEksDiscovery(input.jobs, input.home)
  const check = input.extendedSupport
  const counts = check !== null && check.checked_at instanceof Date ? extendedSupportComparabilityOf(check.counts) : null
  return {
    last_successful_at: lastSuccessfulAt,
    stale: isEksDiscoveryStale(lastSuccessfulAt, input.dbNow),
    ...(counts !== null && isCount(input.discovered)
      ? {
          extended_support_mismatch: isExtendedSupportMismatch(counts, input.discovered),
          extended_support_check: { ...counts, discovered: input.discovered, checked_at: check!.checked_at as Date },
        }
      : {}),
  }
}

interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>
}

/** A timestamptz as UTC text to the microsecond: equal text, equal instant (no session time zone). */
const startedKey = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')`

/**
 * Two reads for the organization. The first: its recent completed EKS discovery jobs that
 * scanned the current home region (F2), the database clock, and its home-region EKS rows (not terminated: the rows the evaluator reads).
 * The second: the newest completed cost scan's extended-support counts (a completed check only)
 * among the scans CREATED AFTER `connectedAt`, the current connection's creation time (R5). With
 * no connection time, no cost scan matches (the comparison is left out).
 *
 * Fix round 3: the cost scan read is a statement of its own so its organization predicate is at
 * the top level, as the cost_analysis_runs tenant-scope guard requires. Same rows, same order.
 *
 * RR-M2: a third statement reads the home region's aws_account_regions row for this
 * organization AND the current connection's AWS account (`awsAccountId`, the account the scan
 * lease and the region rows are keyed by), both predicates at its top level. With no AWS
 * account, nothing is read and every Resource Explorer code counts. Times are compared as UTC
 * text to the microsecond (STARTED_KEY), never as JavaScript Dates (milliseconds).
 */
export async function readEksDiscoveryFreshness(
  db: Queryable,
  orgId: string,
  homeRegion: string,
  connectedAt: Date | null,
  awsAccountId: string | null
): Promise<EksDiscoveryFreshness> {
  const since = connectedAt instanceof Date && !Number.isNaN(connectedAt.getTime()) ? connectedAt : null
  const { rows } = await db.query(
    `SELECT now() AS db_now,
            COALESCE((
              SELECT json_agg(json_build_object('completed_at', j.completed_at, 'warnings', j.warnings, 'error_message', j.error_message,
                                                'regions', j.regions, 'started_key', ${startedKey('j.started_at')})
                              ORDER BY j.completed_at DESC NULLS LAST, j.created_at DESC, j.id DESC)
                FROM (SELECT ej.completed_at, ej.created_at, ej.id, ej.error_message, to_jsonb(ej) -> 'warnings' AS warnings,
                             ej.regions, ej.started_at
                        FROM resource_discovery_jobs ej
                       WHERE ej.organization_id = $1 AND ej.status = 'completed' AND 'eks' = ANY(ej.resource_types)
                         AND $2::varchar = ANY(ej.regions)
                       ORDER BY ej.completed_at DESC NULLS LAST, ej.created_at DESC, ej.id DESC
                       LIMIT $3) j
            ), '[]'::json) AS jobs,
            (SELECT COUNT(*) FROM aws_resources r
              WHERE r.organization_id = $1 AND r.resource_type = 'eks' AND r.status <> 'terminated' AND r.region = $2)::int AS discovered`,
    [orgId, homeRegion, EKS_DISCOVERY_JOBS_READ]
  )
  const row = rows[0]
  const { rows: checks } = await db.query(
    `SELECT c.value -> 'eks_extended_support' AS counts, r.completed_at AS checked_at
       FROM cost_analysis_runs r
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.checks) = 'array' THEN r.checks ELSE '[]'::jsonb END) c
      WHERE r.organization_id = $1 AND r.completed_at IS NOT NULL
        AND $2::timestamptz IS NOT NULL AND r.created_at > $2::timestamptz
        AND c.value ->> 'issue' = $3 AND c.value ->> 'outcome' = 'complete'
        AND c.value ? 'eks_extended_support'
      ORDER BY r.completed_at DESC, r.created_at DESC
      LIMIT 1`,
    [orgId, since, ISSUE_EKS_EXTENDED_SUPPORT]
  )
  const check = checks[0]
  const { rows: homeRows } =
    typeof awsAccountId === 'string' && awsAccountId !== ''
      ? await db.query(
          `SELECT ${startedKey('ar.last_scan_started_at')} AS started_key, ar.last_error_code
             FROM aws_account_regions ar
            WHERE ar.organization_id = $1 AND ar.aws_account_id = $2 AND ar.region = $3`,
          [orgId, awsAccountId, homeRegion]
        )
      : { rows: [] as any[] }
  const homeRow = homeRows[0]
  const toDate = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as string))
  const jobs: EksJobRow[] = (Array.isArray(row.jobs) ? row.jobs : []).map((job: any) => ({
    completed_at: toDate(job.completed_at),
    warnings: job.warnings,
    error_message: typeof job.error_message === 'string' ? job.error_message : null,
    regions: job.regions,
    started_key: typeof job.started_key === 'string' ? job.started_key : null,
  }))
  return eksDiscoveryFreshnessOf({
    jobs,
    home: {
      region: homeRegion,
      row:
        homeRow === undefined
          ? null
          : {
              started_key: typeof homeRow.started_key === 'string' ? homeRow.started_key : null,
              last_error_code: typeof homeRow.last_error_code === 'string' ? homeRow.last_error_code : null,
            },
    },
    dbNow: row.db_now instanceof Date ? row.db_now : new Date(row.db_now),
    discovered: row.discovered,
    extendedSupport: check === undefined || check.checked_at === null || check.checked_at === undefined ? null : { counts: check.counts, checked_at: toDate(check.checked_at) },
  })
}
