/**
 * EKS health truth, backend fix round 4, F1 (founder ruling Dec 8, Option 5; review L-1): the
 * extended-support mismatch flag when the cost scan excluded connected or Outposts clusters.
 *
 *   - judgeEksCluster verifies a cluster's identity (this scan's account and region, the listed
 *     name) BEFORE classifying it as connected / Outposts. A cluster that fails the check is
 *     couldn't check (identity_mismatch), never an exclusion.
 *   - If the scan excluded any verified connected / Outposts cluster, comparability is unknown:
 *     the flag is never a mismatch, whatever Resource Explorer lists.
 *   - With no verified exclusion, a genuinely missing regular cluster is still a mismatch.
 *   - The stored check stays counts only: no ARN, hash, name or other identity.
 *
 * The detector runs against a fake EKS client (no AWS); its counts go through a JSON round trip
 * (as stored on cost_analysis_runs.checks) into the reader's pure function. No database here;
 * the live reader and the coverage route are covered in services-coverage-eks-discovery.test.ts.
 * Placeholder accounts and synthetic ARNs only.
 */
import costOptimizationService from '../cost-optimization.service'
import { judgeEksCluster } from '../eks-extended-support-evaluation'
import { eksDiscoveryFreshnessOf, isExtendedSupportMismatch } from '../eks-discovery-freshness'
import { fakeClient } from './helpers/low-activity-aws'

const service = costOptimizationService as any
const NOW = new Date('2026-12-08T12:00:00.000Z')
const HOME = 'us-east-1'
const ACCOUNT = '123456789012'
const OTHER_ACCOUNT = '111122223333'
const SCAN = { region: HOME, accountId: ACCOUNT }

const arnOf = (name: string, region = HOME, account = ACCOUNT) => `arn:aws:eks:${region}:${account}:cluster/${name}`
const regular = (name: string, over: Record<string, unknown> = {}) => ({
  name, arn: arnOf(name), status: 'ACTIVE', version: '1.35', upgradePolicy: { supportType: 'EXTENDED' }, ...over,
})
const CONNECTED = { connectorConfig: { activationId: 'placeholder', provider: 'OTHER' } }
const OUTPOSTS = { outpostConfig: { outpostArns: [], controlPlaneInstanceType: 'm5.large' } }
const V135 = { clusterVersion: '1.35', clusterType: 'eks', versionStatus: 'STANDARD_SUPPORT', status: 'STANDARD_SUPPORT' }

/** The detector over these DescribeCluster answers; returns its counts as stored (JSON round trip). */
async function storedCountsOf(clusters: Record<string, Record<string, unknown>>) {
  const eks = fakeClient((command: any) => {
    const kind = command.constructor.name
    if (kind === 'ListClustersCommand') return { clusters: Object.keys(clusters) }
    if (kind === 'DescribeClusterCommand') return { cluster: clusters[command.input.name] }
    if (kind === 'DescribeClusterVersionsCommand') return { clusterVersions: [V135] }
    throw new Error(`unexpected ${kind}`)
  })
  const result = await service.detectEksExtendedSupport({ eks }, HOME, ACCOUNT, NOW)
  expect(result.success).toBe(true)
  return { stored: JSON.parse(JSON.stringify(result.eksExtendedSupport)), result }
}

const flagOf = (stored: unknown, discovered: number) =>
  eksDiscoveryFreshnessOf({ jobs: [], dbNow: NOW, discovered, extendedSupport: { counts: stored, checked_at: NOW } })

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
  jest.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('F1: identity is verified before a cluster is classified as connected or Outposts', () => {
  it.each([['connected', CONNECTED, 'connected'], ['Outposts', OUTPOSTS, 'outposts_local']] as const)(
    'a verified %s cluster is excluded (also while DELETING)',
    (_label, config, reason) => {
      expect(judgeEksCluster(regular('placeholder-a', config) as any, 'placeholder-a', SCAN)).toEqual({ kind: 'excluded', reason })
      expect(judgeEksCluster(regular('placeholder-a', { ...config, status: 'DELETING' }) as any, 'placeholder-a', SCAN)).toEqual({ kind: 'excluded', reason })
    },
  )

  it.each([['connected', CONNECTED], ['Outposts', OUTPOSTS]] as const)(
    'a %s cluster of another account or region, or with no / another cluster\'s ARN, is couldn\'t check (identity_mismatch), never excluded',
    (_label, config) => {
      const mismatch = { kind: 'couldnt_check', reason: 'identity_mismatch' }
      for (const arn of [arnOf('placeholder-a', HOME, OTHER_ACCOUNT), arnOf('placeholder-a', 'eu-west-1'), undefined, 'not-an-arn', arnOf('placeholder-other')]) {
        expect(judgeEksCluster(regular('placeholder-a', { ...config, arn }) as any, 'placeholder-a', SCAN)).toEqual(mismatch)
        expect(judgeEksCluster(regular('placeholder-a', { ...config, arn, status: 'DELETING' }) as any, 'placeholder-a', SCAN)).toEqual(mismatch)
      }
      expect(judgeEksCluster(regular('placeholder-a', { ...config, name: 'placeholder-other' }) as any, 'placeholder-a', SCAN)).toEqual(mismatch)
    },
  )

  it('clusters that are neither connected nor Outposts are judged exactly as before', () => {
    expect(judgeEksCluster(regular('placeholder-a', { status: 'DELETING', arn: undefined }) as any, 'placeholder-a', SCAN)).toEqual({ kind: 'excluded', reason: 'deleting' })
    expect(judgeEksCluster(regular('placeholder-a', { arn: arnOf('placeholder-a', 'eu-west-1') }) as any, 'placeholder-a', SCAN)).toEqual({ kind: 'couldnt_check', reason: 'identity_mismatch' })
    expect(judgeEksCluster(regular('placeholder-a') as any, 'placeholder-a', SCAN)).toEqual({ kind: 'candidate', candidate: { name: 'placeholder-a', version: '1.35', policy: 'EXTENDED' } })
  })
})

describe('F1: verified connected / Outposts exclusions make comparability unknown (no mismatch)', () => {
  it('detector → stored counts → flag: verified exclusions suppress the mismatch even when Resource Explorer lists additional clusters', async () => {
    const { stored } = await storedCountsOf({
      'placeholder-a': regular('placeholder-a'),
      'placeholder-b': regular('placeholder-b'),
      'placeholder-connected': regular('placeholder-connected', CONNECTED),
      'placeholder-outposts': regular('placeholder-outposts', OUTPOSTS),
    })
    expect(stored.excluded).toMatchObject({ connected: 1, outposts_local: 1 })
    // Resource Explorer lists more than the scan could account for, the same, or fewer: never a mismatch.
    for (const discovered of [0, 1, 2, 3, 4, 5, 9]) {
      const f = flagOf(stored, discovered)
      expect(f.extended_support_mismatch).toBe(false)
      expect(f.extended_support_check).toMatchObject({ listed: 4, excluded_identified: 2, comparable: 2, unknown_comparability: 0, discovered })
    }
  })

  it('one verified exclusion is enough, connected or Outposts alone', async () => {
    for (const config of [CONNECTED, OUTPOSTS]) {
      const { stored } = await storedCountsOf({ 'placeholder-a': regular('placeholder-a'), 'placeholder-x': regular('placeholder-x', config) })
      expect(flagOf(stored, 3).extended_support_mismatch).toBe(false)
      expect(flagOf(stored, 0).extended_support_mismatch).toBe(false)
    }
  })

  it('with no verified exclusion, a genuinely missing regular cluster still triggers the mismatch', async () => {
    const { stored } = await storedCountsOf({ 'placeholder-a': regular('placeholder-a'), 'placeholder-b': regular('placeholder-b') })
    expect(stored.excluded).toMatchObject({ connected: 0, outposts_local: 0 })
    expect(flagOf(stored, 2).extended_support_mismatch).toBe(false)
    expect(flagOf(stored, 1).extended_support_mismatch).toBe(true)
    expect(flagOf(stored, 3).extended_support_mismatch).toBe(true)
  })

  it.each([
    ['another account', arnOf('placeholder-x', HOME, OTHER_ACCOUNT)],
    ['another region', arnOf('placeholder-x', 'eu-west-1')],
  ])('connected / Outposts clusters of %s never suppress the comparison: the missing regular cluster is still a mismatch', async (_label, arn) => {
    for (const config of [CONNECTED, OUTPOSTS]) {
      const { stored, result } = await storedCountsOf({
        'placeholder-a': regular('placeholder-a'),
        'placeholder-b': regular('placeholder-b'),
        'placeholder-x': regular('placeholder-x', { ...config, arn }),
      })
      expect(stored.excluded).toMatchObject({ connected: 0, outposts_local: 0 })
      expect(stored.couldnt_check.identity_mismatch).toBe(1)
      expect(result.unknownResourceIds).toEqual(['placeholder-x'])
      // 2 regular clusters listed and comparable; Resource Explorer has 1: a regular cluster is missing.
      expect(flagOf(stored, 1)).toMatchObject({ extended_support_mismatch: true, extended_support_check: { excluded_identified: 0, comparable: 2, unknown_comparability: 1 } })
      // The unverified cluster is of unknown comparability (R5 unchanged): 2 or 3 discovered is consistent.
      expect(flagOf(stored, 3).extended_support_mismatch).toBe(false)
      expect(flagOf(stored, 4).extended_support_mismatch).toBe(true)
    }
  })

  it('the stored check stays counts only: no ARN, name, hash or other identity', async () => {
    const { stored } = await storedCountsOf({
      'placeholder-a': regular('placeholder-a'),
      'placeholder-connected': regular('placeholder-connected', CONNECTED),
      'placeholder-x': regular('placeholder-x', { ...OUTPOSTS, arn: arnOf('placeholder-x', HOME, OTHER_ACCOUNT) }),
    })
    const text = JSON.stringify(stored)
    for (const needle of ['placeholder', 'arn:', ACCOUNT, OTHER_ACCOUNT]) expect(text).not.toContain(needle)
    expect(Object.keys(stored).sort()).toEqual(['couldnt_check', 'evaluated', 'excluded', 'flagged', 'not_flagged'])
    expect(Object.values(stored).every((v) => typeof v === 'number' || Object.values(v as object).every((n) => typeof n === 'number'))).toBe(true)
  })

  it('the rule itself: any excluded_identified suppresses, in either direction; none leaves R5 as it was', () => {
    expect(isExtendedSupportMismatch({ excluded_identified: 1, comparable: 2, unknown_comparability: 0 }, 0)).toBe(false)
    expect(isExtendedSupportMismatch({ excluded_identified: 1, comparable: 2, unknown_comparability: 0 }, 7)).toBe(false)
    expect(isExtendedSupportMismatch({ excluded_identified: 0, comparable: 2, unknown_comparability: 1 }, 1)).toBe(true)
    expect(isExtendedSupportMismatch({ excluded_identified: 0, comparable: 2, unknown_comparability: 1 }, 3)).toBe(false)
    expect(isExtendedSupportMismatch({ excluded_identified: 0, comparable: 2, unknown_comparability: 1 }, 4)).toBe(true)
  })
})
