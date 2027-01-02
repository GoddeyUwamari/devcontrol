import cron from 'node-cron';
import { COST_ANOMALY_DAILY_CRON, COST_ANOMALY_RULE_VERSION, costAnomalyDetectionEnabled } from '../config/cost-anomalies';
import { DEMO_EXCLUSION_SQL } from '../demo/demo-workspace';
import { ACTIVE_WORKSPACE_SQL, WorkspaceNotActiveError, assertActiveWorkspaceForWrite, isActiveWorkspace, isWorkspaceNotActive } from '../organizations/active-workspace';
import { entitlementOf, tierMeetsRequirement } from '../middleware/subscription.middleware';
import { AwsAccountRow, awsConnectionIdentity } from '../repositories/aws-accounts.repository';
import * as repo from '../repositories/cost-anomalies.repository';
import awsCostService, { type CostTrendPoint } from '../services/aws-cost.service';
import { creditEvidenceFrom, creditReadPeriodUtc, RecordTypeAmount } from '../services/cost-anomalies/credit-evidence';
import { readEligibleAwsAccounts, runInAwsAccount } from '../services/aws-account-selection';
import { AWS_ACCOUNT_ID, DetectionResult, runDetection } from '../services/cost-anomalies/detector';
import { ConnectionSource, defaultSource, withOrgClient, withOrgTransaction } from '../services/github-app/db';
import { recordSpendAlerts } from '../services/spend-alerts/recorder';

/**
 * Spend anomalies, daily fallback (Anomalies PR-1), at 20:00 UTC.
 *
 * Detection normally runs after each existing Cost Explorer trend fetch
 * (services/cost-anomalies/piggyback.ts). This job covers Pro organizations
 * nobody visited, and is the only place the credit-evidence read happens.
 *
 * For each organization that is active, not deleted, not the demo workspace,
 * on an effective plan of Pro or above, and for each of its eligible AWS
 * connections whose 12-digit account id is known (M8 V1-B: one after the other,
 * each with its own trend, runs and credit evidence; one's failure never stops
 * the next):
 *   - detection: skipped when a detection run already succeeded today (UTC)
 *     for that account by any trigger, or this job already attempted one
 *     today. Otherwise ONE fetchCostTrend('90d') (the shared 4-hour cache
 *     first: a warm cache costs no request; a cold one costs the same single
 *     request the Dashboard makes), then the run;
 *   - credit evidence: skipped when ANY credit-evidence attempt was recorded
 *     today (ok or failed). Otherwise ONE MONTHLY RECORD_TYPE x SERVICE read
 *     (credit-evidence.ts); a failed read is recorded failed and the evidence
 *     stays "unknown".
 *   - spend alerts (Alerts PR 1): one recording pass over what is stored, also
 *     when detection was skipped or failed, but not when the visit ended early
 *     (services/spend-alerts/recorder.ts). Its own switch, no AWS request. Its
 *     failure stops nothing here; at a locked table it gives up after 1 s.
 * So this job makes at most 1 trend read + 1 credit read per AWS account of a Pro
 * organization per UTC day (each billed per page, USD 0.01 a page).
 *
 * Flag: while COST_ANOMALY_DETECTION_ENABLED is off a run logs that it
 * skipped and touches no table and no AWS API. Safe to run twice at once: a
 * session advisory try-lock lets one process run; the runs table decides
 * "already done today"; each organization's write is its own transaction.
 * A workspace deleted during the run stops there: it is checked again before
 * each of the two Cost Explorer reads and inside every write.
 * Logs organization ids, codes and counts only.
 */

export const COST_ANOMALY_DAILY_LOCK_KEY = 'cost_anomaly_daily';
const PREFIX = '[cost-anomaly-daily]';

export interface DailyJobDeps {
  source: ConnectionSource;
  enabled: () => boolean;
  now: () => Date;
  log: (line: string) => void;
  listOrganizations: (source: ConnectionSource) => Promise<string[]>;
  listAccounts: (source: ConnectionSource, organizationId: string) => Promise<AwsAccountRow[]>;
  /** Runs one account's visit about that account; refuses a connection that is not the organization's. */
  inAccount: typeof runInAwsAccount;
  fetchTrend: (organizationId: string) => Promise<{ series: CostTrendPoint[]; account: AwsAccountRow; fetchedAt: string }>;
  fetchCredits: (organizationId: string, account: AwsAccountRow, period: { start: string; end: string }) => Promise<RecordTypeAmount[]>;
  /** Never throws. */
  recordAlerts: typeof recordSpendAlerts;
}

/**
 * Organizations the fallback visits: active, not deleted, not the demo
 * workspace, effective plan Pro or above (entitlementOf, the plan gates' own
 * decision). Read untagged: organizations is not tenant-gated.
 */
export async function listCostAnomalyDailyOrganizations(source: ConnectionSource): Promise<string[]> {
  const client = await source.connect();
  try {
    const { rows } = await client.query(
      `SELECT o.id::text AS id, o.subscription_tier, o.billing_lifecycle_state, o.grace_period_ends_at, o.stripe_subscription_id, o.subscription_status
         FROM organizations o
        WHERE ${ACTIVE_WORKSPACE_SQL} AND ${DEMO_EXCLUSION_SQL}
        ORDER BY o.id`
    );
    return rows.filter((row) => tierMeetsRequirement(entitlementOf(row).effectiveTier, 'pro')).map((row) => row.id as string);
  } finally {
    client.release();
  }
}

const defaults = (): DailyJobDeps => ({
  source: defaultSource,
  enabled: () => costAnomalyDetectionEnabled(),
  now: () => new Date(),
  log: (line) => console.log(line),
  listOrganizations: listCostAnomalyDailyOrganizations,
  listAccounts: readEligibleAwsAccounts,
  inAccount: runInAwsAccount,
  fetchTrend: (organizationId) => awsCostService.fetchNinetyDayTrendWithConnection(organizationId),
  fetchCredits: (organizationId, account, period) => awsCostService.fetchCreditRecordTypes(organizationId, account, period),
  recordAlerts: recordSpendAlerts,
});

export interface DailySummary {
  organizations: number;
  /** Eligible AWS accounts of those organizations; the counts below, except noAccount, are per account. */
  accounts: number;
  detectionRuns: number;
  detectionSkipped: number;
  creditReads: number;
  creditSkipped: number;
  /** Organizations with no eligible account, and accounts with no 12-digit account id. */
  noAccount: number;
  errors: number;
}

export type DailyRunResult = { ran: true; summary: DailySummary } | { ran: false; reason: 'feature_off' | 'lock_held' };

/** Before a Cost Explorer read: the workspace may have been deleted since it was picked. */
async function requireActiveWorkspace(source: ConnectionSource, organizationId: string): Promise<void> {
  if (!(await withOrgClient(source, organizationId, (client) => isActiveWorkspace(client, organizationId)))) {
    throw new WorkspaceNotActiveError(organizationId);
  }
}

async function creditRead(deps: DailyJobDeps, organizationId: string, account: AwsAccountRow, awsAccountId: string): Promise<'ok' | 'failed'> {
  const startedAt = deps.now();
  const period = creditReadPeriodUtc(startedAt);
  const run = { awsAccountId, kind: 'credit_evidence' as const, trigger: 'daily' as const, utcDay: startedAt.toISOString().slice(0, 10),
    startedAt, ruleVersion: COST_ANOMALY_RULE_VERSION, monthsFrom: period.start, monthsTo: period.end };
  let rows: RecordTypeAmount[];
  try {
    rows = await deps.fetchCredits(organizationId, account, period);
  } catch {
    await withOrgTransaction(deps.source, organizationId, async (client) => {
      await assertActiveWorkspaceForWrite(client, organizationId);
      await repo.insertRun(client, organizationId, { ...run, finishedAt: deps.now(), outcome: 'failed', errorCode: 'credit_read_failed' });
    });
    deps.log(`${PREFIX} org ${organizationId}: credit read failed (evidence stays unknown)`);
    return 'failed';
  }
  const evidence = creditEvidenceFrom(rows);
  await withOrgTransaction(deps.source, organizationId, async (client) => {
    await assertActiveWorkspaceForWrite(client, organizationId);
    await repo.lockAccount(client, organizationId, awsAccountId);
    const runId = await repo.insertRun(client, organizationId, {
      ...run, finishedAt: deps.now(), outcome: 'ok', errorCode: null,
      servicesWithCredits: [...evidence.values()].filter((e) => e.creditLinesRecorded).length,
    });
    await repo.upsertCreditEvidence(client, organizationId, awsAccountId, runId, { from: period.start, to: period.end }, startedAt,
      [...evidence.entries()].map(([service, e]) => ({ service, ...e })));
  });
  return 'ok';
}

/** Each account of the organization in turn. A workspace no longer active ends the visit: it is every account's. */
async function visitOrganization(deps: DailyJobDeps, organizationId: string, summary: DailySummary): Promise<void> {
  const accounts = await deps.listAccounts(deps.source, organizationId);
  if (accounts.length === 0) summary.noAccount += 1;
  summary.accounts += accounts.length;
  for (const { id: connectionId, account_id: accountId } of accounts) {
    if (!AWS_ACCOUNT_ID.test(accountId ?? '')) {
      summary.noAccount += 1;
      continue;
    }
    try {
      await deps.inAccount(deps.source, organizationId, connectionId, (account) => visit(deps, organizationId, account, summary));
    } catch (error) {
      if (isWorkspaceNotActive(error)) throw error;
      summary.errors += 1;
      deps.log(`${PREFIX} org ${organizationId}: visit failed${accounts.length > 1 ? ` (connection ${connectionId})` : ''}`);
    }
  }
}

/** One account's visit, inside runInAwsAccount: every read and write is about it. */
async function visit(deps: DailyJobDeps, organizationId: string, account: AwsAccountRow, summary: DailySummary): Promise<void> {
  const awsAccountId = account.account_id ?? '';
  const today = deps.now().toISOString().slice(0, 10);
  const [detectionDone, creditDone] = await withOrgClient(deps.source, organizationId, async (client) => [
    await repo.runExistsToday(client, organizationId, awsAccountId, 'detection', today, { okAnyTrigger: true, anyOutcomeOfTrigger: 'daily' }),
    await repo.runExistsToday(client, organizationId, awsAccountId, 'credit_evidence', today, { okAnyTrigger: true, anyOutcomeOfTrigger: 'daily' }),
  ]);

  if (detectionDone) {
    summary.detectionSkipped += 1;
  } else {
    await requireActiveWorkspace(deps.source, organizationId);
    let result: DetectionResult;
    try {
      const fetched = await deps.fetchTrend(organizationId);
      if (awsConnectionIdentity(fetched.account) !== awsConnectionIdentity(account)) {
        deps.log(`${PREFIX} org ${organizationId}: connection changed during the run; skipped`);
        summary.errors += 1;
        return;
      }
      result = await runDetection(deps, { organizationId, account, series: fetched.series, fetchedAt: fetched.fetchedAt, trigger: 'daily' });
    } catch {
      const startedAt = deps.now();
      await withOrgTransaction(deps.source, organizationId, async (client) => {
        await assertActiveWorkspaceForWrite(client, organizationId);
        await repo.insertRun(client, organizationId, {
          awsAccountId, kind: 'detection', trigger: 'daily', utcDay: today, startedAt, finishedAt: deps.now(),
          outcome: 'failed', errorCode: 'trend_read_failed', ruleVersion: COST_ANOMALY_RULE_VERSION,
        });
      });
      result = { outcome: 'failed', errorCode: 'trend_read_failed' };
    }
    if (result.outcome === 'skipped' && result.reason === 'workspace_not_active') throw new WorkspaceNotActiveError(organizationId);
    summary.detectionRuns += 1;
    if (result.outcome !== 'ok') summary.errors += 1;
  }

  // Also when detection already ran today: this is what catches up a pass that failed or never ran.
  await deps.recordAlerts({ organizationId, awsAccountId });

  if (creditDone) {
    summary.creditSkipped += 1;
  } else {
    await requireActiveWorkspace(deps.source, organizationId);
    summary.creditReads += 1;
    if ((await creditRead(deps, organizationId, account, awsAccountId)) === 'failed') summary.errors += 1;
  }
}

export async function runCostAnomalyDaily(overrides: Partial<DailyJobDeps> = {}): Promise<DailyRunResult> {
  const deps = { ...defaults(), ...overrides };
  if (!deps.enabled()) {
    deps.log(`${PREFIX} skipped: ${'COST_ANOMALY_DETECTION_ENABLED'} is not "true"`);
    return { ran: false, reason: 'feature_off' };
  }
  const lock = await deps.source.connect();
  let locked = false;
  try {
    locked = (await lock.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok', [COST_ANOMALY_DAILY_LOCK_KEY])).rows[0].ok === true;
    if (!locked) {
      deps.log(`${PREFIX} skipped: another run holds the lock`);
      return { ran: false, reason: 'lock_held' };
    }
    const organizations = await deps.listOrganizations(deps.source);
    const summary: DailySummary = { organizations: organizations.length, accounts: 0, detectionRuns: 0, detectionSkipped: 0, creditReads: 0, creditSkipped: 0, noAccount: 0, errors: 0 };
    for (const organizationId of organizations) {
      try {
        await visitOrganization(deps, organizationId, summary);
      } catch (error) {
        if (isWorkspaceNotActive(error)) {
          deps.log(`${PREFIX} org ${organizationId}: workspace no longer active; stopped`);
          continue;
        }
        summary.errors += 1;
        deps.log(`${PREFIX} org ${organizationId}: visit failed`);
      }
    }
    deps.log(`${PREFIX} done: ${JSON.stringify(summary)}`);
    return { ran: true, summary };
  } finally {
    if (locked) await lock.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [COST_ANOMALY_DAILY_LOCK_KEY]).catch(() => undefined);
    lock.release();
  }
}

export class CostAnomalyDailyJob {
  private task: ReturnType<typeof cron.schedule> | null = null;
  private running = false;

  start(): void {
    this.task = cron.schedule(COST_ANOMALY_DAILY_CRON, () => {
      if (this.running) return;
      this.running = true;
      runCostAnomalyDaily()
        .catch(() => console.error(`${PREFIX} run failed`))
        .finally(() => { this.running = false; });
    }, { timezone: 'Etc/UTC' });
  }

  stop(): void {
    this.task?.stop();
  }
}
