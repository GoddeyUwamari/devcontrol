import type { AxiosError } from 'axios'
import api from '../api'

/**
 * GET /api/platform/costs/fargate (backend services/fargate-spend.ts, #415): the account-level split of
 * the ECS line of the UTC month to date by usage type. The shape below is the backend's, read as is.
 */
export type FargateComponent =
  | 'vcpu' | 'memory' | 'ephemeral_storage' | 'spot_vcpu' | 'spot_memory'
  | 'windows_os_license' | 'other_fargate' | 'ecs_not_fargate' | 'other_ecs'
export type UsageTypeVerification = 'verified' | 'unverified' | 'unrecognised'
export type FargateDayState = 'final' | 'updating' | 'not_reported'

export interface FargateSpendDay {
  date: string
  reportState: FargateDayState
  components: Record<FargateComponent, number> | null
  adjustments: number | null
  net: number | null
  lineItems: number
}

export interface FargateSpendTotals {
  components: Record<FargateComponent, number>
  fargateUsage: number
  ecsNotFargate: number
  otherEcs: number
  adjustments: Array<{ recordType: string; amount: number }>
  ecsNet: number
}

export interface FargateSpend {
  period: { start: string; end: string }
  basis: { components: string; net: string; componentsSumToNet: false; metric: string; currency: string; rounding: string }
  buckets: ReadonlyArray<{ component: FargateComponent; fargate: boolean; verification: UsageTypeVerification }>
  fetchedAt: string
  days: FargateSpendDay[]
  totals: FargateSpendTotals | null
  byUsageType: Array<{ usageType: string; component: FargateComponent; architecture: 'x86' | 'arm' | null; os: 'linux' | 'windows' | null; verification: UsageTypeVerification; amount: number }>
  dayCounts: { final: number; updating: number; notReported: number }
  lineItems: number
  unrecognisedUsageTypes: string[]
}

/** What the endpoint answered: a breakdown, or no connected account. */
export type FargateSpendResult = { kind: 'data'; data: FargateSpend } | { kind: 'not_connected' }

/**
 * A failed read. `status` is the HTTP status (503 flag off, 502 failed or held read, 409 more than one
 * eligible account, ...), null for a network failure or a response that isn't the documented shape.
 */
export class FargateSpendRequestError extends Error {
  constructor(readonly status: number | null, readonly code: string | null) {
    super('The Fargate spend breakdown could not be retrieved')
    this.name = 'FargateSpendRequestError'
  }
}

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** The documented shape, checked enough that a malformed answer is an error, never a $0 breakdown. */
function isFargateSpend(v: unknown): v is FargateSpend {
  if (!v || typeof v !== 'object') return false
  const d = v as Record<string, unknown>
  const period = d.period as Record<string, unknown> | undefined
  const counts = d.dayCounts as Record<string, unknown> | undefined
  if (!period || typeof period.start !== 'string' || !Array.isArray(d.days) || !Array.isArray(d.buckets) || !Array.isArray(d.byUsageType)) return false
  if (!counts || !isFiniteNumber(counts.final) || !isFiniteNumber(counts.updating) || !isFiniteNumber(counts.notReported) || !isFiniteNumber(d.lineItems)) return false
  if (d.totals === null) return true
  const t = d.totals as Record<string, unknown> | undefined
  return !!t && typeof t.components === 'object' && t.components !== null && isFiniteNumber(t.fargateUsage) && isFiniteNumber(t.ecsNet) && isFiniteNumber(t.ecsNotFargate) && isFiniteNumber(t.otherEcs)
}

/**
 * One request, no retry of any kind (founder ruling 2). The caller decides when: the Costs page calls it
 * only when the user asks for the Fargate split.
 */
export async function getFargateSpend(): Promise<FargateSpendResult> {
  let body: unknown
  try {
    body = (await api.get('/api/platform/costs/fargate')).data
  } catch (error) {
    const response = (error as AxiosError<{ code?: unknown }>)?.response
    const code = typeof response?.data?.code === 'string' ? response.data.code : null
    throw new FargateSpendRequestError(typeof response?.status === 'number' ? response.status : null, code)
  }
  const b = body as { success?: unknown; data?: unknown; reason?: unknown } | null
  if (b?.success === true && b.data === null && b.reason === 'not_connected') return { kind: 'not_connected' }
  if (b?.success === true && isFargateSpend(b.data)) return { kind: 'data', data: b.data }
  throw new FargateSpendRequestError(null, null)
}
