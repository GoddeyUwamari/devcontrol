import api from '@/lib/api'

/**
 * The remediation approvals API (backend routes/remediation-approvals.routes.ts):
 * its answers, typed as sent. Nothing is worked out here; what an outcome code
 * means to a person is one table, app/(app)/remediation/_lib/outcomes.ts.
 */

const BASE = '/api/remediation-approvals'

export type RiskLevel = 'low' | 'medium' | 'high'
export type RiskReason = 'production' | 'no_environment_tag' | 'no_owner' | 'auto_assigned_public_ip'
export interface Risk { level: RiskLevel; reasons: RiskReason[] }

export type ApprovalStatus = 'approved' | 'executing' | 'executed' | 'failed' | 'expired' | 'revoked' | 'voided'
export type RunState = 'running' | 'completed' | 'failed' | 'cancelled' | 'stopped_by_disconnect' | 'outcome_unknown'

/** The run as the list has it: the same sentence as the detail, and a snapshot ID without its state. */
export interface RunSummary {
  state: RunState
  status: string
  /** The backend's own fixed sentence. */
  message: string
  code: string | null
  snapshotId: string | null
  startedAt: string
  finishedAt: string | null
  cancelledByPause: boolean
}

/** The run as the detail has it. `message` is the backend's own fixed sentence. */
export interface RunView {
  id: string
  status: string
  message: string
  phase: string
  code: string | null
  startedAt: string
  finishedAt: string | null
  snapshot: { id: string; state: 'pending' | 'completed' | 'error' | 'not_found'; sizeGb: number | null } | null
  confirmedStoppedAt: string | null
}

export interface Approval {
  id: string
  status: ApprovalStatus
  resourceId: string
  region: string
  account: { nickname: string | null; lastFour: string }
  findingId: string
  evidence: {
    instance?: { type?: string | null } | null
    tags?: { owner?: string | null; team?: string | null; environment?: string | null } | null
    finding?: { evaluated_at?: string | null } | null
  }
  risk: Risk
  approvedBy: { name: string | null }
  approvedByYou: boolean
  approvedAt: string
  expiresAt: string
  closedAt: string | null
  closedReason: string | null
}

export interface ListedApproval extends Approval { run: RunSummary | null }
export interface ApprovalList { applyingEnabled: boolean; approvals: ListedApproval[]; truncated: boolean }

export interface HistoryEvent { event: string; actorName: string | null; reason: string | null; createdAt: string }
export interface ApprovalDetail { applyingEnabled: boolean; approval: Approval; run: RunView | null; history: HistoryEvent[] }

/** What approving a finding would show, read from AWS now (owners and admins). */
export interface FindingPreview {
  findingId: string
  resourceId: string
  region: string
  risk: Risk
  autoAssignedPublicIp: boolean
  elasticIp: boolean
  instanceStore: boolean
  rootDisk: { sizeGb: number | null; type: string | null } | null
  tags: { environment: string | null; owner: string | null }
}

export interface PauseState { paused: boolean; pausedBy: string | null; pausedAt: string | null }
export interface RoleAccess { status: string; statusCode: string | null; lastCheckedAt: string | null }

type Answer<T> = { data: { data: T } }
const dataOf = <T>(answer: Answer<T>): T => answer.data.data
const idPath = (id: string) => `${BASE}/${encodeURIComponent(id)}`

export const remediationApprovalsService = {
  list: async (): Promise<ApprovalList> => dataOf(await api.get(BASE)),
  detail: async (id: string): Promise<ApprovalDetail> => dataOf(await api.get(idPath(id))),
  preview: async (findingId: string): Promise<FindingPreview> =>
    dataOf<{ preview: FindingPreview }>(await api.get(`${BASE}/findings/${encodeURIComponent(findingId)}/preview`)).preview,
  approve: async (findingId: string, confirm?: string): Promise<Approval> =>
    dataOf<{ approval: Approval }>(await api.post(BASE, confirm === undefined ? { findingId } : { findingId, confirm })).approval,
  apply: async (id: string): Promise<void> => { await api.post(`${idPath(id)}/apply`, {}) },
  revoke: async (id: string): Promise<void> => { await api.post(`${idPath(id)}/revoke`, {}) },
  pauseState: async (): Promise<PauseState> => dataOf(await api.get(`${BASE}/pause`)),
  pause: async (): Promise<void> => { await api.post(`${BASE}/pause`, {}) },
  resume: async (): Promise<void> => { await api.post(`${BASE}/resume`, {}) },
  access: async (): Promise<RoleAccess> => dataOf(await api.get(`${BASE}/access`)),
  checkAccess: async (): Promise<void> => { await api.post(`${BASE}/access/check`, {}) },
}

/** A failed request's status, code and sentence. The sentence is the backend's own, or null when it sent none. */
export interface RequestFailure { status: number | null; code: string | null; sentence: string | null }

export function failureOf(error: unknown): RequestFailure {
  const response = (error as { response?: { status?: unknown; data?: { code?: unknown; error?: unknown } | null } } | null)?.response
  const text = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? value : null)
  return {
    status: typeof response?.status === 'number' ? response.status : null,
    code: text(response?.data?.code),
    sentence: text(response?.data?.error),
  }
}

/** The approvals API is switched off for this server: the same to a person as "applying isn't enabled". */
export const isNotEnabled = (error: unknown): boolean => failureOf(error).code === 'REMEDIATION_APPROVALS_NOT_ENABLED'
