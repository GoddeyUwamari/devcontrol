/**
 * Synthetic /api/cost-anomalies answers for the Anomalies page tests (PR-2).
 * Only the documented placeholder AWS account ids are used.
 */
import type { AccountCoverage, AnomalyDay, AnomalyDetail, AnomalyList, AnomalyRun } from '@/lib/services/cost-anomalies.service'

export const ACCOUNT_A = '123456789012'
export const ACCOUNT_B = '111122223333'
export const EC2 = 'Amazon Elastic Compute Cloud - Compute'
export const RDS = 'Amazon Relational Database Service'
export const S3 = 'Amazon Simple Storage Service'
export const LAMBDA = 'AWS Lambda'
export const VPC = 'Amazon Virtual Private Cloud'

let seq = 0
export function day(p: Partial<AnomalyDay> & Pick<AnomalyDay, 'service' | 'usageDay'>): AnomalyDay {
  seq += 1
  const spend = p.spend ?? 100
  const baseline = p.baseline ?? 40
  const above = p.above ?? spend - baseline
  return {
    id: p.id ?? `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
    awsAccountId: ACCOUNT_A,
    status: 'open',
    severity: 'low',
    abovePct: baseline >= 0.01 ? above / baseline : null,
    statusChangedAt: '2026-11-28T12:00:00.000Z',
    firstDetectedAt: '2026-11-28T12:00:00.000Z',
    lastEvaluatedAt: '2026-11-30T12:00:00.000Z',
    revisedAt: null,
    withdrawnAt: null,
    revisedSpend: null,
    statusBeforeWithdrawal: null,
    ...p,
    spend,
    baseline,
    above,
  }
}

export function run(p: Partial<AnomalyRun> = {}): AnomalyRun {
  return {
    id: 'run-1', awsAccountId: ACCOUNT_A, kind: 'detection', trigger: 'daily', outcome: 'ok', errorCode: null,
    finishedAt: '2026-12-01T12:00:00.000Z', ceFetchedAt: '2026-12-01T12:00:00.000Z', finishedThrough: '2026-11-27',
    evaluatedFrom: '2026-10-29', servicesSeen: 14, servicesEvaluated: 14, accountHistoryDays: 90, servicesTooNew: [],
    monthsFrom: null, monthsTo: null, ...p,
  }
}

export function coverage(p: Partial<AccountCoverage> = {}): AccountCoverage {
  const ok = run({ awsAccountId: p.awsAccountId ?? ACCOUNT_A })
  return {
    awsAccountId: ACCOUNT_A, lastDetection: ok, lastSuccessfulDetection: ok,
    lastCreditRead: run({ awsAccountId: p.awsAccountId ?? ACCOUNT_A, kind: 'credit_evidence', monthsFrom: '2026-08-01', monthsTo: '2026-12-02', finishedThrough: null }),
    collectingHistory: null, servicesTooNew: [], ...p,
  }
}

/** The mock's Main board: EC2 High Nov 24–26 ($310/day), RDS Medium Nov 25 (account B), S3 Low Nov 27, plus 2 resolved and 1 withdrawn (Lambda Nov 19, $64.00 revised to $31.00 against a $24.00 baseline: below the flag rule). */
export function mainDays(): AnomalyDay[] {
  return [
    day({ id: '00000000-0000-4000-8000-0000000000e1', service: EC2, usageDay: '2026-11-24', spend: 1410, baseline: 310, severity: 'high' }),
    day({ id: '00000000-0000-4000-8000-0000000000e2', service: EC2, usageDay: '2026-11-25', spend: 1380, baseline: 310, severity: 'high' }),
    day({ id: '00000000-0000-4000-8000-0000000000e3', service: EC2, usageDay: '2026-11-26', spend: 1290, baseline: 310, severity: 'high' }),
    day({ id: '00000000-0000-4000-8000-0000000000d1', awsAccountId: ACCOUNT_B, service: RDS, usageDay: '2026-11-25', spend: 221, baseline: 108, severity: 'medium' }),
    day({ id: '00000000-0000-4000-8000-0000000000a1', service: S3, usageDay: '2026-11-27', spend: 56, baseline: 36, severity: 'low' }),
    day({ id: '00000000-0000-4000-8000-0000000000b1', service: LAMBDA, usageDay: '2026-11-10', spend: 40, baseline: 10, severity: 'low', status: 'resolved' }),
    day({ id: '00000000-0000-4000-8000-0000000000b2', service: S3, usageDay: '2026-11-12', spend: 70, baseline: 36, severity: 'low', status: 'resolved' }),
    day({ id: '00000000-0000-4000-8000-0000000000c1', service: LAMBDA, usageDay: '2026-11-19', spend: 64, baseline: 24, severity: 'medium', status: 'withdrawn',
      withdrawnAt: '2026-11-24T08:00:00.000Z', revisedSpend: 31, statusBeforeWithdrawal: 'open' }),
  ]
}

export function list(days: AnomalyDay[], cov: AccountCoverage[] = [coverage(), coverage({ awsAccountId: ACCOUNT_B })]): AnomalyList {
  return { ruleVersion: 'spend-median14-v1', period: { days: 90, fromDay: '2026-08-30', throughDay: '2026-11-27' }, days, truncated: false, coverage: cov }
}

export function detailFor(days: AnomalyDay[], p: Partial<AnomalyDetail> = {}): AnomalyDetail {
  const chart = Array.from({ length: 30 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 9, 28 + i)).toISOString().slice(0, 10)
    const hit = days.find((x) => x.usageDay === d)
    return { date: d, spend: hit ? hit.spend : days[0].baseline + (i % 3), baseline: days[0].baseline }
  }).filter((p2) => p2.date <= days[days.length - 1].usageDay)
  return {
    day: { ...days[0], thresholds: { flag: { minAbove: 5, minPct: 0.5 }, medium: { minAbove: 25, minPct: 1 }, high: { minAbove: 100, minPct: 2 } } } as never,
    group: { dayIds: days.map((d) => d.id), days },
    chart,
    creditEvidence: { state: 'not_recorded', checkedAt: '2026-12-01T20:00:00.000Z' },
    creditNote: null,
    history: days.map((d, i) => ({ dayId: d.id, actor: 'system', from: null, to: 'open' as const, reason: 'detected', note: null, details: null, at: `2026-11-${28 + i}T12:00:00.000Z` })),
    ...p,
  }
}
