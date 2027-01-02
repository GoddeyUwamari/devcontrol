/**
 * The rules of spend alerts (Alerts PR 1). Pure: no clock, no database.
 *
 *   - An alert covers consecutive days of one AWS account and service that were
 *     High when recorded. A new day next to one of an active or acknowledged alert
 *     joins it, unless AWS has revised that day away. Two alerts are never merged:
 *     a day between them joins the earlier.
 *   - DevControl closes an alert only when EVERY day in it is settled: resolved,
 *     marked as not an anomaly, or withdrawn because AWS revised the figures
 *     (founder decision alp-4).
 */
import type { AnomalyStatus } from '../../repositories/cost-anomalies.repository';
import { addDays } from '../cost-anomalies/rule';

export type ClosedReason = 'finding_resolved' | 'finding_not_anomaly' | 'aws_revised';

/** Why a day no longer needs attention; null while it does. */
export function settledReason(status: AnomalyStatus): ClosedReason | null {
  switch (status) {
    case 'resolved': return 'finding_resolved';
    case 'not_anomaly': return 'finding_not_anomaly';
    case 'withdrawn': return 'aws_revised';
    default: return null;
  }
}

/** What a person decided is named before what AWS revised. */
const REASON_ORDER: readonly ClosedReason[] = ['finding_resolved', 'finding_not_anomaly', 'aws_revised'];

/** Why an alert with these days closes, or null while one of them still needs attention. */
export function closingReason(statuses: readonly AnomalyStatus[]): ClosedReason | null {
  const reasons = statuses.map(settledReason);
  if (reasons.length === 0 || reasons.includes(null)) return null;
  return REASON_ORDER.find((r) => reasons.includes(r)) ?? null;
}

/** The days ('YYYY-MM-DD', no duplicates) as runs of consecutive days, earliest first. */
export function consecutiveRuns(days: readonly string[]): string[][] {
  const runs: string[][] = [];
  for (const day of [...days].sort()) {
    const run = runs[runs.length - 1];
    if (run && addDays(run[run.length - 1], 1) === day) run.push(day);
    else runs.push([day]);
  }
  return runs;
}

export interface OpenAlert {
  id: string;
  /** Its days that still count: every one AWS has not revised away. */
  days: string[];
}

/** The alert a run of new days joins: one with a day right before or after it, the earlier when there are two. */
export function alertFor(run: readonly string[], open: readonly OpenAlert[]): OpenAlert | null {
  const beside = [addDays(run[0], -1), addDays(run[run.length - 1], 1)];
  const first = (a: OpenAlert) => [...a.days].sort()[0];
  return open
    .filter((a) => a.days.some((d) => beside.includes(d)))
    .sort((a, b) => first(a).localeCompare(first(b)))[0] ?? null;
}
