/**
 * Cost Explorer not-ready fix (founder ruling F5, Dec 2): the page's reader of the saved permission
 * check and of the connect response's report. not_ready is kept on ce:GetCostAndUsage only (dropped on
 * any other action), an unknown status is still dropped, and a cause is kept only as 'transient' on a
 * not_verified Cost Explorer entry. The same allowlist as the backend (connectionChecksView).
 */
import { describe, it, expect } from 'vitest'
import { parseConnectionChecks, parsePermissionCheckReport } from '../aws-accounts.service'

const AT = '2026-12-02T10:00:00.000Z'
const CE = 'ce:GetCostAndUsage'
const S3 = 's3:ListAllMyBuckets'
const saved = (checks: unknown[]) =>
  parseConnectionChecks({
    health: { state: 'ok', lastResult: 'ok', checkedAt: AT, failingSince: null },
    permissionCheck: { checks, checkedAt: AT, trigger: 'connect' },
  })!.permissionCheck!.checks

describe.each([
  ['saved checks (GET /checks)', saved],
  ['the connect response (parsePermissionCheckReport)', (checks: unknown[]) => parsePermissionCheckReport({ checks })!.checks],
])('%s', (_label, read) => {
  it('not_ready is kept on ce:GetCostAndUsage', () => {
    expect(read([{ action: CE, status: 'not_ready' }, { action: S3, status: 'verified' }])).toEqual([
      { action: CE, status: 'not_ready' }, { action: S3, status: 'verified' },
    ])
  })

  it.each([S3, 'resource-explorer-2:Search', 'ec2:DescribeRegions', 'ce:GetCostForecast'])('not_ready on %s is dropped', (action) => {
    expect(read([{ action, status: 'not_ready' }, { action: CE, status: 'verified' }])).toEqual([{ action: CE, status: 'verified' }])
  })

  it.each(['pending', 'waiting', 'NOT_READY', '', null, 1])('an unknown status (%s) is dropped, never shown as another state', (status) => {
    expect(read([{ action: CE, status }])).toEqual([])
  })

  it('cause is kept only as transient on a not_verified Cost Explorer entry', () => {
    expect(read([{ action: CE, status: 'not_verified', cause: 'transient' }])).toEqual([{ action: CE, status: 'not_verified', cause: 'transient' }])
    expect(read([
      { action: CE, status: 'not_verified', cause: 'throttled' },
      { action: CE, status: 'denied', cause: 'transient' },
      { action: CE, status: 'not_ready', cause: 'transient' },
      { action: S3, status: 'not_verified', cause: 'transient' },
    ])).toEqual([
      { action: CE, status: 'not_verified' },
      { action: CE, status: 'denied' },
      { action: CE, status: 'not_ready' },
      { action: S3, status: 'not_verified' },
    ])
  })

  it('extra fields (AWS text) are never carried', () => {
    expect(read([{ action: CE, status: 'not_ready', message: 'User not enabled for cost explorer access', kind: 'not_enabled' }])).toEqual([{ action: CE, status: 'not_ready' }])
  })
})
