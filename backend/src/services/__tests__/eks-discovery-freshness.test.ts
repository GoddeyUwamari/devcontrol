/**
 * eks-discovery-freshness.ts (EKS health truth FD-5 / FD-6): the last successful EKS
 * discovery, its 24 h stale flag, and the extended-support listing consistency flag.
 * Pure functions here; the SQL read is exercised through GET /api/services/coverage in
 * routes/__tests__/services-coverage-eks-discovery.test.ts. Placeholders only.
 */
import {
  DISCOVERY_WARNINGS,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_DENIED,
  DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW,
  DISCOVERY_WARNING_SCAN_DEADLINE,
  DISCOVERY_WARNING_TRUNCATED_INDEX,
} from '../discovery-warnings'
import {
  EKS_DISCOVERY_GAP_WARNINGS,
  EKS_NONE_FOUND_MAX_AGE_SECONDS,
  eksDiscoveryFreshnessOf,
  isEksDiscoveryStale,
  lastSuccessfulEksDiscovery,
} from '../eks-discovery-freshness'

const NOW = new Date('2026-12-07T12:00:00Z')
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000)
const job = (h: number, warnings: string[] | null = null, error_message: string | null = null) => ({ completed_at: hoursAgo(h), warnings, error_message })

describe('FD-5: the last successful EKS discovery', () => {
  it('is the newest job with no gap warning', () => {
    expect(lastSuccessfulEksDiscovery([job(1, [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW]), job(7), job(13)])).toEqual(hoursAgo(7))
  })

  it('reads legacy codes from error_message when the column is absent', () => {
    expect(lastSuccessfulEksDiscovery([job(1, null, DISCOVERY_WARNING_TRUNCATED_INDEX), job(2)])).toEqual(hoursAgo(2))
  })

  it('scan_deadline (a step after the regions) does not disqualify a job; every other warning does', () => {
    expect(EKS_DISCOVERY_GAP_WARNINGS).toEqual(DISCOVERY_WARNINGS.filter((c) => c !== DISCOVERY_WARNING_SCAN_DEADLINE))
    expect(lastSuccessfulEksDiscovery([job(1, [DISCOVERY_WARNING_SCAN_DEADLINE])])).toEqual(hoursAgo(1))
    for (const code of EKS_DISCOVERY_GAP_WARNINGS) expect(lastSuccessfulEksDiscovery([job(1, [code])])).toBeNull()
  })

  it('is null with no qualifying job', () => {
    expect(lastSuccessfulEksDiscovery([])).toBeNull()
  })
})

describe('FD-5: stale after 24 h without a successful discovery (database clock)', () => {
  it('24 h exactly is fresh; one second more is stale; none is stale', () => {
    expect(EKS_NONE_FOUND_MAX_AGE_SECONDS).toBe(86_400)
    expect(isEksDiscoveryStale(hoursAgo(24), NOW)).toBe(false)
    expect(isEksDiscoveryStale(new Date(hoursAgo(24).getTime() - 1000), NOW)).toBe(true)
    expect(isEksDiscoveryStale(null, NOW)).toBe(true)
  })

  it('a recent scan whose Resource Explorer search was refused does not refresh it', () => {
    const f = eksDiscoveryFreshnessOf({ jobs: [job(1, [DISCOVERY_WARNING_RESOURCE_EXPLORER_DENIED]), job(30)], dbNow: NOW, discovered: 0, extendedSupport: null })
    expect(f).toEqual({ last_successful_at: hoursAgo(30), stale: true })
  })
})

/** A stored extended-support count, as the detector writes it (emptyEksExtendedSupportCounts shape). */
const counts = (over: { evaluated: number; flagged?: number; std?: number; connected?: number; outposts?: number; describeFailed?: number; clusterStatus?: number; notFound?: number }) => ({
  evaluated: over.evaluated,
  flagged: over.flagged ?? 0,
  not_flagged: { standard_support: over.std ?? 0, upgrade_policy_standard: 0 },
  couldnt_check: {
    describe_failed: over.describeFailed ?? 0, identity_mismatch: 0, cluster_status: over.clusterStatus ?? 0, version_missing: 0, version_not_listed: 0,
    version_conflict: 0, version_status_unrecognised: 0, dates_contradict_status: 0, unsupported_version: 0, upgrade_policy_unknown: 0,
  },
  excluded: { outposts_local: over.outposts ?? 0, connected: over.connected ?? 0, deleting: 0, not_found: over.notFound ?? 0 },
})
const es = (c: unknown) => ({ counts: c, checked_at: hoursAgo(3) })

describe('FD-6 / R5: the extended-support listing is a fail-safe consistency signal only', () => {
  it('absent without a completed post-connection cost scan check', () => {
    const f = eksDiscoveryFreshnessOf({ jobs: [job(1)], dbNow: NOW, discovered: 2, extendedSupport: null })
    expect(f).toEqual({ last_successful_at: hoursAgo(1), stale: false })
  })

  it('mismatch when comparable clusters differ from discovered, with every count and the check time', () => {
    const f = eksDiscoveryFreshnessOf({ jobs: [job(1)], dbNow: NOW, discovered: 0, extendedSupport: es(counts({ evaluated: 2, std: 2 })) })
    expect(f.extended_support_mismatch).toBe(true)
    expect(f.extended_support_check).toEqual({ listed: 2, excluded_identified: 0, comparable: 2, unknown_comparability: 0, discovered: 0, checked_at: hoursAgo(3) })
  })

  it('R5: connected and Outposts clusters positively identified are left out', () => {
    const f = eksDiscoveryFreshnessOf({ jobs: [job(1)], dbNow: NOW, discovered: 1, extendedSupport: es(counts({ evaluated: 3, std: 1, connected: 1, outposts: 1 })) })
    expect(f.extended_support_mismatch).toBe(false)
  })

  it('R5: clusters of unknown comparability never contribute to a mismatch', () => {
    for (const discovered of [1, 2, 3]) {
      const f = eksDiscoveryFreshnessOf({ jobs: [job(1)], dbNow: NOW, discovered, extendedSupport: es(counts({ evaluated: 3, std: 1, describeFailed: 1, clusterStatus: 1 })) })
      expect(f.extended_support_mismatch).toBe(false)
    }
    const below = eksDiscoveryFreshnessOf({ jobs: [job(1)], dbNow: NOW, discovered: 0, extendedSupport: es(counts({ evaluated: 3, std: 1, notFound: 2 })) })
    expect(below.extended_support_mismatch).toBe(true)
  })

  it('R5: counts that do not account for every listed cluster are never compared', () => {
    for (const c of [{ evaluated: 2, flagged: 0 }, counts({ evaluated: 3, std: 1 }), null, { ...counts({ evaluated: 1, std: 1 }), excluded: { new_bucket: 0 } }]) {
      const f = eksDiscoveryFreshnessOf({ jobs: [], dbNow: NOW, discovered: 0, extendedSupport: es(c) })
      expect('extended_support_mismatch' in f).toBe(false)
    }
  })

  it('equal counts are no mismatch, and never make a stale discovery fresh', () => {
    const f = eksDiscoveryFreshnessOf({ jobs: [], dbNow: NOW, discovered: 0, extendedSupport: es(counts({ evaluated: 0 })) })
    expect(f).toMatchObject({ last_successful_at: null, stale: true, extended_support_mismatch: false })
  })
})
