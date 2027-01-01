/**
 * C4b-on ON-7: the /stats `ec2_rightsizing` block and the Connect links as the pages receive them. The
 * block is accepted whole or not at all, and an older or newer server never breaks the statistics.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { costRecommendationsService } from '../cost-recommendations.service'
import awsAccountsService from '../aws-accounts.service'
import { parseEc2RightsizingAccountState } from '../ec2-rightsizing-account-state'
import { api } from '@/lib/api'
import { isAwsConsoleLaunchUrl } from '@/app/(app)/connect-aws/launchStackUrl'

vi.mock('@/lib/api', () => {
  const mockApi = { get: vi.fn(), post: vi.fn() }
  return { api: mockApi, default: mockApi, handleApiResponse: (response: { data: { data: unknown } }) => response.data.data }
})
beforeEach(() => vi.clearAllMocks())

const BLOCK = {
  entitled: true, planHold: null, regionAvailable: true, updatePrompt: false, readiness: 'couldnt_check',
  hold: { reason: 'access_denied', until: '2026-12-31T20:00:00.000Z' }, failure: 'access_denied', messageKey: 'access_denied_hold',
  checkedAt: '2026-12-31T08:00:00.000Z', policyCheckedAt: null, owner: true, findingsEvaluatedAt: null, hiddenFindings: false,
}
const stats = async (extra: object) => {
  vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: { total_recommendations: 1, active_recommendations: 1, ...extra } } } as never)
  return costRecommendationsService.getStats()
}

describe('/stats', () => {
  it('a recognized block is carried', async () => {
    expect((await stats({ ec2_rightsizing: BLOCK })).ec2Rightsizing).toEqual(BLOCK)
  })
  it('absent (the gate is off, or an older server): no key, and the same statistics', async () => {
    const without = await stats({})
    expect(without).not.toHaveProperty('ec2Rightsizing')
    expect(await stats({ ec2_rightsizing: { ...BLOCK, messageKey: 'placeholder' } })).toEqual(without)
  })
  it.each(Object.keys(BLOCK))('%s missing or malformed: no block', (field) => {
    expect(parseEc2RightsizingAccountState({ ...BLOCK, [field]: undefined })).toBeNull()
    expect(parseEc2RightsizingAccountState({ ...BLOCK, [field]: 'placeholder' })).toBeNull()
  })
})

describe('the Connect links', () => {
  it('the server\'s stack-list link (pinned in c4b-on-7-run-state.test.ts) is one the page accepts', () => {
    expect(isAwsConsoleLaunchUrl('https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks?filteringText=DevControl')).toBe(true)
  })
  const VIEW = { deliverable: false, permission: 'v2_ready', regionAvailable: true, updatePrompt: false, readiness: null, enrollment: null, messageKey: null, checkedAt: null }
  const view = async (extra: object) => {
    vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: { health: { state: 'not_checked_yet' }, computeOptimizer: { ...VIEW, ...extra } } } } as never)
    return (await awsAccountsService.getConnectionChecks())?.computeOptimizer
  }
  it('carried when served; a malformed link is none; absent when not served', async () => {
    expect(await view({ connect: { stacksUrl: 'https://placeholder', templateV2Url: 7 } })).toEqual({ ...VIEW, connect: { stacksUrl: 'https://placeholder', templateV2Url: null } })
    expect(await view({})).toEqual(VIEW)
  })
})
