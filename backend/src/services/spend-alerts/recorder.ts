/**
 * Records spend alerts for one workspace and AWS account (Alerts PR 1), from what
 * the detector and people have already stored. One pass compares the findings as
 * they are now with the stored alerts, so repeating it changes nothing, and the
 * next pass catches up one that failed or never ran. What happened in between is
 * not replayed, so a missed pass can end differently: two alerts where there
 * would have been one (a day was settled before the day after it was recorded),
 * or no alert for a High finding settled before the next pass.
 *
 * Runs AFTER detection, or a person's change to a finding, has committed, and in
 * a transaction of its own: whatever goes wrong here undoes neither. It never
 * throws, and gives up rather than wait long (LIMITS_SQL). It makes no AWS
 * request and sends nothing.
 *
 *   1. The workspace is active, not the demo, and on an effective plan with spend
 *      anomalies (a payment hold lowers that plan). Otherwise nothing is recorded.
 *   2. Under the detector's own (workspace, account) lock, so passes and runs
 *      apply one after another.
 *   3. The first pass of an account only saves when recording started. Findings
 *      first detected before that never become alerts. A finding's time is when
 *      its detection run began to write, so one stored by a run already under way
 *      counts as before (al1-1, al1r-1). One from before stays out even if AWS
 *      raises it to High later (al1r-2).
 *   4. Days of an open alert, or of one with a day in the last 90 days, get the
 *      finding's latest figures, if it can still be read. Then an alert
 *      whose days are all settled closes, and one DevControl had closed reopens
 *      when a day counts again. An alert a person resolved stays resolved.
 *   5. New High findings join an open alert next to them, or open a new one.
 *
 * Logs organization ids, codes and counts only: never an account ID, a service
 * name, an amount or a database message.
 */
import { FINDING_CAN_CHANGE_DAYS, spendAlertRecordingEnabled } from '../../config/spend-alerts';
import { requestContext } from '../../config/database';
import { isDemoOrganization } from '../../demo/demo-workspace';
import { getOrganizationEntitlement, tierMeetsRequirement } from '../../middleware/subscription.middleware';
import { assertActiveWorkspaceForWrite, isWorkspaceNotActive } from '../../organizations/active-workspace';
import * as findings from '../../repositories/cost-anomalies.repository';
import * as repo from '../../repositories/spend-alerts.repository';
import { addDays } from '../cost-anomalies/rule';
import { ConnectionSource, defaultSource, withOrgTransaction } from '../github-app/db';
import { alertFor, closingReason, consecutiveRuns, OpenAlert, settledReason } from './rules';

export interface RecorderDeps {
  source: ConnectionSource;
  enabled: () => boolean;
  now: () => Date;
  log: (line: string) => void;
}

export interface RecorderInput {
  organizationId: string;
  awsAccountId: string;
}

export interface RecordCounts { opened: number; daysAdded: number; refreshed: number; closed: number; reopened: number }

export type RecordResult =
  | { outcome: 'off' | 'not_entitled' | 'workspace_not_active' | 'recording_started' }
  | { outcome: 'failed'; code: string }
  | ({ outcome: 'ok' } & RecordCounts);

const PREFIX = '[spend-alerts]';

/**
 * Limits of a pass's own transaction. While it waits it holds a pool connection
 * and the detector's lock for the account, and it can hold locks on the findings
 * it records: without a limit, one locked alert table stops detection, the daily
 * job and people's changes, and in the end uses up the pool. A pass that gives up
 * changes nothing, and the next one catches up. The limits are per wait, per
 * statement and per idle moment, not for the whole pass.
 *   lock       each wait for a lock, the active-workspace lock and the account
 *              lock included. 1 s: below the 2 s a request waits for a connection.
 *   statement  one whole statement, its waits included.
 *   idle       the process stopped between two statements: PostgreSQL then ends
 *              the session, and the pool drops the connection.
 */
const LOCK_TIMEOUT = '1s';
const STATEMENT_TIMEOUT = '5s';
const IDLE_IN_TRANSACTION_TIMEOUT = '10s';
/** SET LOCAL: they end with the transaction, so the connection's next user has none of them. */
const LIMITS_SQL = `SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'; SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT}'; SET LOCAL idle_in_transaction_session_timeout = '${IDLE_IN_TRANSACTION_TIMEOUT}'`;

const SQLSTATE = /^[0-9A-Z]{5}$/;
const UNDEFINED_TABLE = '42P01';

const defaults = (): RecorderDeps => ({
  source: defaultSource,
  enabled: () => spendAlertRecordingEnabled(),
  now: () => new Date(),
  log: (line) => console.log(line),
});

/** A code only: a database message can quote a row. */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === UNDEFINED_TABLE) return 'tables_missing';
  return typeof code === 'string' && SQLSTATE.test(code) ? code : 'unexpected';
}

const key = (d: { service: string; usageDay: string }) => `${d.usageDay} ${d.service}`;

async function compare(client: findings.Queryable, { organizationId, awsAccountId }: RecorderInput, startedAt: string, today: string): Promise<RecordCounts> {
  const counts: RecordCounts = { opened: 0, daysAdded: 0, refreshed: 0, closed: 0, reopened: 0 };

  // Days already in an alert, and their findings as they are now.
  const days = await repo.daysToCompare(client, organizationId, awsAccountId, addDays(today, -FINDING_CAN_CHANGE_DAYS));
  const found = new Map((await findings.findingsOf(client, organizationId, awsAccountId, days)).map((f) => [key(f), f]));
  const alerts = new Map<string, repo.AlertDay[]>();
  for (const d of days) alerts.set(d.alertId, [...(alerts.get(d.alertId) ?? []), d]);

  const open: (OpenAlert & { service: string })[] = [];
  for (const [id, before] of alerts) {
    const after: repo.AlertDay[] = [];
    for (const day of before) {
      const f = found.get(key(day));
      // A finding that can't be read now (another account is connected) is not a settled one: the copy stays.
      const same = !f || (f.status === day.status && f.severity === day.severity && f.spend === day.spend && f.baseline === day.baseline && f.above === day.above);
      if (same) {
        after.push(day);
        continue;
      }
      await repo.updateDay(client, organizationId, awsAccountId, f);
      counts.refreshed += 1;
      after.push({ ...day, status: f.status, severity: f.severity, spend: f.spend, baseline: f.baseline, above: f.above });
    }

    const { alertStatus: status, statusBeforeClose, service } = before[0];
    const reason = closingReason(after.map((d) => d.status));
    const event = (e: repo.SystemEvent) => repo.insertSystemEvent(client, organizationId, awsAccountId, id, e);
    let isOpen = status === 'active' || status === 'acknowledged';
    if (isOpen && reason) {
      await repo.closeAlert(client, organizationId, awsAccountId, id, reason);
      await event({ event: 'closed', from: status, to: 'closed', reason });
      counts.closed += 1;
      isOpen = false;
    } else if (status === 'closed' && !reason) {
      await repo.reopenAlert(client, organizationId, awsAccountId, id);
      await event({ event: 'reopened', from: 'closed', to: statusBeforeClose as repo.OpenStatus });
      counts.reopened += 1;
      isOpen = true;
    } else if (isOpen) {
      for (const [i, d] of after.entries()) {
        const now = settledReason(d.status);
        if (now === settledReason(before[i].status)) continue;
        await event(now ? { event: 'day_settled', reason: now, usageDay: d.usageDay } : { event: 'day_counts_again', usageDay: d.usageDay });
      }
    }
    if (isOpen) open.push({ id, service, days: after.filter((d) => d.status !== 'withdrawn').map((d) => d.usageDay) });
  }

  // High findings since recording started that no alert holds.
  const fresh = await repo.withoutAlert(client, organizationId, awsAccountId,
    await findings.highFindingsAfter(client, organizationId, awsAccountId, startedAt));
  for (const service of [...new Set(fresh.map((f) => f.service))].sort()) {
    const ofService = new Map(fresh.filter((f) => f.service === service).map((f) => [f.usageDay, f]));
    for (const run of consecutiveRuns([...ofService.keys()])) {
      const joined = alertFor(run, open.filter((a) => a.service === service));
      const id = joined?.id ?? (await repo.insertAlert(client, organizationId, awsAccountId, service));
      for (const day of run) await repo.insertDay(client, organizationId, awsAccountId, id, ofService.get(day) as findings.AlertFinding);
      counts.daysAdded += run.length;
      if (joined) {
        joined.days.push(...run);
        for (const usageDay of run) await repo.insertSystemEvent(client, organizationId, awsAccountId, id, { event: 'day_added', usageDay });
      } else {
        counts.opened += 1;
        await repo.insertSystemEvent(client, organizationId, awsAccountId, id, { event: 'recorded', to: 'active' });
      }
    }
  }
  return counts;
}

/** One pass. Never throws: a failure is logged as a code and changes nothing, and the next pass catches up (see the top). */
export async function recordSpendAlerts(input: RecorderInput, overrides: Partial<RecorderDeps> = {}): Promise<RecordResult> {
  const deps = { ...defaults(), ...overrides };
  if (!deps.enabled()) return { outcome: 'off' };
  const { organizationId, awsAccountId } = input;
  try {
    const result = await withOrgTransaction<RecordResult>(deps.source, organizationId, async (client) => {
      await client.query(LIMITS_SQL); // before anything that can wait
      await assertActiveWorkspaceForWrite(client, organizationId);
      const entitlement = (await isDemoOrganization(client, organizationId)) ? null : await getOrganizationEntitlement(organizationId, client);
      if (entitlement === null || !tierMeetsRequirement(entitlement.effectiveTier, 'pro')) return { outcome: 'not_entitled' };
      await findings.lockAccount(client, organizationId, awsAccountId);
      const startedAt = await repo.startRecording(client, organizationId, awsAccountId);
      if (startedAt === null) return { outcome: 'recording_started' };
      return { outcome: 'ok', ...(await compare(client, input, startedAt, deps.now().toISOString().slice(0, 10))) };
    });
    if (result.outcome === 'recording_started') deps.log(`${PREFIX} org ${organizationId}: recording started for an AWS account`);
    if (result.outcome === 'ok' && result.opened + result.daysAdded + result.closed + result.reopened > 0) {
      deps.log(`${PREFIX} org ${organizationId}: opened ${result.opened}, days added ${result.daysAdded}, closed ${result.closed}, reopened ${result.reopened}`);
    }
    return result;
  } catch (error) {
    if (isWorkspaceNotActive(error)) return { outcome: 'workspace_not_active' };
    const code = codeOf(error);
    deps.log(`${PREFIX} org ${organizationId}: nothing recorded (${code})`);
    return { outcome: 'failed', code };
  }
}

/**
 * A pass in the background, for a request that has already done its own work: never on
 * its connection, and the request doesn't wait for it. A later change to a finding the
 * pass is recording can wait for the pass, which gives up after 1 s at a locked table.
 */
export function recordSpendAlertsSoon(input: RecorderInput): void {
  if (!spendAlertRecordingEnabled()) return;
  requestContext.exit(() => { void recordSpendAlerts(input); });
}
