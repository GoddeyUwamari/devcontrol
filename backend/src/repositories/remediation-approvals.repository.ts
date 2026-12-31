/**
 * SQL for remediation approvals, pause and history (202612251200). Every
 * statement names the organization and runs on a connection tagged for it.
 * Times that decide anything come from the database clock. The rules that must
 * hold whatever this file does are triggers and constraints in the migration.
 */
import type { PoolClient } from 'pg';
import type { RiskLevel, RiskReason } from '../services/remediation-approvals/risk';

export type Queryable = Pick<PoolClient, 'query'>;

export type ApprovalStatus = 'approved' | 'executing' | 'executed' | 'failed' | 'expired' | 'revoked' | 'voided';

export interface PauseState {
  paused: boolean;
  epoch: number;
  pausedBy: string | null;
  pausedAt: Date | null;
  resumedBy: string | null;
  resumedAt: Date | null;
}

const NEVER_PAUSED: PauseState = { paused: false, epoch: 0, pausedBy: null, pausedAt: null, resumedBy: null, resumedAt: null };

const PAUSE_COLUMNS = `paused, pause_epoch AS epoch, paused_by_display_name AS "pausedBy", paused_at AS "pausedAt",
  resumed_by_display_name AS "resumedBy", resumed_at AS "resumedAt"`;

/** No row means never paused. A failed read throws: callers refuse. */
export async function readPause(db: Queryable, organizationId: string): Promise<PauseState> {
  const { rows } = await db.query(`SELECT ${PAUSE_COLUMNS} FROM remediation_pause_states WHERE organization_id = $1`, [organizationId]);
  return rows[0] ?? NEVER_PAUSED;
}

/** The pause row, created if missing, and locked: UPDATE to change it, SHARE to rely on it until commit. */
export async function lockPause(db: Queryable, organizationId: string, lock: 'UPDATE' | 'SHARE'): Promise<PauseState> {
  await db.query('INSERT INTO remediation_pause_states (organization_id) VALUES ($1) ON CONFLICT DO NOTHING', [organizationId]);
  const { rows } = await db.query(
    `SELECT ${PAUSE_COLUMNS} FROM remediation_pause_states WHERE organization_id = $1 ${lock === 'UPDATE' ? 'FOR UPDATE' : 'FOR SHARE'}`, [organizationId]);
  return rows[0];
}

export interface Actor { userId: string; name: string }

export async function setPaused(db: Queryable, organizationId: string, actor: Actor): Promise<PauseState> {
  const { rows } = await db.query(
    `UPDATE remediation_pause_states
        SET paused = TRUE, pause_epoch = pause_epoch + 1, paused_by = $2, paused_by_display_name = $3, paused_at = clock_timestamp()
      WHERE organization_id = $1 RETURNING ${PAUSE_COLUMNS}`, [organizationId, actor.userId, actor.name]);
  return rows[0];
}

export async function setResumed(db: Queryable, organizationId: string, actor: Actor): Promise<PauseState> {
  const { rows } = await db.query(
    `UPDATE remediation_pause_states
        SET paused = FALSE, resumed_by = $2, resumed_by_display_name = $3, resumed_at = clock_timestamp()
      WHERE organization_id = $1 RETURNING ${PAUSE_COLUMNS}`, [organizationId, actor.userId, actor.name]);
  return rows[0];
}

export async function displayName(db: Queryable, userId: string): Promise<string> {
  const { rows } = await db.query('SELECT full_name FROM users WHERE id = $1', [userId]);
  return rows[0]?.full_name ?? '';
}

export async function workspaceIsOpen(db: Queryable, organizationId: string): Promise<boolean> {
  const { rows } = await db.query('SELECT 1 FROM organizations WHERE id = $1 AND is_active = TRUE AND deleted_at IS NULL', [organizationId]);
  return rows.length === 1;
}

export interface FindingRow {
  id: string;
  resource_id: string;
  resource_type: string;
  issue: string;
  status: string;
  metadata: unknown;
  aws_region: string | null;
}

/**
 * The open findings of one instance in one region now, newest first (D-3). Each
 * scan replaces its findings with new rows, so an approval is matched to the
 * current one by what it is about, never by the row it was given for.
 */
export async function readOpenFindings(db: Queryable, organizationId: string, resourceId: string, region: string): Promise<FindingRow[]> {
  const { rows } = await db.query(
    `SELECT id, resource_id, resource_type, issue, status, metadata, aws_region
       FROM cost_recommendations
      WHERE organization_id = $1 AND resource_id = $2 AND aws_region = $3 AND resource_type = 'EC2' AND status = 'ACTIVE'
      ORDER BY created_at DESC, id LIMIT 20`, [organizationId, resourceId, region]);
  return rows;
}

export async function readFinding(db: Queryable, organizationId: string, findingId: string): Promise<FindingRow | null> {
  const { rows } = await db.query(
    `SELECT id, resource_id, resource_type, issue, status, metadata, aws_region
       FROM cost_recommendations WHERE id = $1 AND organization_id = $2`, [findingId, organizationId]);
  return rows[0] ?? null;
}

/** The last recorded check. Never enough on its own: a run checks the role live before each write. */
export async function roleIsReady(db: Queryable, organizationId: string, connectionId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM remediation_access_roles
      WHERE organization_id = $1 AND aws_connection_id = $2 AND status = 'ready' AND removed_at IS NULL`, [organizationId, connectionId]);
  return rows.length === 1;
}

export interface NewApproval {
  connectionId: string;
  awsAccountId: string;
  region: string;
  resourceId: string;
  findingId: string;
  findingRuleVersion: number;
  findingEvaluatedAt: string;
  evidence: Record<string, unknown>;
  evidenceSha256: Buffer;
  riskLevel: RiskLevel;
  riskReasons: RiskReason[];
  riskRulesVersion: string;
  mode: 'approve_only' | 'approve_and_apply';
}

/** approved_at, expires_at, status and pause_epoch are set by the insert trigger. */
export async function insertApproval(db: Queryable, organizationId: string, actor: Actor, a: NewApproval): Promise<string> {
  const { rows } = await db.query(
    `INSERT INTO remediation_approvals (organization_id, aws_connection_id, aws_account_id, region, resource_id, finding_id, finding_rule_version,
        finding_evaluated_at, evidence, evidence_sha256, risk_level, risk_reasons, risk_rules_version, mode, approved_by, approved_by_display_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id`,
    [organizationId, a.connectionId, a.awsAccountId, a.region, a.resourceId, a.findingId, a.findingRuleVersion, a.findingEvaluatedAt,
      JSON.stringify(a.evidence), a.evidenceSha256, a.riskLevel, a.riskReasons, a.riskRulesVersion, a.mode, actor.userId, actor.name]);
  return rows[0].id;
}

export interface ApprovalRow {
  id: string;
  connectionId: string;
  awsAccountId: string;
  region: string;
  resourceId: string;
  action: string;
  findingId: string;
  findingRuleVersion: number;
  evidence: Record<string, any>;
  riskLevel: RiskLevel;
  riskReasons: RiskReason[];
  riskRulesVersion: string;
  mode: 'approve_only' | 'approve_and_apply';
  approvedBy: string | null;
  approvedByName: string;
  approvedByEmail: string | null;
  approvedAt: Date;
  expiresAt: Date;
  pauseEpoch: number;
  /** The stored status, except that an unused approval past its expiry, or from before a pause, reads as what it is. */
  status: ApprovalStatus;
  expired: boolean;
  closedAt: Date | null;
  closedReason: string | null;
}

const APPROVAL_SELECT = `
  SELECT a.id, a.aws_connection_id AS "connectionId", a.aws_account_id AS "awsAccountId", a.region, a.resource_id AS "resourceId", a.action,
         a.finding_id AS "findingId", a.finding_rule_version AS "findingRuleVersion", a.evidence, a.risk_level AS "riskLevel",
         a.risk_reasons AS "riskReasons", a.risk_rules_version AS "riskRulesVersion", a.mode, a.approved_by AS "approvedBy",
         a.approved_by_display_name AS "approvedByName", u.email AS "approvedByEmail", a.approved_at AS "approvedAt", a.expires_at AS "expiresAt",
         a.pause_epoch AS "pauseEpoch", a.closed_at AS "closedAt", a.closed_reason AS "closedReason",
         (a.expires_at <= clock_timestamp()) AS expired,
         CASE WHEN a.status <> 'approved' THEN a.status
              WHEN a.pause_epoch IS DISTINCT FROM p.pause_epoch OR p.paused THEN 'voided'
              WHEN a.expires_at <= clock_timestamp() THEN 'expired'
              ELSE a.status END AS status
    FROM remediation_approvals a
    LEFT JOIN remediation_pause_states p ON p.organization_id = a.organization_id
    LEFT JOIN users u ON u.id = a.approved_by`;

export async function listApprovals(db: Queryable, organizationId: string, limit: number): Promise<ApprovalRow[]> {
  return (await db.query(`${APPROVAL_SELECT} WHERE a.organization_id = $1 ORDER BY a.approved_at DESC, a.id LIMIT $2`, [organizationId, limit])).rows;
}

export async function getApproval(db: Queryable, organizationId: string, id: string): Promise<ApprovalRow | null> {
  return (await db.query(`${APPROVAL_SELECT} WHERE a.organization_id = $1 AND a.id = $2`, [organizationId, id])).rows[0] ?? null;
}

/** Locks one approval, then reads it. Take the pause lock first: every writer uses that order. */
export async function lockApproval(db: Queryable, organizationId: string, id: string): Promise<ApprovalRow | null> {
  await db.query('SELECT 1 FROM remediation_approvals WHERE organization_id = $1 AND id = $2 FOR UPDATE', [organizationId, id]);
  return getApproval(db, organizationId, id);
}

export async function closeApproval(db: Queryable, organizationId: string, id: string, status: 'expired' | 'revoked' | 'voided' | 'executed' | 'failed', reason: string): Promise<void> {
  await db.query(
    `UPDATE remediation_approvals SET status = $3, closed_at = clock_timestamp(), closed_reason = $4 WHERE organization_id = $1 AND id = $2`,
    [organizationId, id, status, reason]);
}

/** Closes this resource's unused approval once it is past its expiry, so a new one can be given. */
export async function closeExpired(db: Queryable, organizationId: string, connectionId: string, resourceId: string): Promise<string[]> {
  const { rows } = await db.query(
    `UPDATE remediation_approvals SET status = 'expired', closed_at = clock_timestamp(), closed_reason = 'expired'
      WHERE organization_id = $1 AND aws_connection_id = $2 AND resource_id = $3 AND status = 'approved' AND expires_at <= clock_timestamp()
      RETURNING id`, [organizationId, connectionId, resourceId]);
  return rows.map((r) => r.id);
}

/** Whether an approval of this instance is in use or can still be used: a new one would be refused. Reads only. */
export async function hasLiveApproval(db: Queryable, organizationId: string, connectionId: string, resourceId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM remediation_approvals
      WHERE organization_id = $1 AND aws_connection_id = $2 AND resource_id = $3
        AND (status = 'executing' OR (status = 'approved' AND expires_at > clock_timestamp())) LIMIT 1`, [organizationId, connectionId, resourceId]);
  return rows.length > 0;
}

/** Every unused approval of the workspace, voided. */
export async function voidUnused(db: Queryable, organizationId: string, reason: 'paused' | 'role_removed' = 'paused'): Promise<string[]> {
  const { rows } = await db.query(
    `UPDATE remediation_approvals SET status = 'voided', closed_at = clock_timestamp(), closed_reason = $2
      WHERE organization_id = $1 AND status = 'approved' RETURNING id`, [organizationId, reason]);
  return rows.map((r) => r.id);
}

/** Runs that have not claimed the stop end here. A claimed stop cannot be recalled, so its run goes on. */
export async function cancelBeforeStop(db: Queryable, organizationId: string): Promise<Array<{ id: string; approvalId: string }>> {
  const { rows } = await db.query(
    `UPDATE remediation_executions e SET state = 'cancelled', phase = 'done', outcome_code = 'paused', finished_at = clock_timestamp()
      WHERE e.organization_id = $1 AND e.state = 'running'
        AND NOT EXISTS (SELECT 1 FROM remediation_step_claims c WHERE c.execution_id = e.id AND c.step = 'stop_instances')
      RETURNING e.id, e.approval_id AS "approvalId"`, [organizationId]);
  for (const run of rows) await closeApproval(db, organizationId, run.approvalId, 'voided', 'paused');
  return rows;
}

export async function countStopsClaimed(db: Queryable, organizationId: string): Promise<number> {
  return (await db.query(
    `SELECT count(*)::int AS n FROM remediation_executions e JOIN remediation_step_claims c ON c.execution_id = e.id AND c.step = 'stop_instances'
      WHERE e.organization_id = $1 AND e.state = 'running'`, [organizationId])).rows[0].n;
}

/** Uses the approval: 'executing' and its one execution row. The database refuses a second one. */
export async function startExecution(db: Queryable, organizationId: string, approval: ApprovalRow): Promise<string> {
  await db.query(`UPDATE remediation_approvals SET status = 'executing' WHERE organization_id = $1 AND id = $2`, [organizationId, approval.id]);
  const { rows } = await db.query(
    `INSERT INTO remediation_executions (organization_id, workflow_id, approval_id, kind, aws_connection_id) VALUES ($1, $2, $2, 'execute', $3) RETURNING id`,
    [organizationId, approval.id, approval.connectionId]);
  return rows[0].id;
}

export interface NewEvent {
  event: string;
  approvalId?: string;
  executionId?: string;
  /** The AWS connection it is about, for an event that has no approval. A pause and a resume have neither. */
  connectionId?: string;
  actor?: Actor;
  reason?: string;
  details?: Record<string, string | number | boolean>;
}

export async function insertEvent(db: Queryable, organizationId: string, e: NewEvent): Promise<void> {
  // Named only when there is one, so pausing and approving also work before 202612301200 adds the column.
  const [column, value] = e.connectionId === undefined ? ['', ''] : [', aws_connection_id', ', $10'];
  await db.query(
    `INSERT INTO remediation_events (organization_id, approval_id, execution_id, event, actor_type, actor_user_id, actor_display_name, reason_code, details${column})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9${value})`,
    [organizationId, e.approvalId ?? null, e.executionId ?? null, e.event, e.actor ? 'user' : 'system', e.actor?.userId ?? null, e.actor?.name ?? null,
      e.reason ?? null, e.details ? JSON.stringify(e.details) : null, ...(e.connectionId === undefined ? [] : [e.connectionId])]);
}

export interface EventRow { event: string; actorName: string | null; reason: string | null; createdAt: Date }

export async function listEvents(db: Queryable, organizationId: string, approvalId: string): Promise<EventRow[]> {
  return (await db.query(
    `SELECT event, actor_display_name AS "actorName", reason_code AS reason, created_at AS "createdAt"
       FROM remediation_events WHERE organization_id = $1 AND approval_id = $2 ORDER BY seq`, [organizationId, approvalId])).rows;
}
