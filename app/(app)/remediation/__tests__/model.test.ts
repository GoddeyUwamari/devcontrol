/** The awaiting-approval rule, and the times and tags the rows are written from. */
import { describe, expect, it } from 'vitest'
import type { ListedApproval } from '@/lib/services/remediation-approvals.service'
import type { CostRecommendation } from '@/lib/types'
import { idleFindingOf, isAwaiting, roleStateOf, tagOf, timeLeft } from '../_lib/model'
import { ago, ahead, applyingApproval, approval, ended, HOUR, MINUTE, idleFinding } from './fixtures'

const finding = (evaluatedAt = ago(HOUR)) => {
  const { metadata } = idleFinding()
  return idleFindingOf({
    id: 'f', status: 'ACTIVE', issue: 'Idle Instance', resourceType: 'EC2', resourceId: approval().resourceId, resourceName: 'worker-batch', awsRegion: 'us-east-1',
    metadata: { ...metadata, low_activity: { ...metadata.low_activity, evaluated_at: evaluatedAt } },
  } as unknown as CostRecommendation)!
}
const awaiting = (approvals: unknown[], evaluatedAt?: string) => isAwaiting(finding(evaluatedAt), approvals as ListedApproval[], new Date())

describe('awaiting approval', () => {
  it('needs evidence at most 13 hours old', () => {
    expect(awaiting([], ago(13 * HOUR - MINUTE))).toBe(true)
    expect(awaiting([], ago(13 * HOUR + MINUTE))).toBe(false)
  })
  it('is not offered while the instance is approved or being applied', () => {
    expect(awaiting([approval()])).toBe(false)
    expect(awaiting([applyingApproval()])).toBe(false)
  })
  it('is offered again after an approval ended without a stop', () => {
    expect(awaiting([approval({ status: 'expired' }), approval({ status: 'revoked' }), ended('became_active')])).toBe(true)
  })
  it('waits for a newer scan after a stop, or one that could not be confirmed', () => {
    for (const code of ['stopped_by_devcontrol', 'not_confirmed', 'instance_gone']) {
      expect(awaiting([ended(code, { finishedAt: ago(MINUTE) })])).toBe(false)
      expect(awaiting([ended(code, { finishedAt: ago(5 * HOUR) })])).toBe(true)
    }
  })
  it('is about one instance in one Region', () => {
    expect(awaiting([approval({ region: 'eu-west-1' }), approval({ resourceId: 'i-other' })])).toBe(true)
  })
})

it('reads the evidence, and leaves out what is not there', () => {
  expect(finding()).toMatchObject({ cpuUnder: 2, windowDays: 30, instanceType: 't3.large' })
  const bare = { ...idleFinding().metadata, low_activity: { evaluated_at: ago(HOUR) } }
  expect(idleFindingOf({ status: 'ACTIVE', issue: 'Idle Instance', resourceType: 'EC2', resourceId: 'i-1', awsRegion: 'us-east-1', metadata: bare } as unknown as CostRecommendation)).toMatchObject({ cpuUnder: null, windowDays: null, name: 'i-1' })
})

it('says how long an approval has left', () => {
  const now = new Date()
  expect(timeLeft(ahead(18 * HOUR), now)).toBe('18 hours')
  expect(timeLeft(new Date(now.getTime() + 30 * MINUTE).toISOString(), now)).toBe('30 minutes')
})

it('matches tag keys in any case and treats an empty tag as missing', () => {
  expect(tagOf({ ' Owner ': ' Data team ' }, 'owner')).toBe('Data team')
  expect(tagOf({ owner: ' ' }, 'owner')).toBeNull()
})

it('names the specific problem with the role', () => {
  expect(roleStateOf({ status: 'ready', statusCode: null, lastCheckedAt: null }).kind).toBe('ready')
  for (const [status, statusCode, text] of [
    ['policy_mismatch', 'policy_differs', 'no longer matches'], ['policy_mismatch', 'other_policies_attached', 'Other policies'], ['x', 'trust_mismatch', 'trust policy differs'],
    ['x', 'assume_denied', "can't assume"], ['x', 'account_mismatch', 'different AWS account'], ['removed', null, 'was removed'], ['x', 'never_heard_of', "can't be read"],
  ] as const) {
    expect(roleStateOf({ status, statusCode, lastCheckedAt: null })).toMatchObject({ kind: 'attention', problem: expect.stringContaining(text) })
  }
})
