/**
 * Review L-2: GET /api/platform/costs/fargate's body is checked field by field. Every required field of the documented
 * shape (the backend's FargateSpend, backend/src/services/fargate-spend.ts) gets one fixture with the field missing
 * and one with it of the wrong type; each must be an error (the card's "Couldn't load" state), never data. The page
 * test (costs-page-fargate-split, H) renders a few of these through the real page.
 *
 * Lives in the Costs folder so the Costs test run covers it. Fixtures only: no real data.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { getFargateSpend, FargateSpendRequestError, FARGATE_COMPONENTS } from '@/lib/services/fargate-spend.service'
import { EXTRA_ROWS, MAIN, NOTHING_REPORTED } from './fargate-fixtures'

const mockApiGet = vi.fn()
vi.mock('@/lib/api', () => ({ default: { get: (...a: unknown[]) => mockApiGet(...a) } }))

const answer = (data: unknown) => mockApiGet.mockResolvedValueOnce({ data: { success: true, data } })
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T

/** A copy of `base` with the field at `path` removed, or set to `value`. Array items by index ("days.0.date"). */
function withField(base: unknown, path: string, change: { remove: true } | { value: unknown }): unknown {
  const body = clone(base) as Record<string, unknown>
  const keys = path.split('.')
  let parent: Record<string, unknown> = body
  for (const k of keys.slice(0, -1)) {
    parent = parent[k] as Record<string, unknown>
    if (parent === null || typeof parent !== 'object') throw new Error(`fixture has no ${path}`)
  }
  const last = keys[keys.length - 1]
  if (!(last in parent)) throw new Error(`fixture has no ${path}`)
  if ('remove' in change) delete parent[last]
  else parent[last] = change.value
  return body
}

type Kind = 'string' | 'number' | 'boolean' | 'false' | 'object' | 'array' | 'nullable-number' | 'nullable-string' | 'nullable-object'
/** Each required field and its type. MAIN has at least one item in every array (an adjustment line too). */
const REQUIRED: Array<[string, Kind]> = [
  ['period', 'object'], ['period.start', 'string'], ['period.end', 'string'],
  ['basis', 'object'], ['basis.components', 'string'], ['basis.net', 'string'], ['basis.componentsSumToNet', 'false'],
  ['basis.metric', 'string'], ['basis.currency', 'string'], ['basis.rounding', 'string'],
  ['buckets', 'array'], ['buckets.0.component', 'string'], ['buckets.0.fargate', 'boolean'], ['buckets.0.verification', 'string'],
  ['fetchedAt', 'string'],
  ['days', 'array'], ['days.0.date', 'string'], ['days.0.reportState', 'string'], ['days.0.components', 'nullable-object'],
  ['days.0.adjustments', 'nullable-number'], ['days.0.net', 'nullable-number'], ['days.0.lineItems', 'number'],
  ['totals', 'nullable-object'],
  ['totals.components', 'object'],
  ...FARGATE_COMPONENTS.map((c): [string, Kind] => [`totals.components.${c}`, 'number']),
  ['totals.fargateUsage', 'number'], ['totals.ecsNotFargate', 'number'], ['totals.otherEcs', 'number'],
  ['totals.adjustments', 'array'], ['totals.adjustments.0.recordType', 'string'], ['totals.adjustments.0.amount', 'number'],
  ['totals.ecsNet', 'number'],
  ['byUsageType', 'array'], ['byUsageType.0.usageType', 'string'], ['byUsageType.0.component', 'string'],
  ['byUsageType.0.architecture', 'nullable-string'], ['byUsageType.0.os', 'nullable-string'],
  ['byUsageType.0.verification', 'string'], ['byUsageType.0.amount', 'number'],
  ['dayCounts', 'object'], ['dayCounts.final', 'number'], ['dayCounts.updating', 'number'], ['dayCounts.notReported', 'number'],
  ['lineItems', 'number'],
  ['unrecognisedUsageTypes', 'array'],
]
/** A value of the wrong type for each kind. */
const WRONG: Record<Kind, unknown> = {
  string: 7, number: '7', boolean: 'true', false: true, object: 'x', array: { 0: 'x' },
  'nullable-number': '7', 'nullable-string': 7, 'nullable-object': 'x',
}

async function rejectsAsMalformed(body: unknown) {
  answer(body)
  const err = await getFargateSpend().then(() => null, (e: unknown) => e)
  expect(err).toBeInstanceOf(FargateSpendRequestError)
  expect(err).toMatchObject({ status: null, code: null })
}

beforeEach(() => { mockApiGet.mockReset() })

describe('the documented shape passes', () => {
  it.each([['Main', MAIN], ['extra rows', EXTRA_ROWS], ['nothing reported (totals null)', NOTHING_REPORTED]])('%s', async (_n, data) => {
    answer(clone(data))
    await expect(getFargateSpend()).resolves.toEqual({ kind: 'data', data })
  })

  it('a reportState, verification or component name the page doesn\'t know yet still passes (the view folds it into Other)', async () => {
    const body = clone(MAIN)
    body.days[0].reportState = 'some_new_state' as never
    body.byUsageType[0] = { ...body.byUsageType[0], component: 'a_new_bucket' as never, verification: 'a_new_level' as never }
    answer(body)
    await expect(getFargateSpend()).resolves.toMatchObject({ kind: 'data' })
  })

  it('the fixture covers every required field (each path exists in Main)', () => {
    for (const [path] of REQUIRED) expect(() => withField(MAIN, path, { remove: true })).not.toThrow()
    // Spot-check that every array the table indexes has an item.
    expect(MAIN.totals!.adjustments.length).toBeGreaterThan(0)
  })
})

describe('L-2: one fixture per required field, missing → "Couldn\'t load" (an error, never data)', () => {
  it.each(REQUIRED)('%s missing', async (path) => {
    await rejectsAsMalformed(withField(MAIN, path, { remove: true }))
  })
})

describe('L-2: one fixture per required field, wrong type → "Couldn\'t load"', () => {
  it.each(REQUIRED)('%s of the wrong type (%s expected)', async (path, kind) => {
    await rejectsAsMalformed(withField(MAIN, path, { value: WRONG[kind] }))
  })
})

describe('L-2: non-finite amounts → "Couldn\'t load"', () => {
  it.each([
    'totals.fargateUsage', 'totals.ecsNet', 'totals.ecsNotFargate', 'totals.otherEcs', 'totals.components.vcpu',
    'dayCounts.final', 'lineItems', 'byUsageType.0.amount',
  ])('%s: NaN and Infinity', async (path) => {
    await rejectsAsMalformed(withField(MAIN, path, { value: Number.NaN }))
    await rejectsAsMalformed(withField(MAIN, path, { value: Number.POSITIVE_INFINITY }))
  })

  it('an array holding a malformed item is rejected, not only the first item', async () => {
    const body = clone(MAIN)
    ;(body.byUsageType[body.byUsageType.length - 1] as unknown as Record<string, unknown>).amount = '1'
    await rejectsAsMalformed(body)
  })
})
