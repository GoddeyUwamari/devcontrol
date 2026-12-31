/**
 * Client for /api/cost-anomalies (Anomalies PR-1): spend anomalies per AWS
 * service, one stored record per account + service + finished day.
 *
 * The organization comes from the session on the server; no request here
 * names an organization. Every route is Pro-gated server-side (402
 * TIER_REQUIRED) and answers 503 COST_ANOMALIES_NOT_ENABLED while the backend
 * switch is off. Amounts arrive as raw numbers: the page formats every one.
 */
import api from '@/lib/api'

export type AnomalyStatus = 'open' | 'acknowledged' | 'resolved' | 'not_anomaly' | 'withdrawn'
export type AnomalySeverity = 'low' | 'medium' | 'high'

/**
 * An AWS account in an anomalies answer. `awsAccountId` is for display: full for the organization owner, the last
 * four digits ("…3333") for every other role, and two accounts can share those. `accountKey` is the server's opaque
 * key per account; an owner's answer and a server older than PR-P have none. Compare accounts with accountKeyOf only.
 */
export interface AccountRef {
  awsAccountId: string
  accountKey?: string
}

/** What tells one account from another: the server's key, or the full ID where there is none. */
export const accountKeyOf = (a: AccountRef): string => a.accountKey ?? a.awsAccountId

/** One stored finding: one service on one finished day of one AWS account. */
export interface AnomalyDay extends AccountRef {
  id: string
  /** The raw Cost Explorer SERVICE value. */
  service: string
  /** YYYY-MM-DD (UTC). */
  usageDay: string
  status: AnomalyStatus
  severity: AnomalySeverity
  spend: number
  /** The median of the 14 finished days before usageDay. */
  baseline: number
  above: number
  /** above / baseline as a fraction (1.05 = 105 %); null when the baseline was under $0.01. */
  abovePct: number | null
  statusChangedAt: string
  firstDetectedAt: string
  lastEvaluatedAt: string
  revisedAt: string | null
  withdrawnAt: string | null
  /** The day's spend after AWS revised it (withdrawn days only). */
  revisedSpend: number | null
  statusBeforeWithdrawal: Exclude<AnomalyStatus, 'withdrawn'> | null
  /** The figures the day was first flagged with; only in GET /api/cost-anomalies/:id. */
  first?: { spend?: number } | null
}

export interface TooNewService {
  service: string
  historyDays: number
  firstEvaluableDay: string
}

export interface AnomalyRun extends AccountRef {
  id: string
  kind: 'detection' | 'credit_evidence'
  trigger: 'piggyback' | 'daily'
  outcome: 'ok' | 'failed'
  errorCode: string | null
  finishedAt: string
  /** When the Cost Explorer series the run used was fetched. */
  ceFetchedAt: string | null
  finishedThrough: string | null
  evaluatedFrom: string | null
  servicesSeen: number | null
  servicesEvaluated: number | null
  accountHistoryDays: number | null
  servicesTooNew: TooNewService[] | null
  monthsFrom: string | null
  monthsTo: string | null
}

export interface AccountCoverage extends AccountRef {
  /** Whether this is the connected account, as the server decides it. Absent from a server older than PR-P. */
  connected?: boolean
  lastDetection: AnomalyRun | null
  lastSuccessfulDetection: AnomalyRun | null
  lastCreditRead: AnomalyRun | null
  collectingHistory: { historyDays: number; requiredDays: number } | null
  servicesTooNew: TooNewService[]
}

export interface AnomalyList {
  ruleVersion: string
  period: { days: number; fromDay: string; throughDay: string }
  days: AnomalyDay[]
  truncated: boolean
  coverage: AccountCoverage[]
}

export interface ChartPoint {
  date: string
  spend: number
  /** The rule's baseline for that day (median of its 14 days before); null when its window was incomplete. */
  baseline: number | null
}

export type CreditEvidence =
  | { state: 'recorded'; lastCreditMonth: string; checkedAt: string }
  | { state: 'not_recorded'; checkedAt: string }
  | { state: 'unknown' }

export interface HistoryEntry {
  dayId: string
  /** 'system', a user id, or 'deleted_user'. */
  actor: string
  from: AnomalyStatus | null
  to: AnomalyStatus
  reason: string
  note: string | null
  details: Record<string, unknown> | null
  at: string
}

export interface AnomalyDetail {
  day: AnomalyDay
  group: { dayIds: string[]; days: AnomalyDay[] }
  chart: ChartPoint[]
  creditEvidence: CreditEvidence
  creditNote: string | null
  history: HistoryEntry[]
}

export type AnomalyAction = 'acknowledge' | 'resolve' | 'not-anomaly'

/** The code /api/cost-anomalies answers (503) while the backend switch is off. */
export const COST_ANOMALIES_NOT_ENABLED = 'COST_ANOMALIES_NOT_ENABLED'

/** True for the flag-off answer: 503 with the not-enabled code, and nothing else. */
export function isNotEnabled(error: unknown): boolean {
  const response = (error as { response?: { status?: number; data?: { code?: unknown } } } | null)?.response
  return response?.status === 503 && response.data?.code === COST_ANOMALIES_NOT_ENABLED
}

/** The HTTP status of a failed request, or null for a network failure. */
export function statusOf(error: unknown): number | null {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status
  return typeof status === 'number' ? status : null
}

const BASE = '/api/cost-anomalies'

export const costAnomaliesService = {
  /** Every status (withdrawn included) over the longest period, so tabs, counts and filters work on one answer. */
  async list(): Promise<AnomalyList> {
    const res = await api.get<{ success: boolean; data: AnomalyList }>(BASE, { params: { status: 'all', period: 90 } })
    return res.data.data
  },

  async detail(id: string): Promise<AnomalyDetail> {
    const res = await api.get<{ success: boolean; data: AnomalyDetail }>(`${BASE}/${encodeURIComponent(id)}`)
    return res.data.data
  },

  /** One day's status change (the API changes one stored day per call). */
  async act(id: string, action: AnomalyAction): Promise<AnomalyDay> {
    const res = await api.post<{ success: boolean; data: { day: AnomalyDay } }>(`${BASE}/${encodeURIComponent(id)}/${action}`, {})
    return res.data.data.day
  },
}

export default costAnomaliesService
