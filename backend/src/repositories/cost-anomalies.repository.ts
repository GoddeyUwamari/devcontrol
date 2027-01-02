/**
 * Every SQL statement on the spend-anomaly tables (admin migration
 * 202612011200_create_cost_anomalies). Nothing else in the codebase names
 * them (guarded by cost-anomalies-flag-off.test.ts).
 *
 * Every function takes a connection already tagged for `organizationId`
 * (row level security is forced on all four tables) and STILL names the
 * organization in every statement (belt and braces: the route tests run as a
 * superuser that bypasses row level security, so a missing filter fails
 * there). No DELETE anywhere: the application role has none.
 *
 * Dates go in and out as 'YYYY-MM-DD' text (to_char), never JS Dates, so the
 * process time zone can never shift a usage day. NUMERIC comes back as text
 * and is parsed here.
 */
import type { PoolClient } from 'pg';
import type { Severity } from '../services/cost-anomalies/rule';

export type Queryable = Pick<PoolClient, 'query'>;

export type AnomalyStatus = 'open' | 'acknowledged' | 'resolved' | 'not_anomaly' | 'withdrawn';
export type UserStatus = Exclude<AnomalyStatus, 'withdrawn'>;
export const ANOMALY_STATUSES: readonly AnomalyStatus[] = ['open', 'acknowledged', 'resolved', 'not_anomaly', 'withdrawn'];
export const SEVERITIES: readonly Severity[] = ['low', 'medium', 'high'];

export interface StoredDay {
  id: string;
  awsAccountId: string;
  service: string;
  usageDay: string;
  status: AnomalyStatus;
  statusBeforeWithdrawal: UserStatus | null;
  statusChangedAt: string;
  statusChangedBy: string | null;
  severity: Severity;
  spend: number;
  baselineMedian: number;
  aboveAmount: number;
  abovePct: number | null;
  baselineDates: string[];
  ruleVersion: string;
  thresholds: Record<string, unknown>;
  checks: Record<string, unknown>;
  evidence: Record<string, unknown>;
  firstDetectedAt: string;
  lastEvaluatedAt: string;
  revisedAt: string | null;
  withdrawnAt: string | null;
  withdrawnSpend: number | null;
}

/** What detection writes for a flagged day. */
export interface DayFigures {
  severity: Severity;
  spend: number;
  baselineMedian: number;
  aboveAmount: number;
  abovePct: number | null;
  baselineDates: string[];
  ruleVersion: string;
  thresholds: Record<string, unknown>;
  checks: Record<string, unknown>;
  evidence: Record<string, unknown>;
}

const DAY_COLUMNS = `id::text AS id, aws_account_id, service, to_char(usage_day, 'YYYY-MM-DD') AS usage_day,
  status, status_before_withdrawal, status_changed_at, status_changed_by::text AS status_changed_by, severity,
  spend::text AS spend, baseline_median::text AS baseline_median, above_amount::text AS above_amount,
  above_pct::text AS above_pct, to_json(baseline_dates) AS baseline_dates, rule_version, thresholds, checks, evidence,
  first_detected_at, last_evaluated_at, revised_at, withdrawn_at, withdrawn_spend::text AS withdrawn_spend`;

const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());
const num = (v: string | null): number | null => (v === null ? null : Number(v));

function toDay(row: any): StoredDay {
  return {
    id: row.id,
    awsAccountId: row.aws_account_id,
    service: row.service,
    usageDay: row.usage_day,
    status: row.status,
    statusBeforeWithdrawal: row.status_before_withdrawal,
    statusChangedAt: iso(row.status_changed_at) as string,
    statusChangedBy: row.status_changed_by,
    severity: row.severity,
    spend: Number(row.spend),
    baselineMedian: Number(row.baseline_median),
    aboveAmount: Number(row.above_amount),
    abovePct: num(row.above_pct),
    baselineDates: row.baseline_dates,
    ruleVersion: row.rule_version,
    thresholds: row.thresholds,
    checks: row.checks,
    evidence: row.evidence,
    firstDetectedAt: iso(row.first_detected_at) as string,
    lastEvaluatedAt: iso(row.last_evaluated_at) as string,
    revisedAt: iso(row.revised_at),
    withdrawnAt: iso(row.withdrawn_at),
    withdrawnSpend: num(row.withdrawn_spend),
  };
}

// ---------------------------------------------------------------------------
// Detection writes (one transaction per run, under lockAccount).
// ---------------------------------------------------------------------------

/** Serialises runs for one (organization, AWS account) until the transaction ends. */
export async function lockAccount(client: Queryable, organizationId: string, awsAccountId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`cost_anomaly:${organizationId}:${awsAccountId}`]);
}

export async function storedDaysInRange(client: Queryable, organizationId: string, awsAccountId: string, from: string, to: string): Promise<StoredDay[]> {
  const { rows } = await client.query(
    `SELECT ${DAY_COLUMNS} FROM cost_anomaly_days
      WHERE organization_id = $1 AND aws_account_id = $2 AND usage_day BETWEEN $3::date AND $4::date
      ORDER BY service, usage_day FOR UPDATE`,
    [organizationId, awsAccountId, from, to]
  );
  return rows.map(toDay);
}

/** A new open finding; null when the identity already exists (the caller then updates it). */
export async function insertDay(
  client: Queryable, organizationId: string, awsAccountId: string, service: string, usageDay: string, f: DayFigures
): Promise<string | null> {
  const { rows } = await client.query(
    `INSERT INTO cost_anomaly_days (organization_id, aws_account_id, service, usage_day, status, severity, spend, baseline_median,
       above_amount, above_pct, baseline_dates, rule_version, thresholds, checks, evidence)
     VALUES ($1, $2, $3, $4::date, 'open', $5, $6, $7, $8, $9, $10::date[], $11, $12, $13, $14)
     ON CONFLICT (organization_id, aws_account_id, service, usage_day) DO NOTHING
     RETURNING id::text AS id`,
    [organizationId, awsAccountId, service, usageDay, f.severity, f.spend, f.baselineMedian, f.aboveAmount, f.abovePct,
      f.baselineDates, f.ruleVersion, f.thresholds, f.checks, f.evidence]
  );
  return rows[0]?.id ?? null;
}

/** New figures for a finding that still qualifies. Never touches its status. */
export async function updateFigures(client: Queryable, organizationId: string, id: string, f: DayFigures, revised: boolean): Promise<void> {
  await client.query(
    `UPDATE cost_anomaly_days SET severity = $3, spend = $4, baseline_median = $5, above_amount = $6, above_pct = $7,
       baseline_dates = $8::date[], rule_version = $9, thresholds = $10, checks = $11, evidence = $12,
       last_evaluated_at = NOW(), revised_at = CASE WHEN $13::boolean THEN NOW() ELSE revised_at END, updated_at = NOW()
     WHERE organization_id = $1 AND id = $2`,
    [organizationId, id, f.severity, f.spend, f.baselineMedian, f.aboveAmount, f.abovePct, f.baselineDates, f.ruleVersion,
      f.thresholds, f.checks, f.evidence, revised]
  );
}

/** A day that no longer qualifies: marked withdrawn with its revised spend, the status it had remembered. Never deleted. */
export async function withdrawDay(client: Queryable, organizationId: string, id: string, revisedSpend: number): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE cost_anomaly_days SET status_before_withdrawal = status, status = 'withdrawn', withdrawn_at = NOW(), withdrawn_spend = $3,
       status_changed_at = NOW(), status_changed_by = NULL, last_evaluated_at = NOW(), updated_at = NOW()
     WHERE organization_id = $1 AND id = $2 AND status <> 'withdrawn'`,
    [organizationId, id, revisedSpend]
  );
  return rowCount === 1;
}

/** Still withdrawn after a re-run: the latest revised spend. */
export async function touchWithdrawn(client: Queryable, organizationId: string, id: string, revisedSpend: number): Promise<void> {
  await client.query(
    `UPDATE cost_anomaly_days SET withdrawn_spend = $3, last_evaluated_at = NOW(), updated_at = NOW()
     WHERE organization_id = $1 AND id = $2 AND status = 'withdrawn'`,
    [organizationId, id, revisedSpend]
  );
}

/** A withdrawn day that qualifies again: its remembered status back, new figures. */
export async function requalifyDay(client: Queryable, organizationId: string, id: string, f: DayFigures): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE cost_anomaly_days SET status = status_before_withdrawal, status_before_withdrawal = NULL, withdrawn_at = NULL, withdrawn_spend = NULL,
       status_changed_at = NOW(), status_changed_by = NULL,
       severity = $3, spend = $4, baseline_median = $5, above_amount = $6, above_pct = $7, baseline_dates = $8::date[],
       rule_version = $9, thresholds = $10, checks = $11, evidence = $12, last_evaluated_at = NOW(), revised_at = NOW(), updated_at = NOW()
     WHERE organization_id = $1 AND id = $2 AND status = 'withdrawn'`,
    [organizationId, id, f.severity, f.spend, f.baselineMedian, f.aboveAmount, f.abovePct, f.baselineDates, f.ruleVersion,
      f.thresholds, f.checks, f.evidence]
  );
  return rowCount === 1;
}

export interface HistoryEntry {
  actorUserId: string | null;
  from: AnomalyStatus | null;
  to: AnomalyStatus;
  reason: string;
  note?: string | null;
  details?: Record<string, unknown> | null;
}

export async function insertHistory(client: Queryable, organizationId: string, dayId: string, e: HistoryEntry): Promise<void> {
  await client.query(
    `INSERT INTO cost_anomaly_status_history (organization_id, anomaly_day_id, actor_type, actor_user_id, from_status, to_status, reason, note, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [organizationId, dayId, e.actorUserId ? 'user' : 'system', e.actorUserId, e.from, e.to, e.reason, e.note ?? null, e.details ?? null]
  );
}

export interface RunRecord {
  awsAccountId: string;
  kind: 'detection' | 'credit_evidence';
  trigger: 'piggyback' | 'daily';
  utcDay: string;
  startedAt: Date;
  finishedAt: Date;
  outcome: 'ok' | 'failed';
  errorCode: string | null;
  ruleVersion: string;
  ceFetchedAt?: string | null;
  finishedThrough?: string | null;
  evaluatedFrom?: string | null;
  servicesSeen?: number | null;
  servicesEvaluated?: number | null;
  accountHistoryDays?: number | null;
  servicesTooNew?: unknown[] | null;
  flaggedDays?: number | null;
  insertedDays?: number | null;
  withdrawnDays?: number | null;
  requalifiedDays?: number | null;
  monthsFrom?: string | null;
  monthsTo?: string | null;
  servicesWithCredits?: number | null;
}

export async function insertRun(client: Queryable, organizationId: string, r: RunRecord): Promise<string> {
  const { rows } = await client.query(
    `INSERT INTO cost_anomaly_runs (organization_id, aws_account_id, kind, run_trigger, utc_day, started_at, finished_at, outcome, error_code,
       rule_version, ce_fetched_at, finished_through, evaluated_from, services_seen, services_evaluated, account_history_days,
       services_too_new, flagged_days, inserted_days, withdrawn_days, requalified_days, months_from, months_to, services_with_credits)
     VALUES ($1, $2, $3, $4, $5::date, $6, $7, $8, $9, $10, $11, $12::date, $13::date, $14, $15, $16, $17, $18, $19, $20, $21, $22::date, $23::date, $24)
     RETURNING id::text AS id`,
    [organizationId, r.awsAccountId, r.kind, r.trigger, r.utcDay, r.startedAt, r.finishedAt, r.outcome, r.errorCode, r.ruleVersion,
      r.ceFetchedAt ?? null, r.finishedThrough ?? null, r.evaluatedFrom ?? null, r.servicesSeen ?? null, r.servicesEvaluated ?? null,
      r.accountHistoryDays ?? null, r.servicesTooNew ? JSON.stringify(r.servicesTooNew) : null, r.flaggedDays ?? null,
      r.insertedDays ?? null, r.withdrawnDays ?? null, r.requalifiedDays ?? null, r.monthsFrom ?? null, r.monthsTo ?? null,
      r.servicesWithCredits ?? null]
  );
  return rows[0].id;
}

/** Whether a run of `kind` for this account already happened on `utcDay` (ok only, or any outcome of the given trigger). */
export async function runExistsToday(
  client: Queryable, organizationId: string, awsAccountId: string, kind: RunRecord['kind'], utcDay: string,
  match: { okAnyTrigger: boolean; anyOutcomeOfTrigger?: RunRecord['trigger'] }
): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT EXISTS (
       SELECT 1 FROM cost_anomaly_runs
        WHERE organization_id = $1 AND aws_account_id = $2 AND kind = $3 AND utc_day = $4::date
          AND (($5::boolean AND outcome = 'ok') OR run_trigger = $6)
     ) AS found`,
    [organizationId, awsAccountId, kind, utcDay, match.okAnyTrigger, match.anyOutcomeOfTrigger ?? null]
  );
  return rows[0].found === true;
}

export async function upsertCreditEvidence(
  client: Queryable, organizationId: string, awsAccountId: string, runId: string, months: { from: string; to: string }, checkedAt: Date,
  rows: Array<{ service: string; creditLinesRecorded: boolean; lastCreditMonth: string | null }>
): Promise<void> {
  for (const row of rows) {
    await client.query(
      `INSERT INTO cost_anomaly_credit_evidence (organization_id, aws_account_id, service, credit_lines_recorded, last_credit_month,
         months_from, months_to, read_run_id, checked_at)
       VALUES ($1, $2, $3, $4, $5::date, $6::date, $7::date, $8, $9)
       ON CONFLICT (organization_id, aws_account_id, service) DO UPDATE SET
         credit_lines_recorded = EXCLUDED.credit_lines_recorded, last_credit_month = EXCLUDED.last_credit_month,
         months_from = EXCLUDED.months_from, months_to = EXCLUDED.months_to, read_run_id = EXCLUDED.read_run_id,
         checked_at = EXCLUDED.checked_at, updated_at = NOW()
       WHERE cost_anomaly_credit_evidence.organization_id = $1`,
      [organizationId, awsAccountId, row.service, row.creditLinesRecorded, row.lastCreditMonth, months.from, months.to, runId, checkedAt]
    );
  }
}

// ---------------------------------------------------------------------------
// Reads for the API.
// ---------------------------------------------------------------------------

export interface DayFilters {
  statuses: AnomalyStatus[];
  severities: Severity[];
  awsAccountId: string | null;
  service: string | null;
  fromDay: string;
  limit: number;
}

export async function listDays(client: Queryable, organizationId: string, f: DayFilters): Promise<StoredDay[]> {
  const { rows } = await client.query(
    `SELECT ${DAY_COLUMNS} FROM cost_anomaly_days
      WHERE organization_id = $1 AND status = ANY($2::text[]) AND severity = ANY($3::text[])
        AND ($4::text IS NULL OR aws_account_id = $4) AND ($5::text IS NULL OR service = $5) AND usage_day >= $6::date
      ORDER BY usage_day DESC, aws_account_id, service
      LIMIT $7`,
    [organizationId, f.statuses, f.severities, f.awsAccountId, f.service, f.fromDay, f.limit]
  );
  return rows.map(toDay);
}

export async function getDay(client: Queryable, organizationId: string, id: string): Promise<StoredDay | null> {
  const { rows } = await client.query(`SELECT ${DAY_COLUMNS} FROM cost_anomaly_days WHERE organization_id = $1 AND id = $2`, [organizationId, id]);
  return rows[0] ? toDay(rows[0]) : null;
}

export async function daysOfService(
  client: Queryable, organizationId: string, awsAccountId: string, service: string, from: string, to: string
): Promise<StoredDay[]> {
  const { rows } = await client.query(
    `SELECT ${DAY_COLUMNS} FROM cost_anomaly_days
      WHERE organization_id = $1 AND aws_account_id = $2 AND service = $3 AND usage_day BETWEEN $4::date AND $5::date
      ORDER BY usage_day`,
    [organizationId, awsAccountId, service, from, to]
  );
  return rows.map(toDay);
}

/** What a spend alert copies of a finding. Figures and times stay text: compared and stored exactly as they are. */
export interface AlertFinding {
  service: string;
  usageDay: string;
  status: AnomalyStatus;
  severity: Severity;
  spend: string;
  baseline: string;
  above: string;
  firstDetectedAt: string;
}

const ALERT_COLUMNS = `d.service, to_char(d.usage_day, 'YYYY-MM-DD') AS "usageDay", d.status, d.severity, d.spend::text AS spend,
  d.baseline_median::text AS baseline, d.above_amount::text AS above, d.first_detected_at::text AS "firstDetectedAt"`;

/** The account's High findings nobody has settled, first detected after `after` (spend-alerts/recorder.ts). */
export async function highFindingsAfter(client: Queryable, organizationId: string, awsAccountId: string, after: string): Promise<AlertFinding[]> {
  const { rows } = await client.query(
    `SELECT ${ALERT_COLUMNS} FROM cost_anomaly_days d
      WHERE d.organization_id = $1 AND d.aws_account_id = $2 AND d.severity = 'high' AND d.status IN ('open', 'acknowledged')
        AND d.first_detected_at > $3::timestamptz
      ORDER BY d.service, d.usage_day`,
    [organizationId, awsAccountId, after]
  );
  return rows;
}

/** These days' findings as they are now. */
export async function findingsOf(
  client: Queryable, organizationId: string, awsAccountId: string, days: ReadonlyArray<Pick<AlertFinding, 'service' | 'usageDay'>>
): Promise<AlertFinding[]> {
  if (days.length === 0) return [];
  const { rows } = await client.query(
    `SELECT ${ALERT_COLUMNS} FROM cost_anomaly_days d
       JOIN unnest($3::text[], $4::date[]) AS w(service, usage_day) ON w.service = d.service AND w.usage_day = d.usage_day
      WHERE d.organization_id = $1 AND d.aws_account_id = $2`,
    [organizationId, awsAccountId, days.map((d) => d.service), days.map((d) => d.usageDay)]
  );
  return rows;
}

export interface HistoryRow {
  dayId: string;
  actor: string;
  from: AnomalyStatus | null;
  to: AnomalyStatus;
  reason: string;
  note: string | null;
  details: Record<string, unknown> | null;
  at: string;
}

/** The days' history in the order the changes happened (seq: assigned at write time, under the day's row lock; never the transaction start). */
export async function historyFor(client: Queryable, organizationId: string, dayIds: string[]): Promise<HistoryRow[]> {
  const { rows } = await client.query(
    `SELECT anomaly_day_id::text AS day_id, actor_type, actor_user_id::text AS actor_user_id, from_status, to_status, reason, note, details, created_at
       FROM cost_anomaly_status_history
      WHERE organization_id = $1 AND anomaly_day_id = ANY($2::uuid[])
      ORDER BY seq`,
    [organizationId, dayIds]
  );
  return rows.map((r) => ({
    dayId: r.day_id,
    actor: r.actor_type === 'system' ? 'system' : (r.actor_user_id ?? 'deleted_user'),
    from: r.from_status,
    to: r.to_status,
    reason: r.reason,
    note: r.note,
    details: r.details,
    at: iso(r.created_at) as string,
  }));
}

export interface RunView {
  id: string;
  awsAccountId: string;
  kind: RunRecord['kind'];
  trigger: RunRecord['trigger'];
  outcome: 'ok' | 'failed';
  errorCode: string | null;
  finishedAt: string;
  ceFetchedAt: string | null;
  finishedThrough: string | null;
  evaluatedFrom: string | null;
  servicesSeen: number | null;
  servicesEvaluated: number | null;
  accountHistoryDays: number | null;
  servicesTooNew: unknown[] | null;
  monthsFrom: string | null;
  monthsTo: string | null;
}

/** Per AWS account and kind: the latest run, and the latest successful one. */
export async function latestRuns(client: Queryable, organizationId: string): Promise<{ latest: RunView[]; latestOk: RunView[] }> {
  const select = (okOnly: boolean) => client.query(
    `SELECT DISTINCT ON (aws_account_id, kind) id::text AS id, aws_account_id, kind, run_trigger, outcome, error_code, finished_at, ce_fetched_at,
            to_char(finished_through, 'YYYY-MM-DD') AS finished_through, to_char(evaluated_from, 'YYYY-MM-DD') AS evaluated_from,
            services_seen, services_evaluated, account_history_days, services_too_new,
            to_char(months_from, 'YYYY-MM-DD') AS months_from, to_char(months_to, 'YYYY-MM-DD') AS months_to
       FROM cost_anomaly_runs
      WHERE organization_id = $1 AND ($2::boolean IS FALSE OR outcome = 'ok')
      ORDER BY aws_account_id, kind, finished_at DESC, id`,
    [organizationId, okOnly]
  );
  const map = (r: any): RunView => ({
    id: r.id,
    awsAccountId: r.aws_account_id,
    kind: r.kind,
    trigger: r.run_trigger,
    outcome: r.outcome,
    errorCode: r.error_code,
    finishedAt: iso(r.finished_at) as string,
    ceFetchedAt: iso(r.ce_fetched_at),
    finishedThrough: r.finished_through,
    evaluatedFrom: r.evaluated_from,
    servicesSeen: r.services_seen,
    servicesEvaluated: r.services_evaluated,
    accountHistoryDays: r.account_history_days,
    servicesTooNew: r.services_too_new,
    monthsFrom: r.months_from,
    monthsTo: r.months_to,
  });
  // One after the other: both run on the caller's single client (pg 9 no longer queues concurrent queries on a client).
  const latest = await select(false);
  const latestOk = await select(true);
  return { latest: latest.rows.map(map), latestOk: latestOk.rows.map(map) };
}

export interface StoredCreditEvidence {
  creditLinesRecorded: boolean;
  lastCreditMonth: string | null;
  checkedAt: string;
  readRunId: string;
}

export async function creditEvidenceRow(
  client: Queryable, organizationId: string, awsAccountId: string, service: string
): Promise<StoredCreditEvidence | null> {
  const { rows } = await client.query(
    `SELECT credit_lines_recorded, to_char(last_credit_month, 'YYYY-MM-DD') AS last_credit_month, checked_at, read_run_id::text AS read_run_id
       FROM cost_anomaly_credit_evidence WHERE organization_id = $1 AND aws_account_id = $2 AND service = $3`,
    [organizationId, awsAccountId, service]
  );
  const r = rows[0];
  return r ? { creditLinesRecorded: r.credit_lines_recorded, lastCreditMonth: r.last_credit_month, checkedAt: iso(r.checked_at) as string, readRunId: r.read_run_id } : null;
}

/**
 * A person's status change, inside the caller's transaction: only from one of
 * `allowedFrom`, recorded with the actor. Returns the updated day, or why it
 * was not changed (another organization's id is "not found").
 */
export async function changeStatusByUser(
  client: Queryable, organizationId: string, id: string, userId: string, to: UserStatus, allowedFrom: UserStatus[], note: string | null
): Promise<{ changed: StoredDay } | { notFound: true } | { conflict: AnomalyStatus }> {
  const locked = await client.query(
    `SELECT status FROM cost_anomaly_days WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
    [organizationId, id]
  );
  if (!locked.rows[0]) return { notFound: true };
  const from = locked.rows[0].status as AnomalyStatus;
  if (!(allowedFrom as AnomalyStatus[]).includes(from)) return { conflict: from };
  const { rows } = await client.query(
    `UPDATE cost_anomaly_days SET status = $3, status_changed_at = NOW(), status_changed_by = $4, updated_at = NOW()
      WHERE organization_id = $1 AND id = $2
      RETURNING ${DAY_COLUMNS}`,
    [organizationId, id, to, userId]
  );
  const day = toDay(rows[0]);
  await insertHistory(client, organizationId, day.id, { actorUserId: userId, from, to, reason: to, note });
  return { changed: day };
}
