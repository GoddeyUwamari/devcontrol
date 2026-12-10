/**
 * Multi-region default-on PR-1: the founder-approved copy C-1 to C-8 (C-9 is in the Billing page
 * test), shown ONLY when GET /api/services/coverage has no multi_region key and has
 * earlier_regions; every other coverage keeps today's strings exactly. The former home region
 * keeps its own "No longer scanned" row (OD-2b): never labelled twice. Synthetic data only.
 */
process.env.TZ = 'UTC'

import { describe, it, expect } from 'vitest'
import { EARLIER_SCAN_COPY, earlierRegionsOf, isStoredOnEffectiveOff, offNoteBody, showsEarlierScanCopy, showsOffPresentation } from '@/lib/multi-region/earlier-scan-copy'
import { HOME_REGION_ONLY_NOTE, INTERNAL_WARNINGS, describeCoverage, homeRegionOnlyNote, shownWarnings } from '../coverage'
import { REDESIGN_COPY, describeCoverageCard } from '../redesignModel'
import { describeRegionCoverage, regionCounts } from '../regionCoverage'
import { DEFAULT_FILTERS, fromEarlierScanSuffix, listHeaderCount, regionOptionLabel } from '../allResources'
import { regionGaps } from '../servicesTruth'
import { R_NOW, docExample, flaggedCoverage, tab5 } from './redesign-fixtures'
import { tab12Coverage } from './home-region-fixtures'
import { accountFindingCounts } from '../../infrastructure/overview/overviewModel'

const OLD = '2026-11-01T08:00:00.000Z'

/** Tab 5 (home us-east-1), after multi-region was on once: eu-west-1 was scanned then, sa-east-1 is no longer listed. */
function killed(): any {
  const c = tab5()
  c.region_status = c.region_status.map((r: any) => (r.region === 'eu-west-1' ? { ...r, status: 'ok', last_scan_finished_at: OLD, last_success_at: OLD } : r))
  c.regions = c.regions.map((r: any) => (r.region === 'eu-west-1' ? { ...r, count: 5 } : r)).concat([{ region: 'sa-east-1', count: 1 }])
  c.earlier_regions = [
    { region: 'eu-west-1', resources: 3, last_success_at: OLD, former_home: false },
    { region: 'sa-east-1', resources: 1, last_success_at: null, former_home: false },
  ]
  return c
}

/**
 * Founder FD-2: tab 5 after multi-region was on once (eu-west-1 recorded ok on Nov 1), now killed,
 * holding no resource from an earlier scan (eu-west-1 holds only S3): the server sends no
 * earlier_regions, and multi_region_setting { stored: true, effective: false }.
 */
function formerlyOn(): any {
  const c = tab5()
  c.region_status = c.region_status.map((r: any) => (r.region === 'eu-west-1' ? { ...r, status: 'ok', last_scan_finished_at: OLD, last_success_at: OLD } : r))
  c.regions = c.regions.map((r: any) => (r.region === 'eu-west-1' ? { ...r, count: 2 } : r))
  c.multi_region_setting = { stored: true, effective: false }
  return c
}

/** The shipped home-only wording FD-2 must never show for a formerly-on workspace. */
const UNTIL_REACHES = 'until multi-region scanning reaches your account'

/** Every string a view carries, for "never shown" checks. */
function allText(v: unknown): string {
  return JSON.stringify(v)
}

const APPROVED = [
  EARLIER_SCAN_COPY.noteTitle, EARLIER_SCAN_COPY.rowStatus, 'from an earlier scan', 'Not scanned now',
  "aren't scanned right now", "don't count toward your plan's resource limit",
]

describe('the approved strings, exactly', () => {
  it('C-1 to C-9', () => {
    expect(EARLIER_SCAN_COPY.noteTitle).toBe('Resource discovery is limited to your home region right now.')
    // C-2 with "checked": S3 security checks run for buckets in every region in this state (build report, C-2 evidence).
    expect(EARLIER_SCAN_COPY.noteBody).toBe("Resources in your other regions are from an earlier scan. They stay listed but aren't updated, and they don't count toward your plan's resource limit. S3 buckets are still checked in every region.")
    expect(EARLIER_SCAN_COPY.rowStatus).toBe('Not scanned now')
    expect(EARLIER_SCAN_COPY.rowDetails).toBe("Not scanned now. Resources here, other than S3 buckets, are from an earlier scan and aren't counted on this page or toward your plan's resource limit.")
    expect(`${EARLIER_SCAN_COPY.legend.label}: ${EARLIER_SCAN_COPY.legend.text}`).toBe('Not scanned now: resources listed here are from an earlier scan')
    expect(EARLIER_SCAN_COPY.groupDetail).toBe("These regions aren't scanned right now. Resources found there by an earlier scan, other than S3 buckets, stay listed but aren't counted on this page or toward your plan's resource limit.")
    expect(EARLIER_SCAN_COPY.regionOption('eu-west-1', 3)).toBe('eu-west-1 (3) · from an earlier scan')
    expect(EARLIER_SCAN_COPY.billingLine).toBe("Resources from earlier scans of regions that aren't scanned now aren't counted.")
    // FD-2: C-2's own last sentence, no new string.
    expect(EARLIER_SCAN_COPY.noteBodyS3Only).toBe('S3 buckets are still checked in every region.')
    expect(EARLIER_SCAN_COPY.noteBody.endsWith(` ${EARLIER_SCAN_COPY.noteBodyS3Only}`)).toBe(true)
    // C-5 reuses the shipped "from an earlier scan" resource note.
    expect(REDESIGN_COPY.fromEarlier).toBeTruthy()
  })
})

describe('the state the copy is for', () => {
  it('only without multi_region and with a non-empty earlier_regions', () => {
    expect(showsEarlierScanCopy(killed())).toBe(true)
    expect(showsEarlierScanCopy(tab5())).toBe(false)
    expect(showsEarlierScanCopy({ ...tab5(), earlier_regions: [] })).toBe(false)
    const on = flaggedCoverage(docExample('all_checked'))
    expect(showsEarlierScanCopy({ ...on, earlier_regions: killed().earlier_regions })).toBe(false)
    expect(earlierRegionsOf({ ...on, earlier_regions: killed().earlier_regions })).toEqual([])
    expect(showsEarlierScanCopy(null)).toBe(false)
  })
})

describe('C-1 and C-2: the home-only note (Services strip, Connect)', () => {
  it('earlier regions: C-1 title and C-2 body; otherwise the shipped note, the same object', () => {
    expect(homeRegionOnlyNote(killed())).toEqual({ title: EARLIER_SCAN_COPY.noteTitle, body: EARLIER_SCAN_COPY.noteBody })
    expect(homeRegionOnlyNote(tab5())).toBe(HOME_REGION_ONLY_NOTE)
  })

  it('the strip carries it in the home-only note slot; without earlier regions the strip is unchanged', () => {
    const note = describeCoverage(killed(), R_NOW).notes.find((n) => n.key === 'home-only')
    expect(note).toMatchObject({ title: EARLIER_SCAN_COPY.noteTitle, body: EARLIER_SCAN_COPY.noteBody })
    const plain = tab5()
    const withEmpty = { ...tab5(), earlier_regions: [] }
    expect(describeCoverage(withEmpty, R_NOW)).toEqual(describeCoverage(plain, R_NOW))
  })
})

describe('D3: multi_region_switched_off is internal', () => {
  it('never a line or a Partial chip', () => {
    expect(INTERNAL_WARNINGS).toContain('multi_region_switched_off')
    expect(shownWarnings(['multi_region_switched_off', 'future_code'])).toEqual(['future_code'])
  })
})

describe('the Services card (redesign): C-1 to C-6', () => {
  it('region rows: "Not scanned now", C-4 details, the shipped from-earlier note; C-6 legend; C-1 + C-2 note', () => {
    const c = killed()
    const view = describeCoverageCard(c, R_NOW)
    expect(view.rows.map((r) => r.key)).toEqual(['region-us-east-1', 'region-eu-west-1', 'region-sa-east-1', 'not-scanned', 'not-enabled'])
    // FD-4: the server's earlier-scan count (3), never the stored 5 (2 of them S3 buckets the latest scan checked).
    expect(view.rows[1]).toEqual({
      key: 'region-eu-west-1', kind: 'region', label: 'eu-west-1', home: false, resources: 3,
      resourcesNote: REDESIGN_COPY.fromEarlier, status: { key: 'not_scanned_now', label: 'Not scanned now' },
      lastFull: { iso: OLD }, details: EARLIER_SCAN_COPY.rowDetails,
    })
    expect(view.rows[2]).toMatchObject({ label: 'sa-east-1', resources: 1, status: { key: 'not_scanned_now' }, lastFull: null })
    // The home row is untouched.
    expect(view.rows[0]).toEqual(describeCoverageCard(tab5(), R_NOW).rows[0])
    expect(view.legend.find((l) => l.key === 'not_scanned_now')).toEqual({ key: 'not_scanned_now', label: 'Not scanned now', text: 'resources listed here are from an earlier scan' })
    expect(view.notes[0]).toEqual({ key: 'earlier-scan', tone: 'info', parts: [`${EARLIER_SCAN_COPY.noteTitle} ${EARLIER_SCAN_COPY.noteBody}`] })
  })

  it('a region in earlier_regions is "Not scanned now" even when its status row says never scanned', () => {
    const c = killed()
    c.region_status = c.region_status.map((r: any) => (r.region === 'eu-west-1' ? { ...r, status: 'never_scanned', last_success_at: null } : r))
    const view = describeCoverageCard(c, R_NOW)
    expect(view.rows.find((r) => r.key === 'region-eu-west-1')?.status?.key).toBe('not_scanned_now')
    expect(view.rows.find((r) => r.key === 'not-scanned')?.regions).toEqual(['ap-south-1', 'us-west-2'])
  })

  it('OD-2b: the former home keeps its "No longer scanned" row and is never labelled twice', () => {
    const c = tab12Coverage()
    c.region_status = c.region_status.map((r: any) => (r.region === 'eu-west-1' ? { ...r, status: 'ok', last_success_at: OLD } : r))
    c.earlier_regions = [
      { region: 'us-east-1', resources: 4, last_success_at: OLD, former_home: true },
      { region: 'eu-west-1', resources: 2, last_success_at: OLD, former_home: false },
    ]
    const view = describeCoverageCard(c, R_NOW)
    const former = view.rows.filter((r) => r.label === 'us-east-1')
    expect(former).toHaveLength(1)
    expect(former[0]).toMatchObject({ formerHome: true, status: { key: 'no_longer', label: 'No longer scanned' } })
    expect(former[0].details).not.toContain('Not scanned now')
    expect(view.rows.find((r) => r.label === 'eu-west-1')?.status?.key).toBe('not_scanned_now')
    // PR 3c's former-home note stays, with its count, next to the C-1/C-2 note.
    expect(view.notes.map((n) => n.key)).toEqual(['earlier-scan', 'former-home'])
    expect(view.notes[1].parts[0]).toMatch(/^4 resources in us-east-1 are from earlier scans\./)
  })

  it('only the former home in earlier_regions: no other region is relabelled', () => {
    const c = tab12Coverage()
    const before = describeCoverageCard(tab12Coverage(), R_NOW)
    c.earlier_regions = [{ region: 'us-east-1', resources: 4, last_success_at: OLD, former_home: true }]
    const view = describeCoverageCard(c, R_NOW)
    expect(view.rows).toEqual(before.rows)
    expect(view.notes).toEqual([{ key: 'earlier-scan', tone: 'info', parts: [`${EARLIER_SCAN_COPY.noteTitle} ${EARLIER_SCAN_COPY.noteBody}`] }, ...before.notes])
  })

  it('FD-4: each region\'s count is earlier_regions[].resources; a region with none from an earlier scan has no count, no note, no C-4', () => {
    const c = killed()
    c.earlier_regions = [
      { region: 'eu-west-1', resources: 3, last_success_at: OLD, former_home: false },
      { region: 'sa-east-1', resources: 1, last_success_at: null, former_home: false },
    ]
    const rows = describeCoverageCard(c, R_NOW).rows
    expect(rows.find((r) => r.label === 'eu-west-1')).toMatchObject({ resources: 3, resourcesNote: 'from an earlier scan' })
    expect(rows.find((r) => r.label === 'sa-east-1')).toMatchObject({ resources: 1, resourcesNote: 'from an earlier scan' })
    // ap-south-1 recorded ok earlier, holds only S3 now: "Not scanned now", no count from an earlier scan.
    c.region_status = c.region_status.map((r: any) => (r.region === 'ap-south-1' ? { ...r, status: 'ok', last_success_at: OLD } : r))
    c.regions = c.regions.concat([{ region: 'ap-south-1', count: 2 }])
    const ap = describeCoverageCard(c, R_NOW).rows.find((r) => r.label === 'ap-south-1')
    expect(ap).toEqual({ key: 'region-ap-south-1', kind: 'region', label: 'ap-south-1', home: false, resources: null, resourcesNote: undefined, status: { key: 'not_scanned_now', label: 'Not scanned now' }, lastFull: { iso: OLD }, details: null })
  })

  it('the other pages\' region lines (servicesTruth) count the not-scanned-now rows as from an earlier scan', () => {
    expect(regionGaps(killed(), R_NOW)?.find((g) => g.key === 'earlier')?.short).toBe('2 regions from an earlier scan')
  })

  it('without earlier_regions, or with multi_region on: byte-identical to today', () => {
    expect(describeCoverageCard({ ...tab5(), earlier_regions: [] }, R_NOW)).toEqual(describeCoverageCard(tab5(), R_NOW))
    const on = flaggedCoverage(docExample('all_checked'))
    const onView = describeCoverageCard(on, R_NOW)
    expect(describeCoverageCard({ ...on, earlier_regions: killed().earlier_regions }, R_NOW)).toEqual(onView)
    for (const s of APPROVED) expect(allText(onView)).not.toContain(s)
    for (const s of APPROVED) expect(allText(describeCoverageCard(tab5(), R_NOW))).not.toContain(s)
  })
})

describe('the legacy strip: C-1, C-2, C-3, C-6, C-7', () => {
  it('one group of the other regions, "Not scanned now", C-7 details, C-6 legend, C-1 + C-2 note', () => {
    const view = describeRegionCoverage(killed(), R_NOW)!
    const group = view.rows.find((r) => r.key === 'not-scanned')!
    expect(group).toMatchObject({ status: 'Not scanned now', details: [EARLIER_SCAN_COPY.groupDetail], regions: ['ap-south-1', 'eu-west-1', 'us-west-2'] })
    expect(view.rows.filter((r) => r.label === 'eu-west-1')).toEqual([])
    expect(view.legend.find((l) => l.key === 'not_scanned')).toEqual({ key: 'not_scanned', label: 'Not scanned now', text: 'resources listed here are from an earlier scan' })
    expect(view.notes.find((n) => n.key === 'home-only')).toEqual({ key: 'home-only', tone: 'info', title: EARLIER_SCAN_COPY.noteTitle, parts: [EARLIER_SCAN_COPY.noteBody] })
  })

  it('the former home keeps its own row there', () => {
    const c = tab12Coverage()
    c.earlier_regions = [{ region: 'us-east-1', resources: 4, last_success_at: OLD, former_home: true }]
    const view = describeRegionCoverage(c, R_NOW)!
    expect(view.rows.filter((r) => r.label === 'us-east-1')).toHaveLength(1)
    expect(view.rows.find((r) => r.key === 'not-scanned')?.regions).toEqual(['ap-south-1', 'eu-west-1'])
  })

  it('without earlier_regions: byte-identical to today', () => {
    const today = describeRegionCoverage(tab5(), R_NOW)
    expect(describeRegionCoverage({ ...tab5(), earlier_regions: [] }, R_NOW)).toEqual(today)
    for (const s of APPROVED) expect(allText(today)).not.toContain(s)
  })
})

describe('C-8: the Region filter option', () => {
  it('an earlier region; never the home or the former home; others unchanged', () => {
    const earlier = ['eu-west-1', 'us-east-1']
    expect(regionOptionLabel('eu-west-1', 3, 'us-west-2', 'us-east-1', earlier)).toBe('eu-west-1 (3) · from an earlier scan')
    expect(regionOptionLabel('us-east-1', 6, 'us-west-2', 'us-east-1', earlier)).toBe('us-east-1, no longer scanned (6)')
    expect(regionOptionLabel('us-west-2', 5, 'us-west-2', 'us-east-1', ['us-west-2'])).toBe('us-west-2, home (5)')
    expect(regionOptionLabel('global', 2, 'us-west-2', null, earlier)).toBe('global, CloudFront (2)')
    expect(regionOptionLabel('eu-west-1', 3, 'us-west-2')).toBe('eu-west-1 (3)')
  })
})

describe('D5 / FD-3: the All resources header', () => {
  const page = { services: [], pagination: { page: 1, limit: 50, total: 18, total_pages: 1, has_more: false }, counts: { needs_attention: 2, no_flagged_issues: 12, from_earlier_scan: 4 } } as any
  it('unfiltered, earlier-scan rows listed: the counts (they leave them out); the pager keeps the listed total', () => {
    expect(listHeaderCount(page, DEFAULT_FILTERS, true)).toEqual({ total: 14, fromEarlierScan: 0 })
  })
  it('FD-3, any filter: the listed total and its earlier-scan part, from the same answer (never the counts)', () => {
    const eu = { ...page, pagination: { ...page.pagination, total: 5 }, counts: { needs_attention: 0, no_flagged_issues: 0, from_earlier_scan: 5 } }
    // The reviewer's repro: Region = an earlier region lists 5 rows; never "0 resources matching".
    expect(listHeaderCount(eu, { ...DEFAULT_FILTERS, region: 'eu-west-1' }, true)).toEqual({ total: 5, fromEarlierScan: 5 })
    expect(listHeaderCount(page, { ...DEFAULT_FILTERS, show: 'needs_attention' }, true)).toEqual({ total: 18, fromEarlierScan: 4 })
    expect(listHeaderCount(page, { ...DEFAULT_FILTERS, show: 'unowned' }, true)).toEqual({ total: 18, fromEarlierScan: 4 })
    expect(listHeaderCount(page, { ...DEFAULT_FILTERS, search: 'db' }, false)).toEqual({ total: 18, fromEarlierScan: 4 })
  })
  it('otherwise the listed total, exactly as before; no field means 0; no page, no number', () => {
    const plain = { ...page, counts: { needs_attention: 2, no_flagged_issues: 12 } }
    expect(listHeaderCount(plain, DEFAULT_FILTERS, false)).toEqual({ total: 18, fromEarlierScan: 0 })
    expect(listHeaderCount(plain, { ...DEFAULT_FILTERS, show: 'needs_attention' }, false)).toEqual({ total: 18, fromEarlierScan: 0 })
    expect(listHeaderCount(null, DEFAULT_FILTERS, true)).toBeUndefined()
  })
  it('the suffix: " · {k} from an earlier scan", nothing at 0', () => {
    expect(fromEarlierScanSuffix(1)).toBe(' · 1 from an earlier scan')
    expect(fromEarlierScanSuffix(1200)).toBe(' · 1,200 from an earlier scan')
    expect(fromEarlierScanSuffix(0)).toBe('')
  })
})

describe('FD-2: stored setting on, effective setting off (coverage.multi_region_setting), no earlier-scan rows', () => {
  it('the gate is the exact condition, never inferred from region rows', () => {
    expect(isStoredOnEffectiveOff(formerlyOn())).toBe(true)
    expect(showsOffPresentation(formerlyOn())).toBe(true)
    expect(showsEarlierScanCopy(formerlyOn())).toBe(false)
    // Stored off, effective on (multi_region present), never on (no field): not this state.
    expect(isStoredOnEffectiveOff({ ...formerlyOn(), multi_region_setting: { stored: false, effective: false } })).toBe(false)
    expect(isStoredOnEffectiveOff({ ...formerlyOn(), multi_region_setting: { stored: true, effective: true } })).toBe(false)
    const on = flaggedCoverage(docExample('all_checked'))
    expect(isStoredOnEffectiveOff({ ...on, multi_region_setting: { stored: true, effective: false } })).toBe(false)
    const plain = formerlyOn(); delete plain.multi_region_setting
    expect(isStoredOnEffectiveOff(plain)).toBe(false)
    expect(showsOffPresentation(plain)).toBe(false)
    expect(isStoredOnEffectiveOff(null)).toBe(false)
  })

  it('Services strip and Connect note: C-1 and only C-2\'s S3 sentence; never "until multi-region scanning reaches your account"', () => {
    expect(homeRegionOnlyNote(formerlyOn())).toEqual({ title: EARLIER_SCAN_COPY.noteTitle, body: 'S3 buckets are still checked in every region.' })
    expect(offNoteBody(formerlyOn())).toBe(EARLIER_SCAN_COPY.noteBodyS3Only)
    const note = describeCoverage(formerlyOn(), R_NOW).notes.find((n) => n.key === 'home-only')
    expect(note).toMatchObject({ title: EARLIER_SCAN_COPY.noteTitle, body: EARLIER_SCAN_COPY.noteBodyS3Only })
    expect(allText(describeCoverage(formerlyOn(), R_NOW))).not.toContain(UNTIL_REACHES)
    expect(allText(describeCoverage(formerlyOn(), R_NOW))).not.toContain('from an earlier scan')
  })

  it('the card: C-1 note with the S3 sentence only; the formerly scanned region "Not scanned now" with no count, never "Complete"', () => {
    const view = describeCoverageCard(formerlyOn(), R_NOW)
    expect(view.notes[0]).toEqual({ key: 'earlier-scan', tone: 'info', parts: [`${EARLIER_SCAN_COPY.noteTitle} ${EARLIER_SCAN_COPY.noteBodyS3Only}`] })
    const eu = view.rows.find((r) => r.label === 'eu-west-1')!
    expect(eu).toEqual({ key: 'region-eu-west-1', kind: 'region', label: 'eu-west-1', home: false, resources: null, resourcesNote: undefined, status: { key: 'not_scanned_now', label: 'Not scanned now' }, lastFull: { iso: OLD }, details: null })
    expect(view.rows.filter((r) => !r.home).some((r) => r.status?.key === 'complete')).toBe(false)
    // The home row and the never-scanned group are as for the same workspace without the field.
    const base = formerlyOn(); delete base.multi_region_setting
    const before = describeCoverageCard(base, R_NOW)
    expect(view.rows[0]).toEqual(before.rows[0])
    expect(view.rows.find((r) => r.key === 'not-scanned')).toEqual(before.rows.find((r) => r.key === 'not-scanned'))
    expect(before.rows.find((r) => r.label === 'eu-west-1')?.status?.key).toBe('complete')
    expect(allText(view)).not.toContain(UNTIL_REACHES)
    expect(allText(view)).not.toContain(EARLIER_SCAN_COPY.rowDetails)
    expect(allText(view.notes)).not.toContain('Resources in your other regions are from an earlier scan')
    // C-6 speaks of resources listed from an earlier scan: none are, so no C-6 legend entry.
    expect(view.legend.map((l) => l.key)).not.toContain('not_scanned_now')
    expect(allText(view)).not.toContain(EARLIER_SCAN_COPY.legend.text)
    expect(view.legend.length).toBeGreaterThan(0)
  })

  it('the legacy strip: one "Not scanned now" group with no C-7 (nothing from an earlier scan is listed), C-1 + the S3 sentence', () => {
    const view = describeRegionCoverage(formerlyOn(), R_NOW)!
    expect(view.rows.find((r) => r.key === 'not-scanned')).toMatchObject({ status: 'Not scanned now', details: [], regions: ['ap-south-1', 'eu-west-1', 'us-west-2'] })
    expect(view.rows.filter((r) => r.label === 'eu-west-1')).toEqual([])
    expect(view.notes.find((n) => n.key === 'home-only')).toEqual({ key: 'home-only', tone: 'info', title: EARLIER_SCAN_COPY.noteTitle, parts: [EARLIER_SCAN_COPY.noteBodyS3Only] })
    expect(allText(view.rows.filter((r) => !r.home))).not.toContain('Complete')
    expect(allText(view)).not.toContain(EARLIER_SCAN_COPY.groupDetail)
    expect(allText(view)).not.toContain(UNTIL_REACHES)
    // No C-6 (nothing listed from an earlier scan), and never "Not scanned yet" beside a "Not scanned now" group.
    expect(view.legend.map((l) => l.key)).not.toContain('not_scanned')
    expect(allText(view)).not.toContain(EARLIER_SCAN_COPY.legend.text)
  })

  it('with earlier-scan rows too: C-2 whole (the existing state, unchanged by the field)', () => {
    const both = { ...killed(), multi_region_setting: { stored: true, effective: false } }
    expect(homeRegionOnlyNote(both)).toEqual({ title: EARLIER_SCAN_COPY.noteTitle, body: EARLIER_SCAN_COPY.noteBody })
    expect(describeCoverageCard(both, R_NOW)).toEqual(describeCoverageCard(killed(), R_NOW))
    expect(describeRegionCoverage(both, R_NOW)).toEqual(describeRegionCoverage(killed(), R_NOW))
  })

  it('stored off, effective on and never on: byte-identical to today', () => {
    const base = formerlyOn(); delete base.multi_region_setting
    const storedOff = { ...base, multi_region_setting: { stored: false, effective: false } }
    for (const c of [base, storedOff]) {
      expect(describeCoverageCard(c, R_NOW)).toEqual(describeCoverageCard(base, R_NOW))
      expect(describeCoverage(c, R_NOW)).toEqual(describeCoverage(base, R_NOW))
      expect(describeRegionCoverage(c, R_NOW)).toEqual(describeRegionCoverage(base, R_NOW))
      expect(homeRegionOnlyNote(c)).toBe(HOME_REGION_ONLY_NOTE)
    }
    // Never on: the shipped presentation, "Complete" from the earlier result included (no field, nothing inferred).
    expect(describeCoverageCard(base, R_NOW).rows.find((r) => r.label === 'eu-west-1')?.status?.key).toBe('complete')
    const on = flaggedCoverage(docExample('all_checked'))
    expect(describeCoverageCard({ ...on, multi_region_setting: { stored: true, effective: false } }, R_NOW)).toEqual(describeCoverageCard(on, R_NOW))
  })
})

describe('OD-5: client counts skip findings from an earlier scan (Infrastructure)', () => {
  it('accountFindingCounts leaves marked findings out', () => {
    const f = (o: Record<string, unknown>) => ({ id: String(Math.random()), status: 'active', derived_status: 'active', disposition: null, severity: 'high', ...o }) as any
    const data = [f({ severity: 'critical' }), f({ severity: 'high', from_earlier_scan: true }), f({ severity: 'high' })]
    expect(accountFindingCounts({ status: 'ready', data })).toEqual({ critical: 1, high: 1, medium: 0, low: 0 })
  })
})

describe('Fix round 1 follow-up (item 3): the legacy strip headline counts only regions scanned now', () => {
  const view = (c: any) => describeRegionCoverage(c, R_NOW)!
  const withoutField = (c: any) => { const b = structuredClone(c); delete b.multi_region_setting; return b }

  it('OFF with earlier-scan rows (killed): eu-west-1 recorded ok by an earlier scan is not counted as checked', () => {
    const c = killed()
    expect(regionCounts(c).checked).toBe(2)
    const v = view(c)
    expect(v.headline).toBe('1 of 4 enabled regions checked')
    expect(v.headlineSub!.startsWith('· us-east-1 (home)')).toBe(true)
    expect(v.counts).toMatchObject({ checked: 1, withGaps: 0 })
  })

  it('OFF, formerly-on workspace with no earlier-scan rows (FD-2): the same', () => {
    const v = view(formerlyOn())
    expect(v.headline).toBe('1 of 4 enabled regions checked')
    expect(v.headlineSub!.startsWith('· us-east-1 (home)')).toBe(true)
  })

  it('OFF: gaps an earlier scan recorded in another region are not counted; the home region\'s own are', () => {
    const c = formerlyOn()
    c.region_status = c.region_status.map((r: any) => (r.region === 'eu-west-1' ? { ...r, status: 'failed', last_error_code: 'AccessDenied' } : r))
    expect(regionCounts(c)).toMatchObject({ checked: 2, withGaps: 1 })
    expect(view(c).headline).toBe('1 of 4 enabled regions checked')
    const homeFailed = formerlyOn()
    homeFailed.region_status = homeFailed.region_status.map((r: any) => (r.home ? { ...r, status: 'failed', last_error_code: 'AccessDenied' } : r))
    expect(view(homeFailed).headline).toBe(`${regionCounts({ ...homeFailed, region_status: homeFailed.region_status.filter((r: any) => r.home) }).checked} of 4 enabled regions checked · 1 with gaps`)
  })

  it('OFF: the former home region (its own row) is not counted as checked either', () => {
    const c = killed()
    c.account.previous_home_region = 'eu-west-1'
    c.earlier_regions[0].former_home = true
    expect(view(c).headline).toBe('1 of 4 enabled regions checked')
  })

  it('every other workspace: the headline, its sub-line and the counts are exactly regionCounts, as before', () => {
    const base = withoutField(formerlyOn()) // stored off or never on: no field, no earlier_regions
    const flagless = [tab5(), tab5('failed'), base]
    for (const c of flagless) {
      const rc = regionCounts(c)
      const v = view(c)
      expect(v.counts).toEqual(rc)
      expect(v.headline).toBe(`${rc.checked} of ${rc.enabled} enabled regions checked${rc.withGaps > 0 ? ` · ${rc.withGaps} with gaps` : ''}`)
    }
    // eu-west-1 recorded ok, with no OFF presentation: still counted, still "including".
    expect(view(base).headline).toBe('2 of 4 enabled regions checked')
    expect(view(base).headlineSub!.startsWith('· including us-east-1 (home)')).toBe(true)
    // The stored setting off with the effective one off is not the FD-2 state: unchanged.
    const storedOff = { ...base, multi_region_setting: { stored: false, effective: false } }
    expect(view(storedOff)).toEqual(view(base))
  })
})

