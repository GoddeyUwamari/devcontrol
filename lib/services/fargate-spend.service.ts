import type { AxiosError } from 'axios'
import api from '../api'

/**
 * GET /api/platform/costs/fargate (backend services/fargate-spend.ts, #415): the account-level split of
 * the ECS line of the UTC month to date by usage type. The shape below is the backend's, read as is.
 */
/** Every bucket the backend reports (FARGATE_SPEND_BUCKETS), in its order. */
export const FARGATE_COMPONENTS = [
  'vcpu', 'memory', 'ephemeral_storage', 'spot_vcpu', 'spot_memory',
  'windows_os_license', 'other_fargate', 'ecs_not_fargate', 'other_ecs',
] as const
export type FargateComponent = (typeof FARGATE_COMPONENTS)[number]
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

/** What the endpoint answered: a breakdown, no connected account, or amounts that are not all in USD (FD-7). */
export type FargateSpendResult = { kind: 'data'; data: FargateSpend } | { kind: 'not_connected' } | { kind: 'currency_not_usd' }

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

// ─── The documented shape, checked field by field (review L-2) ───────────────
// Every field the type above declares is required and type-checked; a body that misses one, or carries one of the
// wrong type, is an error ("Couldn't load"), never a $0 or a crashed card. Enum-like strings (reportState,
// verification, component names in rows) are checked as strings only: the view folds a name it doesn't know into
// an Other row, so a new backend value doesn't break the card.
type Check = (v: unknown) => boolean
const isFiniteNumber: Check = (v) => typeof v === 'number' && Number.isFinite(v)
const isString: Check = (v) => typeof v === 'string'
const isBoolean: Check = (v) => typeof v === 'boolean'
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const nullOr = (check: Check): Check => (v) => v === null || check(v)
const arrayOf = (check: Check): Check => (v) => Array.isArray(v) && v.every(check)
/** An object with at least these fields, each passing its check (a missing field is `undefined`, which fails). */
const shape = (fields: Record<string, Check>): Check => (v) => isRecord(v) && Object.entries(fields).every(([k, check]) => check(v[k]))

const componentAmounts = shape(Object.fromEntries(FARGATE_COMPONENTS.map((c) => [c, isFiniteNumber])))
const isFargateSpend = shape({
  period: shape({ start: isString, end: isString }),
  basis: shape({ components: isString, net: isString, componentsSumToNet: (v) => v === false, metric: isString, currency: isString, rounding: isString }),
  buckets: arrayOf(shape({ component: isString, fargate: isBoolean, verification: isString })),
  fetchedAt: isString,
  days: arrayOf(shape({ date: isString, reportState: isString, components: nullOr(componentAmounts), adjustments: nullOr(isFiniteNumber), net: nullOr(isFiniteNumber), lineItems: isFiniteNumber })),
  totals: nullOr(shape({
    components: componentAmounts,
    fargateUsage: isFiniteNumber,
    ecsNotFargate: isFiniteNumber,
    otherEcs: isFiniteNumber,
    adjustments: arrayOf(shape({ recordType: isString, amount: isFiniteNumber })),
    ecsNet: isFiniteNumber,
  })),
  byUsageType: arrayOf(shape({ usageType: isString, component: isString, architecture: nullOr(isString), os: nullOr(isString), verification: isString, amount: isFiniteNumber })),
  dayCounts: shape({ final: isFiniteNumber, updating: isFiniteNumber, notReported: isFiniteNumber }),
  lineItems: isFiniteNumber,
  unrecognisedUsageTypes: arrayOf(isString),
}) as (v: unknown) => v is FargateSpend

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
  if (b?.success === true && b.data === null && b.reason === 'currency_not_usd') return { kind: 'currency_not_usd' }
  if (b?.success === true && isFargateSpend(b.data)) return { kind: 'data', data: b.data }
  throw new FargateSpendRequestError(null, null)
}
