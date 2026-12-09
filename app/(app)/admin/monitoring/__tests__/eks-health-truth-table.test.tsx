/**
 * EKS health truth UI, Operational Health table rows (founder lock Dec 8; review-logs/eks-health-truth/ui-mock, board 0
 * rows 1-5). The mock's fleet: home us-east-1 with 8 clusters, one cluster in us-west-2 and one in eu-west-1. Its
 * home-region rows must produce exactly the inputs ui-mock/mock-source/render.tsx fed the live components.
 *
 * Rows 6-7 (other-region clusters) wait for backend fix round 5 (founder ruling Dec 8): their test pins TODAY's
 * output, so finishing them shows up as a deliberate test change. Fixtures only: synthetic names, no AWS data.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { ObservabilityEks, ObservabilityMetric, ObservabilityRow, ResourcesData, TableBlock } from '../operational-health/observabilityTypes'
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

/** Outside the home region the answer has no eks block, metric or last seen (round 5 adds them). */
const elsewhere = (name: string, region: string): ObservabilityRow => ({
  ...cluster(name, { region, check_status: 'unknown', unknown_reason: 'outside_region', telemetry: 'unknown', last_seen: null, last_seen_source: null, counted_on_dashboard: false }),
})

const FLEET: ObservabilityRow[] = [
  cluster('payments', { check_status: 'failing', metrics: [issues(1)], eks: eks({ health: 'needs_attention', severity: 'failing', issues: [{ code: 'IamRoleNotFound', severity: 'failing' }] }) }),
  cluster('batch-v2', { check_status: 'failing', metrics: [issues(1)], eks: eks({ lifecycle: 'creating', health: 'needs_attention', severity: 'failing', issues: [{ code: 'Ec2SubnetNotFound', severity: 'failing' }] }) }),
  // Two issues from AWS, one distinct code: the count is AWS's own (R7), never issues.length.
  cluster('reporting', { check_status: 'needs_attention', metrics: [issues(2)], eks: eks({ health: 'needs_attention', severity: 'needs_attention', issues: [{ code: 'Other', severity: null }] }) }),
  cluster('analytics', { check_status: 'unknown', unknown_reason: 'not_supported', telemetry: 'unknown', eks: eks({ health: 'couldnt_check', couldnt_check_reason: 'health_missing' }) }),
  elsewhere('dr-cluster', 'eu-west-1'),
  cluster('prod-api', { metrics: [issues(0)], eks: eks({}) }),
  elsewhere('prod', 'us-west-2'),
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
  analytics: { status: { tone: 'neutral', label: 'Unknown', reason: "Couldn't check: AWS returned no health data for this cluster" }, metric: null, metricNote: 'AWS returned no health data', lastSeen: ls('3 min ago') },
  'prod-api': { status: { tone: 'success', label: 'Passing', reason: null }, metric: 'Health issues 0 (current)', metricNote: null, lastSeen: ls('3 min ago') },
  'staging-new': { status: { tone: 'neutral', label: 'Creating', reason: 'EKS is creating this cluster' }, metric: null, metricNote: null, lastSeen: ls('3 min ago') },
  'legacy-old': { status: { tone: 'neutral', label: 'Being deleted', reason: 'EKS is deleting this cluster' }, metric: null, metricNote: null, lastSeen: ls('3 min ago') },
  'temp-test': { status: { tone: 'neutral', label: 'Deleted', reason: 'EKS no longer lists this cluster; it was probably deleted. The next scans remove it.' }, metric: null, metricNote: null },
} as const

const views = () => Object.fromEntries(FLEET.map((r, i) => [r.name, rowView(r, i, '1h', HOME, NOW)]))

describe('the mock fleet: model outputs equal render.tsx inputs (home-region clusters)', () => {
  it.each(Object.keys(MOCK_ROWS) as Array<keyof typeof MOCK_ROWS>)('%s', (name) => {
    const v = views()[name]
    const want = MOCK_ROWS[name]
    expect({ name: v.name, id: v.id, type: v.type }).toEqual({ name, id: null, type: 'EKS' })
    expect(v.status).toEqual(want.status)
    expect(v.metric).toBe(want.metric)
    expect(v.metricNote).toBe(want.metricNote)
    if ('lastSeen' in want) expect({ relative: v.lastSeen?.relative, local: v.lastSeen?.local, title: v.lastSeen?.title }).toEqual(want.lastSeen)
  })

  it('temp-test: last seen is the live format (render.tsx typed "1 day ago"; relativeTime says "1 d ago")', () => {
    expect(views()['temp-test'].lastSeen).toMatchObject({ relative: '1 d ago', title: 'Last status check' })
  })

  it('BLOCKED (round 5, board 0 rows 6-7): the other-region clusters still read as today', () => {
    // Locked: prod "Passing · In us-west-2 · checked, not counted in us-east-1 totals" (Health issues 0, 3 min ago);
    // dr-cluster "Unknown · Couldn't check: access denied · In eu-west-1, not counted in us-east-1 totals".
    // The answer has no result for them until round 5: nothing is derived here.
    const v = views()
    expect(v.prod).toMatchObject({ status: { label: 'Unknown', reason: 'In us-west-2, outside us-east-1; not checked yet', tone: 'neutral' }, metric: null, metricNote: null, lastSeen: null })
    expect(v['dr-cluster']).toMatchObject({ status: { label: 'Unknown', reason: 'In eu-west-1, outside us-east-1; not checked yet', tone: 'neutral' }, metric: null, metricNote: null, lastSeen: null })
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
    expect(view(row)).toEqual({ label: 'Unknown', reason: "Couldn't check: AWS returned no health data for this cluster", tone: 'neutral' })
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
