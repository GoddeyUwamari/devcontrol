/**
 * Operational Health discovery states (Dec 3), model level: for ECS, EKS, DynamoDB and Aurora,
 * "What we monitor" says found, none found, partly checked or couldn't check from the home
 * region's Resource Explorer evidence, never "No … found" from zero rows alone. The banner, the
 * by-type cards and the table's empty state follow the same evidence; every other type is unchanged.
 */
import { describe, it, expect } from 'vitest'
import { bannerView, monitorView, typeCards, type MonitorRow } from '../operational-health/operationalHealthModel'
import { tableView } from '../operational-health/resourceTableModel'
import type { ExplorerEvidence, ExplorerGap } from '../operational-health/discoveryEvidence'
import type { CheckAgainRole } from '../operational-health/useCheckAgainRole'
import type { AlarmsData, Breakdown, PlanInfo, ResourcesData, SloState, Source, TableBlock } from '../operational-health/observabilityTypes'

const ZERO: Breakdown = {
  count: 0, measured: 0, passing: 0, needs_attention: 0, failing: 0, check_unknown: 0, check_failed: 0,
  neutral: 0, stopped: 0, no_activity: 0, not_enough_traffic: 0, not_measured: 0, outside_scope: 0,
  reporting: 0, no_telemetry: 0, unknown: 0,
}
function bd(over: Partial<Breakdown>): Breakdown {
  const b = { ...ZERO, ...over }
  b.neutral = b.stopped + b.no_activity + b.not_enough_traffic
  b.measured = b.passing + b.needs_attention + b.failing + b.check_unknown
  if (over.reporting === undefined) b.reporting = b.measured
  b.count = b.measured + b.neutral + b.not_measured + b.outside_scope
  return b
}
function sum(types: Record<string, Breakdown>): Breakdown {
  const f = { ...ZERO }
  for (const b of Object.values(types)) for (const k of Object.keys(f) as (keyof Breakdown)[]) f[k] += b[k]
  return f
}
function res(types: Record<string, Breakdown>, over: Record<string, unknown> = {}): Source<ResourcesData> {
  return {
    state: 'ok',
    data: {
      status: 'ok', region: 'us-east-1', account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete',
      checked_at: '2026-10-29T14:59:00.000Z', captured_at: '2026-10-29T14:59:00.000Z',
      inventory_capped: false, inventory_capped_reasons: [], type_breakdown: types, fleet_summary: sum(types), multi_region_effective: true, ...over,
    } as ResourcesData,
  }
}
const ALARMS: Source<AlarmsData> = {
  state: 'ok',
  data: { status: 'ok', reason: null, checked_at: '2026-10-29T14:59:00.000Z', region: 'us-east-1', in_alarm: [], in_alarm_complete: true, configured_count: 3, configured_count_complete: true, truncated: false },
}
const SLO: SloState = { state: 'plan_required' }
const SEE = { label: 'See plans', href: '/pricing' }
const PRO: PlanInfo = { status: 'known', tier: 'pro' }

const COMPLETE: ExplorerEvidence = { state: 'complete' }
const LOADING: ExplorerEvidence = { state: 'loading' }
const gapOf = (gap: ExplorerGap): ExplorerEvidence => ({ state: 'incomplete', gap })
const KNOWN_GAPS: ExplorerGap[] = ['no_index', 'no_view', 'denied', 'throttled', 'failed', 'truncated', 'home_not_checked']
const ALL_GAPS: ExplorerGap[] = [...KNOWN_GAPS, 'not_finished', 'unknown']

const rows = (r: Source<ResourcesData>, e: ExplorerEvidence, plan: PlanInfo = PRO, role?: CheckAgainRole): MonitorRow[] =>
  monitorView(r, ALARMS, SLO, plan, SEE, e, role).groups.flatMap((g) => g.rows)
const row = (r: Source<ResourcesData>, e: ExplorerEvidence, type: string, plan: PlanInfo = PRO, role?: CheckAgainRole) =>
  rows(r, e, plan, role).find((x) => x.key === `type:${type}`)!
const OWNER_FIX = 'Use Check again under Integrations > Manage AWS connection to see which permission checks fail.'
const MEMBER_FIX = 'Ask your workspace owner to use Check again under Integrations > Manage AWS connection to see which permission checks fail.'

const TYPES = [
  // ECS UI follow-up D4 (Dec 4): the fix sentence says "task counts and deployments".
  { type: 'ecs', plural: 'ECS services', signals: 'task counts and deployments' },
  // Review N-2 (Dec 4): EKS and DynamoDB in the same plain sentence form as Aurora.
  { type: 'eks', plural: 'EKS clusters', signals: 'cluster status and health issues' },
  { type: 'dynamodb', plural: 'DynamoDB tables', signals: 'system errors and throttled requests' },
  // Ruling 4: the fix sentence says "CPU and replica lag"; the row label keeps "CPU, replica lag".
  { type: 'aurora', plural: 'Aurora clusters', signals: 'CPU and replica lag' },
]
// The rest of the account: one passing EC2 instance (so the banner can be green).
const EC2 = bd({ passing: 1 })

describe.each(TYPES)('$type: the four discovery states', ({ type, plural, signals }) => {
  const none = res({ ec2: EC2 })
  const found = res({ ec2: EC2, [type]: bd({ passing: 2 }) })
  // EKS health truth (board 0 row 15, locked Dec 8): with EKS clusters listed, the row also says what isn't checked.
  const listed = (reason: string | null) => (type === 'eks' ? [reason, 'Node groups, workloads and application availability aren’t checked.'].filter(Boolean).join(' ') : reason)

  it('found: listed and the search complete → its existing state (Monitored), no discovery reason', () => {
    expect(row(found, COMPLETE, type)).toMatchObject({ state: 'monitored', stateText: 'Monitored', reason: listed(null) })
  })

  it('none found: no rows and the search complete → "No … found"', () => {
    expect(row(none, COMPLETE, type)).toMatchObject({ state: 'none_found', stateText: `No ${plural} found` })
  })

  it('REGRESSION: no rows, inventory_capped false, Resource Explorer with no default view → Couldn\'t check, not "No … found"', () => {
    const r = row(none, gapOf('no_view'), type)
    expect(r.state).toBe('couldnt_check')
    expect(r.stateText).toBe("Couldn't check")
    expect(r.stateText).not.toMatch(/found/)
    expect(r.reason).toBe(
      `Resource Explorer has no default view in us-east-1, so DevControl couldn't list ${plural} there. ` +
        `To fix this, create a default view for us-east-1 in the AWS Resource Explorer console. Scans after that list your ${plural} and check their ${signals}.`
    )
  })

  it('Resource Explorer not turned on → Couldn\'t check, naming the cause and the fix', () => {
    expect(row(none, gapOf('no_index'), type)).toMatchObject({
      state: 'couldnt_check',
      reason:
        `Resource Explorer isn't turned on in us-east-1, so DevControl couldn't list ${plural} there. ` +
        `To fix this, turn on Resource Explorer in us-east-1, with a default view there, in the AWS Resource Explorer console. Scans after that list your ${plural} and check their ${signals}.`,
    })
  })

  it('a failed, refused or throttled Resource Explorer call → Couldn\'t check, never none found', () => {
    expect(row(none, gapOf('failed'), type).reason).toBe(`Resource Explorer ran into an error in us-east-1, so DevControl couldn't list ${plural} there. The next scan tries again.`)
    expect(row(none, gapOf('throttled'), type).reason).toBe(`AWS was busy and limited our Resource Explorer requests in us-east-1, so DevControl couldn't list ${plural} there. The next scan tries again.`)
    expect(row(none, gapOf('denied'), type, PRO, 'owner').reason).toBe(
      `AWS refused DevControl's access to Resource Explorer in us-east-1, so DevControl couldn't list ${plural} there. ${OWNER_FIX}`
    )
  })

  describe('refused access: the fix follows who can use Check again (owner only, as on the Connect AWS page)', () => {
    const cause = `AWS refused DevControl's access to Resource Explorer in us-east-1`
    it('owner → "Use Check again …" (none listed and listed)', () => {
      expect(row(none, gapOf('denied'), type, PRO, 'owner').reason).toBe(`${cause}, so DevControl couldn't list ${plural} there. ${OWNER_FIX}`)
      expect(row(found, gapOf('denied'), type, PRO, 'owner')).toMatchObject({
        state: 'partly_checked',
        reason: listed(`${cause}, so the ${plural} listed may be incomplete or out of date. ${OWNER_FIX}`),
      })
    })
    it('member (not the owner) → "Ask your workspace owner to use Check again …"', () => {
      expect(row(none, gapOf('denied'), type, PRO, 'not_owner').reason).toBe(`${cause}, so DevControl couldn't list ${plural} there. ${MEMBER_FIX}`)
      expect(row(found, gapOf('denied'), type, PRO, 'not_owner').reason).toBe(listed(`${cause}, so the ${plural} listed may be incomplete or out of date. ${MEMBER_FIX}`))
    })
    it('unknown role, given or left out → the member wording, never the owner\'s', () => {
      for (const role of ['unknown', undefined] as const) {
        expect(row(none, gapOf('denied'), type, PRO, role).reason).toBe(`${cause}, so DevControl couldn't list ${plural} there. ${MEMBER_FIX}`)
        expect(row(found, gapOf('denied'), type, PRO, role).reason).toBe(listed(`${cause}, so the ${plural} listed may be incomplete or out of date. ${MEMBER_FIX}`))
      }
    })
    it('the role changes only the refused-access sentence', () => {
      for (const g of KNOWN_GAPS.filter((x) => x !== 'denied'))
        for (const r of [none, found])
          expect(row(r, gapOf(g), type, PRO, 'owner').reason).toBe(row(r, gapOf(g), type, PRO, 'not_owner').reason)
    })
  })

  it('scan cut-off: the home region not checked, or the scan not finished → Couldn\'t check, never none found', () => {
    expect(row(none, gapOf('home_not_checked'), type)).toMatchObject({ state: 'couldnt_check', reason: `us-east-1 couldn't be checked in the last scan, so DevControl couldn't list ${plural} there.` })
    expect(row(none, gapOf('truncated'), type)).toMatchObject({ state: 'couldnt_check', reason: `Resource Explorer's results for us-east-1 were cut off, so DevControl couldn't list ${plural} there.` })
    expect(row(none, gapOf('not_finished'), type)).toMatchObject({ state: 'couldnt_check', reason: "Discovery didn't finish, so we can't say none exist." })
  })

  it('missing or legacy evidence → Couldn\'t check (unknown), never none found', () => {
    expect(row(none, gapOf('unknown'), type)).toMatchObject({ state: 'couldnt_check', reason: "DevControl couldn't confirm what the last scan listed, so we can't say none exist." })
  })

  it('no rows: every gap is Couldn\'t check; not one says "No … found"', () => {
    for (const g of ALL_GAPS) expect(row(none, gapOf(g), type).state).toBe('couldnt_check')
  })

  it('partly checked: listed, and a known gap → Partly checked, saying the list may be incomplete, with the fix', () => {
    expect(row(found, gapOf('no_view'), type)).toMatchObject({
      state: 'partly_checked',
      stateText: 'Partly checked',
      reason: listed(
        `Resource Explorer has no default view in us-east-1, so the ${plural} listed may be incomplete or out of date. ` +
          `To fix this, create a default view for us-east-1 in the AWS Resource Explorer console. Scans after that list your ${plural} and check their ${signals}.`
      ),
    })
    for (const g of KNOWN_GAPS) expect(row(found, gapOf(g), type).state).toBe('partly_checked')
  })

  it('listed, no known gap (scan running or not confirmed) → its found state, as before', () => {
    expect(row(found, gapOf('not_finished'), type).state).toBe('monitored')
    expect(row(found, gapOf('unknown'), type).state).toBe('monitored')
    expect(row(found, LOADING, type).state).toBe('monitored')
  })

  it('listed with no activity and a known gap → Partly checked; listed but every check failed stays Couldn\'t check (checks failed)', () => {
    expect(row(res({ [type]: bd({ no_activity: 1 }) }), gapOf('failed'), type).state).toBe('partly_checked')
    expect(row(res({ [type]: bd({ check_unknown: 2, check_failed: 2 }) }), gapOf('failed'), type)).toMatchObject({ state: 'couldnt_check', reason: listed('The checks failed or were denied.') })
  })

  it('found only in another region while the home region has a known gap → Couldn\'t check here, naming the gap', () => {
    const elsewhere = res({ [type]: bd({ outside_scope: 1 }) })
    expect(row(elsewhere, gapOf('no_view'), type)).toMatchObject({ state: 'couldnt_check', reason: expect.stringContaining(`Resource Explorer has no default view in us-east-1, so DevControl couldn't list ${plural} there.`) })
    // Without a gap: the existing sentence.
    expect(row(elsewhere, COMPLETE, type)).toMatchObject({ state: 'couldnt_check', reason: listed('Found only outside the checked account or region.') })
  })

  it('the region named is the workspace\'s home region as the answer sent it, never a literal', () => {
    const elsewhere = res({ ec2: EC2 }, { region: 'eu-central-1' })
    const reason = row(elsewhere, gapOf('no_view'), type).reason!
    expect(reason).toContain('no default view in eu-central-1')
    expect(reason).toContain('create a default view for eu-central-1')
    expect(reason).not.toContain('us-east-1')
    expect(bannerView(elsewhere, ALARMS, gapOf('no_index'))!.lines[0]).toMatch(/listed in eu-central-1\.$/)
  })

  it('evidence still loading: no rows → Checking…, never none found', () => {
    expect(row(none, LOADING, type)).toMatchObject({ state: 'checking', stateText: 'Checking…' })
  })

  it('Free plan: "Not included in your plan" whatever the evidence', () => {
    for (const e of [COMPLETE, LOADING, gapOf('no_view'), gapOf('unknown')]) expect(row(none, e, type, { status: 'known', tier: 'free' }).state).toBe('not_in_plan')
  })
})

describe('every other type is unchanged by Resource Explorer evidence', () => {
  it('each row (state, text and reason) is the same under every evidence as under complete', () => {
    const account = res({ ec2: EC2, lambda: bd({ no_activity: 1 }), rds: bd({ outside_scope: 1 }), s3: bd({ not_measured: 2 }) })
    const others = (e: ExplorerEvidence) => rows(account, e).filter((x) => !['type:ecs', 'type:eks', 'type:dynamodb', 'type:aurora'].includes(x.key))
    const before = others(COMPLETE)
    expect(before.some((x) => x.state === 'none_found')).toBe(true) // e.g. EBS, load balancers, CloudFront
    for (const e of [LOADING, ...ALL_GAPS.map(gapOf)]) expect(others(e)).toEqual(before)
  })
})

describe('the banner', () => {
  const healthy = res({ ec2: EC2 })

  it('green only when the search is complete, or the plan doesn\'t list its types', () => {
    expect(bannerView(healthy, ALARMS, COMPLETE)!.kind).toBe('green')
    expect(bannerView(healthy, ALARMS, null)!.kind).toBe('green')
  })

  it('any gap → the neutral "can\'t confirm", naming the types and the region; never green', () => {
    for (const g of ALL_GAPS) {
      const b = bannerView(healthy, ALARMS, gapOf(g))!
      expect(b).toMatchObject({ kind: 'unconfirmed', tone: 'neutral', headline: "We can't confirm every resource was found" })
      expect(b.lines).toEqual(["1 of 1 measured resources are passing, but DevControl couldn't confirm that ECS, EKS, DynamoDB and Aurora were all listed in us-east-1."])
    }
  })

  it('evidence still loading: no banner yet (never a green that may flip)', () => {
    expect(bannerView(healthy, ALARMS, LOADING)).toBeNull()
  })

  it('issues still come first: a known problem is shown whatever the evidence', () => {
    expect(bannerView(res({ ec2: bd({ failing: 1 }) }), ALARMS, gapOf('no_view'))!.kind).toBe('issues')
  })
})

describe('by resource type', () => {
  it('a Resource Explorer type with a known gap says "Partly checked" first; its count and health stay', () => {
    const cards = typeCards(res({ ec2: EC2, ecs: bd({ passing: 2, needs_attention: 1 }) }), gapOf('no_view'))!
    expect(cards.find((c) => c.type === 'ecs')).toMatchObject({ title: 'ECS · 3', detail: 'Partly checked · 1 needs attention', pill: { text: '2 of 3 passing' } })
    expect(cards.find((c) => c.type === 'ec2')!.detail).toBeNull()
  })

  it('no known gap: no "Partly checked"', () => {
    for (const e of [COMPLETE, LOADING, gapOf('not_finished'), gapOf('unknown')]) {
      expect(typeCards(res({ ecs: bd({ passing: 2 }) }), e)!.find((c) => c.type === 'ecs')!.detail).toBeNull()
    }
  })
})

describe('the resource checks table', () => {
  const EMPTY: TableBlock = { query: { q: '', filter: 'all', page: 1, page_size: 25, order: 'status' }, rows: [], total: 0, pages: 0, facets: { all: 0, attention: 0, types: {} } }
  const ONE: TableBlock = {
    query: { q: '', filter: 'all', page: 1, page_size: 25, order: 'status' },
    rows: [{ resource_id: 'svc-1', resource_type: 'ecs', name: 'api', region: 'us-east-1', check_status: 'passing', unknown_reason: null, telemetry: 'reporting', activity: 'active', status_detail: null, last_seen: null, last_seen_source: null, metrics: [] }],
    total: 1, pages: 1, facets: { all: 1, attention: 0, types: { ecs: 1 } },
  }
  const Q = { q: '', filter: 'all', page: 1 }
  const view = (table: TableBlock, e: ExplorerEvidence | null) => tableView(res({}, { table }), Q, undefined, undefined, e)

  it('"No resources found in {region}." only when the search is complete (or not in the plan)', () => {
    expect(view(EMPTY, COMPLETE)).toMatchObject({ body: { kind: 'empty_inventory', text: 'No resources found in us-east-1.' } })
    expect(view(EMPTY, null)).toMatchObject({ body: { kind: 'empty_inventory', text: 'No resources found in us-east-1.' } })
    for (const g of ALL_GAPS) {
      expect(view(EMPTY, gapOf(g))).toMatchObject({
        body: { kind: 'empty_inventory', text: "No resources found yet. DevControl couldn't confirm that ECS, EKS, DynamoDB and Aurora were all listed in us-east-1, so some may be missing." },
      })
    }
    expect(view(EMPTY, LOADING)).toEqual({ state: 'loading', filters: [{ filter: 'all', label: 'All', count: 0, pressed: true }, { filter: 'attention', label: 'Needs attention', count: 0, pressed: false }], pager: null })
  })

  it('rows: still listed, with the "may be incomplete" caption while the search isn\'t confirmed', () => {
    const v = view(ONE, gapOf('no_view'))
    expect(v).toMatchObject({ state: 'ok', body: { kind: 'rows' } })
    expect(v.state === 'ok' && v.captions).toEqual(["This list may be incomplete: DevControl couldn't confirm that ECS, EKS, DynamoDB and Aurora were all listed in us-east-1."])
    const done = view(ONE, COMPLETE)
    expect(done.state === 'ok' && done.captions).toEqual([])
  })
})
