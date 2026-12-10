/**
 * Typed reads of the multi-region scan foundation tables created by
 * database/migrations-admin/202610191200_create_multi_region_scan_foundation.sql:
 *
 *   aws_account_regions          per (organization, AWS account, region) state
 *   aws_scan_leases, job_leases  leases with fencing tokens
 *   organization_feature_flags   per-organization flags, OFF unless a row says enabled
 *
 * Reads, plus the writes discovery makes to aws_account_regions: the account's
 * region list (recordRegionList, multi-region M5a), the home region's scan status
 * (recordHomeRegionScanStatus, M5b) and, in a multi-region scan, each region's
 * (recordRegionScanStatus, PR 1). Acquiring,
 * renewing and releasing leases (the fencing-token contract in the migration's
 * header) is implemented with the code that takes them (scan-lease.ts).
 *
 * TENANT ISOLATION is enforced twice, independently: every statement carries an
 * explicit organization predicate, and the tables force row-level security, so
 * the caller's connection must carry app.current_organization_id. Every function
 * takes the caller's executor; none opens a connection of its own.
 */
import { ClientBase, PoolClient } from 'pg';
import { HeldLease, withFencedTransaction } from '../services/scan-lease';
import type { ListedRegion } from '../services/region-list';
import type { HomeRegionScanResult } from '../services/region-scan-status';
import { safeDiagnostic } from '../services/region-log-context';
import { RESOURCE_EXPLORER_FAILURE_CODES } from '../services/discovery-warnings';

/** A connection the caller has already tagged with the organization. */
type Executor = Pick<PoolClient, 'query'>;

/** The flag that gates multi-region discovery per organization (multi-region PR 1). */
export const MULTI_REGION_DISCOVERY_FLAG = 'multi_region_discovery';

export type RegionScanStatus =
  | 'ok'
  | 'partial'
  | 'denied'
  | 'failed'
  | 'timed_out'
  | 'skipped_locked'
  | 'not_enabled'
  | 'never_scanned';

export interface AccountRegion {
  organizationId: string;
  awsAccountId: string;
  region: string;
  optInStatus: string | null;
  enabled: boolean;
  scanEnabled: boolean;
  firstSeenAt: Date;
  lastListedAt: Date | null;
  disabledAt: Date | null;
  lastScanStartedAt: Date | null;
  lastScanFinishedAt: Date | null;
  lastSuccessAt: Date | null;
  lastScanStatus: RegionScanStatus;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  consecutiveFailures: number;
  updatedAt: Date;
}

interface LeaseTiming {
  /** Opaque: compared only by equality. A string because it is a 64-bit value. */
  fencingToken: string;
  holder: string;
  acquiredAt: Date;
  heartbeatAt: Date;
  expiresAt: Date;
  releasedAt: Date | null;
  /** released_at IS NULL AND expires_at > now(), evaluated by the database. */
  held: boolean;
}

export interface ScanLease extends LeaseTiming {
  organizationId: string;
  awsAccountId: string;
  scanKind: string;
  jobId: string | null;
}

export interface JobLease extends LeaseTiming {
  organizationId: string;
  jobName: string;
  lastCompletedAt: Date | null;
}

const HELD_SQL = '(released_at IS NULL AND expires_at > now()) AS held';

function mapLeaseTiming(row: any): LeaseTiming {
  return {
    fencingToken: String(row.fencing_token),
    holder: row.holder,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
    releasedAt: row.released_at,
    held: row.held,
  };
}

/**
 * Whether `flag` is ON for the organization. No row means OFF: flags default
 * to off, and only a row with enabled = true turns one on.
 *
 * Generic. NOT for multi_region_discovery (default-on PR-1): that flag is read only by
 * multi-region-switch.repository.ts's resolveMultiRegionDiscovery, which adds the platform
 * switch; the static guard (multi-region-switch-guard.test.ts) holds every other source
 * file to that.
 */
export async function isOrganizationFeatureEnabled(
  db: Executor,
  organizationId: string,
  flag: string
): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT enabled FROM organization_feature_flags
      WHERE organization_id = $1 AND flag = $2`,
    [organizationId, flag]
  );
  return rows[0]?.enabled === true;
}

/** Every recorded region of one AWS account, by region name. */
export async function listAccountRegions(
  db: Executor,
  organizationId: string,
  awsAccountId: string
): Promise<AccountRegion[]> {
  const { rows } = await db.query(
    `SELECT * FROM aws_account_regions
      WHERE organization_id = $1 AND aws_account_id = $2
      ORDER BY region`,
    [organizationId, awsAccountId]
  );
  return rows.map((row: any) => ({
    organizationId: row.organization_id,
    awsAccountId: row.aws_account_id,
    region: row.region,
    optInStatus: row.opt_in_status,
    enabled: row.enabled,
    scanEnabled: row.scan_enabled,
    firstSeenAt: row.first_seen_at,
    lastListedAt: row.last_listed_at,
    disabledAt: row.disabled_at,
    lastScanStartedAt: row.last_scan_started_at,
    lastScanFinishedAt: row.last_scan_finished_at,
    lastSuccessAt: row.last_success_at,
    lastScanStatus: row.last_scan_status,
    lastErrorCode: row.last_error_code,
    lastErrorMessage: row.last_error_message,
    consecutiveFailures: row.consecutive_failures,
    updatedAt: row.updated_at,
  }));
}

/** The lease row for one (organization, AWS account, scan kind), held or not; null if never taken. */
export async function getScanLease(
  db: Executor,
  organizationId: string,
  awsAccountId: string,
  scanKind: string
): Promise<ScanLease | null> {
  const { rows } = await db.query(
    `SELECT *, ${HELD_SQL} FROM aws_scan_leases
      WHERE organization_id = $1 AND aws_account_id = $2 AND scan_kind = $3`,
    [organizationId, awsAccountId, scanKind]
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    ...mapLeaseTiming(row),
    organizationId: row.organization_id,
    awsAccountId: row.aws_account_id,
    scanKind: row.scan_kind,
    jobId: row.job_id,
  };
}

/** The lease row for one (organization, job name), held or not; null if never taken. */
export async function getJobLease(
  db: Executor,
  organizationId: string,
  jobName: string
): Promise<JobLease | null> {
  const { rows } = await db.query(
    `SELECT *, ${HELD_SQL} FROM job_leases
      WHERE organization_id = $1 AND job_name = $2`,
    [organizationId, jobName]
  );
  if (rows.length === 0) return null;
  const row = rows[0];
  return {
    ...mapLeaseTiming(row),
    organizationId: row.organization_id,
    jobName: row.job_name,
    lastCompletedAt: row.last_completed_at,
  };
}

/**
 * Records the account's region list (multi-region plan M5a, m5-plan.md §2.5,
 * §3): one row per listed region, in one transaction that starts with the
 * scan lease's commit fence (token and account check, F17). The organization
 * and the AWS account are the lease's, never values from the AWS response.
 *
 * Only the list columns are written: opt_in_status, enabled, last_listed_at
 * (one value for every row of this list, the transaction's now()),
 * disabled_at, updated_at; first_seen_at and every scan column keep their
 * defaults on insert and their values on update. disabled_at is set when a
 * region that was enabled is listed as not enabled, cleared when it is listed
 * as enabled again, and otherwise kept.
 *
 * No row is ever deleted: a region missing from this list keeps its row and
 * its older last_listed_at, which is how readers tell it is not in the
 * latest list. Throws as the fence does (LeaseLostError, AwsAccountAmbiguousError);
 * the transaction then writes nothing. Returns the number of rows written.
 */
export async function recordRegionList(client: ClientBase, lease: HeldLease, regions: readonly ListedRegion[]): Promise<number> {
  if (lease.key.table !== 'aws_scan_leases') throw new Error('recordRegionList: a scan lease is required');
  const { organizationId, awsAccountId } = lease.key;
  return withFencedTransaction(client, lease, async () => {
    const result = await client.query(
      `INSERT INTO aws_account_regions (organization_id, aws_account_id, region, opt_in_status, enabled, last_listed_at)
       SELECT $1, $2, r.region, r.opt_in_status, r.enabled, now()
         FROM unnest($3::text[], $4::text[], $5::boolean[]) AS r(region, opt_in_status, enabled)
       ON CONFLICT (organization_id, aws_account_id, region) DO UPDATE
         SET opt_in_status = EXCLUDED.opt_in_status,
             enabled = EXCLUDED.enabled,
             last_listed_at = EXCLUDED.last_listed_at,
             disabled_at = CASE
               WHEN EXCLUDED.enabled THEN NULL
               WHEN aws_account_regions.enabled THEN now()
               ELSE aws_account_regions.disabled_at
             END,
             updated_at = now()`,
      [
        organizationId,
        awsAccountId,
        regions.map((r) => r.region),
        regions.map((r) => r.optInStatus),
        regions.map((r) => r.enabled),
      ]
    );
    return result.rowCount ?? 0;
  });
}

/**
 * Records the home region's scan status (multi-region plan M5b, m5-plan.md
 * §13) on its existing row, in one transaction that starts with the scan
 * lease's commit fence (token and account check, F18). The organization and
 * the AWS account are the lease's.
 *
 * Only the scan columns are written: last_scan_status, last_error_code,
 * last_scan_started_at (the job's own started_at), last_scan_finished_at,
 * last_success_at (now() for `ok`; every other status keeps the previous
 * value), consecutive_failures (0 for `ok`, +1 for a failure, kept for
 * `partial`, except 0 for a `partial` whose code is a Resource Explorer failure code:
 * region-access PR (b), a scan whose only gap was the optional Resource Explorer source
 * completed, so it is not a failed scan; last_success_at still does not move, because
 * the region was not fully listed), updated_at, and last_error_message (region-access PR 1: the result's
 * diagnostic, `<source>:<operation>:<AWS error name>`, only when it has exactly that
 * shape and the result has a code; otherwise NULL, so every scan replaces it as it
 * replaces last_error_code, and an `ok` scan clears it). The list columns are never
 * written; no row is inserted or deleted. A row whose last scan started after
 * this scan's job is left as it is, so an older scan never overwrites a newer
 * one's status.
 *
 * Returns the number of rows written: 0 when the home region has no row (its
 * list was never stored) or a newer scan's status is already there. Throws as
 * the fence does (LeaseLostError, AwsAccountAmbiguousError); the transaction
 * then writes nothing.
 */
export async function recordHomeRegionScanStatus(
  client: ClientBase,
  lease: HeldLease,
  scan: { region: string; jobId: string; result: HomeRegionScanResult }
): Promise<number> {
  return writeRegionScanStatus('recordHomeRegionScanStatus', client, lease, scan);
}

/**
 * Records one region's scan status (multi-region PR 1, A6): the same write as
 * recordHomeRegionScanStatus, for any region of a multi-region scan, written once at
 * the end of that region's run. last_scan_started_at and last_scan_finished_at are
 * written together, in one statement, so the scan_time_order CHECK always holds;
 * the started time is the job's (a region "done in this scan" is one whose
 * last_scan_started_at equals the running job's started_at). The result carries the
 * region's reason code (region-run.ts). Returns the rows written (0: no row for the
 * region, or a newer scan's status is there).
 */
export async function recordRegionScanStatus(
  client: ClientBase,
  lease: HeldLease,
  scan: { region: string; jobId: string; result: HomeRegionScanResult }
): Promise<number> {
  return writeRegionScanStatus('recordRegionScanStatus', client, lease, scan);
}

/**
 * The regions a multi-region scan scans (multi-region PR 1): the enabled rows of the
 * account's latest stored region list (every row of one list shares its
 * last_listed_at), minus any a customer allow-list excluded (scan_enabled = false).
 * A region that is not enabled (an opt-in region the account has not enabled) is
 * never returned. Empty when no list was ever stored.
 */
export async function listScanRegions(db: Executor, organizationId: string, awsAccountId: string): Promise<string[]> {
  const { rows } = await db.query(
    `SELECT region FROM aws_account_regions
      WHERE organization_id = $1 AND aws_account_id = $2 AND enabled AND scan_enabled
        AND last_listed_at = (SELECT max(last_listed_at) FROM aws_account_regions
                               WHERE organization_id = $1 AND aws_account_id = $2)
      ORDER BY region`,
    [organizationId, awsAccountId]
  );
  return rows.map((row: { region: string }) => row.region);
}

async function writeRegionScanStatus(
  caller: string,
  client: ClientBase,
  lease: HeldLease,
  scan: { region: string; jobId: string; result: HomeRegionScanResult }
): Promise<number> {
  if (lease.key.table !== 'aws_scan_leases') throw new Error(`${caller}: a scan lease is required`);
  const { organizationId, awsAccountId } = lease.key;
  return withFencedTransaction(client, lease, async () => {
    const result = await client.query(
      `UPDATE aws_account_regions r
          SET last_scan_status = $5::text,
              last_error_code = $6,
              last_error_message = CASE WHEN $6::varchar IS NULL THEN NULL ELSE $7::text END,
              last_scan_started_at = j.started_at,
              last_scan_finished_at = now(),
              last_success_at = CASE WHEN $5::text = 'ok' THEN now() ELSE r.last_success_at END,
              consecutive_failures = CASE
                WHEN $5::text = 'ok' THEN 0
                WHEN $5::text = 'partial' AND $6::varchar = ANY($8::varchar[]) THEN 0
                WHEN $5::text = 'partial' THEN r.consecutive_failures
                ELSE r.consecutive_failures + 1
              END,
              updated_at = now()
         FROM resource_discovery_jobs j
        WHERE r.organization_id = $1 AND r.aws_account_id = $2 AND r.region = $3
          AND j.id = $4 AND j.organization_id = $1
          AND (r.last_scan_started_at IS NULL OR r.last_scan_started_at <= j.started_at)`,
      [
        organizationId,
        awsAccountId,
        scan.region,
        scan.jobId,
        scan.result.status,
        scan.result.errorCode,
        // Never AWS text: only a value of the diagnostic shape is written (region-log-context.ts).
        scan.result.errorCode === null ? null : safeDiagnostic(scan.result.diagnostic),
        // Region-access PR (b): the codes whose `partial` resets consecutive_failures.
        [...RESOURCE_EXPLORER_FAILURE_CODES],
      ]
    );
    return result.rowCount ?? 0;
  });
}
