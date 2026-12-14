/**
 * PR-4 (multi-region default-on readiness): resolved coverage truth, built from the LOCKED round-4.2 package
 * (pr4-mock-r421 + proposed42.ts). Fixtures: __fixtures__/pr4-coverage-truth.ts (fixtures42.ts verbatim).
 * The sentence table is the Main board's table A, as rendered on the locked canvas (__fixtures__/pr4-sentence-table.json).
 *
 * Covers: the shared Resource Explorer sentence (D7 "A+"), D6 grouping, resource types (R4-N1, Q4), founder 2a
 * on every placement, the switch-off window (R4-L3, R41-L1, R41-N1), the multi-region Dashboard clause, the
 * header link (R4-N4), and the accepted risks that must stay as they are.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import type { ServicesCoverage } from '@/lib/services/aws-services.service'
import {
  describeCoverage, explorerSwitchOffWindow, homeExplorerGap, homeScanWriter, knownTypes,
  RE_ONLY_TYPES, RE_RECONCILED_TYPE_NAMES, RESOURCE_EXPLORER_UNATTRIBUTED_KEY, resourceExplorerFirstClause,
  resourceExplorerNoViewText, resourceExplorerOffText, resourceExplorerSentence, resourceExplorerThrottledText, warningNotes,
} from '../coverage'
import {
  describeCoverageCard, describeNotChecked, explorerGroupable, LEGEND_TEXT, partialText, REDESIGN_COPY, servicesExplorerNotes,
  type PanelRow,
} from '../redesignModel'
import { describeRegionCoverage } from '../regionCoverage'
import { describeOverview } from '../../infrastructure/overview/overviewModel'
import {
  HOME_REGION_PARTLY_CHECKED, partlyCheckedLink, regionPartialSentence, REGIONS_PARTLY_CHECKED_LEAD, SOME_REGIONS_PARTLY_CHECKED,
} from '../../dashboard/regionPartial'
import { scanCoverageRows } from '../../dashboard/scanCoverage'
import { THIS_ACCOUNT_ONLY } from '../../costs/cost-display'
import * as F from './__fixtures__/pr4-coverage-truth'

const NOW = Date.parse('2026-12-14T13:30:00Z')
const TABLE = JSON.parse(readFileSync(join(process.cwd(), 'app/(app)/services/__tests__/__fixtures__/pr4-sentence-table.json'), 'utf8')) as string[][]
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
const NO_INDEX = 'resource_explorer_no_index'
const NO_VIEW = 'resource_explorer_no_view'
const THROTTLED = 'resource_explorer_throttled'
const DENIED = 'resource_explorer_denied'
const RE_CODES = [NO_INDEX, NO_VIEW, DENIED, THROTTLED, 'resource_explorer_failed']

// ── Placement helpers (the live builders, as each page calls them) ──
const card = (c: ServicesCoverage) => describeCoverageCard(c, NOW)
const homeRow = (c: ServicesCoverage) => card(c).rows.find((r) => r.kind === 'region' && r.home)!
const row = (c: ServicesCoverage, key: string) => card(c).rows.find((r) => r.key === key)!
const notChecked = (c: ServicesCoverage) => describeNotChecked(c, undefined, NOW, []).lines
const overview = (c: ServicesCoverage) => describeOverview({
  coverage: { status: 'ready', data: c }, stats: { status: 'loading' }, attention: { status: 'loading' }, accountFindings: { status: 'loading' },
  costSummary: { status: 'loading' }, savings: { status: 'loading' }, inTabWarnings: [], regionsLinkAvailable: true,
} as unknown as Parameters<typeof describeOverview>[0], NOW)
const infraNotes = (c: ServicesCoverage) => overview(c).checked.warnings
const inventoryChip = (c: ServicesCoverage) => overview(c).checked.rows.find((r) => r.key === 'inventory')!.chip
const CONSOLIDATED = { provenance: 'actual', data: { total: 1 }, scope: { kind: 'cost_explorer', consolidatedBilling: true, linkedAccountCount: 3 } }
const dashRow = (c: ServicesCoverage, consolidated = false) => scanCoverageRows({
  coverage: c, securityReason: null, resourceScanCompleted: true, resourceComplianceError: false,
  costSource: consolidated ? 'AWS Cost Explorer' : null, costSpend: consolidated ? CONSOLIDATED : undefined, intelligence: { loading: false, components: undefined },
} as unknown as Parameters<typeof scanCoverageRows>[0]).find((r) => r.key === 'resources')!
const legacy = (c: ServicesCoverage) => describeRegionCoverage(c, NOW, [], servicesExplorerNotes(c))!

/**
 * Review L-1 / N-3: a flag-off workspace (rolled back, no earlier_regions) still listing a STALE non-home row from an
 * old multi-region scan: partial, a Resource Explorer failure code, 6 resources stored. The newest (home-only) job's
 * types must not be named for it, nor the plan line.
 */
function withStaleRow(base: ServicesCoverage): ServicesCoverage {
  const c = clone(base)
  c.region_status = c.region_status!.map((r) => r.region !== 'eu-west-1' ? r
    : { ...r, status: 'partial', last_error_code: THROTTLED, stale: true, last_scan_finished_at: F.OLD, last_success_at: F.OLD })
  c.regions = [...c.regions, { region: 'eu-west-1', count: 6 }]
  return c
}
const STALE_TYPE_FREE = resourceExplorerSentence(THROTTLED, 'eu-west-1', null, 6)!

// ── Locked sentences (the shared sentence for a home region, from the builder table above) ──
const PAID_NO_VIEW_23 = "Resource Explorer has no default view in us-east-1, so some resource types (such as ECS, VPC and DynamoDB) weren't listed. Everything else was listed, but DevControl can't confirm when EC2 instances, RDS databases, load balancers or Lambda functions there are deleted, so deleted ones may still appear with their last-known status. Resources previously discovered through Resource Explorer may also still appear with their last-known status."
const FREE_NO_INDEX_4 = "Resource Explorer isn't turned on in us-east-1, so some resource types (such as ECS, VPC and DynamoDB) weren't listed. Your plan doesn't list those types either way. Everything else was listed, but DevControl can't confirm when EC2 instances or RDS databases there are deleted, so deleted ones may still appear with their last-known status."
const FREE_NO_INDEX_0 = "Resource Explorer isn't turned on in us-east-1, so some resource types (such as ECS, VPC and DynamoDB) weren't listed. Your plan doesn't list those types either way. Everything else was listed."
const DASH_4A = "Your home region was partly checked. Resource Explorer doesn't have a default view in us-east-1, so some resource types (such as ECS, VPC and DynamoDB) couldn't be listed there, and deleted EC2 instances, RDS databases, load balancers or Lambda functions there may still appear with their last-known status. Other checks still ran normally."

describe('A · the shared sentence: the locked table A, cell by cell', () => {
  const codeRows = TABLE.filter((r) => RE_CODES.includes(r[0]))
  const groupRows = TABLE.filter((r) => r[0].endsWith('group (2+ regions)'))

  it('the table has the 5 codes and the 2 group rows', () => {
    expect(codeRows.map((r) => r[0])).toEqual([NO_INDEX, NO_VIEW, DENIED, THROTTLED, 'resource_explorer_failed'])
    expect(groupRows).toHaveLength(2)
  })

  it.each(codeRows.map((r) => [r[0], r] as const))('%s: today unchanged; paid 5, Free 5, paid 0, types unknown 5', (code, r) => {
    expect(partialText(code, 'eu-west-2')).toBe(r[1])
    expect(resourceExplorerSentence(code, 'eu-west-2', F.PAID_TYPES, 5)).toBe(r[2])
    expect(resourceExplorerSentence(code, 'eu-west-2', F.FREE_TYPES, 5)).toBe(r[3])
    expect(resourceExplorerSentence(code, 'eu-west-2', F.PAID_TYPES, 0)).toBe(r[4])
    expect(resourceExplorerSentence(code, 'eu-west-2', null, 5)).toBe(r[5])
    // The first clause is the approved sentence's, verbatim (today's sentence starts with it).
    expect(r[1].startsWith(resourceExplorerFirstClause(code, 'eu-west-2')!)).toBe(true)
    expect(r[2].startsWith(resourceExplorerFirstClause(code, 'eu-west-2')!)).toBe(true)
  })

  it.each(groupRows.map((r) => [r[0].replace('group (2+ regions)', ''), r] as const))('%s group: paid and Free, "these regions", 0 resources', (code, r) => {
    expect(resourceExplorerSentence(code, 'these regions', F.PAID_TYPES, 0)).toBe(r[2])
    expect(resourceExplorerSentence(code, 'these regions', F.FREE_TYPES, 0)).toBe(r[3])
  })

  it('founder Q4: an empty type list is not known: the type-free fallback, never the plan line', () => {
    for (const r of codeRows) {
      expect(resourceExplorerSentence(r[0], 'eu-west-2', [], 5)).toBe(r[5])
      expect(resourceExplorerSentence(r[0], 'eu-west-2', [], 0)).not.toContain("Your plan doesn't list")
    }
    expect(knownTypes([])).toBeNull()
    expect(knownTypes(undefined)).toBeNull()
  })

  it('types that name no reconciled type: "some resources" (EBS, S3, CloudFront never named), plan line kept', () => {
    const s = resourceExplorerSentence(NO_VIEW, 'eu-west-2', ['ebs', 's3', 'cloudfront'], 5)!
    expect(s).toContain("can't confirm when some resources there are deleted")
    expect(s).toContain(" Your plan doesn't list those types either way.")
    expect(s).not.toMatch(/EBS|S3|CloudFront/)
  })

  it('never an empty or broken type list, never fabricated types', () => {
    for (const types of [null, [], F.FREE_TYPES, F.PAID_TYPES, ['ec2'], ['lambda', 'sqs'], ['s3']]) {
      for (const code of RE_CODES) {
        for (const n of [0, 1, 5]) {
          const s = resourceExplorerSentence(code, 'eu-west-2', types, n)!
          expect(s).not.toMatch(/when {2}| , | or there|when there|\bundefined\b|\bnull\b/)
        }
      }
    }
    expect(resourceExplorerSentence(NO_VIEW, 'eu-west-2', ['ec2'], 5)).toContain('when EC2 instances there are deleted')
    expect(resourceExplorerSentence(NO_VIEW, 'eu-west-2', ['lambda', 'sqs'], 5)).toContain('when Lambda functions there are deleted')
  })

  it('a code that is not a Resource Explorer code has no shared sentence', () => {
    expect(resourceExplorerSentence('discovery_listing_truncated', 'eu-west-2', F.PAID_TYPES, 5)).toBeNull()
    expect(resourceExplorerSentence(null, 'eu-west-2', F.PAID_TYPES, 5)).toBeNull()
  })

  it('condition 1: the five approved functions keep their exact output', () => {
    expect(resourceExplorerOffText('eu-west-2')).toBe(TABLE[0][1])
    expect(resourceExplorerNoViewText('eu-west-2')).toBe(TABLE[1][1])
    expect(resourceExplorerThrottledText('eu-west-2')).toBe(TABLE[3][1])
  })

  it('the type lists equal the backend constants (resourceExplorer.service.ts)', () => {
    const src = readFileSync(join(process.cwd(), 'backend/src/services/resourceExplorer.service.ts'), 'utf8')
    const valuesOf = (name: string) => {
      const body = src.slice(src.indexOf(`export const ${name}`)).split('};')[0]
      return [...body.matchAll(/:\s*'([a-z0-9-]+)'/g)].map((m) => m[1])
    }
    expect(RE_RECONCILED_TYPE_NAMES.map(([t]) => t)).toEqual(valuesOf('DEEP_MONITORED_CFN_TYPES'))
    expect([...RE_ONLY_TYPES]).toEqual(valuesOf('GENERIC_CFN_TYPE_MAP'))
  })
})

describe('B · D6 grouping (Services card, multi-region)', () => {
  const groupOf = (c: ServicesCoverage, code: string) => card(c).rows.find((r) => r.key === `re-${code}`)

  it('board 1: the 12 zero-resource no-view regions are one group; home and the 4 with resources keep their rows', () => {
    const g = groupOf(F.founder, NO_VIEW)!
    expect(g).toMatchObject({
      kind: 'group', label: '12 regions partly checked · Resource Explorer has no default view', regionsLabel: 'Regions where Resource Explorer has no default view',
      resources: 0, status: { key: 'partial', label: 'Partial' }, details: TABLE[6][2],
    })
    expect(g.regions).toEqual(F.founder.multi_region.regions.filter((r: { error_code: string | null }) => r.error_code === NO_VIEW).map((r: { region: string }) => r.region))
    expect(g.regionOptIn).toBeUndefined()
    expect(g.details).not.toContain('deleted')
    const regionRows = card(F.founder).rows.filter((r) => r.kind === 'region').map((r) => r.label)
    expect(regionRows).toEqual(['us-east-1', 'ap-southeast-1', 'eu-west-1', 'us-east-2', 'us-west-2'])
  })

  it('board 3a: every rule on one paid scan', () => {
    const rows = card(F.mixed).rows
    const g = groupOf(F.mixed, NO_VIEW)!
    expect(g.regions).toEqual(['ap-east-1', 'ap-northeast-1', 'ap-south-1', 'eu-north-1', 'sa-east-1'])
    expect(g.regionOptIn).toEqual(['ap-east-1'])
    expect(g.label).toBe('5 regions partly checked · Resource Explorer has no default view')
    // A lone no-index region is its own row (2+ rule); no no-index group.
    expect(groupOf(F.mixed, NO_INDEX)).toBeUndefined()
    expect(row(F.mixed, 'region-ca-central-1').details).toBe(resourceExplorerSentence(NO_INDEX, 'ca-central-1', F.PAID_TYPES, 0))
    // Resources -> own row with the deletion line; throttled with 4 -> "couldn't confirm this time"; denied with 0 -> no deletion line.
    expect(row(F.mixed, 'region-eu-west-1').details).toBe("Resource Explorer has no default view in eu-west-1, so some resource types (such as ECS, VPC and DynamoDB) weren't listed. Everything else was listed, but DevControl can't confirm when EC2 instances, RDS databases, load balancers or Lambda functions there are deleted, so deleted ones may still appear with their last-known status. Resources previously discovered through Resource Explorer may also still appear with their last-known status.")
    expect(row(F.mixed, 'region-us-west-2').details).toBe("AWS was busy and limited our Resource Explorer requests in us-west-2, so some resource types (such as ECS, VPC and DynamoDB) weren't listed this time. Everything else was listed, but DevControl couldn't confirm this time when EC2 instances, RDS databases, load balancers or Lambda functions there were deleted, so deleted ones may still appear with their last-known status. Resources previously discovered through Resource Explorer may also still appear with their last-known status. The next scan tries again.")
    expect(row(F.mixed, 'region-eu-central-1').details).toBe("AWS refused DevControl's access to Resource Explorer in eu-central-1, so some resource types (such as ECS, VPC and DynamoDB) weren't listed. Everything else was listed.")
    // Written by an earlier scan: never grouped, names no types (H-1).
    expect(row(F.mixed, 'region-eu-west-3').details).toBe("Resource Explorer isn't turned on in eu-west-3, so some resource types (such as ECS, VPC and DynamoDB) weren't listed. Everything else was listed, but DevControl can't confirm when some resources there are deleted, so deleted ones may still appear with their last-known status.")
    // Order: own rows, then the Resource Explorer group, then the existing groups (the clean empty region unchanged).
    expect(rows.map((r) => r.key)).toEqual(['region-us-east-1', 'region-ca-central-1', 'region-eu-central-1', 'region-eu-west-1', 'region-eu-west-3', 'region-us-west-2', `re-${NO_VIEW}`, 'empty', 'not-enabled'])
    expect(row(F.mixed, 'empty')).toMatchObject({ label: '1 region checked · no resources', details: REDESIGN_COPY.emptyDetails })
  })

  it('board 2a/2b/2c: Free first scan (running and finished) and an empty account; home never grouped', () => {
    const g = groupOf(F.freeFirstRunning, NO_INDEX)!
    expect(g.regions).toHaveLength(5)
    expect(g.details).toBe(TABLE[5][3])
    expect(homeRow(F.freeFirstRunning).details).toBe(resourceExplorerSentence(NO_INDEX, 'us-east-1', F.FREE_TYPES, 3))
    expect(homeRow(F.freeFirstRunning).details).toContain('EC2 instances or RDS databases')
    expect(groupOf(F.freeFirstDone, NO_INDEX)!.regions).toHaveLength(15)
    expect(row(F.freeFirstDone, 'region-us-west-2').details).toBe(resourceExplorerSentence(NO_INDEX, 'us-west-2', F.FREE_TYPES, 2))
    expect(homeRow(F.freeEmpty).details).toBe(FREE_NO_INDEX_0)
    expect(groupOf(F.freeEmpty, NO_INDEX)!.regions).not.toContain('us-east-1')
  })

  it('board 3b: the failed scan\'s zero no-view regions group; earlier-scan regions stay individual and name no types', () => {
    expect(groupOf(F.failedNewest, NO_VIEW)!.regions).toEqual(['ap-northeast-1', 'ap-northeast-2', 'ap-south-1', 'ca-central-1', 'eu-central-1'])
    expect(row(F.failedNewest, 'region-ap-northeast-3').details).toBe("Resource Explorer has no default view in ap-northeast-3, so some resource types (such as ECS, VPC and DynamoDB) weren't listed. Everything else was listed.")
    expect(row(F.failedNewest, 'region-us-west-1').details).toContain("can't confirm when some resources there are deleted")
    expect(card(F.failedNewest).notes.map((n) => n.key)).toContain('latest-failed')
  })

  it('board 3c (founder 1a): no stale condition: the group stays; the stale notes and the old time stay', () => {
    const g = groupOf(F.stopped, NO_VIEW)!
    expect(g.regions).toHaveLength(12)
    expect(g.lastFull).toEqual({ iso: '2026-12-12T06:00:20.000Z' })
    expect(card(F.stopped).notes.filter((n) => n.key.startsWith('stale-'))).toHaveLength(17)
  })

  it('eligibility: each condition alone keeps a region out of a group', () => {
    const base = F.noView('eu-west-1')
    expect(explorerGroupable(base)).toBe(true)
    expect(explorerGroupable(F.noView('eu-west-1', 0, { result_of: 'running_scan' }))).toBe(true)
    expect(explorerGroupable(F.noView('eu-west-1', 0, { stale: true }))).toBe(true)
    for (const o of [{ home: true }, { state: 'checked' }, { error_code: THROTTLED }, { error_code: DENIED }, { error_code: 'discovery_listing_truncated' },
      { resources: 1 }, { resources: null }, { resources_from: 'earlier_success' }, { result_of: 'earlier_scan' }, { result_of: null }]) {
      expect(explorerGroupable({ ...base, ...o })).toBe(false)
    }
  })

  it('minimum size: one region of a code is its own row; two make a group', () => {
    const one = F.coverage([F.region('us-east-1', { home: true }), F.noIndex('eu-west-1'), F.noView('eu-west-2')], F.PAID_TYPES)
    expect(card(one).rows.some((r) => r.key.startsWith('re-'))).toBe(false)
    const two = F.coverage([F.region('us-east-1', { home: true }), F.noIndex('eu-west-1'), F.noIndex('eu-west-2'), F.noView('eu-west-3')], F.PAID_TYPES)
    expect(card(two).rows.map((r) => r.key)).toEqual(['region-us-east-1', 'region-eu-west-3', `re-${NO_INDEX}`, 'not-enabled'])
  })

  it('both codes group separately, no-index first', () => {
    const c = F.coverage([F.region('us-east-1', { home: true }), F.noIndex('eu-west-1'), F.noIndex('eu-west-2'), F.noView('eu-west-3'), F.noView('sa-east-1')], F.PAID_TYPES)
    expect(card(c).rows.filter((r) => r.key.startsWith('re-')).map((r) => r.label)).toEqual([
      "2 regions partly checked · Resource Explorer isn't turned on", '2 regions partly checked · Resource Explorer has no default view'])
    expect(card(c).rows.find((r) => r.key === `re-${NO_INDEX}`)!.regionsLabel).toBe("Regions where Resource Explorer isn't turned on")
  })
})

describe('C · founder 2a (flag off): the home row the scan said was partly listed', () => {
  const FIRES: [string, ServicesCoverage][] = [['4a', F.offPaid], ['4b', F.offFree], ['4c', F.offFreeEmpty], ['4f', F.offPaidRunning], ['4g', F.offPaidFailedOther], ['4i', F.offEu]]

  it.each(FIRES)('%s fires', (_k, c) => expect(homeExplorerGap(c)).not.toBeNull())

  it('4a: Services Partial + the sentence + Partial in the legend; Not checked and Infrastructure notes; amber chip; Dashboard; header', () => {
    const h = homeRow(F.offPaid)
    expect(h.status).toEqual({ key: 'partial', label: LEGEND_TEXT.partial.label })
    expect(h.details).toBe(PAID_NO_VIEW_23)
    expect(card(F.offPaid).legend.map((l) => l.key)).toEqual(['partial', 'not_scanned', 'not_enabled'])
    expect(card(F.offPaid).legend[0]).toEqual({ key: 'partial', ...LEGEND_TEXT.partial })
    expect(notChecked(F.offPaid).find((l) => l.key === 'warning-resource-explorer-no-view')!.text).toBe(PAID_NO_VIEW_23)
    expect(infraNotes(F.offPaid)).toContainEqual({ key: 'warning-resource-explorer-no-view', text: PAID_NO_VIEW_23 })
    const chipToday = { text: inventoryChip(F.offPaid).text }
    expect(inventoryChip(F.offPaid)).toEqual({ ...chipToday, tone: 'warn' })
    const d = dashRow(F.offPaid)
    expect(d).toMatchObject({ status: 'partial', lines: [DASH_4A], link: { href: '/services#region-coverage', label: 'See regions' } })
    expect(partlyCheckedLink(F.offPaid)).toEqual({ href: '/services#region-coverage', label: 'Home region partly checked' })
  })

  it('4a inventory chip: same text as without 2a (tone only)', () => {
    const noGap = clone(F.offPaid)
    noGap.last_scan!.warnings = []
    noGap.last_completed_scan!.warnings = []
    expect(homeExplorerGap(noGap)).toBeNull()
    expect(inventoryChip(noGap).tone).toBe('ok')
    expect(inventoryChip(F.offPaid).text).toBe(inventoryChip(noGap).text)
  })

  it('4b Free 4: the Free deletion list and the plan line', () => {
    expect(homeRow(F.offFree).details).toBe(FREE_NO_INDEX_4)
    expect(dashRow(F.offFree).lines).toEqual(["Your home region was partly checked. Resource Explorer isn't turned on in us-east-1, so some resource types (such as ECS, VPC and DynamoDB) couldn't be listed there, and deleted EC2 instances or RDS databases there may still appear with their last-known status. Other checks still ran normally."])
  })

  it('4c nothing listed: "Everything else was listed.", no deletion clause anywhere', () => {
    expect(homeRow(F.offFreeEmpty).details).toBe(FREE_NO_INDEX_0)
    expect(dashRow(F.offFreeEmpty).lines).toEqual(["Your home region was partly checked. Resource Explorer isn't turned on in us-east-1, so some resource types (such as ECS, VPC and DynamoDB) couldn't be listed there. Other checks still ran normally."])
  })

  it('4f running, home not reached: the last completed scan wrote home; Scanning on Services; Dashboard keeps "Other checks…"; notes empty (R4-L6)', () => {
    expect(homeScanWriter(F.offPaidRunning)).toMatchObject({ job: F.offPaidRunning.last_completed_scan, completed: true })
    expect(homeRow(F.offPaidRunning).status!.key).toBe('scanning')
    expect(dashRow(F.offPaidRunning).lines).toEqual([DASH_4A])
    expect(inventoryChip(F.offPaidRunning).tone).toBe('warn')
    expect(notChecked(F.offPaidRunning).filter((l) => l.key.startsWith('warning-resource-explorer'))).toEqual([])
  })

  it('4g the newest scan wrote home, then failed: still Partial; no "Other checks still ran normally."', () => {
    expect(homeScanWriter(F.offPaidFailedOther)).toMatchObject({ job: F.offPaidFailedOther.last_scan, completed: false })
    expect(homeRow(F.offPaidFailedOther).status!.key).toBe('partial')
    expect(dashRow(F.offPaidFailedOther).lines).toEqual([DASH_4A.replace(' Other checks still ran normally.', '')])
  })

  it('4i the region comes from the API', () => {
    expect(homeRow(F.offEu).details).toBe(resourceExplorerSentence(NO_INDEX, 'eu-west-1', F.PAID_TYPES, 7))
    expect(dashRow(F.offEu).lines[0]).toContain("Resource Explorer isn't turned on in eu-west-1,")
    expect(JSON.stringify(dashRow(F.offEu))).not.toContain('us-east-1')
  })

  it('consolidated bill: " · this account only" kept after the 2a sentence (R3-N2)', () => {
    expect(dashRow(F.offPaid, true).lines).toEqual([`${DASH_4A}${THIS_ACCOUNT_ONLY}`])
  })

  describe('does not fire', () => {
    const variant = (f: (c: ServicesCoverage) => void, base: ServicesCoverage = F.offPaid) => { const c = clone(base); f(c); return c }
    const home = (c: ServicesCoverage) => c.region_status!.find((r) => r.home)!
    const CASES: [string, ServicesCoverage][] = [
      ['flag on (4j)', F.mrHomeNoView],
      ['flag on, the scan has reached only home so far', variant((c) => { c.multi_region = clone(F.mrHomeNoView.multi_region) })],
      ['4d: a failure code on the home row (already Partial)', F.homeOnly('us-east-1', THROTTLED, 9, F.PAID_TYPES)],
      ['4h: the scan checked other regions', F.offAfterOn],
      ['4h-2: the scan checked other regions', F.offAfterOnHomeFail],
      ['home status partial', variant((c) => { home(c).status = 'partial' })],
      ['home row with a code', variant((c) => { home(c).last_error_code = 'discovery_listing_truncated' })],
      ['no steady code in the writer\'s warnings', variant((c) => { c.last_scan!.warnings = []; c.last_completed_scan!.warnings = [] })],
      ['the writer has only a failure code', variant((c) => { c.last_scan!.warnings = [THROTTLED]; c.last_completed_scan!.warnings = [THROTTLED] })],
      ['home finished before both scans', variant((c) => { home(c).last_scan_finished_at = '2026-12-13T00:00:00.000Z' })],
      ['R4-L2: home finished after the job completed', variant((c) => { home(c).last_scan_finished_at = '2026-12-14T12:30:00.000Z' })],
      ['the last completed scan has no start time (4f)', variant((c) => { c.last_completed_scan!.started_at = null }, F.offPaidRunning)],
      ['no home row', variant((c) => { c.region_status = c.region_status!.filter((r) => !r.home) })],
      ['no region list', variant((c) => { c.region_status = [] })],
    ]
    it.each(CASES)('%s', (_k, c) => {
      expect(homeExplorerGap(c)).toBeNull()
      expect(partlyCheckedLink(c)?.label).not.toBe(HOME_REGION_PARTLY_CHECKED)
      // No 2a Partial: a Partial home row here comes only from the existing rules (a failure code, flag on, or the job warnings with no region list).
      const h = card(c).rows.find((r) => r.kind === 'region' && r.home)
      const row = c.region_status?.find((r) => r.home)
      if (h?.status?.key === 'partial') expect(!!c.multi_region || row?.status === 'partial' || !row).toBe(true)
    })

    it('4h/4h-2 home rows keep their status (Complete / Partial from the failure code)', () => {
      expect(homeRow(F.offAfterOn).status!.key).toBe('complete')
      expect(homeRow(F.offAfterOnHomeFail).status!.key).toBe('partial')
    })
  })

  it('R4-N1: types come from the scan that wrote the home row', () => {
    // The last completed scan wrote home (newest still running): its types, not the newest job's.
    const running = clone(F.offPaidRunning)
    running.resource_types = [...F.FREE_TYPES]
    expect(homeExplorerGap(running)!.types).toEqual(F.PAID_TYPES)
    expect(dashRow(running).lines[0]).toContain('EC2 instances, RDS databases, load balancers or Lambda functions')
    // The newest job wrote home: the top-level types, not the last completed job's.
    const newest = clone(F.offPaidFailedOther)
    newest.last_completed_scan!.resource_types = [...F.FREE_TYPES]
    expect(homeExplorerGap(newest)!.types).toEqual(F.PAID_TYPES)
  })

  it('review L-1: a stale flag-off partial row names no types and shows no plan line (its scan is not the newest)', () => {
    expect(STALE_TYPE_FREE).toBe("AWS was busy and limited our Resource Explorer requests in eu-west-1, so some resource types (such as ECS, VPC and DynamoDB) weren't listed this time. Everything else was listed, but DevControl couldn't confirm this time when some resources there were deleted, so deleted ones may still appear with their last-known status. The next scan tries again.")
    const paid = row(withStaleRow(F.offPaid), 'region-eu-west-1')
    expect(paid).toMatchObject({ status: { key: 'partial' }, resources: 6, details: STALE_TYPE_FREE })
    const free = row(withStaleRow(F.offFree), 'region-eu-west-1')
    expect(free.details).toBe(STALE_TYPE_FREE)
    for (const d of [paid.details, free.details]) {
      expect(d).not.toMatch(/EC2|RDS|load balancers|Lambda/)
      expect(d).not.toContain("Your plan doesn't list")
      expect(d).not.toContain('previously discovered')
    }
    // Control: the same row NOT stale is the newest job's, so its types are named (Free: and the plan line).
    const fresh = clone(withStaleRow(F.offFree))
    fresh.region_status!.find((r) => r.region === 'eu-west-1')!.stale = false
    expect(row(fresh, 'region-eu-west-1').details).toBe(resourceExplorerSentence(THROTTLED, 'eu-west-1', F.FREE_TYPES, 6))
    expect(row(fresh, 'region-eu-west-1').details).toContain("Your plan doesn't list those types either way.")
  })

  it('review N-2: a home row finishing exactly at the job\'s started_at was written by that job (lower bound inclusive)', () => {
    const c: ServicesCoverage = clone(F.offPaid)
    const home = c.region_status!.find((r) => r.home)!
    home.last_scan_finished_at = c.last_scan!.started_at
    expect(homeScanWriter(c)).toMatchObject({ job: c.last_scan, completed: true })
    expect(homeExplorerGap(c)).toEqual({ code: NO_VIEW, types: F.PAID_TYPES, completed: true })
    expect(homeRow(c).status!.key).toBe('partial')
    // One millisecond earlier is outside both jobs (they start at the same time here).
    const before = clone(c)
    before.region_status!.find((r) => r.home)!.last_scan_finished_at = new Date(Date.parse(c.last_scan!.started_at!) - 1).toISOString()
    expect(homeScanWriter(before)).toBeNull()
  })

  it('founder Q4: an empty list from the API is not known: type-free card sentence, no plan line; no Dashboard deletion clause', () => {
    const c = clone(F.offPaid)
    c.resource_types = []
    c.last_completed_scan!.resource_types = []
    expect(homeExplorerGap(c)!.types).toBeNull()
    expect(homeRow(c).details).toBe("Resource Explorer has no default view in us-east-1, so some resource types (such as ECS, VPC and DynamoDB) weren't listed. Everything else was listed, but DevControl can't confirm when some resources there are deleted, so deleted ones may still appear with their last-known status.")
    expect(dashRow(c).lines).toEqual(["Your home region was partly checked. Resource Explorer doesn't have a default view in us-east-1, so some resource types (such as ECS, VPC and DynamoDB) couldn't be listed there. Other checks still ran normally."])
  })
})

describe('D · the switch-off window (R4-L3 = 1a, R41-L1 = A, R41-N1)', () => {
  const reNotes = (lines: { key: string }[]) => lines.filter((l) => l.key.includes('resource-explorer'))

  it('the window: flag off AND the newest job checked other regions', () => {
    expect(explorerSwitchOffWindow(F.offAfterOn)).toBe(true)
    expect(explorerSwitchOffWindow(F.offAfterOnHomeFail)).toBe(true)
    for (const c of [F.offPaid, F.offPaidRunning, F.offPaidFailedOther, F.offEu, F.founder, F.mixed]) expect(explorerSwitchOffWindow(c)).toBe(false)
  })

  it('4h: one region-neutral note (verbatim, no deletion clause, its own key) on Services "Not checked" and Infrastructure', () => {
    const svc = notChecked(F.offAfterOn)
    expect(reNotes(svc)).toEqual([{ key: `warning-${RESOURCE_EXPLORER_UNATTRIBUTED_KEY}`, text: REDESIGN_COPY.unattributed }])
    const infra = infraNotes(F.offAfterOn)
    expect(reNotes(infra)).toEqual([{ key: `warning-${RESOURCE_EXPLORER_UNATTRIBUTED_KEY}`, text: REDESIGN_COPY.unattributed }])
    expect(JSON.stringify([svc, infra])).not.toMatch(/Resource Explorer[^"]* in us-east-1/)
    // The card's us-west-2 row keeps its own sentence (the shared wording); the home row stays Complete (no 2a).
    expect(row(F.offAfterOn, 'region-us-west-2').details).toBe(resourceExplorerSentence(THROTTLED, 'us-west-2', F.PAID_TYPES, 0))
    expect(homeRow(F.offAfterOn).status!.key).toBe('complete')
  })

  it('4h-2: the throttle the home row carries keeps its home sentence; the rest is the one neutral note', () => {
    const home = resourceExplorerSentence(THROTTLED, 'us-east-1', F.PAID_TYPES, 23)!
    expect(home).toContain('The next scan tries again.')
    expect(home).toContain("couldn't confirm this time")
    const svc = notChecked(F.offAfterOnHomeFail)
    expect(reNotes(svc)).toEqual([
      { key: `warning-${RESOURCE_EXPLORER_UNATTRIBUTED_KEY}`, text: REDESIGN_COPY.unattributed },
      { key: 'warning-resource-explorer-throttled', text: home },
    ])
    expect(reNotes(infraNotes(F.offAfterOnHomeFail))).toEqual([
      { key: `warning-${RESOURCE_EXPLORER_UNATTRIBUTED_KEY}`, text: REDESIGN_COPY.unattributed },
      { key: 'warning-resource-explorer-throttled', text: home },
    ])
  })

  it('the neutral sentence is REDESIGN_COPY.unattributed itself (never retyped)', () => {
    expect(servicesExplorerNotes(F.offAfterOn).neutral).toBe(REDESIGN_COPY.unattributed)
  })

  it('a home-only scan ends the window (completed or running)', () => {
    const after = clone(F.offAfterOn)
    const done = { status: 'completed', started_at: '2026-12-14T18:00:00.000Z', completed_at: '2026-12-14T18:00:20.000Z', warnings: [NO_VIEW] }
    after.last_scan = done
    after.last_completed_scan = { ...done, completed_at: done.completed_at, resource_types: F.PAID_TYPES }
    after.region_status!.find((r: { home?: boolean }) => r.home)!.last_scan_finished_at = '2026-12-14T18:00:10.000Z'
    expect(explorerSwitchOffWindow(after)).toBe(false)
    expect(reNotes(notChecked(after))).toEqual([{ key: 'warning-resource-explorer-no-view', text: PAID_NO_VIEW_23 }])
    const running = clone(F.offAfterOn)
    running.last_scan = { status: 'running', started_at: '2026-12-14T18:00:00.000Z', completed_at: null, warnings: [] }
    expect(explorerSwitchOffWindow(running)).toBe(false)
  })

  it('warningNotes: no code lost; one neutral note at the first neutral code; a steady code is never home-carried', () => {
    const ctx = { types: F.PAID_TYPES, resources: 3, window: true, homeCode: null, neutral: REDESIGN_COPY.unattributed }
    const all = warningNotes(RE_CODES, [], 'us-east-1', ctx)
    expect(all).toEqual([{ key: RESOURCE_EXPLORER_UNATTRIBUTED_KEY, tone: 'warn', body: REDESIGN_COPY.unattributed }])
    const homeFailed = warningNotes(RE_CODES, [], 'us-east-1', { ...ctx, homeCode: 'resource_explorer_failed' })
    expect(homeFailed.map((n) => n.key)).toEqual([RESOURCE_EXPLORER_UNATTRIBUTED_KEY, 'resource-explorer-failed'])
    expect(warningNotes([NO_VIEW], [], 'us-east-1', { ...ctx, homeCode: NO_VIEW }).map((n) => n.key)).toEqual([RESOURCE_EXPLORER_UNATTRIBUTED_KEY])
    // Other codes keep their notes inside the window; the generic line for an unknown code stays.
    expect(warningNotes([NO_VIEW, 'discovery_listing_truncated', 'some_new_code'], [], 'us-east-1', ctx).map((n) => n.key))
      .toEqual(['listing-truncated', RESOURCE_EXPLORER_UNATTRIBUTED_KEY, 'unknown-warning'])
    // Outside the window each code has its own note and key, in the existing order.
    expect(warningNotes(RE_CODES, [], 'us-east-1', { ...ctx, window: false }).map((n) => n.key))
      .toEqual(['resource-explorer-off', 'resource-explorer-no-view', 'resource-explorer-denied', 'resource-explorer-throttled', 'resource-explorer-failed'])
  })

  it('condition 1: without the opt-in context, warningNotes is exactly as before (inside the window too)', () => {
    expect(warningNotes([NO_VIEW, THROTTLED], [], 'us-east-1').map((n) => n.body)).toEqual([resourceExplorerNoViewText('us-east-1'), resourceExplorerThrottledText('us-east-1')])
  })
})

describe('E · the older panel (not live): one shared wording source (founder Q3 = YES)', () => {
  const body = (v: ReturnType<typeof legacy>) => v.notes.map((n) => ({ key: n.key, text: n.parts.join('') }))

  it('4e: the note is the shared sentence', () => {
    expect(body(legacy(F.offPaid))).toContainEqual({ key: 'warning-resource-explorer-no-view', text: PAID_NO_VIEW_23 })
  })

  it('4h: one neutral note; a non-home row\'s failure code is worded by the shared builder', () => {
    const v = body(legacy(F.offAfterOn))
    expect(v.filter((n) => n.key.includes('resource-explorer'))).toEqual([{ key: `warning-${RESOURCE_EXPLORER_UNATTRIBUTED_KEY}`, text: REDESIGN_COPY.unattributed }])
    expect(v).toContainEqual({ key: 'status-us-west-2', text: resourceExplorerSentence(THROTTLED, 'us-west-2', F.PAID_TYPES, 0) })
    const usw2 = legacy(F.offAfterOn).rows.find((r) => r.key === 'region-us-west-2')!
    expect(usw2.details.join('')).toContain(resourceExplorerSentence(THROTTLED, 'us-west-2', F.PAID_TYPES, 0)!)
  })

  it('4h-2: the home row\'s throttle note is its own status note (said once); the rest is the one neutral note', () => {
    const v = body(legacy(F.offAfterOnHomeFail))
    expect(v.filter((n) => n.text === resourceExplorerSentence(THROTTLED, 'us-east-1', F.PAID_TYPES, 23))).toEqual([{ key: 'status-us-east-1', text: resourceExplorerSentence(THROTTLED, 'us-east-1', F.PAID_TYPES, 23) }])
    expect(v.filter((n) => n.text === REDESIGN_COPY.unattributed)).toHaveLength(1)
    expect(v.map((n) => n.key)).not.toContain('warning-resource-explorer-throttled')
  })

  it('review N-3: a stale non-home row names no types; the same row not stale names the newest job\'s', () => {
    const stale = legacy(withStaleRow(F.offFree)).rows.find((r) => r.key === 'region-eu-west-1')!
    expect(stale.details.join('')).toContain(STALE_TYPE_FREE)
    expect(stale.details.join('')).not.toContain("Your plan doesn't list")
    const freshCov = clone(withStaleRow(F.offFree))
    freshCov.region_status!.find((r) => r.region === 'eu-west-1')!.stale = false
    const fresh = legacy(freshCov).rows.find((r) => r.key === 'region-eu-west-1')!
    expect(fresh.details.join('')).toContain(resourceExplorerSentence(THROTTLED, 'eu-west-1', F.FREE_TYPES, 6)!)
  })

  it('the S-1 rule still holds with the shared wording: no note pins another region\'s failure code on home', () => {
    const v = body(legacy(F.offAfterOn))
    expect(JSON.stringify(v)).not.toMatch(/(AWS was busy|Resource Explorer)[^"]* in us-east-1/)
  })
})

describe('F · Dashboard (multi-region) and the header link', () => {
  it('a counted no-view region with resources adds the one type-free clause (mixed: eu-west-1 has 6; board 5)', () => {
    // The warnings list is incomplete here (failure regions), so the existing sentence has no numbers ("in some regions").
    expect(regionPartialSentence(F.mixed)).toBe("Some regions were partly checked. Resource Explorer doesn't have a default view in some regions, so some resource types (such as ECS, VPC and DynamoDB) couldn't be listed there, and some deleted resources there may still appear with their last-known status. Other checks still ran normally.")
  })

  it.each([['founder (no-view regions hold 0)', F.founder], ['new Free (no index only)', F.freeFirstDone], ['newest scan failed', F.failedNewest]] as const)('%s: unchanged', (_k, c) => {
    expect(regionPartialSentence(c)).not.toContain('deleted')
  })

  it('the multi-region sentence names only the no-default-view case (accepted risk)', () => {
    expect(regionPartialSentence(F.freeFirstDone)).toBe(REGIONS_PARTLY_CHECKED_LEAD)
  })

  it('the header link: multi-region "Some regions partly checked"; flag off under 2a "Home region partly checked"; else none', () => {
    expect(partlyCheckedLink(F.founder)).toEqual({ href: '/services#region-coverage', label: SOME_REGIONS_PARTLY_CHECKED })
    expect(partlyCheckedLink(F.offPaid)).toEqual({ href: '/services#region-coverage', label: HOME_REGION_PARTLY_CHECKED })
    expect(partlyCheckedLink(F.offAfterOn)).toBeNull()
    expect(partlyCheckedLink(undefined)).toBeNull()
  })
})

describe('G · accepted risks, preserved as they are', () => {
  it('R2-N2: a region whose listed resources are only S3 / EBS still gets the deletion line', () => {
    const c = F.coverage([F.region('us-east-1', { home: true }), F.noView('eu-west-1', 2)], ['ebs', 's3', 'ec2'])
    expect(row(c, 'region-eu-west-1').details).toContain("can't confirm when EC2 instances there are deleted")
  })

  it('R4-L4: a flag-off home Partial for another reason keeps "Some regions partly checked"', () => {
    expect(partlyCheckedLink(F.homeOnly('us-east-1', THROTTLED, 9, F.PAID_TYPES))?.label).toBe(SOME_REGIONS_PARTLY_CHECKED)
  })

  it('R4-L5: no plan line on the Free flag-off Dashboard (the Services card has it)', () => {
    expect(dashRow(F.offFree).lines[0]).not.toContain("Your plan doesn't list")
    expect(homeRow(F.offFree).details).toContain("Your plan doesn't list those types either way.")
  })

  it('R4-N5: a failed scan that wrote home with no warnings leaves home Complete', () => {
    const c = clone(F.offPaidFailedOther)
    c.last_scan!.warnings = []
    expect(homeExplorerGap(c)).toBeNull()
    expect(homeRow(c).status!.key).toBe('complete')
  })

  it('R42 item 5: in the switch-off window a no-view home reads Checked on the Dashboard and Infrastructure; Services shows the neutral warning', () => {
    expect(dashRow(F.offAfterOn).status).toBe('checked')
    expect(inventoryChip(F.offAfterOn).tone).toBe('ok')
    expect(notChecked(F.offAfterOn).map((l) => l.text)).toContain(REDESIGN_COPY.unattributed)
  })
})

describe('H · unchanged placements (by construction)', () => {
  it('Services "Not checked" (multi-region) still drops the job warning lines', () => {
    expect(notChecked(F.founder).some((l) => l.key.startsWith('warning-'))).toBe(false)
  })

  it('the Services unattributed card note is the approved sentence, unchanged', () => {
    const c = clone(F.founder)
    c.multi_region.region_warnings_unattributed = [NO_VIEW]
    expect(card(c).notes.find((n) => n.key === 'unattributed')!.parts).toEqual([REDESIGN_COPY.unattributed])
  })

  it('4j (flag on, home no view): home row and Infrastructure notes worded by the shared builder; chip tone unchanged', () => {
    const h: PanelRow = homeRow(F.mrHomeNoView)
    expect(h.details).toBe(resourceExplorerSentence(NO_VIEW, 'us-east-1', F.PAID_TYPES, 8))
    expect(infraNotes(F.mrHomeNoView)).toContainEqual({ key: 'warning-resource-explorer-no-view', text: resourceExplorerSentence(NO_VIEW, 'us-east-1', F.PAID_TYPES, 8) })
    expect(inventoryChip(F.mrHomeNoView).tone).toBe('ok')
  })

  it('Connect AWS passes no context: its notes (not rendered) are exactly as before', () => {
    expect(describeCoverage(F.offPaid, NOW).notes.map((n) => n.body)).toContain(resourceExplorerNoViewText('us-east-1'))
  })

  it('a non-Resource-Explorer partial code keeps its sentence (opt-in context or not)', () => {
    expect(partialText('discovery_listing_truncated', 'eu-west-1', { types: F.PAID_TYPES, resources: 3 })).toBe(partialText('discovery_listing_truncated', 'eu-west-1'))
  })
})
