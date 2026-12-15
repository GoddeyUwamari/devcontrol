/**
 * Compute Optimizer PR-2 (D1): the `computeOptimizer` data on GET /api/aws/accounts/checks, as the
 * frontend reads it. Parse only (no page renders it before C4b-on): every field allowlisted; absent
 * unless the whole object is recognized; the update prompt is never true unless the server also says
 * rightsizing is deliverable.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/api', () => ({ default: { get: vi.fn(), post: vi.fn() }, handleApiResponse: vi.fn() }))

import { parseComputeOptimizerData, parseConnectionChecks } from '../aws-accounts.service'

const SERVED = {
  deliverable: false, permission: 'update_required', regionAvailable: true, updatePrompt: false,
  readiness: 'update_required', enrollment: null, messageKey: 'update_connection', checkedAt: null,
}

describe('parseComputeOptimizerData', () => {
  it('keeps a recognized object as served', () => {
    expect(parseComputeOptimizerData(SERVED)).toEqual(SERVED)
    const stored = { ...SERVED, permission: 'v2_ready', readiness: 'not_enrolled', enrollment: 'inactive', messageKey: 'turn_on_compute_optimizer', checkedAt: '2026-12-14T12:00:00.000Z' }
    expect(parseComputeOptimizerData(stored)).toEqual(stored)
  })

  it('the update prompt is never shown unless rightsizing is deliverable', () => {
    expect(parseComputeOptimizerData({ ...SERVED, updatePrompt: true })!.updatePrompt).toBe(false)
    expect(parseComputeOptimizerData({ ...SERVED, updatePrompt: true, deliverable: true })!.updatePrompt).toBe(true)
  })

  it.each([
    ['an unknown permission', { permission: 'v3' }],
    ['an unknown readiness', { readiness: 'maybe' }],
    ['an unknown enrollment', { enrollment: 'Active' }],
    ['an unknown message key', { messageKey: 'Update your connection now' }],
    ['a bad date', { checkedAt: 'yesterday' }],
    ['a non-boolean flag', { deliverable: 'false' }],
    ['a missing flag', { regionAvailable: undefined }],
  ])('%s: nothing (never a guess)', (_label, change) => {
    expect(parseComputeOptimizerData({ ...SERVED, ...change })).toBeNull()
  })

  it('non-objects are nothing', () => {
    for (const value of [null, undefined, 'x', 1, []]) expect(parseComputeOptimizerData(value)).toBeNull()
  })
})

describe('parseConnectionChecks: the computeOptimizer field', () => {
  it('present when served and recognized; absent otherwise (existing fields unchanged)', () => {
    const body = { health: { state: 'not_checked_yet', lastResult: null, checkedAt: null, failingSince: null } }
    const base = parseConnectionChecks(body)
    expect(base).not.toBeNull()
    expect(base).not.toHaveProperty('computeOptimizer')
    expect(parseConnectionChecks({ ...body, computeOptimizer: SERVED })).toEqual({ ...base, computeOptimizer: SERVED })
    expect(parseConnectionChecks({ ...body, computeOptimizer: { ...SERVED, readiness: 'bogus' } })).toEqual(base)
  })
})
