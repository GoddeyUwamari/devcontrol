/**
 * /api/cost-anomalies (Anomalies PR-1): spend anomalies per AWS service.
 *
 * Every route: authenticate (the organization comes from the session only,
 * never from the request), then the Pro plan gate SERVER-SIDE
 * (requireTier('pro'): 402 TIER_REQUIRED below Pro), then the feature flag
 * (503 COST_ANOMALIES_NOT_ENABLED while COST_ANOMALY_DETECTION_ENABLED is not
 * "true", before any table is touched). The legacy /api/anomalies router is
 * separate and unchanged.
 *
 *   GET  /                    findings: days and their computed groups
 *                             (consecutive days of one account and service),
 *                             plus run coverage per account. Filters: status
 *                             (comma list or "all"; default every status but
 *                             withdrawn), severity, account, service, period
 *                             (7, 30, 60 or 90 days back from the latest
 *                             finished day; default 30).
 *   GET  /:id                 one finding: its group's days with evidence,
 *                             the 30-day chart series, credit evidence and
 *                             note, and the status history.
 *   POST /:id/acknowledge     open -> acknowledged
 *   POST /:id/resolve         open | acknowledged -> resolved
 *   POST /:id/not-anomaly     open | acknowledged | resolved -> not_anomaly
 *                             (member and above; the actor is recorded; body
 *                             { note?: string up to 500 characters }).
 *
 * Another organization's id, or an id that is not a UUID, answers 404,
 * exactly like an id that does not exist. 'withdrawn' is set by detection
 * only: no route sets it, and a withdrawn finding refuses every action (409).
 * An owner reads full AWS account IDs, everyone else the last four digits
 * plus an opaque `accountKey`, because two accounts can end in the same four
 * (PR-P); coverage's `connected` flag says which account is connected.
 * Errors answer a generic body; no database or AWS message is returned.
 * No Cost Explorer request is made by any route.
 */
import { Request, Response, Router } from 'express';
import { COST_ANOMALY_THRESHOLDS, COST_ANOMALY_RULE_VERSION, costAnomalyDetectionEnabled } from '../config/cost-anomalies';
import { authenticateToken } from '../middleware/auth.middleware';
import { requireMember } from '../middleware/rbac.middleware';
import { requireTier } from '../middleware/subscription.middleware';
import { findEligibleAwsAccount, isAwsAccountAmbiguous, type AwsAccountsQueryable } from '../repositories/aws-accounts.repository';
import * as repo from '../repositories/cost-anomalies.repository';
import { anomaliesFor } from '../services/account-privacy';
import { CreditEvidenceState, creditNoteFor } from '../services/cost-anomalies/credit-evidence';
import { addDays, Severity } from '../services/cost-anomalies/rule';
import { ConnectionSource, defaultSource, withOrgClient, withOrgTransaction } from '../services/github-app/db';
import { recordSpendAlertsSoon } from '../services/spend-alerts/recorder';

export const COST_ANOMALIES_NOT_ENABLED = 'COST_ANOMALIES_NOT_ENABLED';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PERIODS = [7, 30, 60, 90] as const;
const LIST_LIMIT = 1000;
const SEVERITY_RANK: Record<Severity, number> = { low: 1, medium: 2, high: 3 };
const DEFAULT_STATUSES: repo.AnomalyStatus[] = ['open', 'acknowledged', 'resolved', 'not_anomaly'];

export interface CostAnomaliesRouteDeps {
  source: ConnectionSource;
  enabled: () => boolean;
  /** The finding's spend alert follows it, in the background (Alerts PR 1). Never throws. */
  recordAlerts: typeof recordSpendAlertsSoon;
}

export function dayView(d: repo.StoredDay) {
  return {
    id: d.id,
    awsAccountId: d.awsAccountId,
    service: d.service,
    usageDay: d.usageDay,
    status: d.status,
    severity: d.severity,
    spend: d.spend,
    baseline: d.baselineMedian,
    above: d.aboveAmount,
    abovePct: d.abovePct,
    statusChangedAt: d.statusChangedAt,
    firstDetectedAt: d.firstDetectedAt,
    lastEvaluatedAt: d.lastEvaluatedAt,
    revisedAt: d.revisedAt,
    withdrawnAt: d.withdrawnAt,
    revisedSpend: d.withdrawnSpend,
    statusBeforeWithdrawal: d.statusBeforeWithdrawal,
  };
}

function evidenceView(d: repo.StoredDay) {
  return {
    ...dayView(d),
    ruleVersion: d.ruleVersion,
    thresholds: d.thresholds,
    checks: d.checks,
    baselineDates: d.baselineDates,
    baselineAmounts: (d.evidence as { baselineAmounts?: unknown }).baselineAmounts ?? null,
    spread: (d.evidence as { spread?: unknown }).spread ?? null,
    first: (d.evidence as { first?: unknown }).first ?? null,
  };
}

export interface DayGroup {
  awsAccountId: string;
  service: string;
  firstDay: string;
  lastDay: string;
  dayIds: string[];
  severity: Severity;
  status: repo.AnomalyStatus | 'mixed';
  statusCounts: Partial<Record<repo.AnomalyStatus, number>>;
}

/** Consecutive usage days of one (account, service) form a group. Computed on read only; nothing stores a group. */
export function groupDays(days: ReadonlyArray<repo.StoredDay>): DayGroup[] {
  const status = (statuses: repo.AnomalyStatus[]): DayGroup['status'] => (statuses.length === 1 ? statuses[0] : 'mixed');
  const sorted = [...days].sort((a, b) =>
    a.awsAccountId.localeCompare(b.awsAccountId) || a.service.localeCompare(b.service) || a.usageDay.localeCompare(b.usageDay));
  const groups: Array<{ days: repo.StoredDay[] }> = [];
  for (const d of sorted) {
    const last = groups[groups.length - 1]?.days;
    const prev = last?.[last.length - 1];
    if (prev && prev.awsAccountId === d.awsAccountId && prev.service === d.service && addDays(prev.usageDay, 1) === d.usageDay) {
      last.push(d);
    } else {
      groups.push({ days: [d] });
    }
  }
  return groups.map(({ days: g }) => {
    const statusCounts: Partial<Record<repo.AnomalyStatus, number>> = {};
    for (const d of g) statusCounts[d.status] = (statusCounts[d.status] ?? 0) + 1;
    const statuses = Object.keys(statusCounts) as repo.AnomalyStatus[];
    return {
      awsAccountId: g[0].awsAccountId,
      service: g[0].service,
      firstDay: g[0].usageDay,
      lastDay: g[g.length - 1].usageDay,
      dayIds: g.map((d) => d.id),
      severity: g.reduce<Severity>((s, d) => (SEVERITY_RANK[d.severity] > SEVERITY_RANK[s] ? d.severity : s), 'low'),
      status: status(statuses),
      statusCounts,
    };
  }).sort((a, b) => b.lastDay.localeCompare(a.lastDay) || a.service.localeCompare(b.service));
}

/** Control characters: never in a filter value. PostgreSQL cannot even store U+0000, so it would answer 500, not 400. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** In a note, line breaks and tabs are fine; every other control character is refused. */
const NOTE_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

type ListQuery = { statuses: repo.AnomalyStatus[]; severities: Severity[]; awsAccountId: string | null; service: string | null; period: number };

function parseList(q: Request['query']): ListQuery | null {
  const values = [q.status, q.severity, q.account, q.service, q.period];
  if (values.some((v) => v !== undefined && (typeof v !== 'string' || CONTROL_CHARS.test(v)))) return null;
  const [status, severity, account, service, period] = values as Array<string | undefined>;

  let statuses = DEFAULT_STATUSES;
  if (status !== undefined) {
    statuses = status === 'all' ? [...repo.ANOMALY_STATUSES] : (status.split(',') as repo.AnomalyStatus[]);
    if (statuses.length === 0 || !statuses.every((s) => repo.ANOMALY_STATUSES.includes(s))) return null;
  }
  let severities = [...repo.SEVERITIES];
  if (severity !== undefined) {
    severities = severity.split(',') as Severity[];
    if (severities.length === 0 || !severities.every((s) => repo.SEVERITIES.includes(s))) return null;
  }
  if (account !== undefined && !/^[0-9]{12}$/.test(account)) return null;
  if (service !== undefined && (service.length < 1 || service.length > 256)) return null;
  const days = period === undefined ? 30 : Number(period);
  if (!(PERIODS as readonly number[]).includes(days)) return null;
  return { statuses, severities, awsAccountId: account ?? null, service: service ?? null, period: days };
}

function badRequest(res: Response): void {
  res.status(400).json({ success: false, error: 'Invalid request' });
}

function notFound(res: Response): void {
  res.status(404).json({ success: false, error: 'Not found' });
}

function failed(res: Response, where: string): void {
  console.error(`[cost-anomalies] ${where} failed`);
  res.status(500).json({ success: false, error: 'Something went wrong' });
}

/**
 * The connected account's ID, for coverage's `connected` flag; null when none
 * (or more than one) is eligible. The pages match on the flag, because a
 * non-owner's accounts list holds only an ID's last four digits (PR-P).
 */
async function connectedAccountIdOf(client: AwsAccountsQueryable, organizationId: string): Promise<string | null> {
  try {
    return (await findEligibleAwsAccount(client, organizationId))?.account_id ?? null;
  } catch (error: unknown) {
    if (isAwsAccountAmbiguous(error)) return null;
    throw error;
  }
}

function coverageOf(runs: { latest: repo.RunView[]; latestOk: repo.RunView[] }, connectedAccountId: string | null) {
  const accounts = [...new Set([...runs.latest, ...runs.latestOk].map((r) => r.awsAccountId))].sort();
  return accounts.map((awsAccountId) => {
    const pick = (list: repo.RunView[], kind: repo.RunView['kind']) => list.find((r) => r.awsAccountId === awsAccountId && r.kind === kind) ?? null;
    const lastOk = pick(runs.latestOk, 'detection');
    const history = lastOk?.accountHistoryDays ?? null;
    return {
      awsAccountId,
      connected: awsAccountId === connectedAccountId,
      lastDetection: pick(runs.latest, 'detection'),
      lastSuccessfulDetection: lastOk,
      lastCreditRead: pick(runs.latest, 'credit_evidence'),
      collectingHistory: lastOk && history !== null && history < COST_ANOMALY_THRESHOLDS.minHistoryDays
        ? { historyDays: history, requiredDays: COST_ANOMALY_THRESHOLDS.minHistoryDays }
        : null,
      servicesTooNew: lastOk?.servicesTooNew ?? [],
    };
  });
}

/**
 * The account's LATEST credit-evidence read decides: none, or a failed one,
 * is 'unknown' (never an older read's answer, never "no credits"); a
 * service that read did not include is 'unknown' too.
 */
async function creditEvidenceOf(client: repo.Queryable, organizationId: string, awsAccountId: string, service: string,
  latest: repo.RunView[]): Promise<CreditEvidenceState> {
  const read = latest.find((r) => r.awsAccountId === awsAccountId && r.kind === 'credit_evidence');
  if (!read || read.outcome !== 'ok') return { state: 'unknown' };
  const row = await repo.creditEvidenceRow(client, organizationId, awsAccountId, service);
  if (!row || row.readRunId !== read.id) return { state: 'unknown' };
  return row.creditLinesRecorded && row.lastCreditMonth
    ? { state: 'recorded', lastCreditMonth: row.lastCreditMonth, checkedAt: row.checkedAt }
    : { state: 'not_recorded', checkedAt: row.checkedAt };
}

const ACTIONS: Record<string, { to: repo.UserStatus; from: repo.UserStatus[] }> = {
  acknowledge: { to: 'acknowledged', from: ['open'] },
  resolve: { to: 'resolved', from: ['open', 'acknowledged'] },
  'not-anomaly': { to: 'not_anomaly', from: ['open', 'acknowledged', 'resolved'] },
};

export function createCostAnomaliesRoutes(overrides: Partial<CostAnomaliesRouteDeps> = {}): Router {
  const deps: CostAnomaliesRouteDeps = { source: defaultSource, enabled: () => costAnomalyDetectionEnabled(), recordAlerts: recordSpendAlertsSoon, ...overrides };
  const router = Router();

  router.use(authenticateToken);
  router.use(requireTier('pro'));
  router.use((_req, res, next) => {
    if (!deps.enabled()) {
      res.status(503).json({ success: false, code: COST_ANOMALIES_NOT_ENABLED, error: 'Spend anomaly detection is not enabled.' });
      return;
    }
    next();
  });

  router.get('/', async (req: Request, res: Response) => {
    const organizationId = req.organizationId as string;
    const q = parseList(req.query);
    if (!q) return badRequest(res);
    try {
      const data = await withOrgClient(deps.source, organizationId, async (client) => {
        const runs = await repo.latestRuns(client, organizationId);
        const anchor = runs.latestOk.filter((r) => r.kind === 'detection' && r.finishedThrough)
          .map((r) => r.finishedThrough as string).sort().pop() ?? new Date().toISOString().slice(0, 10);
        const fromDay = addDays(anchor, -(q.period - 1));
        const days = await repo.listDays(client, organizationId, {
          statuses: q.statuses, severities: q.severities, awsAccountId: q.awsAccountId, service: q.service, fromDay, limit: LIST_LIMIT + 1,
        });
        const truncated = days.length > LIST_LIMIT;
        const shown = days.slice(0, LIST_LIMIT);
        return {
          ruleVersion: COST_ANOMALY_RULE_VERSION,
          period: { days: q.period, fromDay, throughDay: anchor },
          days: shown.map(dayView),
          groups: groupDays(shown),
          truncated,
          coverage: coverageOf(runs, await connectedAccountIdOf(client, organizationId)),
        };
      });
      res.json({ success: true, data: anomaliesFor(req.user?.role, organizationId, data) });
    } catch {
      failed(res, 'list');
    }
  });

  router.get('/:id', async (req: Request, res: Response) => {
    const organizationId = req.organizationId as string;
    const id = req.params.id;
    if (!UUID.test(id)) return notFound(res);
    try {
      const data = await withOrgClient(deps.source, organizationId, async (client) => {
        const day = await repo.getDay(client, organizationId, id);
        if (!day) return null;
        const nearby = day.status === 'withdrawn'
          ? [day]
          : (await repo.daysOfService(client, organizationId, day.awsAccountId, day.service, addDays(day.usageDay, -120), addDays(day.usageDay, 120)))
            .filter((d) => d.status !== 'withdrawn' || d.id === day.id);
        const group = groupDays(nearby).find((g) => g.dayIds.includes(day.id)) as DayGroup;
        const groupDaysFull = nearby.filter((d) => group.dayIds.includes(d.id));
        const latest = groupDaysFull[groupDaysFull.length - 1];
        const runs = await repo.latestRuns(client, organizationId);
        const creditEvidence = await creditEvidenceOf(client, organizationId, day.awsAccountId, day.service, runs.latest);
        return {
          day: evidenceView(day),
          group: { ...group, days: groupDaysFull.map(evidenceView) },
          chart: (latest.evidence as { chart?: unknown }).chart ?? [],
          creditEvidence,
          creditNote: creditNoteFor(creditEvidence),
          history: await repo.historyFor(client, organizationId, group.dayIds),
        };
      });
      if (!data) return notFound(res);
      res.json({ success: true, data: anomaliesFor(req.user?.role, organizationId, data) });
    } catch {
      failed(res, 'detail');
    }
  });

  for (const [path, action] of Object.entries(ACTIONS)) {
    router.post(`/:id/${path}`, requireMember, async (req: Request, res: Response) => {
      const organizationId = req.organizationId as string;
      const userId = req.user?.userId as string;
      const id = req.params.id;
      if (!UUID.test(id)) return notFound(res);
      const note = req.body?.note;
      if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > 500 || NOTE_CONTROL_CHARS.test(note))) return badRequest(res);
      try {
        const result = await withOrgTransaction(deps.source, organizationId, (client) =>
          repo.changeStatusByUser(client, organizationId, id, userId, action.to, action.from, typeof note === 'string' && note.trim() ? note.trim() : null));
        if ('notFound' in result) return notFound(res);
        if ('conflict' in result) {
          res.status(409).json({ success: false, code: 'INVALID_TRANSITION', error: 'This finding cannot change to that status.', status: result.conflict });
          return;
        }
        deps.recordAlerts({ organizationId, awsAccountId: result.changed.awsAccountId });
        res.json({ success: true, data: anomaliesFor(req.user?.role, organizationId, { day: dayView(result.changed) }) });
      } catch {
        failed(res, path);
      }
    });
  }

  return router;
}
