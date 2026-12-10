/**
 * EKS health truth UI, Operational Health table rows (founder lock Dec 8; review-logs/eks-health-truth/ui-mock, board 0
 * rows 1-7). The mock's fleet: home us-east-1 with 8 clusters, one cluster in us-west-2 and one in eu-west-1. Every row
 * must produce exactly the inputs ui-mock/mock-source/render.tsx fed the live components. The other-region rows read
 * backend fix round 5's own_region_result + eks (G1), as backend-fix-round-5.md §2 gives them for this fleet.
 * Founder amendment (Dec 9): they stay grouped at the END of the table (the server's order) and out of "Needs
 * attention" (the server's filter). Fixtures only: synthetic names, no AWS data.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { ObservabilityEks, ObservabilityMetric, ObservabilityOwnRegionResult, ObservabilityRow, ResourcesData, TableBlock } from '../operational-health/observabilityTypes'
import { FIRST_PAGE, rowView, statusView, tableView } from '../operational-health/resourceTableModel'
import { ResourceTable } from '../operational-health/ResourceTable'
import type { ExplorerEvidence } from '../operational-health/discoveryEvidence'

vi.hoisted(() => {
  // The mock's times are Eastern ("today, 8:21 PM EST").
  process.env.TZ = 'America/New_York'
})

const HOME = 'us-east-1'
const COMPLETE: ExplorerEvidence = { state: 'complete' }
/** Dec 7, 8:24 PM EST: three minutes after the sweep. */
const NOW = new Date('2026-12-08T01:24:00.000Z')
const SWEEP = '2026-12-08T01:21:00.000Z'
const DAY_BEFORE = '2026-12-07T01:21:00.000Z'

// ---------------------------------------------------------------- the mock's fleet (OH rows)

const issues = (n: number): ObservabilityMetric => ({ label: 'Health issues', value: n, statistic: null, window: 'current' })
const eks = (over: Partial<ObservabilityEks>): ObservabilityEks => ({
  lifecycle: 'active', health: 'passing', severity: null, couldnt_check_reason: null, issues: [], version: '1.31', ...over,
})

function cluster(name: string, over: Partial<ObservabilityRow>): ObservabilityRow {
  return {
    resource_id: name, resource_type: 'eks', name, region: HOME,
    check_status: 'passing', unknown_reason: null, telemetry: 'reporting', activity: null, status_detail: null,
    last_seen: SWEEP, last_seen_source: 'observation', metrics: [], counted_on_dashboard: true,
    ...over,
  }
}

/** An EKS row outside the home region: its own fields stay "outside region"; round 5 sends the real result beside them. */
const outside = (name: string, region: string, over: Partial<ObservabilityRow> = {}): ObservabilityRow =>
  cluster(name, { region, check_status: 'unknown', unknown_reason: 'outside_region', telemetry: 'unknown', last_seen: null, last_seen_source: null, counted_on_dashboard: false, ...over })
const own = (region: string, over: Partial<ObservabilityOwnRegionResult> = {}): ObservabilityOwnRegionResult => ({
  region, check_status: 'passing', unknown_reason: null, telemetry: 'reporting', activity: null, status_detail: null, last_seen: SWEEP, last_seen_source: 'observation', metrics: [issues(0)], ...over,
})
const elsewhere = (name: string, region: string, result: Partial<ObservabilityOwnRegionResult>, block: Partial<ObservabilityEks>): ObservabilityRow =>
  outside(name, region, { own_region_result: own(region, result), eks: eks(block) })

const FLEET: ObservabilityRow[] = [
  cluster('payments', { check_status: 'failing', metrics: [issues(1)], eks: eks({ health: 'needs_attention', severity: 'failing', issues: [{ code: 'IamRoleNotFound', severity: 'failing' }] }) }),
  cluster('batch-v2', { check_status: 'failing', metrics: [issues(1)], eks: eks({ lifecycle: 'creating', health: 'needs_attention', severity: 'failing', issues: [{ code: 'Ec2SubnetNotFound', severity: 'failing' }] }) }),
  // Two issues from AWS, one distinct code: the count is AWS's own (R7), never issues.length.
  cluster('reporting', { check_status: 'needs_attention', metrics: [issues(2)], eks: eks({ health: 'needs_attention', severity: 'needs_attention', issues: [{ code: 'Other', severity: null }] }) }),
  cluster('analytics', { check_status: 'unknown', unknown_reason: 'not_supported', telemetry: 'unknown', eks: eks({ health: 'couldnt_check', couldnt_check_reason: 'health_missing' }) }),
  elsewhere('dr-cluster', 'eu-west-1', { check_status: 'unknown', unknown_reason: 'access_denied', telemetry: 'unknown', last_seen: null, last_seen_source: null, metrics: [] }, { lifecycle: null, health: 'couldnt_check', couldnt_check_reason: 'describe_refused', version: null }),
  cluster('prod-api', { metrics: [issues(0)], eks: eks({}) }),
  elsewhere('prod', 'us-west-2', {}, { version: '1.30' }),
  cluster('staging-new', { check_status: 'stopped', telemetry: 'reporting', eks: eks({ lifecycle: 'creating', health: 'neutral', version: null }) }),
  // Being deleted, and AWS returned no health data: lifecycle first, never "Couldn't check".
  cluster('legacy-old', { check_status: 'stopped', eks: eks({ lifecycle: 'deleting', health: 'couldnt_check', couldnt_check_reason: 'health_missing' }) }),
  cluster('temp-test', { check_status: 'stopped', last_seen: DAY_BEFORE, eks: eks({ lifecycle: 'not_found', health: 'not_found', version: null }) }),
]

const ls = (relative: string) => ({ relative, local: 'today, 8:21 PM EST', title: 'Last status check' })

/** render.tsx's `rows`, in its order (the server orders the table; these are per-row values). */
const MOCK_ROWS = {
  payments: { status: { tone: 'danger', label: 'Failing', reason: 'AWS health issue: IamRoleNotFound' }, metric: 'Health issues 1 (current)', metricNote: null, lastSeen: ls('3 min ago') },
  'batch-v2': { status: { tone: 'danger', label: 'Failing', reason: 'AWS health issue: Ec2SubnetNotFound · Being created' }, metric: 'Health issues 1 (current)', metricNote: null, lastSeen: ls('3 min ago') },
  reporting: { status: { tone: 'warning', label: 'Needs attention', reason: 'AWS reported a health issue it labels Other' }, metric: 'Health issues 2 (current)', metricNote: null, lastSeen: ls('3 min ago') },
  analytics: { status: { tone: 'neutral', label: 'Unknown', reason: 'Couldn’t check: AWS returned no health data for this cluster' }, metric: null, metricNote: 'AWS returned no health data', lastSeen: ls('3 min ago') },
  'dr-cluster': { status: { tone: 'neutral', label: 'Unknown', reason: "Couldn't check: access denied · In eu-west-1, not counted in us-east-1 totals" }, metric: null, metricNote: null, lastSeen: null },
  'prod-api': { status: { tone: 'success', label: 'Passing', reason: null }, metric: 'Health issues 0 (current)', metricNote: null, lastSeen: ls('3 min ago') },
  prod: { status: { tone: 'success', label: 'Passing', reason: 'In us-west-2 · checked, not counted in us-east-1 totals' }, metric: 'Health issues 0 (current)', metricNote: null, lastSeen: ls('3 min ago') },
  'staging-new': { status: { tone: 'neutral', label: 'Creating', reason: 'EKS is creating this cluster' }, metric: null, metricNote: null, lastSeen: ls('3 min ago') },
  'legacy-old': { status: { tone: 'neutral', label: 'Being deleted', reason: 'EKS is deleting this cluster' }, metric: null, metricNote: null, lastSeen: ls('3 min ago') },
  'temp-test': { status: { tone: 'neutral', label: 'Deleted', reason: 'EKS no longer lists this cluster; it was probably deleted. The next scans remove it.' }, metric: null, metricNote: null },
} as const

const views = () => Object.fromEntries(FLEET.map((r, i) => [r.name, rowView(r, i, '1h', HOME, NOW)]))

describe('the mock fleet: model outputs equal render.tsx inputs (all 10 clusters)', () => {
  it.each(Object.keys(MOCK_ROWS) as Array<keyof typeof MOCK_ROWS>)('%s', (name) => {
    const v = views()[name]
    const want = MOCK_ROWS[name]
    expect({ name: v.name, id: v.id, type: v.type }).toEqual({ name, id: null, type: 'EKS' })
    expect(v.status).toEqual(want.status)
    expect(v.metric).toBe(want.metric)
    expect(v.metricNote).toBe(want.metricNote)
    if (!('lastSeen' in want)) return
    if (want.lastSeen === null) expect(v.lastSeen).toBeNull()
    else expect({ relative: v.lastSeen?.relative, local: v.lastSeen?.local, title: v.lastSeen?.title }).toEqual(want.lastSeen)
  })

  it('temp-test: last seen is the live format (render.tsx typed "1 day ago"; relativeTime says "1 d ago")', () => {
    expect(views()['temp-test'].lastSeen).toMatchObject({ relative: '1 d ago', title: 'Last status check' })
  })
})

// ---------------------------------------------------------------- board 0 rows 6-7: other-region clusters

describe('board 0 rows 6-7: a cluster in another region shows its real result (round 5 own_region_result)', () => {
  const v = (row: ObservabilityRow) => rowView(row, 0, '1h', HOME, NOW)

  it('row 6 (prod): Passing, "checked", its own Health issues and Last seen', () => {
    expect(v(FLEET.find((r) => r.name === 'prod')!)).toMatchObject({
      status: { label: 'Passing', reason: 'In us-west-2 · checked, not counted in us-east-1 totals', tone: 'success' },
      metric: 'Health issues 0 (current)', lastSeen: { relative: '3 min ago', title: 'Last status check' },
    })
  })

  it('row 7 (dr-cluster): keeps its couldn\'t-check reason, never "checked", neutral (in no count)', () => {
    const dr = v(FLEET.find((r) => r.name === 'dr-cluster')!)
    expect(dr.status).toEqual({ label: 'Unknown', reason: "Couldn't check: access denied · In eu-west-1, not counted in us-east-1 totals", tone: 'neutral' })
    expect(dr.status.reason).not.toContain('checked,')
  })

  it.each<[string, Partial<ObservabilityOwnRegionResult>, Partial<ObservabilityEks>, { label: string; reason: string; tone: string }, string | null, string | null]>([
    ['failing, named code', { check_status: 'failing', metrics: [issues(1)] }, { health: 'needs_attention', severity: 'failing', issues: [{ code: 'IamRoleNotFound', severity: 'failing' }] },
      { label: 'Failing', reason: 'AWS health issue: IamRoleNotFound · In us-west-2 · checked, not counted in us-east-1 totals', tone: 'danger' }, 'Health issues 1 (current)', null],
    ['Other', { check_status: 'needs_attention', metrics: [issues(2)] }, { health: 'needs_attention', severity: 'needs_attention', issues: [{ code: 'Other', severity: null }] },
      { label: 'Needs attention', reason: 'AWS reported a health issue it labels Other · In us-west-2 · checked, not counted in us-east-1 totals', tone: 'warning' }, 'Health issues 2 (current)', null],
    ['creating, no health data (lifecycle first)', { check_status: 'stopped', metrics: [] }, { lifecycle: 'creating', health: 'neutral' },
      { label: 'Creating', reason: 'EKS is creating this cluster · In us-west-2 · checked, not counted in us-east-1 totals', tone: 'neutral' }, null, null],
    ['deleted (not found)', { check_status: 'stopped', metrics: [] }, { lifecycle: 'not_found', health: 'not_found' },
      { label: 'Deleted', reason: 'EKS no longer lists this cluster; it was probably deleted. The next scans remove it. · In us-west-2 · checked, not counted in us-east-1 totals', tone: 'neutral' }, null, null],
    ['no health data from AWS (R7: "—" with its note, never 0)', { check_status: 'unknown', unknown_reason: 'not_supported', telemetry: 'unknown', metrics: [] }, { health: 'couldnt_check', couldnt_check_reason: 'health_missing' },
      { label: 'Unknown', reason: 'Couldn’t check: AWS returned no health data for this cluster · In us-west-2, not counted in us-east-1 totals', tone: 'neutral' }, null, 'AWS returned no health data'],
    ['throttled', { check_status: 'unknown', unknown_reason: 'throttled', telemetry: 'unknown', last_seen: null, metrics: [] }, { lifecycle: null, health: 'couldnt_check', couldnt_check_reason: 'describe_throttled' },
      { label: 'Unknown', reason: "Couldn't check: AWS throttled the request · In us-west-2, not counted in us-east-1 totals", tone: 'neutral' }, null, null],
  ])('worded as a home cluster with that result, then where it is: %s', (_n, result, block, status, metric, note) => {
    const r = v(elsewhere('c', 'us-west-2', result, block))
    expect(r.status).toEqual(status)
    expect([r.metric, r.metricNote]).toEqual([metric, note])
  })

  it('no own_region_result (another account, no region, not described): exactly as before', () => {
    // Multi-region PR-5a (board 0 row 3): the label says "Not checked yet"; the reason names only where.
    expect(v(outside('c', 'us-west-2'))).toMatchObject({ status: { label: 'Not checked yet', reason: 'In us-west-2, outside us-east-1', tone: 'neutral' }, metric: null, lastSeen: null })
    expect(v(cluster('c', { check_status: 'unknown', unknown_reason: 'outside_account', telemetry: 'unknown', own_region_result: own('us-west-2') }))).toMatchObject({
      status: { label: 'Unknown', reason: 'In another AWS account; not checked here', tone: 'neutral' },
    })
  })

  it('own_region_result is read only on an EKS row outside the home region', () => {
    const ec2 = { ...outside('i-1234567890abcdef0', 'us-west-2', { own_region_result: own('us-west-2') }), resource_type: 'ec2' }
    expect(statusView(ec2, '1h', HOME).reason).toBe('In us-west-2, outside us-east-1')
    const home = cluster('c', { check_status: 'failing', own_region_result: own('us-west-2'), eks: eks({ health: 'needs_attention', severity: 'failing', issues: [{ code: 'VpcNotFound', severity: 'failing' }] }) })
    expect(statusView(home, '1h', HOME)).toEqual({ label: 'Failing', reason: 'AWS health issue: VpcNotFound', tone: 'danger' })
  })
})

describe('founder amendment (Dec 9): other-region rows stay at the END, out of "Needs attention"', () => {
  /**
   * The server's order for the mock fleet with the EKS filter pressed (observability-table.ts D1: failing, needs attention,
   * unknown, passing, stopped, then outside region; name A-Z within each group), and its facets.
   */
  const SERVER_ORDER = ['batch-v2', 'payments', 'reporting', 'analytics', 'prod-api', 'legacy-old', 'staging-new', 'temp-test', 'dr-cluster', 'prod']

  function renderTable(filter: string, rows: ObservabilityRow[]) {
    const query = { ...FIRST_PAGE, filter }
    const table: TableBlock = { query: { ...query, page_size: 25, order: 'status' }, rows, total: rows.length, pages: 1, facets: { all: 12, attention: 3, types: { ec2: 2, eks: 10 } } }
    const data = { status: 'ok', region: HOME, account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete', checked_at: SWEEP, captured_at: SWEEP, inventory_capped: false, inventory_capped_reasons: [], type_breakdown: {}, fleet_summary: {}, table } as unknown as ResourcesData
    const tv = tableView({ state: 'ok', data }, query, NOW, undefined, COMPLETE)
    render(<ResourceTable view={tv} query={query} onQuery={() => {}} onRetry={() => {}} />)
    return { tv, names: screen.getAllByTestId('resource-row').map((tr) => tr.querySelector('th')!.textContent) }
  }
  const byName = (names: string[]) => names.map((n) => FLEET.find((r) => r.name === n)!)

  it('the table keeps the server\'s order: the two other-region clusters last, each with its real result', () => {
    const { names, tv } = renderTable('eks', byName(SERVER_ORDER))
    expect(names).toEqual(SERVER_ORDER)
    const body = tv.state === 'ok' && tv.body.kind === 'rows' ? tv.body.rows : []
    expect(body.slice(-2).map((r) => [r.name, r.status.label])).toEqual([['dr-cluster', 'Unknown'], ['prod', 'Passing']])
  })

  it('"Needs attention" is the server\'s home-region count (3 = the banner\'s 3), never an other-region cluster', () => {
    const { tv } = renderTable('attention', byName(['payments', 'batch-v2', 'reporting']))
    expect(tv.state === 'ok' && tv.filters.map((f) => [f.label, f.count])).toEqual([['All', 12], ['Needs attention', 3], ['EC2', 2], ['EKS', 10]])
    // A failing cluster in another region doesn't change the row's own fields, which the server filters and orders on.
    const failingElsewhere = elsewhere('c', 'us-west-2', { check_status: 'failing' }, { health: 'needs_attention', severity: 'failing', issues: [{ code: 'VpcNotFound', severity: 'failing' }] })
    expect([failingElsewhere.check_status, failingElsewhere.unknown_reason]).toEqual(['unknown', 'outside_region'])
  })
})

// ---------------------------------------------------------------- board 0 rows 1-5: the table row

const view = (row: ObservabilityRow) => statusView(row, '1h', HOME)

describe('board 0 row 1: lifecycle first', () => {
  it.each<[string, Partial<ObservabilityRow>, string, string]>([
    ['creating, no health data', { check_status: 'stopped', eks: eks({ lifecycle: 'creating', health: 'neutral' }) }, 'Creating', 'EKS is creating this cluster'],
    ['being deleted', { check_status: 'stopped', eks: eks({ lifecycle: 'deleting', health: 'passing' }) }, 'Being deleted', 'EKS is deleting this cluster'],
    ['deleted (not found)', { check_status: 'stopped', eks: eks({ lifecycle: 'not_found', health: 'not_found' }) }, 'Deleted', 'EKS no longer lists this cluster; it was probably deleted. The next scans remove it.'],
  ])('%s', (_n, over, label, reason) => {
    expect(view(cluster('c', over))).toEqual({ label, reason, tone: 'neutral' })
  })

  it.each<[string, Partial<ObservabilityRow>]>([
    ['with AWS issues (stopped)', { check_status: 'stopped', eks: eks({ lifecycle: 'deleting', health: 'needs_attention', severity: 'failing', issues: [{ code: 'IamRoleNotFound', severity: 'failing' }] }) }],
    ['with no health data (stopped)', { check_status: 'stopped', eks: eks({ lifecycle: 'deleting', health: 'couldnt_check', couldnt_check_reason: 'health_missing' }) }],
    ['even if check_status said failing', { check_status: 'failing', eks: eks({ lifecycle: 'deleting', health: 'needs_attention', severity: 'failing', issues: [{ code: 'VpcNotFound', severity: 'failing' }] }) }],
    ['even if check_status said couldn\'t check', { check_status: 'unknown', unknown_reason: 'not_supported', telemetry: 'unknown', eks: eks({ lifecycle: 'deleting', health: 'couldnt_check', couldnt_check_reason: 'health_missing' }) }],
  ])('a deleting cluster never reads "Couldn\'t check" or "Failing": %s', (_n, over) => {
    const v = view(cluster('c', over))
    expect(v).toEqual({ label: 'Being deleted', reason: 'EKS is deleting this cluster', tone: 'neutral' })
    expect(`${v.label} ${v.reason}`).not.toMatch(/Couldn't check|Failing|AWS health issue/)
  })

  it('REGRESSION: all three read "Stopped · Not checked while stopped" before (wrong in spirit)', () => {
    const plain = cluster('c', { check_status: 'stopped' })
    expect(view(plain)).toEqual({ label: 'Stopped', reason: 'Not checked while stopped', tone: 'neutral' })
  })
})

describe('board 0 row 2: creating WITH health data is judged on it', () => {
  it('issues: Failing, with " · Being created" (never "Creating")', () => {
    const v = view(cluster('c', { check_status: 'failing', eks: eks({ lifecycle: 'creating', health: 'needs_attention', severity: 'failing', issues: [{ code: 'Ec2SubnetNotFound', severity: 'failing' }] }) }))
    expect(v).toEqual({ label: 'Failing', reason: 'AWS health issue: Ec2SubnetNotFound · Being created', tone: 'danger' })
  })

  it('no issues: Passing, "Being created"', () => {
    expect(view(cluster('c', { eks: eks({ lifecycle: 'creating' }) }))).toEqual({ label: 'Passing', reason: 'Being created', tone: 'success' })
  })
})

describe('board 0 row 3: no health data from AWS (R7)', () => {
  const row = cluster('analytics', { check_status: 'unknown', unknown_reason: 'not_supported', telemetry: 'unknown', eks: eks({ health: 'couldnt_check', couldnt_check_reason: 'health_missing' }) })

  it('Unknown · Couldn\'t check: AWS returned no health data for this cluster; Key metric "—" with its note', () => {
    expect(view(row)).toEqual({ label: 'Unknown', reason: 'Couldn’t check: AWS returned no health data for this cluster', tone: 'neutral' })
    const v = rowView(row, 0, '1h', HOME, NOW)
    expect([v.metric, v.metricNote]).toEqual([null, 'AWS returned no health data'])
  })

  it('a call that was denied keeps its own reason, and no note', () => {
    const denied = cluster('c', { check_status: 'unknown', unknown_reason: 'access_denied', telemetry: 'unknown', eks: eks({ lifecycle: null, health: 'couldnt_check', couldnt_check_reason: 'describe_refused' }) })
    expect(view(denied)).toEqual({ label: 'Unknown', reason: "Couldn't check: access denied", tone: 'warning' })
    expect(rowView(denied, 0, '1h', HOME, NOW).metricNote).toBeNull()
  })

  it('the count is AWS\'s raw count (the metric), never the number of distinct codes', () => {
    const r = cluster('c', { check_status: 'needs_attention', metrics: [issues(3)], eks: eks({ health: 'needs_attention', severity: 'needs_attention', issues: [{ code: 'Other', severity: null }] }) })
    expect(rowView(r, 0, '1h', HOME, NOW).metric).toBe('Health issues 3 (current)')
  })
})

describe('the never-0 rule (rendered)', () => {
  function renderFleet(rows: ObservabilityRow[]) {
    const table: TableBlock = { query: { ...FIRST_PAGE, page_size: 25, order: 'status' }, rows, total: rows.length, pages: 1, facets: { all: rows.length, attention: 0, types: { eks: rows.length } } }
    const data = { status: 'ok', region: HOME, account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete', checked_at: SWEEP, captured_at: SWEEP, inventory_capped: false, inventory_capped_reasons: [], type_breakdown: {}, fleet_summary: {}, table } as unknown as ResourcesData
    const tv = tableView({ state: 'ok', data }, FIRST_PAGE, NOW, undefined, COMPLETE)
    render(<ResourceTable view={tv} query={FIRST_PAGE} onQuery={() => {}} onRetry={() => {}} />)
    return Object.fromEntries(screen.getAllByTestId('resource-row').map((tr) => [tr.querySelector('th')!.textContent, tr.querySelectorAll('td')[2]]))
  }

  it('no health data: "—" (Not available) with "AWS returned no health data" under it, and no digit', () => {
    const cells = renderFleet(FLEET.filter((r) => ['analytics', 'prod-api', 'staging-new'].includes(r.name)))
    const metric = cells.analytics
    expect(metric.textContent).toBe('—Not available' + 'AWS returned no health data')
    expect(within(metric as HTMLElement).getByTestId('metric-note')).toHaveTextContent('AWS returned no health data')
    expect(metric.textContent).not.toMatch(/\d/)
    // A real 0 from AWS's empty issues list shows; a cluster with no check yet shows "—" alone.
    expect(cells['prod-api'].textContent).toBe('Health issues 0 (current)')
    expect(cells['staging-new'].textContent).toBe('—Not available')
  })
})

describe('the "—" note stays readable by screen readers (review N-2 / R16)', () => {
  it('the Key metric cell\'s accessible name is "Not available" + "AWS returned no health data"; nothing hides the note', () => {
    const rows = [FLEET.find((r) => r.name === 'analytics')!]
    const table: TableBlock = { query: { ...FIRST_PAGE, page_size: 25, order: 'status' }, rows, total: 1, pages: 1, facets: { all: 1, attention: 0, types: { eks: 1 } } }
    const data = { status: 'ok', region: HOME, account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete', checked_at: SWEEP, captured_at: SWEEP, inventory_capped: false, inventory_capped_reasons: [], type_breakdown: {}, fleet_summary: {}, table } as unknown as ResourcesData
    render(<ResourceTable view={tableView({ state: 'ok', data }, FIRST_PAGE, NOW, undefined, COMPLETE)} query={FIRST_PAGE} onQuery={() => {}} onRetry={() => {}} />)
    const tr = screen.getByTestId('resource-row')
    // The accessibility tree's name (aria-hidden content is left out of it): the "—" is hidden, its sr-only text and the note are read.
    expect(within(tr).getByRole('cell', { name: /^Not available\s*AWS returned no health data$/ })).toBe(tr.querySelectorAll('td')[2])
    // And no ancestor of the note, up to the cell, hides it from assistive technology.
    const note = within(tr).getByTestId('metric-note')
    for (let el: HTMLElement | null = note; el && el.tagName !== 'TD'; el = el.parentElement) {
      expect(el.getAttribute('aria-hidden')).not.toBe('true')
      expect(el.hidden).toBe(false)
      expect(el.className).not.toMatch(/(^|\s)(hidden|invisible)(\s|$)/)
    }
  })
})

describe('board 0 rows 4-5: issue codes', () => {
  it('row 4: only AWS\'s Other code → Needs attention · AWS reported a health issue it labels Other', () => {
    const v = view(cluster('c', { check_status: 'needs_attention', eks: eks({ health: 'needs_attention', severity: 'needs_attention', issues: [{ code: 'Other', severity: null }] }) }))
    expect(v).toEqual({ label: 'Needs attention', reason: 'AWS reported a health issue it labels Other', tone: 'warning' })
  })

  it.each(['IamRoleNotFound', 'KmsKeyDisabled', 'VpcNotFound'])('row 5: Failing · AWS health issue: %s (AWS\'s own code)', (code) => {
    const v = view(cluster('c', { check_status: 'failing', eks: eks({ health: 'needs_attention', severity: 'failing', issues: [{ code, severity: 'failing' }] }) }))
    expect(v).toEqual({ label: 'Failing', reason: `AWS health issue: ${code}`, tone: 'danger' })
  })

  it('several named codes (founder, Dec 8): "AWS health issues: A, B", each once, in AWS\'s order', () => {
    const v = view(cluster('c', { check_status: 'failing', eks: eks({ health: 'needs_attention', severity: 'failing', issues: [{ code: 'IamRoleNotFound', severity: 'failing' }, { code: 'Other', severity: null }, { code: 'VpcNotFound', severity: 'failing' }, { code: 'IamRoleNotFound', severity: 'failing' }] }) }))
    expect(v).toEqual({ label: 'Failing', reason: 'AWS health issues: IamRoleNotFound, VpcNotFound', tone: 'danger' })
  })

  it('an unrecognised code is never called "Other": it reads as check_status alone', () => {
    const r = cluster('c', { check_status: 'needs_attention', eks: eks({ health: 'needs_attention', severity: 'needs_attention', issues: [{ code: 'unrecognized', severity: null }] }) })
    expect(view(r)).toEqual({ label: 'Needs attention', reason: null, tone: 'warning' })
  })
})

describe('only EKS rows: an eks block on another type is ignored', () => {
  it('a stopped EC2 row with an eks block still reads Stopped', () => {
    const stoppedEc2 = { ...cluster('i', { check_status: 'stopped', eks: eks({ lifecycle: 'deleting' }) }), resource_type: 'ec2' }
    expect(view(stoppedEc2)).toEqual({ label: 'Stopped', reason: 'Not checked while stopped', tone: 'neutral' })
  })
})
