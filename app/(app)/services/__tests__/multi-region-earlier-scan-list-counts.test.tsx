/**
 * Multi-region default-on PR-1, fix round 1 (review pr1-kill-switch-review.md, founder FD-3 and FD-1),
 * rendered:
 *   H-1 / FD-3  the All resources header, with any filter, counts exactly the rows the table lists,
 *               from the same answer: "{n} resources matching current filters · {k} from an earlier
 *               scan" (the k part only when k > 0). Checked against the rows actually rendered, for
 *               every filter combination below, the reviewer's earlier-region repro included.
 *   M-1 / FD-1  What needs attention: "View all {n} · {k} from an earlier scan →" when k > 0, the
 *               shipped "View all {n} →" otherwise; a row from an earlier scan carries
 *               REDESIGN_COPY.fromEarlier beside its issue.
 * The page answers come from `serverPage`, which applies the API's rules (services.routes.ts
 * listServices): filters, then ?needs_attention; counts leave the marked rows out;
 * counts.from_earlier_scan counts the marked rows of the set pagination.total counts, present only
 * while rows from an earlier scan exist. Synthetic data only.
 */
import { describe, it, expect } from 'vitest'
import { createRef } from 'react'
import { render, screen, within } from '@testing-library/react'
import type { AWSService, AWSServicesPage, ServicesCoverage } from '@/lib/services/aws-services.service'
import { AllResourcesTable } from '../AllResourcesTable'
import { AttentionTable } from '../AttentionTable'
import { DEFAULT_FILTERS, type AllResourcesFilters } from '../allResources'
import { R_NOW, tab5 } from './redesign-fixtures'

const OLD = '2026-11-01T08:00:00.000Z'

let seq = 0
const row = (o: Partial<AWSService> & { name: string }): AWSService => ({
  id: `r-${++seq}`, type: 'ec2', status: 'healthy', aws_region: 'us-east-1', environment: null,
  owner: 'owner-a@example.com', team: null, ownership: 'owned', needs_attention: false, priority_severity: null, reason: null,
  last_seen_at: null, attention_cause: null, ...o,
} as unknown as AWSService)

/** Home us-east-1. eu-west-1 and sa-east-1 hold rows from an earlier scan (marked); S3 elsewhere and CloudFront count. */
const ROWS: AWSService[] = [
  row({ name: 'home-web', needs_attention: true, priority_severity: 'high', reason: 'Placeholder high finding', attention_cause: 'finding' }),
  row({ name: 'home-api' }),
  row({ name: 'home-db', type: 'rds', ownership: 'unowned', owner: null }),
  row({ name: 'eu-db', type: 'rds', aws_region: 'eu-west-1', status: 'warning', needs_attention: true, priority_severity: 'medium', reason: 'Resource is stopped or degraded', attention_cause: 'status', from_earlier_scan: true }),
  row({ name: 'eu-web', aws_region: 'eu-west-1', from_earlier_scan: true }),
  row({ name: 'eu-old', aws_region: 'eu-west-1', ownership: 'unowned', owner: null, from_earlier_scan: true }),
  row({ name: 'eu-bucket', type: 's3', aws_region: 'eu-west-1' }),
  row({ name: 'sa-web', aws_region: 'sa-east-1', needs_attention: true, priority_severity: 'high', reason: 'Placeholder high finding', attention_cause: 'finding', from_earlier_scan: true }),
  row({ name: 'cdn', type: 'cloudfront', aws_region: 'global' }),
]

/** The API's answer for these filters (listServices' rules), one page large enough for every row. */
function serverPage(rows: AWSService[], filters: AllResourcesFilters, needsAttention?: boolean): AWSServicesPage {
  const search = filters.search.trim().toLowerCase()
  const matching = rows.filter((r) =>
    (filters.type === 'all' || r.type === filters.type)
    && (filters.region === 'all' || r.aws_region === filters.region)
    && ((filters.show !== 'unowned' && filters.show !== 'unknown') || r.ownership === filters.show)
    && (!search || r.name.toLowerCase().includes(search)))
  const counted = matching.filter((r) => !r.from_earlier_scan)
  const countedAttention = counted.filter((r) => r.needs_attention).length
  const selected = needsAttention === true || filters.show === 'needs_attention' ? matching.filter((r) => r.needs_attention) : matching
  const limited = rows.some((r) => r.from_earlier_scan)
  return {
    services: selected,
    pagination: { page: 1, limit: 100, total: selected.length, total_pages: 1, has_more: false },
    counts: {
      needs_attention: countedAttention, no_flagged_issues: counted.length - countedAttention,
      ...(limited ? { from_earlier_scan: selected.filter((r) => r.from_earlier_scan).length } : {}),
    },
  }
}

/** Tab 5 coverage with eu-west-1 and sa-east-1 as earlier-scan regions (no multi_region key). */
function killedCoverage(): ServicesCoverage {
  const c: any = tab5()
  c.region_status = c.region_status.map((r: any) => (r.region === 'eu-west-1' ? { ...r, status: 'ok', last_scan_finished_at: OLD, last_success_at: OLD } : r))
  c.earlier_regions = [
    { region: 'eu-west-1', resources: 3, last_success_at: OLD, former_home: false },
    { region: 'sa-east-1', resources: 1, last_success_at: null, former_home: false },
  ]
  return c
}

const STATS = {
  loading: false, unavailable: false,
  stats: {
    total: 5, healthy: 4, needs_attention: 1, avg_uptime: null, findings_by_severity: { critical: 0, high: 1, medium: 0, low: 0 },
    ownership: { owned: 4, unowned: 1, unknown: 0 }, unknown_by_type: {}, teams: { top: [], all: [], total_teams: 0 },
    regions: [{ region: 'us-east-1', count: 3 }, { region: 'eu-west-1', count: 4 }, { region: 'sa-east-1', count: 1 }, { region: 'global', count: 1 }],
  },
} as any

function renderTable(rows: AWSService[], filters: AllResourcesFilters, coverage: ServicesCoverage) {
  const page = serverPage(rows, filters)
  const noop = () => undefined
  const view = render(
    <AllResourcesTable
      state={{ status: 'ready', page, dimmed: false }} filters={filters} searchInput={filters.search}
      onSearchInput={noop} onFilters={noop} onClearFilters={noop} onPage={noop}
      stats={STATS} coverage={coverage} knownNoAccount={false} teamSelectRef={createRef<HTMLSelectElement>()}
      isDiscovering={false} onAutoDiscover={noop} redesign
    />
  )
  return { page, view }
}

/** The header's count line (the span right after the "All resources" heading). */
function headerLine(): string {
  const heading = screen.getByRole('heading', { name: 'All resources' })
  return heading.nextElementSibling?.textContent ?? ''
}

/** The rendered resource names (every row has a unique name). */
function renderedNames(rows: AWSService[]): string[] {
  return rows.map((r) => r.name).filter((name) => screen.queryAllByText(name, { exact: true }).length > 0)
}

const COMBOS: Array<Partial<AllResourcesFilters>> = [
  { region: 'eu-west-1' }, { region: 'sa-east-1' }, { region: 'us-east-1' }, { region: 'global' },
  { type: 'ec2' }, { type: 'rds' }, { type: 's3' }, { type: 'ec2', region: 'eu-west-1' }, { type: 'rds', region: 'us-east-1' },
  { show: 'needs_attention' }, { show: 'needs_attention', region: 'eu-west-1' }, { show: 'needs_attention', region: 'us-east-1' },
  { show: 'unowned' }, { show: 'unowned', region: 'eu-west-1' },
  { search: 'eu' }, { search: 'web' }, { search: 'home' }, { search: 'web', type: 'ec2' }, { search: 'nothing-matches-this' },
]

describe('H-1 / FD-3: the filtered header reconciles with the rows the table lists', () => {
  it.each(COMBOS.map((c) => [JSON.stringify(c), c] as const))('%s', (_label, change) => {
    const filters = { ...DEFAULT_FILTERS, ...change }
    const { page } = renderTable(ROWS, filters, killedCoverage())
    const names = renderedNames(ROWS)
    const earlier = ROWS.filter((r) => r.from_earlier_scan && names.includes(r.name)).length
    expect(names).toHaveLength(page.pagination.total)
    if (names.length === 0) return // the empty state has no count line to reconcile
    const n = names.length
    const expected = `${n} ${n === 1 ? 'resource' : 'resources'} matching current filters${earlier > 0 ? ` · ${earlier} from an earlier scan` : ''}`
    expect(headerLine()).toBe(expected)
  })

  it('the reviewer\'s repro: Region = eu-west-1 (C-8) lists 4 rows, 3 from an earlier scan, and says so, never "0 resources matching"', () => {
    renderTable(ROWS, { ...DEFAULT_FILTERS, region: 'eu-west-1' }, killedCoverage())
    expect(headerLine()).toBe('4 resources matching current filters · 3 from an earlier scan')
    expect(headerLine()).not.toMatch(/^0 /)
    expect(renderedNames(ROWS).sort()).toEqual(['eu-bucket', 'eu-db', 'eu-old', 'eu-web'])
  })

  it('unfiltered, as built: the counted total and the scope, never the k part', () => {
    renderTable(ROWS, DEFAULT_FILTERS, killedCoverage())
    expect(headerLine()).toMatch(/^5 resources /)
    expect(headerLine()).not.toContain('from an earlier scan')
  })

  it('no earlier-scan rows (no from_earlier_scan field): the shipped header, the listed total', () => {
    const plain = ROWS.map((r) => { const { from_earlier_scan: _drop, ...rest } = r as AWSService & { from_earlier_scan?: true }; return rest as AWSService })
    const c: any = tab5()
    renderTable(plain, { ...DEFAULT_FILTERS, region: 'eu-west-1' }, c)
    expect(headerLine()).toBe('4 resources matching current filters')
  })
})

describe('M-1 / FD-1: What needs attention', () => {
  function renderAttention(rows: AWSService[]) {
    const all = serverPage(rows, DEFAULT_FILTERS, true)
    const page = { ...all, services: all.services.slice(0, 6) }
    const noop = () => undefined
    render(<AttentionTable state={{ status: 'ready', page }} totalResources={5} onViewAll={noop} onShowAll={noop} redesign={{ needsAttention: page.counts.needs_attention, now: R_NOW }} />)
    return page
  }

  it('"View all {n} · {k} from an earlier scan →" beside the counted heading; the earlier row says it is from an earlier scan', () => {
    const page = renderAttention(ROWS)
    expect(page.pagination.total).toBe(3)
    expect(screen.getByTestId('attention-count').textContent).toBe('1 resource needs attention')
    expect(screen.getByRole('button', { name: 'View all 3 · 2 from an earlier scan →' })).toBeInTheDocument()
    const labels = screen.getAllByTestId('from-earlier-scan')
    expect(labels.map((l) => l.textContent)).toEqual(['from an earlier scan', 'from an earlier scan'])
    // Each label sits in the Issue cell of an earlier-scan row, right after its issue text.
    for (const name of ['eu-db', 'sa-web']) {
      const tr = screen.getByText(name).closest('tr')!
      expect(within(tr).getByTestId('from-earlier-scan')).toBeInTheDocument()
    }
    const current = screen.getByText('home-web').closest('tr')!
    expect(within(current).queryByTestId('from-earlier-scan')).toBeNull()
    expect(within(screen.getByText('eu-db').closest('tr')!).getByText('Resource is stopped or degraded')).toBeInTheDocument()
  })

  it('k = 0: the shipped "View all {n} →" and no label', () => {
    renderAttention(ROWS.filter((r) => !r.from_earlier_scan))
    expect(screen.getByRole('button', { name: 'View all 1 →' })).toBeInTheDocument()
    expect(screen.queryByTestId('from-earlier-scan')).toBeNull()
  })
})

describe('RC-M1: All resources, a row from an earlier scan says so (C-5) in its Issue cell', () => {
  it('every earlier-scan row the table lists carries the label; no other row does', () => {
    renderTable(ROWS, { ...DEFAULT_FILTERS, region: 'eu-west-1' }, killedCoverage())
    for (const name of ['eu-db', 'eu-web', 'eu-old']) {
      expect(within(screen.getByText(name, { exact: true }).closest('tr')!).getByTestId('from-earlier-scan')).toHaveTextContent(/^from an earlier scan$/)
    }
    // S3 elsewhere is counted (not from an earlier scan): no label.
    expect(within(screen.getByText('eu-bucket', { exact: true }).closest('tr')!).queryByTestId('from-earlier-scan')).toBeNull()
    expect(screen.getAllByTestId('from-earlier-scan')).toHaveLength(3)
    // A needs-attention row keeps its issue, the label after it.
    expect(within(screen.getByText('eu-db', { exact: true }).closest('tr')!).getByText('Resource is stopped or degraded')).toBeInTheDocument()
  })

  it('another workspace (no from_earlier_scan field): no label anywhere', () => {
    const plain = ROWS.map((r) => { const { from_earlier_scan: _drop, ...rest } = r as AWSService & { from_earlier_scan?: true }; return rest as AWSService })
    renderTable(plain, DEFAULT_FILTERS, tab5() as any)
    expect(screen.queryAllByTestId('from-earlier-scan')).toHaveLength(0)
    expect(document.body.textContent).not.toContain('from an earlier scan')
  })
})

