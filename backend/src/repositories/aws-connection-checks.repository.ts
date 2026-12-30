/**
 * aws_connection_checks (AWS connect PR D1, admin migration
 * 202611111200_create_aws_connection_checks.sql): one row per aws_accounts row,
 * holding the connection's health (connection-health.ts), the role's unique ID,
 * the saved permission probes, the policy-set compare, the per-source outcome of
 * the latest scan, and the owner's Check again cooldown.
 *
 * Postgres-owned with row level security forced: every statement runs on a
 * connection tagged for the organization (the fences below set the tag LOCAL;
 * request reads are tagged by the request lifecycle). devcontrol has SELECT,
 * INSERT and UPDATE only.
 *
 * Writes:
 *   - are fenced with the connection identity the work started with
 *     (aws-connection-fence.ts), or run inside the scan's lease fence, so work
 *     for a connection that is no longer the active one writes nothing;
 *   - are monotonic: each one carries the time of the evidence it records and
 *     never replaces newer evidence;
 *   - are fail-soft where a caller says so (recordAssumeOutcomeSoft): a missing
 *     table (the migration not applied yet, D1-D13) or any database failure is
 *     logged by name and never fails a scan or a connect.
 */
import type { ClientBase } from 'pg';
import { pool as defaultPool } from '../config/database';
import { withConnectionFence, isConnectionChanged, type FenceConnectionSource } from '../services/aws-connection-fence';
import {
  EMPTY_HEALTH,
  displayHealth,
  nextHealth,
  parseClassifiedFailures,
  storedClassifiedFailures,
  type AssumeAttempt,
  type AssumeResult,
  type HealthDisplay,
  type HealthRow,
} from '../services/connection-health';
import {
  savedContractStatus,
  savedRoleContractVersion,
  savedUnreadableCause,
  type InlinePolicyVerdict,
  type InlineVerdictField,
  type PolicyCompareResult,
  type RoleContractStatus,
  type RoleContractVersion,
  type UnreadableCause,
} from '../services/connect-policy-compare';
import {
  COST_EXPLORER_ACTION,
  isKnownPermissionStatus,
  knownNotVerifiedCause,
  knownRefusedAction,
  type PermissionCheckEntry,
} from '../services/connect-permission-check';
import type { SourceStatus } from '../services/source-outcome';
import { parseStoredReadiness, type StoredComputeOptimizerReadiness } from '../services/compute-optimizer-readiness';
import { isClassifiedFailure, type AwsFailure } from '../services/aws-connection-failure';
import { insertAuditEventInTransaction, type AuditRequestContext } from '../services/auditEvents.service';

export const AWS_CONNECTION_CHECKS_TABLE = 'aws_connection_checks';

/** Check again may start at most once per connection in this window (D1-D6). */
export const CHECK_AGAIN_COOLDOWN_MS = 5 * 60 * 1000;

/** A scan's AccessDenied compares the policies at most this often (D1-D9). */
export const SCAN_POLICY_COMPARE_MIN_INTERVAL_MS = 60 * 60 * 1000;

export type PermissionTrigger = 'connect' | 'check_again';
/**
 * Why a compare ran. 'scan_rightsizing' (Compute Optimizer PR-2, D3): a scan with the EC2
 * rightsizing gate on re-compared a role with no usable saved compare before deciding whether
 * to call Compute Optimizer. The database accepts it once admin migration
 * 202612141200_add_aws_connection_checks_compute_optimizer_readiness is applied; until then the
 * save is refused by the CHECK and logged (isComputeOptimizerReadinessUnavailable).
 */
export type PolicyTrigger = 'connect' | 'check_again' | 'scan_access_denied' | 'role_replaced' | 'scan_rightsizing';
export type RoleIdSource = 'connect' | 'scan' | 'check_again';

/** The 8 listing sources whose outcome a scan saves (D1-D10), and the action each one's listing calls. */
export const SAVED_SCAN_SOURCES: Readonly<Record<string, string>> = {
  ec2: 'ec2:DescribeInstances',
  ebs: 'ec2:DescribeVolumes',
  rds: 'rds:DescribeDBInstances',
  s3: 's3:ListAllMyBuckets',
  lambda: 'lambda:ListFunctions',
  'load-balancer': 'elasticloadbalancing:DescribeLoadBalancers',
  cloudfront: 'cloudfront:ListDistributions',
  'resource-explorer': 'resource-explorer-2:Search',
};

/**
 * Region-access PR (b), B4: the Resource Explorer calls a scan may name as refused, saved
 * with the scan's sources under REFUSED_OPERATIONS_KEY (no migration: scan_sources is a
 * JSONB object). Only these three: ListResources is never called, so it is never one.
 */
export const REFUSED_RESOURCE_EXPLORER_OPERATIONS = ['GetIndex', 'GetDefaultView', 'Search'] as const;
export type RefusedResourceExplorerOperation = (typeof REFUSED_RESOURCE_EXPLORER_OPERATIONS)[number];

/** The reserved scan_sources key: `{ "resource-explorer": <operation> }`, written only when that source was refused. */
export const REFUSED_OPERATIONS_KEY = 'refused_operations';

/**
 * PR-P2b M4: the other reserved scan_sources key: one record for each failure that counts
 * toward "lost" (connection-health.ts ClassifiedFailure), since the last success. Written by
 * applyAssumeOutcome only, in the same UPDATE as the health columns; saveScanSources carries it
 * over. No migration, as for REFUSED_OPERATIONS_KEY. A release that doesn't know the key never
 * adds a record, and its scans drop the key, so its failures can only delay "lost".
 */
export const CLASSIFIED_FAILURES_KEY = 'classified_role_failures';

/** `value` when it is one of REFUSED_RESOURCE_EXPLORER_OPERATIONS, otherwise undefined. */
export function knownRefusedOperation(value: unknown): RefusedResourceExplorerOperation | undefined {
  return typeof value === 'string' && (REFUSED_RESOURCE_EXPLORER_OPERATIONS as readonly string[]).includes(value)
    ? (value as RefusedResourceExplorerOperation)
    : undefined;
}

/**
 * The action a refused saved source names (connectionChecksView). Every source but Resource
 * Explorer: its listing's action. Resource Explorer: the refused call saved by the scan
 * (`resource-explorer-2:<operation>`); a row saved before region-access PR (b) has no
 * REFUSED_OPERATIONS_KEY and keeps the action it always showed (Search). A saved value that
 * is not a known operation, or a malformed key, gives null: the entry is dropped, never
 * shown as another call.
 */
function refusedSourceAction(scanSources: Record<string, unknown>, source: string): string | null {
  if (source !== 'resource-explorer' || !(REFUSED_OPERATIONS_KEY in scanSources)) return SAVED_SCAN_SOURCES[source];
  const saved = scanSources[REFUSED_OPERATIONS_KEY];
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null;
  const operation = knownRefusedOperation((saved as Record<string, unknown>)['resource-explorer']);
  return operation ? `resource-explorer-2:${operation}` : null;
}

export interface ConnectionChecksRow extends HealthRow {
  aws_account_id: string;
  organization_id: string;
  role_unique_id: string | null;
  role_unique_id_source: RoleIdSource | null;
  role_unique_id_recorded_at: Date | null;
  role_replaced_at: Date | null;
  permission_results: PermissionCheckEntry[] | null;
  permission_checked_at: Date | null;
  permission_trigger: PermissionTrigger | null;
  policy_result: PolicyCompareResult | null;
  policy_checked_at: Date | null;
  policy_trigger: PolicyTrigger | null;
  policy_contract_version: number | null;
  /** Each saved source's status, plus the reserved keys REFUSED_OPERATIONS_KEY and CLASSIFIED_FAILURES_KEY. */
  scan_sources: Record<string, unknown> | null;
  scan_sources_job_id: string | null;
  scan_sources_at: Date | null;
  check_again_started_at: Date | null;
}

type Db = Pick<ClientBase, 'query'>;

/**
 * The fields of a permission entry that are stored and served: action, status, a known
 * refusedAction (knownRefusedAction) and a known not_verified cause (knownNotVerifiedCause).
 */
function savedPermissionEntry({ action, status, refusedAction, cause }: PermissionCheckEntry): PermissionCheckEntry {
  const refused = knownRefusedAction(action, status, refusedAction);
  if (refused) return { action, status, refusedAction: refused };
  const known = knownNotVerifiedCause(action, status, cause);
  return known ? { action, status, cause: known } : { action, status };
}

/** PostgreSQL's undefined_table: the migration is not applied yet. */
export function isChecksTableMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === '42P01';
}

const COLUMNS = `aws_account_id, organization_id, last_attempt_at, last_attempt_result, last_conclusive_at, last_ok_at,
  health_state, failing_since, lost_at, consecutive_role_failures, role_unique_id, role_unique_id_source,
  role_unique_id_recorded_at, role_replaced_at, permission_results, permission_checked_at, permission_trigger,
  policy_result, policy_checked_at, policy_trigger, policy_contract_version, scan_sources, scan_sources_job_id,
  scan_sources_at, check_again_started_at`;

/** The row of the connection, or null. Reads with the caller's (tagged) connection. */
export async function readConnectionChecks(db: Db, organizationId: string, awsAccountRowId: string): Promise<ConnectionChecksRow | null> {
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM aws_connection_checks WHERE organization_id = $1 AND aws_account_id = $2`,
    [organizationId, awsAccountRowId]
  );
  return (rows[0] as ConnectionChecksRow | undefined) ?? null;
}

/** The row, or null when there is none or the table does not exist yet. Other failures throw. */
export async function readConnectionChecksOrNull(db: Db, organizationId: string, awsAccountRowId: string): Promise<ConnectionChecksRow | null> {
  try {
    return await readConnectionChecks(db, organizationId, awsAccountRowId);
  } catch (error: unknown) {
    if (isChecksTableMissing(error)) return null;
    throw error;
  }
}

async function ensureRow(db: Db, organizationId: string, awsAccountRowId: string): Promise<void> {
  await db.query(
    `INSERT INTO aws_connection_checks (aws_account_id, organization_id) VALUES ($1, $2) ON CONFLICT (aws_account_id) DO NOTHING`,
    [awsAccountRowId, organizationId]
  );
}

async function lockRow(db: Db, organizationId: string, awsAccountRowId: string): Promise<ConnectionChecksRow> {
  await ensureRow(db, organizationId, awsAccountRowId);
  const { rows } = await db.query(
    `SELECT ${COLUMNS} FROM aws_connection_checks WHERE organization_id = $1 AND aws_account_id = $2 FOR UPDATE`,
    [organizationId, awsAccountRowId]
  );
  if (!rows[0]) throw new Error('aws_connection_checks: the row is not visible to this organization');
  return rows[0] as ConnectionChecksRow;
}

/**
 * How one AssumeRole ended: it succeeded, or it failed as classifyAwsFailure says. A caller
 * can't name a stored result itself (PR-P2b M2).
 */
export type AssumeOutcome = {
  /** When the AssumeRole was started. */
  at: Date;
  /** Who recorded it: connect and Check again set the role ID baseline; a scan compares with it. */
  source: RoleIdSource;
} & (
  | { succeeded: true; /** From the AssumeRole response. */ roleUniqueId?: string | null; failure?: undefined }
  | { failure: AwsFailure; succeeded?: undefined; roleUniqueId?: undefined }
);

/** The attempt an outcome stands for; null when its failure says nothing health may record. Throws for a failure classifyAwsFailure did not make. */
function attemptOf(outcome: AssumeOutcome): AssumeAttempt | null {
  if (outcome.succeeded === true && outcome.failure === undefined) return { at: outcome.at, result: 'ok' };
  if (!isClassifiedFailure(outcome.failure)) throw new Error('connection health: the failure was not classified by classifyAwsFailure');
  return outcome.failure.health === null ? null : { at: outcome.at, result: outcome.failure.health };
}

export interface AssumeOutcomeWritten {
  /** False when the attempt was older than the recorded one (nothing changed). */
  written: boolean;
  /** True only when THIS write first saw a different role ID (D1-D7: a policy compare follows). */
  roleReplacedNow: boolean;
}

/**
 * Applies one AssumeRole outcome to the row, inside the caller's open
 * transaction on a tagged connection (the connect INSERT's transaction, or a
 * connection fence). Database statements only.
 *
 * THE ONLY WRITER of a connection's health (PR-P2b M2). Everything that records health
 * calls it, and aws-connection-truth.static.test.ts fails on any other write.
 */
export async function applyAssumeOutcome(db: Db, organizationId: string, awsAccountRowId: string, outcome: AssumeOutcome): Promise<AssumeOutcomeWritten> {
  const attempt = attemptOf(outcome);
  if (!attempt) return { written: false, roleReplacedNow: false };
  const row = await lockRow(db, organizationId, awsAccountRowId);
  const prev: HealthRow = {
    last_attempt_at: row.last_attempt_at,
    last_attempt_result: row.last_attempt_result,
    last_conclusive_at: row.last_conclusive_at,
    last_ok_at: row.last_ok_at,
    health_state: row.health_state,
    failing_since: row.failing_since,
    lost_at: row.lost_at,
    consecutive_role_failures: row.consecutive_role_failures ?? 0,
  };
  const recorded = parseClassifiedFailures(row.scan_sources?.[CLASSIFIED_FAILURES_KEY]);
  const applied = nextHealth(row.health_state || row.last_attempt_at ? prev : EMPTY_HEALTH, recorded, attempt);
  if (!applied) return { written: false, roleReplacedNow: false };
  const { row: next, failures } = applied;

  let roleId = row.role_unique_id;
  let roleIdSource = row.role_unique_id_source;
  let roleIdAt = row.role_unique_id_recorded_at;
  let replacedAt = row.role_replaced_at;
  let roleReplacedNow = false;
  const seen = outcome.roleUniqueId ?? null;
  if (seen) {
    if (outcome.source !== 'scan' || !roleId) {
      // connect and Check again set the baseline (and clear a replacement notice); a
      // scan records one only when none exists (connections from before D1).
      roleId = seen;
      roleIdSource = outcome.source;
      roleIdAt = outcome.at;
      if (outcome.source !== 'scan') replacedAt = null;
    } else if (seen !== roleId && !replacedAt) {
      replacedAt = outcome.at;
      roleReplacedNow = true;
    }
  }

  await db.query(
    `UPDATE aws_connection_checks
        SET last_attempt_at = $3, last_attempt_result = $4, last_conclusive_at = $5, last_ok_at = $6,
            health_state = $7, failing_since = $8, lost_at = $9, consecutive_role_failures = $10,
            role_unique_id = $11, role_unique_id_source = $12, role_unique_id_recorded_at = $13, role_replaced_at = $14,
            scan_sources = CASE
              WHEN $15::jsonb IS NOT NULL THEN COALESCE(scan_sources, '{}'::jsonb) || jsonb_build_object($16::text, $15::jsonb)
              WHEN scan_sources_at IS NULL THEN NULL
              ELSE scan_sources - $16::text END,
            updated_at = now()
      WHERE organization_id = $1 AND aws_account_id = $2`,
    [
      organizationId, awsAccountRowId,
      next.last_attempt_at, next.last_attempt_result, next.last_conclusive_at, next.last_ok_at,
      next.health_state, next.failing_since, next.lost_at, next.consecutive_role_failures,
      roleId, roleIdSource, roleIdAt, replacedAt,
      failures.length > 0 ? JSON.stringify(storedClassifiedFailures(failures)) : null, CLASSIFIED_FAILURES_KEY,
    ]
  );
  return { written: true, roleReplacedNow };
}

/** applyAssumeOutcome in its own connection fence (`identity` = the connection the attempt used). */
export async function recordAssumeOutcome(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  outcome: AssumeOutcome,
  source: FenceConnectionSource = defaultPool
): Promise<AssumeOutcomeWritten> {
  return withConnectionFence(source, organizationId, identity, (client) => applyAssumeOutcome(client, organizationId, awsAccountRowId, outcome));
}

/** Logs a failed health or check write by name only: never the row, the ID or an AWS value. */
export function logChecksWriteFailure(what: string, organizationId: string, error: unknown): void {
  const name = isConnectionChanged(error) ? 'connection_changed' : isChecksTableMissing(error) ? 'table_missing' : error instanceof Error ? error.name : 'unknown error';
  console.warn(`[Connection checks] ${what} not recorded for org ${organizationId} (${name})`);
}

/** recordAssumeOutcome that never throws (scans and connect): a failure is logged and reported as not written. */
export async function recordAssumeOutcomeSoft(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  outcome: AssumeOutcome,
  source: FenceConnectionSource = defaultPool
): Promise<AssumeOutcomeWritten> {
  try {
    return await recordAssumeOutcome(organizationId, identity, awsAccountRowId, outcome, source);
  } catch (error: unknown) {
    logChecksWriteFailure('assume outcome', organizationId, error);
    return { written: false, roleReplacedNow: false };
  }
}

/**
 * What a connect or a Check again found, saved in ONE fenced transaction, so a
 * connection that changed meanwhile gets none of it (ConnectionChangedError):
 * the AssumeRole outcome (Check again only; connect records it in its INSERT's
 * transaction), the six probes and the policy compare. Each part is kept only
 * if no newer one is saved.
 */
export async function saveCheckResults(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  found: {
    outcome?: AssumeOutcome;
    permission?: { checks: PermissionCheckEntry[]; at: Date; trigger: PermissionTrigger };
    policy?: { result: PolicyCompareResult; at: Date; trigger: PolicyTrigger };
  },
  source: FenceConnectionSource = defaultPool
): Promise<void> {
  await withConnectionFence(source, organizationId, identity, async (client) => {
    if (found.outcome) await applyAssumeOutcome(client, organizationId, awsAccountRowId, found.outcome);
    else await ensureRow(client, organizationId, awsAccountRowId);
    if (found.permission) {
      await client.query(
        `UPDATE aws_connection_checks
            SET permission_results = $3::jsonb, permission_checked_at = $4, permission_trigger = $5, updated_at = now()
          WHERE organization_id = $1 AND aws_account_id = $2
            AND (permission_checked_at IS NULL OR permission_checked_at <= $4)`,
        [organizationId, awsAccountRowId, JSON.stringify(found.permission.checks.map(savedPermissionEntry)), found.permission.at, found.permission.trigger]
      );
    }
    if (found.policy) await updatePolicy(client, organizationId, awsAccountRowId, found.policy);
  });
}

async function updatePolicy(client: Db, organizationId: string, awsAccountRowId: string, saved: { result: PolicyCompareResult; at: Date; trigger: PolicyTrigger }): Promise<number> {
  const result = await client.query(
    `UPDATE aws_connection_checks
        SET policy_result = $3::jsonb, policy_checked_at = $4, policy_trigger = $5, policy_contract_version = $6, updated_at = now()
      WHERE organization_id = $1 AND aws_account_id = $2
        AND (policy_checked_at IS NULL OR policy_checked_at <= $4)`,
    [organizationId, awsAccountRowId, JSON.stringify(saved.result), saved.at, saved.trigger, saved.result.contractVersion]
  );
  return result.rowCount ?? 0;
}

/** Saves a policy compare, unless a newer one is saved. */
export async function savePolicyResult(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  saved: { result: PolicyCompareResult; at: Date; trigger: PolicyTrigger },
  source: FenceConnectionSource = defaultPool
): Promise<boolean> {
  return withConnectionFence(source, organizationId, identity, async (client) => {
    await ensureRow(client, organizationId, awsAccountRowId);
    return (await updatePolicy(client, organizationId, awsAccountRowId, saved)) > 0;
  });
}

/**
 * Saves a scan's per-source outcomes, inside the scan's own fenced transaction
 * (the caller runs it through LeaseSession.fenced). Only the saved sources are
 * kept; an older scan never replaces a newer one's. Region-access PR (b), B4: when the
 * Resource Explorer source was refused, the refused call (a known operation only) is saved
 * under REFUSED_OPERATIONS_KEY. The connection's failure records are not a scan's to change:
 * they are carried over (CLASSIFIED_FAILURES_KEY).
 */
export async function saveScanSources(
  client: Db,
  organizationId: string,
  awsAccountRowId: string,
  scan: { outcomes: readonly { source: string; status: SourceStatus; operation?: string }[]; jobId: string; at: Date }
): Promise<boolean> {
  const sources: Record<string, unknown> = {};
  for (const outcome of scan.outcomes) if (outcome.source in SAVED_SCAN_SOURCES) sources[outcome.source] = outcome.status;
  const refusedExplorer = scan.outcomes.find((outcome) => outcome.source === 'resource-explorer' && outcome.status === 'denied');
  const refusedOperation = knownRefusedOperation(refusedExplorer?.operation);
  if (refusedOperation) sources[REFUSED_OPERATIONS_KEY] = { 'resource-explorer': refusedOperation };
  await ensureRow(client, organizationId, awsAccountRowId);
  const result = await client.query(
    `UPDATE aws_connection_checks
        SET scan_sources = $3::jsonb || CASE WHEN scan_sources ? $6::text
              THEN jsonb_build_object($6::text, scan_sources -> $6::text) ELSE '{}'::jsonb END,
            scan_sources_job_id = $4, scan_sources_at = $5, updated_at = now()
      WHERE organization_id = $1 AND aws_account_id = $2
        AND (scan_sources_at IS NULL OR scan_sources_at <= $5)`,
    [organizationId, awsAccountRowId, JSON.stringify(sources), scan.jobId, scan.at, CLASSIFIED_FAILURES_KEY]
  );
  return (result.rowCount ?? 0) > 0;
}

export type CheckAgainClaim = { ok: true } | { ok: false; availableAt: Date };

/**
 * Claims the Check again cooldown for the connection (D1-D6), fenced: at most
 * one start per CHECK_AGAIN_COOLDOWN_MS across every process, decided by the
 * database clock in one statement. The claim stands whatever the check then finds.
 */
export async function claimCheckAgain(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  source: FenceConnectionSource = defaultPool
): Promise<CheckAgainClaim> {
  return withConnectionFence(source, organizationId, identity, async (client) => {
    await ensureRow(client, organizationId, awsAccountRowId);
    const claimed = await client.query(
      `UPDATE aws_connection_checks
          SET check_again_started_at = now(), updated_at = now()
        WHERE organization_id = $1 AND aws_account_id = $2
          AND (check_again_started_at IS NULL OR check_again_started_at <= now() - make_interval(secs => $3::double precision / 1000))
        RETURNING check_again_started_at`,
      [organizationId, awsAccountRowId, CHECK_AGAIN_COOLDOWN_MS]
    );
    if ((claimed.rowCount ?? 0) > 0) return { ok: true } as const;
    const { rows } = await client.query(
      `SELECT check_again_started_at + make_interval(secs => $3::double precision / 1000) AS available_at
         FROM aws_connection_checks WHERE organization_id = $1 AND aws_account_id = $2`,
      [organizationId, awsAccountRowId, CHECK_AGAIN_COOLDOWN_MS]
    );
    return { ok: false, availableAt: new Date(rows[0].available_at) } as const;
  });
}

/** Whether a scan's AccessDenied may compare the policies now (D1-D9). */
export function scanCompareDue(row: Pick<ConnectionChecksRow, 'policy_checked_at'> | null, now: Date): boolean {
  return !row?.policy_checked_at || now.getTime() - new Date(row.policy_checked_at).getTime() >= SCAN_POLICY_COMPARE_MIN_INTERVAL_MS;
}

// ---------------------------------------------------------------------------
// What the API returns (GET /api/aws/accounts/checks): fixed verdicts and dates only.
// Never the role ID, a policy document, inline policy names or customer-managed ARNs.
// ---------------------------------------------------------------------------

export interface ConnectionChecksView {
  health: HealthDisplay;
  roleReplacedAt: string | null;
  permissionCheck: { checks: PermissionCheckEntry[]; checkedAt: string; trigger: PermissionTrigger } | null;
  policyCheck: ServedPolicyCheck | null;
  refusedSources: { scannedAt: string; sources: { source: string; action: string }[] } | null;
}

/**
 * The served policy compare (PR-1b part 2, B1). Per-policy verdicts as saved; the role's contract
 * and its standing RECOMPUTED at read time from the saved verdicts (never the stored scalar, B3)
 * against today's offered contract (B2); each unreadable policy's cause (B5). contractVersion is
 * the offered contract at compare time, not the role's (see PolicyCompareResult).
 */
export type ServedPolicyCheck = { checkedAt: string; trigger: PolicyTrigger; contractVersion: number; roleContractVersion: RoleContractVersion; contractStatus: RoleContractStatus } & (
  | {
      unreadable: false;
      securityAudit: 'attached' | 'missing';
      viewOnlyAccess: 'attached' | 'missing';
      readExtras: InlinePolicyVerdict;
      readOnlyAccess: boolean;
      otherAwsManaged: string[];
      otherCount: number;
      /** null when the saved compare predates the policy (or holds no known verdict for it). */
      computeOptimizerRead: InlinePolicyVerdict | null;
      denyExtras: InlinePolicyVerdict | null;
      unreadableCause: Partial<Record<InlineVerdictField, UnreadableCause>>;
    }
  | { unreadable: true }
);

const SERVED_VERDICTS: readonly string[] = ['matches', 'differs', 'missing', 'unreadable'];
const servedVerdict = (value: unknown): InlinePolicyVerdict | null =>
  typeof value === 'string' && SERVED_VERDICTS.includes(value) ? (value as InlinePolicyVerdict) : null;

const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);

export function connectionChecksView(row: ConnectionChecksRow | null, now: Date): ConnectionChecksView {
  const health = displayHealth(
    row
      ? {
          last_attempt_at: row.last_attempt_at ? new Date(row.last_attempt_at) : null,
          last_attempt_result: row.last_attempt_result as AssumeResult | null,
          last_conclusive_at: row.last_conclusive_at ? new Date(row.last_conclusive_at) : null,
          last_ok_at: row.last_ok_at ? new Date(row.last_ok_at) : null,
          health_state: row.health_state,
          failing_since: row.failing_since ? new Date(row.failing_since) : null,
          lost_at: row.lost_at ? new Date(row.lost_at) : null,
          consecutive_role_failures: row.consecutive_role_failures ?? 0,
        }
      : null,
    now
  );
  const permissionCheck =
    row?.permission_results && row.permission_checked_at && Array.isArray(row.permission_results)
      ? {
          checks: row.permission_results
            .filter((c) => c && typeof c.action === 'string' && isKnownPermissionStatus(c.action, c.status))
            .map(savedPermissionEntry),
          checkedAt: iso(row.permission_checked_at)!,
          trigger: row.permission_trigger as PermissionTrigger,
        }
      : null;
  const policy = row?.policy_result;
  const policyCheck =
    policy && row?.policy_checked_at
      ? policy.unreadable
        ? {
            unreadable: true as const,
            contractVersion: policy.contractVersion,
            roleContractVersion: 'unknown' as const,
            contractStatus: 'unknown' as const,
            checkedAt: iso(row.policy_checked_at)!,
            trigger: row.policy_trigger as PolicyTrigger,
          }
        : {
            unreadable: false as const,
            securityAudit: policy.securityAudit,
            viewOnlyAccess: policy.viewOnlyAccess,
            readExtras: policy.readExtras,
            readOnlyAccess: policy.readOnlyAccess,
            otherAwsManaged: policy.otherAwsManaged,
            otherCount: policy.otherCount,
            contractVersion: policy.contractVersion,
            computeOptimizerRead: servedVerdict(policy.computeOptimizerRead),
            denyExtras: servedVerdict(policy.denyExtras),
            roleContractVersion: savedRoleContractVersion(policy),
            contractStatus: savedContractStatus(policy),
            unreadableCause: savedUnreadableCause(policy),
            checkedAt: iso(row.policy_checked_at)!,
            trigger: row.policy_trigger as PolicyTrigger,
          }
      : null;
  const refusedSources =
    row?.scan_sources && row.scan_sources_at
      ? {
          scannedAt: iso(row.scan_sources_at)!,
          sources: Object.keys(SAVED_SCAN_SOURCES)
            .filter((source) => row.scan_sources?.[source] === 'denied')
            .flatMap((source) => {
              const action = refusedSourceAction(row.scan_sources!, source);
              return action ? [{ source, action }] : [];
            }),
        }
      : null;
  return { health, roleReplacedAt: iso(row?.role_replaced_at ?? null), permissionCheck, policyCheck, refusedSources };
}

// ---------------------------------------------------------------------------
// Home-region proposal (home region HR-1; columns from admin migration
// 202611161200_add_aws_connection_checks_home_region_proposal, HR-0).
// ---------------------------------------------------------------------------

export type HomeRegionProposalState = 'proposed' | 'split' | 'accepted' | 'dismissed' | 'superseded' | 'no_signal' | 'unavailable';

/**
 * What is stored in home_region_proposal (home-region-proposal.ts): region codes,
 * shares in percent (one decimal) and USD amounts rounded to cents, of usage
 * charges only. Never an AWS message or a credential.
 */
export interface StoredHomeRegionProposal {
  rule_version: number;
  basis: 'cost_explorer_30d_usage';
  period: { start: string; end: string };
  /** The proposed region; null when no region was proposed. */
  region: string | null;
  /** The home region when the evidence was evaluated. */
  current: string;
  /** Why the rule ended where it did (home-region-proposal.ts). */
  outcome: string;
  /** The regional usage over the period (the 100% the shares divide). */
  total_amount: number;
  /** The 5 leading regions, highest first. */
  top: Array<{ region: string; share: number; amount: number }>;
  /** Every other region, summed; null when there are 5 or fewer. top + other_regions shares = 100. */
  other_regions: { count: number; share: number; amount: number } | null;
  /** The home region's share and amount (0 when it had no usage). */
  current_share: number;
  current_amount: number;
  /** Usage under keys that are not regions (global, NoRegion), apart from the percentages. */
  non_region_amount: number;
}

export interface HomeRegionProposalRow {
  state: HomeRegionProposalState | null;
  proposal: StoredHomeRegionProposal | null;
  proposed_at: Date | null;
  decided_at: Date | null;
}

/** The HR-0 columns (42703) or the table (42P01) are not there yet. */
export function isHomeRegionProposalUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '42703' || code === '42P01';
}

/** The connection's proposal columns, or null when it has no row. Throws when the columns are missing (callers decide). */
export async function readHomeRegionProposal(db: Db, organizationId: string, awsAccountRowId: string): Promise<HomeRegionProposalRow | null> {
  const { rows } = await db.query(
    `SELECT home_region_proposal_state AS state, home_region_proposal AS proposal,
            home_region_proposed_at AS proposed_at, home_region_decided_at AS decided_at
       FROM aws_connection_checks WHERE organization_id = $1 AND aws_account_id = $2`,
    [organizationId, awsAccountRowId]
  );
  return (rows[0] as HomeRegionProposalRow | undefined) ?? null;
}

/**
 * Saves the proposal evaluated for a NEW connection, fenced on that connection,
 * only if none was ever saved for it (one proposal per connection row: never
 * replaced, never re-proposed). True when it was saved.
 */
export async function saveHomeRegionProposal(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  saved: { state: 'proposed' | 'split' | 'no_signal' | 'unavailable'; proposal: StoredHomeRegionProposal | null; at: Date },
  source: FenceConnectionSource = defaultPool
): Promise<boolean> {
  return withConnectionFence(source, organizationId, identity, async (client) => {
    await ensureRow(client, organizationId, awsAccountRowId);
    const result = await client.query(
      `UPDATE aws_connection_checks
          SET home_region_proposal_state = $3, home_region_proposal = $4::jsonb, home_region_proposed_at = $5, updated_at = now()
        WHERE organization_id = $1 AND aws_account_id = $2 AND home_region_proposal_state IS NULL`,
      [organizationId, awsAccountRowId, saved.state, saved.proposal === null ? null : JSON.stringify(saved.proposal), saved.at]
    );
    return (result.rowCount ?? 0) > 0;
  });
}

/**
 * Cost Explorer not-ready fix, F7 (the S-2 retry): saves a proposal evaluated after the
 * connection's saved Cost Explorer check went from not_ready to verified, fenced on that
 * connection, only while no proposal was ever made for it (none saved, or the connect-time
 * one was unavailable). A proposed, split, no_signal, accepted, dismissed or superseded
 * proposal is never replaced. True when it was saved.
 */
export async function saveRetriedHomeRegionProposal(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  saved: { state: 'proposed' | 'split' | 'no_signal'; proposal: StoredHomeRegionProposal; at: Date },
  source: FenceConnectionSource = defaultPool
): Promise<boolean> {
  return withConnectionFence(source, organizationId, identity, async (client) => {
    const result = await client.query(
      `UPDATE aws_connection_checks
          SET home_region_proposal_state = $3, home_region_proposal = $4::jsonb, home_region_proposed_at = $5, updated_at = now()
        WHERE organization_id = $1 AND aws_account_id = $2
          AND (home_region_proposal_state IS NULL OR home_region_proposal_state = 'unavailable')`,
      [organizationId, awsAccountRowId, saved.state, JSON.stringify(saved.proposal), saved.at]
    );
    return (result.rowCount ?? 0) > 0;
  });
}

/** Whether no home-region proposal was ever made for the connection (F7): none saved, or unavailable. */
export function homeRegionProposalNeverMade(row: Pick<HomeRegionProposalRow, 'state'> | null): boolean {
  return row === null || row.state === null || row.state === 'unavailable';
}

/**
 * Cost Explorer not-ready fix, F4: a successful Cost Explorer read for the connection turns its
 * saved ce:GetCostAndUsage not_ready entry into verified. No AWS request. The read was made with
 * the connection's own role, so it is evidence for that action.
 *
 *   - One connection only: the organization AND its aws_accounts row the read used, fenced on
 *     that row's identity (a connection that changed meanwhile gets nothing: ConnectionChangedError).
 *   - Only a not_ready ce:GetCostAndUsage entry changes; every other entry (denied included) is
 *     kept as it is, in its order. Idempotent: once nothing is not_ready, nothing is written.
 *   - Monotonic: never over a check saved after the read started (`readStartedAt`). The check's
 *     own date and trigger are kept (the other five entries were not checked again).
 *
 * True when this call changed the entry.
 */
export async function markCostExplorerCheckVerified(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  readStartedAt: Date,
  source: FenceConnectionSource = defaultPool
): Promise<boolean> {
  return withConnectionFence(source, organizationId, identity, async (client) => {
    const result = await client.query(
      `UPDATE aws_connection_checks
          SET permission_results = (
                SELECT jsonb_agg(
                         CASE WHEN entry->>'action' = $3 AND entry->>'status' = 'not_ready'
                              THEN jsonb_build_object('action', entry->'action', 'status', 'verified')
                              ELSE entry END
                         ORDER BY position)
                  FROM jsonb_array_elements(permission_results) WITH ORDINALITY AS entries(entry, position)),
              updated_at = now()
        WHERE organization_id = $1 AND aws_account_id = $2
          AND jsonb_typeof(permission_results) = 'array'
          AND permission_results @> jsonb_build_array(jsonb_build_object('action', $3::text, 'status', 'not_ready'))
          AND permission_checked_at <= $4`,
      [organizationId, awsAccountRowId, COST_EXPLORER_ACTION, readStartedAt]
    );
    return (result.rowCount ?? 0) > 0;
  });
}

/**
 * The owner keeps the current home region (HR-S3 "Keep", HR-D16): an open
 * proposal, or an open split-spend prompt, becomes dismissed, for good, with its
 * audit event in the same fenced transaction. False (nothing written) when there
 * is nothing open.
 */
export async function dismissHomeRegionProposal(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  actor: { userId: string; request: AuditRequestContext | null },
  source: FenceConnectionSource = defaultPool
): Promise<boolean> {
  return withConnectionFence(source, organizationId, identity, async (client) => {
    const { rows } = await client.query(
      `UPDATE aws_connection_checks
          SET home_region_proposal_state = 'dismissed', home_region_decided_at = now(), updated_at = now()
        WHERE organization_id = $1 AND aws_account_id = $2 AND home_region_proposal_state IN ('proposed', 'split')
        RETURNING home_region_proposal->>'region' AS region, home_region_proposal->>'current' AS current,
                  home_region_proposal->>'outcome' AS outcome`,
      [organizationId, awsAccountRowId]
    );
    if (rows.length === 0) return false;
    await insertAuditEventInTransaction(client, {
      organizationId,
      actorId: actor.userId,
      action: 'aws_account.home_region_proposal_dismissed',
      resourceType: 'aws_account',
      resourceId: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(awsAccountRowId) ? awsAccountRowId : null,
      changes: null,
      metadata: { proposed_region: rows[0].region, kept_region: rows[0].current, split: rows[0].region === null },
      request: actor.request,
    });
    return true;
  });
}

// ---------------------------------------------------------------------------
// Compute Optimizer readiness (Compute Optimizer PR-2, D4; column from admin migration
// 202612141200_add_aws_connection_checks_compute_optimizer_readiness). Written only while the
// EC2 rightsizing gate is on, so never in production today. Read and written in their own
// statements, never inside another transaction, so a missing column (the migration not applied
// yet) fails only that statement: callers treat it as "nothing stored" and log it.
// ---------------------------------------------------------------------------

/**
 * The readiness column (42703) or the table (42P01) is not there yet, or (23514) the database
 * still refuses the 'scan_rightsizing' policy trigger the same migration allows.
 */
export function isComputeOptimizerReadinessUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '42703' || code === '42P01' || code === '23514';
}

/** The stored readiness of the connection, parsed (null: none, or not a known value). Throws when the column is missing (callers decide). */
export async function readComputeOptimizerReadiness(db: Db, organizationId: string, awsAccountRowId: string): Promise<StoredComputeOptimizerReadiness | null> {
  const { rows } = await db.query(
    `SELECT compute_optimizer_readiness AS readiness FROM aws_connection_checks WHERE organization_id = $1 AND aws_account_id = $2`,
    [organizationId, awsAccountRowId]
  );
  return parseStoredReadiness(rows[0]?.readiness ?? null);
}

/** readComputeOptimizerReadiness, with a missing column or table read as nothing stored. Other failures throw. */
export async function readComputeOptimizerReadinessOrNull(db: Db, organizationId: string, awsAccountRowId: string): Promise<StoredComputeOptimizerReadiness | null> {
  try {
    return await readComputeOptimizerReadiness(db, organizationId, awsAccountRowId);
  } catch (error: unknown) {
    if (isComputeOptimizerReadinessUnavailable(error)) return null;
    throw error;
  }
}

/**
 * Saves a readiness, fenced on the connection the work started with, unless a newer one is saved
 * (monotonic on checked_at). True when it was saved. Throws when the column is missing.
 */
export async function saveComputeOptimizerReadiness(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  saved: StoredComputeOptimizerReadiness,
  source: FenceConnectionSource = defaultPool
): Promise<boolean> {
  return withConnectionFence(source, organizationId, identity, async (client) => {
    await ensureRow(client, organizationId, awsAccountRowId);
    const result = await client.query(
      `UPDATE aws_connection_checks
          SET compute_optimizer_readiness = $3::jsonb, updated_at = now()
        WHERE organization_id = $1 AND aws_account_id = $2
          AND (compute_optimizer_readiness IS NULL
               OR (compute_optimizer_readiness->>'checked_at')::timestamptz <= $4::timestamptz)`,
      [organizationId, awsAccountRowId, JSON.stringify(saved), saved.checked_at]
    );
    return (result.rowCount ?? 0) > 0;
  });
}

/** saveComputeOptimizerReadiness, fail-soft: a missing column is logged as such, any other failure by name. Never throws. */
export async function saveComputeOptimizerReadinessSoft(
  organizationId: string,
  identity: string,
  awsAccountRowId: string,
  saved: StoredComputeOptimizerReadiness,
  source: FenceConnectionSource = defaultPool
): Promise<boolean> {
  try {
    return await saveComputeOptimizerReadiness(organizationId, identity, awsAccountRowId, saved, source);
  } catch (error: unknown) {
    if (isComputeOptimizerReadinessUnavailable(error)) {
      console.warn(`[ComputeOptimizer] readiness not recorded for org ${organizationId} (column not there yet)`);
    } else {
      logChecksWriteFailure('compute optimizer readiness', organizationId, error);
    }
    return false;
  }
}
