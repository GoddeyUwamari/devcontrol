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

describe('FD-6: the extended-support listing is a consistency signal only', () => {
  it('absent without a completed cost scan check', () => {
    const f = eksDiscoveryFreshnessOf({ jobs: [job(1)], dbNow: NOW, discovered: 2, extendedSupport: null })
    expect(f).toEqual({ last_successful_at: hoursAgo(1), stale: false })
    expect('extended_support_mismatch' in f).toBe(false)
  })

  it('mismatch when the counts differ, with both counts and the check time', () => {
    const f = eksDiscoveryFreshnessOf({ jobs: [job(1)], dbNow: NOW, discovered: 0, extendedSupport: { listed: 2, checked_at: hoursAgo(3) } })
    expect(f.extended_support_mismatch).toBe(true)
    expect(f.extended_support_check).toEqual({ listed: 2, discovered: 0, checked_at: hoursAgo(3) })
  })

  it('equal counts are no mismatch, and never make a stale discovery fresh', () => {
    const f = eksDiscoveryFreshnessOf({ jobs: [], dbNow: NOW, discovered: 0, extendedSupport: { listed: 0, checked_at: hoursAgo(1) } })
    expect(f).toMatchObject({ last_successful_at: null, stale: true, extended_support_mismatch: false })
  })

  it('an unusable count is ignored (absent), never compared', () => {
    for (const listed of [null, -1, 1.5, '2']) {
      const f = eksDiscoveryFreshnessOf({ jobs: [], dbNow: NOW, discovered: 0, extendedSupport: { listed, checked_at: hoursAgo(1) } })
      expect('extended_support_mismatch' in f).toBe(false)
    }
  })
})
