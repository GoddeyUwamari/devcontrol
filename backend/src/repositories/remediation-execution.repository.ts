/**
 * SQL for remediation runs (202612251200, 202612301200): the worker's lease, step
 * claims and their outcomes, snapshots and verifications. Every statement names
 * the organization and runs on a connection tagged for it; times that decide
 * anything come from the database clock. A worker's write names its lease, so a
 * worker that lost its lease changes nothing.
 */
import type { Queryable } from './remediation-approvals.repository';
import { DEMO_EXCLUSION_SQL } from '../demo/demo-workspace';
import { LEASE_MS } from '../config/remediation-execution';

export type Step = 'create_snapshot' | 'stop_instances';
export type Phase = 'prechecks' | 'snapshot' | 'waiting_for_snapshot' | 'repeat_prechecks' | 'stop' | 'verification' | 'done';
export type RunState = 'running' | 'completed' | 'failed' | 'cancelled' | 'stopped_by_disconnect' | 'outcome_unknown';
export type ClaimState = 'claimed' | 'in_flight_at_disconnect' | 'succeeded' | 'failed' | 'not_dispatched' | 'outcome_unknown';
export type SnapshotState = 'pending' | 'completed' | 'error' | 'not_found';

/** Another worker holds the run, or it has ended (a pause ends one). */
export class LeaseLostError extends Error {
  readonly code = 'LEASE_LOST';

  constructor() {
    super('REMEDIATION_LEASE_LOST: another worker holds this run, or it has ended');
    this.name = 'LeaseLostError';
  }
}

export interface ClaimRow { fencingToken: string; state: ClaimState; outcomeCode: string | null; claimedAgeMs: number }
export interface SnapshotRow { snapshotId: string; volumeSizeGb: number | null; state: SnapshotState; checkedAgeMs: number | null }

export interface RunRow {
  id: string;
  approvalId: string;
  state: RunState;
  phase: Phase;
  outcomeCode: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  startedAgeMs: number;
  snapshotClaim: ClaimRow | null;
  stopClaim: ClaimRow | null;
  snapshots: SnapshotRow[];
  verification: { outcome: string; observedState: string | null; polledAgeMs: number | null; verifiedAt: Date | null } | null;
}

const age = (column: string) => `(EXTRACT(EPOCH FROM clock_timestamp() - ${column}) * 1000)::float8`;
const claim = (step: Step) => `(SELECT json_build_object('fencingToken', c.fencing_token::text, 'state', c.state, 'outcomeCode', c.outcome_code, 'claimedAgeMs', ${age('c.claimed_at')})
     FROM remediation_step_claims c WHERE c.execution_id = e.id AND c.organization_id = e.organization_id AND c.step = '${step}')`;

const RUN_SELECT = `
  SELECT e.id, e.approval_id AS "approvalId", e.state, e.phase, e.outcome_code AS "outcomeCode", e.started_at AS "startedAt", e.finished_at AS "finishedAt",
         ${age('e.started_at')} AS "startedAgeMs", ${claim('create_snapshot')} AS "snapshotClaim", ${claim('stop_instances')} AS "stopClaim",
         COALESCE((SELECT json_agg(json_build_object('snapshotId', s.snapshot_id, 'volumeSizeGb', s.volume_size_gb, 'state', s.state, 'checkedAgeMs', ${age('s.state_checked_at')}) ORDER BY s.created_at)
                     FROM remediation_snapshots s WHERE s.execution_id = e.id AND s.organization_id = e.organization_id), '[]'::json) AS snapshots,
         v.outcome AS v_outcome, v.observed_state AS v_observed, ${age('v.last_polled_at')} AS v_polled_age, v.verified_at AS v_verified
    FROM remediation_executions e
    LEFT JOIN remediation_verifications v ON v.execution_id = e.id AND v.organization_id = e.organization_id
   WHERE e.organization_id = $1`;

function runOf(row: any): RunRow | null {
  if (!row) return null;
  const { v_outcome, v_observed, v_polled_age, v_verified, ...run } = row;
  return { ...run, verification: v_outcome === null ? null : { outcome: v_outcome, observedState: v_observed, polledAgeMs: v_polled_age, verifiedAt: v_verified } };
}

export async function readRun(db: Queryable, organizationId: string, executionId: string): Promise<RunRow | null> {
  return runOf((await db.query(`${RUN_SELECT} AND e.id = $2`, [organizationId, executionId])).rows[0]);
}

export async function readRunOfApproval(db: Queryable, organizationId: string, approvalId: string): Promise<RunRow | null> {
  return runOf((await db.query(`${RUN_SELECT} AND e.approval_id = $2`, [organizationId, approvalId])).rows[0]);
}

/** The runs of these approvals, by approval. An approval has one run at most, ever (remediation_executions_one_per_approval). */
export async function readRunsOfApprovals(db: Queryable, organizationId: string, approvalIds: string[]): Promise<Map<string, RunRow>> {
  const { rows } = await db.query(`${RUN_SELECT} AND e.approval_id = ANY($2::uuid[])`, [organizationId, approvalIds]);
  return new Map(rows.map((row) => [row.approvalId, runOf(row) as RunRow]));
}

/**
 * Ids of the runs a worker should look at, each workspace's first run before any
 * workspace's second. The one statement here that is not of one workspace: a
 * function that answers ids only.
 */
export async function listDueRuns(db: Queryable, limit: number): Promise<Array<{ organizationId: string; executionId: string }>> {
  return (await db.query(
    `SELECT r.organization_id AS "organizationId", r.execution_id AS "executionId"
       FROM remediation_due_runs($1) r JOIN organizations o ON o.id = r.organization_id WHERE ${DEMO_EXCLUSION_SQL}`, [limit])).rows;
}

/** Takes the run for LEASE_MS when no live worker holds it; null when one does. */
export async function acquireLease(db: Queryable, organizationId: string, executionId: string): Promise<string | null> {
  const { rows } = await db.query(
    `UPDATE remediation_executions SET lease_token = gen_random_uuid(), lease_expires_at = clock_timestamp() + $3 * interval '1 millisecond'
      WHERE organization_id = $1 AND id = $2 AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp())
      RETURNING lease_token::text AS token`, [organizationId, executionId, LEASE_MS]);
  return rows[0]?.token ?? null;
}

export async function releaseLease(db: Queryable, organizationId: string, executionId: string, leaseToken: string, nextRunInMs: number): Promise<void> {
  await db.query(
    `UPDATE remediation_executions SET lease_token = NULL, lease_expires_at = NULL, next_run_at = clock_timestamp() + $4 * interval '1 millisecond'
      WHERE organization_id = $1 AND id = $2 AND lease_token = $3`, [organizationId, executionId, leaseToken, nextRunInMs]);
}

/** Locks a running run this lease still holds, and returns its approval. */
export async function lockHeldRun(db: Queryable, organizationId: string, executionId: string, leaseToken: string): Promise<string> {
  const { rows } = await db.query(
    `SELECT approval_id AS "approvalId" FROM remediation_executions
      WHERE organization_id = $1 AND id = $2 AND lease_token = $3 AND lease_expires_at > clock_timestamp() AND state = 'running' FOR UPDATE`,
    [organizationId, executionId, leaseToken]);
  if (!rows[0]) throw new LeaseLostError();
  return rows[0].approvalId;
}

export interface RunChange {
  phase?: Phase;
  precheck?: Record<string, unknown>;
  repeat_precheck?: Record<string, unknown>;
  /** Ends the run. */
  end?: { state: Exclude<RunState, 'running'>; outcomeCode: string };
}

export async function updateRun(db: Queryable, organizationId: string, executionId: string, leaseToken: string, change: RunChange): Promise<void> {
  const { rowCount } = await db.query(
    `UPDATE remediation_executions
        SET phase = COALESCE($4, phase), precheck = COALESCE($5::jsonb, precheck), repeat_precheck = COALESCE($6::jsonb, repeat_precheck),
            state = COALESCE($7::text, state), outcome_code = COALESCE($8, outcome_code),
            finished_at = CASE WHEN $7::text IS NULL THEN finished_at ELSE clock_timestamp() END
      WHERE organization_id = $1 AND id = $2 AND lease_token = $3 AND lease_expires_at > clock_timestamp() AND state = 'running'`,
    [organizationId, executionId, leaseToken, change.end ? 'done' : change.phase ?? null,
      change.precheck ? JSON.stringify(change.precheck) : null, change.repeat_precheck ? JSON.stringify(change.repeat_precheck) : null,
      change.end?.state ?? null, change.end?.outcomeCode ?? null]);
  if (rowCount !== 1) throw new LeaseLostError();
}

export async function insertStepClaim(db: Queryable, organizationId: string, executionId: string, step: Step): Promise<{ fencingToken: string }> {
  const { rows } = await db.query(
    `INSERT INTO remediation_step_claims (organization_id, execution_id, step) VALUES ($1, $2, $3) RETURNING fencing_token::text AS "fencingToken"`,
    [organizationId, executionId, step]);
  return rows[0];
}

/**
 * A step's outcome, saved once, whatever became of the run meanwhile (a pause can
 * end it during the call). False when another worker already recorded one.
 */
export async function recordOutcome(
  db: Queryable, organizationId: string, fencingToken: string, from: ClaimState, state: ClaimState, code: string, requestId: string | null = null,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE remediation_step_claims SET state = $4, outcome_code = $5, outcome_at = clock_timestamp(), aws_request_id = COALESCE($6, aws_request_id)
      WHERE organization_id = $1 AND fencing_token = $2 AND state = $3`,
    [organizationId, fencingToken, from, state, code, requestId && /^[A-Za-z0-9-]{1,128}$/.test(requestId) ? requestId : null]);
  return rowCount === 1;
}

export async function insertSnapshot(
  db: Queryable, organizationId: string, executionId: string, s: { region: string; snapshotId: string; volumeId: string; volumeSizeGb: number | null },
): Promise<void> {
  await db.query(
    `INSERT INTO remediation_snapshots (organization_id, execution_id, region, snapshot_id, volume_id, volume_size_gb)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT ON CONSTRAINT remediation_snapshots_one DO NOTHING`,
    [organizationId, executionId, s.region, s.snapshotId, s.volumeId, s.volumeSizeGb]);
}

export async function setSnapshotState(db: Queryable, organizationId: string, executionId: string, snapshotId: string, state: SnapshotState): Promise<void> {
  await db.query(
    `UPDATE remediation_snapshots SET state = $4, state_checked_at = clock_timestamp() WHERE organization_id = $1 AND execution_id = $2 AND snapshot_id = $3`,
    [organizationId, executionId, snapshotId, state]);
}

export async function startVerification(db: Queryable, organizationId: string, executionId: string): Promise<void> {
  await db.query('INSERT INTO remediation_verifications (organization_id, execution_id) VALUES ($1, $2) ON CONFLICT (execution_id) DO NOTHING', [organizationId, executionId]);
}

export async function recordPoll(
  db: Queryable, organizationId: string, executionId: string, observed: string, outcome: 'verifying' | 'verified' | 'not_confirmed' | 'failed',
): Promise<void> {
  await db.query(
    `UPDATE remediation_verifications
        SET polls = LEAST(polls + 1, 32767), last_polled_at = clock_timestamp(), observed_state = $3, outcome = $4::text,
            verified_at = CASE WHEN $4::text = 'verified' THEN clock_timestamp() END
      WHERE organization_id = $1 AND execution_id = $2 AND outcome = 'verifying'`, [organizationId, executionId, observed, outcome]);
}

export async function databaseNow(db: Queryable): Promise<string> {
  // Text, not a Date: a Date would drop the microseconds the database compares.
  return (await db.query('SELECT clock_timestamp()::text AS now')).rows[0].now;
}

// ---------------------------------------------------------------- the remediation role

export interface AccessRoleRow {
  id: string;
  connectionId: string;
  accountId: string;
  roleName: string;
  templateVersion: number;
  status: string;
  statusCode: string | null;
  lastCheckedAt: Date | null;
  lastReadyAt: Date | null;
}

const ACCESS_ROLE_SELECT = `SELECT id, aws_connection_id AS "connectionId", aws_account_id AS "accountId", role_name AS "roleName", template_version AS "templateVersion", status,
            status_code AS "statusCode", last_checked_at AS "lastCheckedAt", last_ready_at AS "lastReadyAt"
       FROM remediation_access_roles WHERE organization_id = $1 AND removed_at IS NULL`;

export async function readAccessRole(db: Queryable, organizationId: string, connectionId: string): Promise<AccessRoleRow | null> {
  return (await db.query(`${ACCESS_ROLE_SELECT} AND aws_connection_id = $2`, [organizationId, connectionId])).rows[0] ?? null;
}

export async function readAccessRoleById(db: Queryable, organizationId: string, id: string): Promise<AccessRoleRow | null> {
  return (await db.query(`${ACCESS_ROLE_SELECT} AND id = $2`, [organizationId, id])).rows[0] ?? null;
}

export async function insertAccessRole(db: Queryable, organizationId: string, r: { connectionId: string; accountId: string; roleName: string; templateVersion: number }): Promise<void> {
  await db.query(
    `INSERT INTO remediation_access_roles (organization_id, aws_connection_id, aws_account_id, role_name, template_version) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING`, [organizationId, r.connectionId, r.accountId, r.roleName, r.templateVersion]);
}

export async function saveRoleCheck(db: Queryable, organizationId: string, id: string, status: string, code: string | null): Promise<void> {
  await db.query(
    `UPDATE remediation_access_roles SET status = $3::text, status_code = $4, last_checked_at = clock_timestamp(),
            last_ready_at = CASE WHEN $3::text = 'ready' THEN clock_timestamp() ELSE last_ready_at END
      WHERE organization_id = $1 AND id = $2 AND removed_at IS NULL`, [organizationId, id, status, code]);
}

export async function removeAccessRoles(db: Queryable, organizationId: string): Promise<string[]> {
  return (await db.query(
    `UPDATE remediation_access_roles SET status = 'removed', status_code = NULL, removed_at = clock_timestamp()
      WHERE organization_id = $1 AND removed_at IS NULL RETURNING aws_connection_id::text AS id`, [organizationId])).rows.map((r) => r.id);
}

export async function readExternalId(db: Queryable, organizationId: string): Promise<string | null> {
  return (await db.query('SELECT external_id AS id FROM aws_org_remediation_external_ids WHERE organization_id = $1', [organizationId])).rows[0]?.id ?? null;
}

/** The workspace's remediation External ID: made once, never changed (Q2). */
export async function ensureExternalId(db: Queryable, organizationId: string, candidate: string): Promise<string> {
  await db.query('INSERT INTO aws_org_remediation_external_ids (organization_id, external_id) VALUES ($1, $2) ON CONFLICT (organization_id) DO NOTHING', [organizationId, candidate]);
  return (await readExternalId(db, organizationId)) as string;
}
