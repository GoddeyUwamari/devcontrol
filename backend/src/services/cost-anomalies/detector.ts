/**
 * One spend-anomaly detection run for one organization and AWS account
 * (Anomalies PR-1). Deterministic: no AI anywhere in detection, severity,
 * withdrawal or re-qualification (guarded by cost-anomalies-no-ai.test.ts).
 *
 *   1. The account's finished-day series from the 90-day trend just read
 *      (series.ts), and the rule on its latest reevaluateFinishedDays (30)
 *      finished days for every service (rule.ts). Pure, before any write.
 *   2. ONE transaction on a connection tagged for the organization, under a
 *      transaction advisory lock on (organization, account), so concurrent
 *      runs (piggyback, daily, other processes) apply one after another:
 *        - a flagged day without a row: INSERT, status 'open', history
 *          (system, null -> open, 'detected');
 *        - a flagged day with a row: new figures and evidence, status NEVER
 *          touched; revised_at only when spend, baseline or severity changed;
 *          the first-detected figures are kept in evidence.first;
 *        - a flagged day whose row is 'withdrawn': it qualifies again; the
 *          status it had before withdrawal comes back (history: system,
 *          withdrawn -> that status, 'requalified'). Its history is kept;
 *        - an evaluated day that is no longer flagged, with a row that is not
 *          withdrawn: status 'withdrawn' with withdrawn_at and the revised
 *          spend; the status it had is remembered (history: system, that
 *          status -> withdrawn, 'no_longer_qualifies'). Never deleted;
 *        - a day that could not be evaluated (its window is missing data):
 *          its row is left exactly as it is;
 *        - rows outside the window are never touched;
 *        - one cost_anomaly_runs row, outcome ok, with the counts.
 *      The unique identity (organization, account, service, day) makes a
 *      duplicate impossible even if the lock were bypassed.
 *   3. On any failure the transaction rolls back (nothing half-written) and a
 *      failed run row is written on its own, without detail beyond a code.
 *   Both transactions first lock the workspace as active
 *   (organizations/active-workspace.ts): one deleted since the fetch gets no row
 *   at all. This run is not connection-fenced, so retiring the AWS connection on
 *   delete would not stop it.
 *
 * Logs codes and counts only: never amounts, service names or AWS messages.
 */
import { COST_ANOMALY_RULE_VERSION, COST_ANOMALY_THRESHOLDS } from '../../config/cost-anomalies';
import type { CostTrendPoint } from '../aws-cost.service';
import type { AwsAccountRow } from '../../repositories/aws-accounts.repository';
import * as repo from '../../repositories/cost-anomalies.repository';
import { ConnectionSource, withOrgTransaction } from '../github-app/db';
import { assertActiveWorkspaceForWrite, isWorkspaceNotActive } from '../../organizations/active-workspace';
import { DayEvaluation } from './rule';
import { accountSeriesFrom, chartSeries, evaluateAccount } from './series';

export const AWS_ACCOUNT_ID = /^[0-9]{12}$/;

export interface DetectionInput {
  organizationId: string;
  account: Pick<AwsAccountRow, 'account_id'>;
  series: ReadonlyArray<CostTrendPoint>;
  /** When the series was fetched from Cost Explorer (ISO). */
  fetchedAt: string;
  trigger: repo.RunRecord['trigger'];
}

export interface DetectionDeps {
  source: ConnectionSource;
  now: () => Date;
  log: (line: string) => void;
}

export type DetectionResult =
  | { outcome: 'ok'; runId: string; flagged: number; inserted: number; withdrawn: number; requalified: number; revised: number }
  | { outcome: 'failed'; errorCode: string }
  | { outcome: 'skipped'; reason: 'account_id_unknown' | 'workspace_not_active' };

const PREFIX = '[cost-anomalies]';

const utcDay = (d: Date) => d.toISOString().slice(0, 10);
const same = (a: number | null, b: number | null) => (a === null || b === null ? a === b : Math.abs(a - b) < 1e-6);

type Evaluated = Extract<DayEvaluation, { kind: 'evaluated' }>;

function figuresOf(e: Evaluated, chart: unknown): repo.DayFigures {
  return {
    severity: e.severity as repo.DayFigures['severity'],
    spend: e.spend,
    baselineMedian: e.baseline,
    aboveAmount: e.above,
    abovePct: e.pct,
    baselineDates: e.baselineDates,
    ruleVersion: COST_ANOMALY_RULE_VERSION,
    thresholds: JSON.parse(JSON.stringify(COST_ANOMALY_THRESHOLDS)),
    checks: JSON.parse(JSON.stringify(e.checks)),
    evidence: { baselineAmounts: e.baselineAmounts, spread: e.spread, historyDays: e.historyDays, chart },
  };
}

export async function runDetection(deps: DetectionDeps, input: DetectionInput): Promise<DetectionResult> {
  const awsAccountId = input.account.account_id ?? '';
  if (!AWS_ACCOUNT_ID.test(awsAccountId)) {
    deps.log(`${PREFIX} org ${input.organizationId}: skipped (account_id_unknown)`);
    return { outcome: 'skipped', reason: 'account_id_unknown' };
  }
  const startedAt = deps.now();
  // Finished days are decided as of the fetch: never today-3 .. today of that day (AWS lag).
  const series = accountSeriesFrom(input.series, new Date(input.fetchedAt));
  const evaluation = evaluateAccount(series);
  const base: Omit<repo.RunRecord, 'outcome' | 'errorCode' | 'finishedAt'> = {
    awsAccountId,
    kind: 'detection',
    trigger: input.trigger,
    utcDay: utcDay(startedAt),
    startedAt,
    ruleVersion: COST_ANOMALY_RULE_VERSION,
    ceFetchedAt: input.fetchedAt,
    finishedThrough: evaluation.finishedThrough,
    evaluatedFrom: evaluation.evaluatedFrom,
    servicesSeen: evaluation.servicesSeen,
    servicesEvaluated: evaluation.servicesEvaluated,
    accountHistoryDays: evaluation.accountHistoryDays,
    servicesTooNew: evaluation.tooNew,
  };

  try {
    const result = await withOrgTransaction(deps.source, input.organizationId, async (client) => {
      await assertActiveWorkspaceForWrite(client, input.organizationId);
      await repo.lockAccount(client, input.organizationId, awsAccountId);
      const counts = { flagged: 0, inserted: 0, withdrawn: 0, requalified: 0, revised: 0 };
      const stored = evaluation.evaluatedFrom && evaluation.finishedThrough
        ? await repo.storedDaysInRange(client, input.organizationId, awsAccountId, evaluation.evaluatedFrom, evaluation.finishedThrough)
        : [];
      const byIdentity = new Map(stored.map((d) => [`${d.service}\u0000${d.usageDay}`, d]));

      for (const { service, evaluations } of evaluation.results) {
        for (const e of evaluations) {
          if (e.kind !== 'evaluated') continue;
          const row = byIdentity.get(`${service}\u0000${e.day}`);
          if (e.flagged) {
            counts.flagged += 1;
            const figures = figuresOf(e, chartSeries(series, service, e.day));
            if (!row) {
              const firstFigures = { spend: e.spend, baseline: e.baseline, above: e.above, pct: e.pct, severity: e.severity, detectedAt: startedAt.toISOString() };
              const id = await repo.insertDay(client, input.organizationId, awsAccountId, service, e.day, { ...figures, evidence: { ...figures.evidence, first: firstFigures } });
              if (id === null) throw Object.assign(new Error('identity exists but was not read under the lock'), { code: 'identity_race' });
              await repo.insertHistory(client, input.organizationId, id, { actorUserId: null, from: null, to: 'open', reason: 'detected' });
              counts.inserted += 1;
              continue;
            }
            const evidence = { ...figures.evidence, first: (row.evidence as { first?: unknown }).first ?? null };
            if (row.status === 'withdrawn') {
              await repo.requalifyDay(client, input.organizationId, row.id, { ...figures, evidence });
              await repo.insertHistory(client, input.organizationId, row.id, {
                actorUserId: null, from: 'withdrawn', to: row.statusBeforeWithdrawal as repo.UserStatus, reason: 'requalified',
                details: { spend: e.spend, baseline: e.baseline, severity: e.severity },
              });
              counts.requalified += 1;
              continue;
            }
            const revised = !same(row.spend, e.spend) || !same(row.baselineMedian, e.baseline) || row.severity !== e.severity;
            await repo.updateFigures(client, input.organizationId, row.id, { ...figures, evidence }, revised);
            if (revised) counts.revised += 1;
          } else if (row) {
            if (row.status === 'withdrawn') {
              await repo.touchWithdrawn(client, input.organizationId, row.id, e.spend);
              continue;
            }
            await repo.withdrawDay(client, input.organizationId, row.id, e.spend);
            await repo.insertHistory(client, input.organizationId, row.id, {
              actorUserId: null, from: row.status, to: 'withdrawn', reason: 'no_longer_qualifies',
              details: {
                spend: e.spend, baseline: e.baseline, above: e.above, pct: e.pct,
                failedChecks: Object.entries(e.checks).filter(([, c]) => !(c as { passed: boolean }).passed).map(([name]) => name),
              },
            });
            counts.withdrawn += 1;
          }
        }
      }

      const runId = await repo.insertRun(client, input.organizationId, {
        ...base, finishedAt: deps.now(), outcome: 'ok', errorCode: null,
        flaggedDays: counts.flagged, insertedDays: counts.inserted, withdrawnDays: counts.withdrawn, requalifiedDays: counts.requalified,
      });
      return { runId, ...counts };
    });
    deps.log(`${PREFIX} org ${input.organizationId}: ${input.trigger} run ok (flagged ${result.flagged}, new ${result.inserted}, withdrawn ${result.withdrawn}, requalified ${result.requalified}, revised ${result.revised})`);
    return { outcome: 'ok', ...result };
  } catch (error) {
    const notActive = (): DetectionResult => {
      deps.log(`${PREFIX} org ${input.organizationId}: skipped (workspace_not_active)`);
      return { outcome: 'skipped', reason: 'workspace_not_active' };
    };
    if (isWorkspaceNotActive(error)) return notActive();
    const errorCode = (error as { code?: unknown })?.code === 'identity_race' ? 'identity_race' : 'detection_failed';
    deps.log(`${PREFIX} org ${input.organizationId}: ${input.trigger} run failed (${errorCode}${typeof (error as any)?.code === 'string' ? `, ${(error as any).code}` : ''})`);
    try {
      await withOrgTransaction(deps.source, input.organizationId, async (client) => {
        await assertActiveWorkspaceForWrite(client, input.organizationId);
        await repo.insertRun(client, input.organizationId, { ...base, finishedAt: deps.now(), outcome: 'failed', errorCode });
      });
    } catch (recordError) {
      if (isWorkspaceNotActive(recordError)) return notActive();
      deps.log(`${PREFIX} org ${input.organizationId}: the failed run could not be recorded`);
    }
    return { outcome: 'failed', errorCode };
  }
}
