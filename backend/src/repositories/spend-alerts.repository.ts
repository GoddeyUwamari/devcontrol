/**
 * Every SQL statement on the spend-alert tables (admin migration
 * 202701071200_create_spend_alerts). No other application code names them, except
 * the list of tables that are not AI evidence (services/ai/evidence/data-sources.ts).
 *
 * Every function takes a connection already tagged for `organizationId` (row
 * level security is forced on all four tables) and STILL names the organization
 * in every statement.
 *
 * The database does not limit these tables to the chosen AWS account (founder
 * decision alp-3), so every function also takes the account: one account, or an
 * explicit ALL_ACCOUNTS where a read may cover them all. $1 is always the
 * organization and $2 the account. spend-alerts.static.test.ts accepts only the
 * shapes of statement used here, each limited to both, and fails for any other: a
 * new shape has to be added there.
 *
 * No DELETE anywhere, and no time of recording is given: the application role may
 * neither delete nor choose when an alert was recorded. Days and timestamps stay text, so no
 * time zone shifts a day and no microsecond is lost.
 */
import type { AlertFinding, AnomalyStatus, Queryable } from './cost-anomalies.repository';
import type { ClosedReason } from '../services/spend-alerts/rules';

export type AlertStatus = 'active' | 'acknowledged' | 'resolved' | 'closed';
export type OpenStatus = Extract<AlertStatus, 'active' | 'acknowledged'>;

/** For a read that covers every AWS account of the workspace, on purpose. */
export const ALL_ACCOUNTS = Symbol('every AWS account of the workspace');
export type AccountScope = { awsAccountId: string } | typeof ALL_ACCOUNTS;

const TWELVE_DIGITS = /^[0-9]{12}$/;

/** $2 of a read that may cover every account: null means all, and only ALL_ACCOUNTS gives it. */
function accountOrAll(scope: AccountScope): string | null {
  if (scope === ALL_ACCOUNTS) return null;
  // Never the value in the message: it is an AWS account ID.
  if (!TWELVE_DIGITS.test(scope?.awsAccountId ?? '')) throw new TypeError('a spend-alert read needs one AWS account, or ALL_ACCOUNTS');
  return scope.awsAccountId;
}

/** Starts recording for the account and answers null, or answers when it had started. */
export async function startRecording(client: Queryable, organizationId: string, awsAccountId: string): Promise<string | null> {
  const started = await client.query(
    `INSERT INTO spend_alert_recording (organization_id, aws_account_id) VALUES ($1, $2)
     ON CONFLICT (organization_id, aws_account_id) DO NOTHING RETURNING organization_id`,
    [organizationId, awsAccountId]
  );
  if (started.rows.length > 0) return null;
  const { rows } = await client.query(
    `SELECT started_at::text AS started_at FROM spend_alert_recording WHERE organization_id = $1 AND aws_account_id = $2`,
    [organizationId, awsAccountId]
  );
  return rows[0].started_at;
}

export interface AlertDay {
  alertId: string;
  alertStatus: AlertStatus;
  statusBeforeClose: OpenStatus | null;
  service: string;
  usageDay: string;
  status: AnomalyStatus;
  severity: AlertFinding['severity'];
  spend: string;
  baseline: string;
  above: string;
}

/**
 * Every day of the account's alerts that a finding can still close or reopen: the
 * open ones, and those with a day from `since` on. The alerts are locked until the
 * transaction ends.
 */
export async function daysToCompare(client: Queryable, organizationId: string, awsAccountId: string, since: string): Promise<AlertDay[]> {
  const { rows } = await client.query(
    `SELECT a.id::text AS alert_id, a.status AS alert_status, a.status_before_close, d.service, to_char(d.usage_day, 'YYYY-MM-DD') AS usage_day,
            d.finding_status, d.severity_now, d.spend::text AS spend, d.baseline_median::text AS baseline, d.above_amount::text AS above
       FROM spend_alerts a JOIN spend_alert_days d ON d.alert_id = a.id AND d.organization_id = a.organization_id
      WHERE a.organization_id = $1 AND a.aws_account_id = $2
        AND (a.status IN ('active', 'acknowledged')
             OR EXISTS (SELECT 1 FROM spend_alert_days r WHERE r.organization_id = $1 AND r.aws_account_id = $2 AND r.alert_id = a.id AND r.usage_day >= $3::date))
      ORDER BY a.id, d.usage_day
        FOR UPDATE OF a`,
    [organizationId, awsAccountId, since]
  );
  return rows.map((r) => ({
    alertId: r.alert_id, alertStatus: r.alert_status, statusBeforeClose: r.status_before_close, service: r.service, usageDay: r.usage_day,
    status: r.finding_status, severity: r.severity_now, spend: r.spend, baseline: r.baseline, above: r.above,
  }));
}

/** Those of `days` that no alert holds yet. */
export async function withoutAlert(client: Queryable, organizationId: string, awsAccountId: string, days: AlertFinding[]): Promise<AlertFinding[]> {
  if (days.length === 0) return [];
  const { rows } = await client.query(
    `SELECT d.service, to_char(d.usage_day, 'YYYY-MM-DD') AS usage_day
       FROM spend_alert_days d JOIN unnest($3::text[], $4::date[]) AS w(service, usage_day) ON w.service = d.service AND w.usage_day = d.usage_day
      WHERE d.organization_id = $1 AND d.aws_account_id = $2`,
    [organizationId, awsAccountId, days.map((d) => d.service), days.map((d) => d.usageDay)]
  );
  const held = new Set(rows.map((r) => `${r.usage_day} ${r.service}`));
  return days.filter((d) => !held.has(`${d.usageDay} ${d.service}`));
}

export async function updateDay(client: Queryable, organizationId: string, awsAccountId: string, f: AlertFinding): Promise<void> {
  await client.query(
    `UPDATE spend_alert_days SET finding_status = $5, severity_now = $6, spend = $7, baseline_median = $8, above_amount = $9, updated_at = clock_timestamp()
      WHERE organization_id = $1 AND aws_account_id = $2 AND service = $3 AND usage_day = $4::date`,
    [organizationId, awsAccountId, f.service, f.usageDay, f.status, f.severity, f.spend, f.baseline, f.above]
  );
}

/** Only DevControl closes: a person's act is 'resolved'. */
export async function closeAlert(client: Queryable, organizationId: string, awsAccountId: string, id: string, reason: ClosedReason): Promise<void> {
  await client.query(
    `UPDATE spend_alerts SET status = 'closed', status_before_close = status, closed_at = clock_timestamp(), closed_reason = $4, updated_at = clock_timestamp()
      WHERE organization_id = $1 AND aws_account_id = $2 AND id = $3 AND status IN ('active', 'acknowledged')`,
    [organizationId, awsAccountId, id, reason]
  );
}

/** Back to the status it had before DevControl closed it. */
export async function reopenAlert(client: Queryable, organizationId: string, awsAccountId: string, id: string): Promise<void> {
  await client.query(
    `UPDATE spend_alerts SET status = status_before_close, status_before_close = NULL, closed_at = NULL, closed_reason = NULL, updated_at = clock_timestamp()
      WHERE organization_id = $1 AND aws_account_id = $2 AND id = $3 AND status = 'closed'`,
    [organizationId, awsAccountId, id]
  );
}

/** A new active alert. This release sends no email, and the alert says so. */
export async function insertAlert(client: Queryable, organizationId: string, awsAccountId: string, service: string): Promise<string> {
  const { rows } = await client.query(
    `INSERT INTO spend_alerts (organization_id, aws_account_id, service, email_state) VALUES ($1, $2, $3, 'emails_off') RETURNING id::text AS id`,
    [organizationId, awsAccountId, service]
  );
  return rows[0].id;
}

export async function insertDay(client: Queryable, organizationId: string, awsAccountId: string, alertId: string, f: AlertFinding): Promise<void> {
  await client.query(
    `INSERT INTO spend_alert_days (organization_id, aws_account_id, service, usage_day, alert_id, finding_status, severity_now, spend, baseline_median, above_amount, first_detected_at)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11::timestamptz)`,
    [organizationId, awsAccountId, f.service, f.usageDay, alertId, f.status, f.severity, f.spend, f.baseline, f.above, f.firstDetectedAt]
  );
}

/** An event DevControl itself causes. Only a person acknowledges or resolves. */
export interface SystemEvent {
  event: 'recorded' | 'day_added' | 'day_settled' | 'day_counts_again' | 'closed' | 'reopened';
  from?: AlertStatus;
  to?: AlertStatus;
  reason?: ClosedReason;
  usageDay?: string;
}

/** Written only when the alert is this account's: the INSERT takes its row from spend_alerts. */
export async function insertSystemEvent(client: Queryable, organizationId: string, awsAccountId: string, alertId: string, e: SystemEvent): Promise<void> {
  await client.query(
    `INSERT INTO spend_alert_events (organization_id, alert_id, event, actor_type, from_status, to_status, reason, usage_day)
     SELECT a.organization_id, a.id, $4, 'system', $5, $6, $7, $8::date FROM spend_alerts a
      WHERE a.organization_id = $1 AND a.aws_account_id = $2 AND a.id = $3`,
    [organizationId, awsAccountId, alertId, e.event, e.from ?? null, e.to ?? null, e.reason ?? null, e.usageDay ?? null]
  );
}

/** How many alerts have one of these statuses now. */
export async function countAlerts(client: Queryable, organizationId: string, scope: AccountScope, statuses: AlertStatus[]): Promise<number> {
  const { rows } = await client.query(
    `SELECT count(*)::int AS n FROM spend_alerts
      WHERE organization_id = $1 AND ($2::text IS NULL OR aws_account_id = $2) AND status = ANY($3::text[])`,
    [organizationId, accountOrAll(scope), statuses]
  );
  return rows[0].n;
}

/** Alerts a PERSON resolved, and their average time to resolve; those DevControl closed never count (Q1). */
export async function resolvedByPeople(client: Queryable, organizationId: string, scope: AccountScope): Promise<{ resolved: number; averageSeconds: number | null }> {
  const { rows } = await client.query(
    `SELECT count(*)::int AS resolved, avg(extract(epoch FROM resolved_at - recorded_at))::float8 AS seconds FROM spend_alerts
      WHERE organization_id = $1 AND ($2::text IS NULL OR aws_account_id = $2) AND status = 'resolved'`,
    [organizationId, accountOrAll(scope)]
  );
  return { resolved: rows[0].resolved, averageSeconds: rows[0].seconds };
}
