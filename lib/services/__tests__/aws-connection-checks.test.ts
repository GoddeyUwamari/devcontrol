/**
 * AWS connect PR D1: `connection.health` on GET /api/aws/accounts and GET /api/aws/accounts/checks,
 * as the frontend reads them. A server from before D1 gives null (nothing new shown), a 409
 * NOT_CONNECTED gives "no checks yet", and only recognized fields are kept.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockGet = vi.fn()
vi.mock('@/lib/api', () => ({
  default: { get: (...args: unknown[]) => mockGet(...args), post: vi.fn() },
  handleApiResponse: <T,>(response: { data: { success: boolean; data: T; message?: string } }): T => {
    if (!response.data.success) throw new Error(response.data.message || 'API request failed')
    return response.data.data
  },
}))

import awsAccountsService, { NO_CONNECTION_CHECKS, parseConnectionChecks, parseConnectionHealth } from '../aws-accounts.service'

const AT = '2026-11-11T10:00:00.000Z'
const httpError = (status: number, data: Record<string, unknown>) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data } })

describe('parseConnectionHealth', () => {
  it.each(['ok', 'failing', 'lost', 'not_checked_recently', 'not_checked_yet'])('passes %s through', (state) => {
    expect(parseConnectionHealth({ state: 'connected', health: { state, since: AT } })).toEqual({ state, since: AT })
  })

  it('null when absent (a server from before D1) or not recognized', () => {
    expect(parseConnectionHealth({ state: 'connected' })).toBeNull()
    expect(parseConnectionHealth(undefined)).toBeNull()
    expect(parseConnectionHealth({ state: 'connected', health: { state: 'great' } })).toBeNull()
    expect(parseConnectionHealth({ state: 'connected', health: { state: 'ok', since: 'yesterday' } })).toBeNull()
  })
})

describe('parseConnectionChecks', () => {
  const body = {
    health: { state: 'failing', lastResult: 'failing', checkedAt: AT, failingSince: AT, lostAt: null },
    roleReplacedAt: null,
    permissionCheck: { checks: [{ action: 'ce:GetCostAndUsage', status: 'denied', extra: 'x' }, { action: 'bad', status: 'maybe' }], checkedAt: AT, trigger: 'connect' },
    policyCheck: { unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'missing', readExtras: 'differs', readOnlyAccess: false, otherAwsManaged: ['AWSSupportAccess', 7], otherCount: 2, contractVersion: 1, checkedAt: AT, trigger: 'connect', policyDocument: '{}' },
    refusedSources: { scannedAt: AT, sources: [{ source: 'ec2', action: 'ec2:DescribeInstances' }] },
    roleUniqueId: 'AROAEXAMPLEROLEID0001',
  }

  it('keeps only the recognized fields', () => {
    expect(parseConnectionChecks(body)).toEqual({
      health: { state: 'failing', lastResult: 'failing', checkedAt: AT, failingSince: AT },
      roleReplacedAt: null,
      permissionCheck: { checks: [{ action: 'ce:GetCostAndUsage', status: 'denied' }], checkedAt: AT },
      // A server from before PR-1b part 2 sends no v2 verdicts, status or causes: null, 'unknown', none.
      policyCheck: {
        unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'missing', readExtras: 'differs', readOnlyAccess: false, otherAwsManaged: ['AWSSupportAccess'], otherCount: 2,
        computeOptimizerRead: null, denyExtras: null, contractStatus: 'unknown', unreadableCause: {}, checkedAt: AT,
      },
      refusedSources: { scannedAt: AT, sources: [{ source: 'ec2', action: 'ec2:DescribeInstances' }] },
    })
  })

  describe('PR-1b part 2: the v2 verdicts (B1), the served status (B2) and the causes (B5)', () => {
    const served = (over: Record<string, unknown>) => parseConnectionChecks({ ...body, policyCheck: { ...body.policyCheck, readExtras: 'matches', ...over } })!.policyCheck

    it('keeps known v2 verdicts; anything else is null', () => {
      expect(served({ computeOptimizerRead: 'matches', denyExtras: 'unreadable' })).toMatchObject({ computeOptimizerRead: 'matches', denyExtras: 'unreadable' })
      expect(served({ computeOptimizerRead: 'outdated', denyExtras: 2 })).toMatchObject({ computeOptimizerRead: null, denyExtras: null })
    })

    it('passes the served contractStatus through as is, even where the verdicts alone would say otherwise: the page never decides it', () => {
      // All three match (a local rule would say current or supported), but the server said unknown.
      expect(served({ computeOptimizerRead: 'matches', denyExtras: 'matches', contractStatus: 'unknown' })).toMatchObject({ contractStatus: 'unknown' })
      // A v1 role's verdicts (a local rule would say current), but the server said partial.
      expect(served({ computeOptimizerRead: 'missing', denyExtras: 'missing', contractStatus: 'partial' })).toMatchObject({ contractStatus: 'partial' })
      for (const status of ['current', 'supported', 'partial', 'differs', 'capable', 'unknown']) {
        expect(served({ computeOptimizerRead: 'missing', denyExtras: 'missing', contractStatus: status })).toMatchObject({ contractStatus: status })
      }
      expect(served({ contractStatus: 'outdated' })).toMatchObject({ contractStatus: 'unknown' })
      expect(served({ contractStatus: 2 })).toMatchObject({ contractStatus: 'unknown' })
    })

    it('keeps a known cause only for an unreadable verdict', () => {
      expect(served({ readExtras: 'unreadable', computeOptimizerRead: 'unreadable', denyExtras: 'matches', unreadableCause: { readExtras: 'denied', computeOptimizerRead: 'failed', denyExtras: 'failed' } }))
        .toMatchObject({ unreadableCause: { readExtras: 'denied', computeOptimizerRead: 'failed' } })
      const parsed = served({ readExtras: 'unreadable', unreadableCause: { readExtras: 'timeout' } })
      expect(parsed && !parsed.unreadable && parsed.unreadableCause).toEqual({})
      expect(served({ unreadableCause: 'denied' })).toMatchObject({ unreadableCause: {} })
    })

    it('never carries the role contract version or the offered contract', () => {
      const parsed = served({ computeOptimizerRead: 'matches', denyExtras: 'matches', roleContractVersion: 2, contractStatus: 'supported' })
      expect(parsed).not.toHaveProperty('roleContractVersion')
      expect(parsed).not.toHaveProperty('contractVersion')
    })
  })

  it('refusedAction (region-access PR 1 N-1): kept only on a denied Resource Explorer Search entry, and only GetIndex or GetDefaultView', () => {
    const SEARCH = 'resource-explorer-2:Search'
    const checks = [
      { action: SEARCH, status: 'denied', refusedAction: 'resource-explorer-2:GetDefaultView' },
      { action: SEARCH, status: 'denied', refusedAction: 'resource-explorer-2:GetIndex' },
      { action: SEARCH, status: 'denied', refusedAction: 'User: arn:aws:sts::123456789012:x' },
      { action: SEARCH, status: 'not_verified', refusedAction: 'resource-explorer-2:GetIndex' },
      { action: 'ce:GetCostAndUsage', status: 'denied', refusedAction: 'resource-explorer-2:GetIndex' },
      { action: SEARCH, status: 'denied', refusedAction: 7 },
    ]
    expect(parseConnectionChecks({ ...body, permissionCheck: { checks, checkedAt: AT } })!.permissionCheck!.checks).toEqual([
      { action: SEARCH, status: 'denied', refusedAction: 'resource-explorer-2:GetDefaultView' },
      { action: SEARCH, status: 'denied', refusedAction: 'resource-explorer-2:GetIndex' },
      { action: SEARCH, status: 'denied' },
      { action: SEARCH, status: 'not_verified' },
      { action: 'ce:GetCostAndUsage', status: 'denied' },
      { action: SEARCH, status: 'denied' },
    ])
  })

  it('checkAgain only when the server sent it (owner)', () => {
    expect(parseConnectionChecks(body)!.checkAgain).toBeUndefined()
    expect(parseConnectionChecks({ ...body, checkAgain: { availableAt: null } })!.checkAgain).toEqual({ availableAt: null })
    expect(parseConnectionChecks({ ...body, checkAgain: { availableAt: AT } })!.checkAgain).toEqual({ availableAt: AT })
  })

  it('null when the health is not recognized, or a state lacks its date', () => {
    expect(parseConnectionChecks({ ...body, health: { state: 'great' } })).toBeNull()
    expect(parseConnectionChecks({ ...body, health: { state: 'ok', lastResult: 'ok', checkedAt: null, failingSince: null } })).toBeNull()
    expect(parseConnectionChecks({ ...body, health: { state: 'lost', lastResult: 'lost', checkedAt: AT, failingSince: null } })).toBeNull()
    expect(parseConnectionChecks({ ...body, health: { state: 'not_checked_recently', lastResult: null, checkedAt: AT, failingSince: null } })).toBeNull()
    expect(parseConnectionChecks(null)).toBeNull()
  })
})

describe('getConnectionChecks', () => {
  // Braces: a function returned from beforeEach is run as a teardown.
  beforeEach(() => { mockGet.mockReset() })

  it('409 NOT_CONNECTED: no checks yet', async () => {
    mockGet.mockRejectedValue(httpError(409, { code: 'NOT_CONNECTED' }))
    await expect(awsAccountsService.getConnectionChecks()).resolves.toEqual(NO_CONNECTION_CHECKS)
    expect(NO_CONNECTION_CHECKS.health.state).toBe('not_checked_yet')
    expect(NO_CONNECTION_CHECKS.checkAgain).toBeUndefined()
  })

  it('404 (a server without the endpoint): null', async () => {
    mockGet.mockRejectedValue(httpError(404, {}))
    await expect(awsAccountsService.getConnectionChecks()).resolves.toBeNull()
  })

  it.each([
    [httpError(409, { code: 'AWS_ACCOUNT_AMBIGUOUS' })],
    [httpError(500, {})],
    [new Error('Network Error')],
  ])('anything else throws (%#)', async (err) => {
    mockGet.mockRejectedValue(err)
    await expect(awsAccountsService.getConnectionChecks()).rejects.toBe(err)
  })

  it('GET /accounts carries connection.health', async () => {
    mockGet.mockResolvedValue({ data: { success: true, data: [], connection: { state: 'connected', health: { state: 'lost', since: AT } } } })
    await expect(awsAccountsService.getAccountsAndConnection()).resolves.toEqual({
      accounts: [], connection: 'connected', health: { state: 'lost', since: AT },
      // PR 3c: the home-region keys, absent here (an older server): no proposal, and Change never offered (absent = false).
      homeRegion: { proposal: null, previousHomeRegion: null, homeRegionChangedAt: null, canChangeHomeRegion: false },
    })
  })
})
