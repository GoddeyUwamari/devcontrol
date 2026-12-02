/**
 * Credit evidence (founder ruling, Anomalies PR-1): ONE extra Cost Explorer
 * read per organization per day, inside the daily job only. MONTHLY,
 * UnblendedCost, GroupBy RECORD_TYPE then SERVICE, from the 1st of the month
 * CREDIT_EVIDENCE_FULL_MONTHS (4) months before the current UTC month through
 * today (the month to date included). Pure parsing here; the request itself
 * is AWSCostService.fetchCreditRecordTypes.
 *
 * Per (AWS account, service), the read records:
 *   - credit_lines_recorded: at least one month had a group whose
 *     RECORD_TYPE is 'Credit' with |amount| >= zeroAmount ($0.005);
 *   - last_credit_month: the latest such month (its 1st).
 *
 * The evidence is used ONLY for the cautious note CREDIT_NOTE, never to flag,
 * grade or withdraw a day, and NEVER inferred from spend: a near-zero or
 * negative daily spend says nothing about credits here. A service is
 * 'unknown' when the account has no successful read, or when the latest
 * successful read did not include the service; 'unknown' shows no note.
 */
import {
  COST_ANOMALY_THRESHOLDS,
  CREDIT_EVIDENCE_FULL_MONTHS,
  CREDIT_NOTE,
  CREDIT_RECORD_TYPE,
} from '../../config/cost-anomalies';

export interface CreditReadPeriod {
  /** 1st of the month CREDIT_EVIDENCE_FULL_MONTHS months before the current UTC month. */
  start: string;
  /** Tomorrow (UTC): Cost Explorer's End is exclusive, so today is included. */
  end: string;
}

export function creditReadPeriodUtc(now: Date): CreditReadPeriod {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(y, m - CREDIT_EVIDENCE_FULL_MONTHS, 1)).toISOString().slice(0, 10),
    end: new Date(Date.UTC(y, m, now.getUTCDate() + 1)).toISOString().slice(0, 10),
  };
}

/** One (month, RECORD_TYPE, SERVICE) amount from the read. */
export interface RecordTypeAmount {
  /** The month's first day, YYYY-MM-01. */
  month: string;
  recordType: string;
  service: string;
  amount: number;
}

export interface ServiceCreditEvidence {
  creditLinesRecorded: boolean;
  /** YYYY-MM-01, or null when no Credit line was recorded. */
  lastCreditMonth: string | null;
}

/** Per raw SERVICE name in the read: whether Credit lines were recorded, and the last month. */
export function creditEvidenceFrom(rows: ReadonlyArray<RecordTypeAmount>): Map<string, ServiceCreditEvidence> {
  const out = new Map<string, ServiceCreditEvidence>();
  for (const row of rows) {
    if (!row.service) continue;
    const current = out.get(row.service) ?? { creditLinesRecorded: false, lastCreditMonth: null };
    if (row.recordType === CREDIT_RECORD_TYPE && Math.abs(row.amount) >= COST_ANOMALY_THRESHOLDS.zeroAmount) {
      current.creditLinesRecorded = true;
      if (current.lastCreditMonth === null || row.month > current.lastCreditMonth) current.lastCreditMonth = row.month;
    }
    out.set(row.service, current);
  }
  return out;
}

export type CreditEvidenceState =
  | { state: 'recorded'; lastCreditMonth: string; checkedAt: string }
  | { state: 'not_recorded'; checkedAt: string }
  | { state: 'unknown' };

/** The note for a finding's service: only when Credit lines were recorded. Never from spend. */
export function creditNoteFor(evidence: CreditEvidenceState): string | null {
  return evidence.state === 'recorded' ? CREDIT_NOTE : null;
}
