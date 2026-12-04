/**
 * Operational Health's Check again role (refused-access fix sentence): the Connect AWS page's own rule,
 * GET /api/aws/accounts/checks carries `checkAgain` for the owner only (ConnectedView.tsx isOwner).
 */
import { describe, it, expect } from 'vitest'
import { checkAgainRole } from '../operational-health/useCheckAgainRole'
import type { ConnectionChecks } from '@/lib/services/aws-accounts.service'

const BASE: ConnectionChecks = {
  health: { state: 'not_checked_yet', lastResult: null, checkedAt: null, failingSince: null },
  roleReplacedAt: null,
  permissionCheck: null,
  policyCheck: null,
  refusedSources: null,
}

describe('checkAgainRole', () => {
  it('owner: the answer carries checkAgain (available now or later)', () => {
    expect(checkAgainRole({ ...BASE, checkAgain: { availableAt: null } })).toBe('owner')
    expect(checkAgainRole({ ...BASE, checkAgain: { availableAt: '2026-12-03T15:05:00.000Z' } })).toBe('owner')
  })
  it('member: the answer without checkAgain', () => {
    expect(checkAgainRole(BASE)).toBe('not_owner')
  })
  it('unknown: no answer (not loaded, a server without the route, unparseable)', () => {
    expect(checkAgainRole(null)).toBe('unknown')
    expect(checkAgainRole(undefined)).toBe('unknown')
  })
})
