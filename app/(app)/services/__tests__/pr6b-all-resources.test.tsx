/**
 * Multi-region PR-6b: All resources per locked board state (pr6-mock-locked, round 2.2): row notes
 * (MK-1, MK-2, MK-3, MK-4), the unfiltered header and lines (MK-3, MK-3b, MK-4), the filtered suffixes
 * (MK-3c, MK-4c), the row details panel (N-4, founder Q6), "Update billing" / "Upgrade to keep them
 * current" (FD-R2, founder Q4) and the "anything listed?" checks (L-3, founder Q2). Strings compared
 * exactly; the fixtures are the locked states with placeholder VPC IDs.
 */
process.env.TZ = 'UTC'

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRef } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { AWSServicesPage, ServicesCoverage } from '@/lib/services/aws-services.service'
import { PLAN_COUNT_COPY as P } from '@/lib/plan/plan-count-copy'
import { AllResourcesTable } from '../AllResourcesTable'
import { AttentionTable } from '../AttentionTable'
import {
  DEFAULT_FILTERS, filteredHeaderSuffix, hasPlanMarks, listHeaderCount, listedResourcesOf, planHeaderParts, planListLines, type AllResourcesFilters,
} from '../allResources'
import type { PlanActions } from '../usePlanActions'
import {
  NOW, cov, mk1Page, mk1Rows, mk1bPage, mk2Page, mk2Rows, mk3Page, mk3Rows, mk3bPage, mk3bRows, mk3cPage, mk4Page, mk4Rows, mk4cPage,
  page, row, statsOf, type Row,
} from './__fixtures__/pr6b-fixtures'

const noop = () => undefined
const REGION: AllResourcesFilters = { ...DEFAULT_FILTERS, region: 'us-east-1' }
const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

const actions = (o: Partial<PlanActions> = {}): PlanActions => ({ held: false, showUpgradeLink: true, canUpdateBilling: true, onUpdateBilling: vi.fn(), portalBusy: false, ...o })

function show(p: AWSServicesPage, rows: Row[], o: { filters?: AllResourcesFilters; coverage?: ServicesCoverage; planActions?: PlanActions; stats?: unknown } = {}) {
  const filters = o.filters ?? DEFAULT_FILTERS
  return render(
    <AllResourcesTable state={{ status: 'ready', page: p, dimmed: false }} filters={filters} searchInput={filters.search} onSearchInput={noop} onFilters={noop}
      onClearFilters={noop} onPage={noop} stats={{ loading: false, unavailable: false, stats: (o.stats ?? statsOf(rows)) as any }} coverage={o.coverage ?? cov()}
      knownNoAccount={false} teamSelectRef={createRef<HTMLSelectElement>()} isDiscovering={false} onAutoDiscover={noop} redesign planActions={o.planActions} />,
  )
}
const header = () => text(screen.getByRole('heading', { name: 'All resources' }).nextElementSibling)
const notes = () => [...document.querySelectorAll('[data-testid^="not-counted-"]')].map((n) => [n.getAttribute('data-testid'), text(n)])
const rowOf = (name: string) => screen.getByText(name, { selector: 'span.font-medium' }).closest('tr')!

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }) })
afterEach(() => { vi.useRealTimers() })

describe('model', () => {
  it('unfiltered header: counted rows while the server reports held / not-on-plan rows, else listed (as before)', () => {
    expect(listHeaderCount(mk3Page, DEFAULT_FILTERS, false)).toEqual({ total: 3, fromEarlierScan: 0 })
    expect(listHeaderCount(mk4Page, DEFAULT_FILTERS, false)).toEqual({ total: 3, fromEarlierScan: 0 })
    expect(listHeaderCount(mk3bPage, DEFAULT_FILTERS, false)!.total).toBe(0)
    expect(listHeaderCount(mk1Page, DEFAULT_FILTERS, false)!.total).toBe(12) // default VPCs stay in page totals (D2)
    expect(listHeaderCount(mk2Page, DEFAULT_FILTERS, true)!.total).toBe(2)
    // Q6: the key present with 0 under some filter still marks the workspace.
    expect(hasPlanMarks(page([], { extra: { not_on_plan: 0 } }))).toBe(true)
    expect(hasPlanMarks(mk1Page)).toBe(false)
  })
  it('filtered header: listed rows and each part, in the D9 order (founder Q5)', () => {
    const h = listHeaderCount(mk3cPage, REGION, false)!
    expect(h).toEqual({ total: 6, fromEarlierScan: 0 })
    expect(planHeaderParts(mk3cPage)).toEqual({ billingHold: 0, notOnPlan: 3 })
    expect(filteredHeaderSuffix({ ...h, ...planHeaderParts(mk3cPage) })).toBe(' · 3 not on your current plan')
    expect(filteredHeaderSuffix({ fromEarlierScan: 0, ...planHeaderParts(mk4cPage) })).toBe(' · 3 not updated while billing needs attention')
    expect(planHeaderParts(mk1Page)).toEqual({ billingHold: 0, notOnPlan: 0 })
    expect(filteredHeaderSuffix({ fromEarlierScan: 2, billingHold: 1, notOnPlan: 4 })).toBe(' · 2 from an earlier scan · 1 not updated while billing needs attention · 4 not on your current plan')
    expect(filteredHeaderSuffix({ fromEarlierScan: 0, billingHold: 0, notOnPlan: 0 })).toBe('')
  })
  it('lines: unfiltered only', () => {
    expect(planListLines(mk3Page, DEFAULT_FILTERS)).toEqual({ billingHold: 0, notOnPlan: 4 })
    expect(planListLines(mk4Page, DEFAULT_FILTERS)).toEqual({ billingHold: 4, notOnPlan: 0 })
    expect(planListLines(mk3cPage, REGION)).toEqual({ billingHold: 0, notOnPlan: 0 })
    expect(planListLines(mk3Page, { ...DEFAULT_FILTERS, show: 'needs_attention' })).toEqual({ billingHold: 0, notOnPlan: 0 })
  })
  it('listed resources: the regions facet sum, never the counted total; total only without a facet', () => {
    expect(listedResourcesOf(statsOf(mk3bRows))).toBe(4)
    expect(statsOf(mk3bRows).total).toBe(0)
    expect(listedResourcesOf({ total: 7, regions: [] })).toBe(0)
    expect(listedResourcesOf({ total: 7 } as any)).toBe(7)
    expect(listedResourcesOf(undefined)).toBeUndefined()
  })
})

describe('MK-1 / MK-1b: default VPCs', () => {
  it('MK-1: the five proven default VPCs carry the note under the Issue cell; the header keeps all 12 (D2)', () => {
    show(mk1Page, mk1Rows)
    expect(notes()).toEqual(Array(5).fill(['not-counted-default_vpc', "Default VPC · not counted toward your plan's resource limit"]))
    expect(header()).toMatch(/^12 resources/)
    expect(document.querySelector('[data-testid="not-on-plan-line"]')).toBeNull()
    // The note sits in the Issue cell (7th), after "None flagged".
    const cells = rowOf('vpc-0123456789abcdef0').querySelectorAll('td')
    expect(text(cells[6])).toBe("None flaggedDefault VPC · not counted toward your plan's resource limit") // block spans: textContent has no space
  })
  it('MK-1b (Enterprise, nothing marked): no note', () => {
    show(mk1bPage, mk1Rows)
    expect(notes()).toEqual([])
  })
  it('MK-2: earlier scan wins (one reason per row); the home default VPC has the new note', () => {
    show(mk2Page, mk2Rows, { coverage: cov(true) })
    expect(notes()).toEqual([['not-counted-default_vpc', P.rowDefaultVpc]])
    expect(text(rowOf('vpc-0123456789abcdef4').querySelectorAll('td')[6])).toBe('None flaggedfrom an earlier scan')
  })
})

describe('MK-3 / MK-3b / MK-3c: rows kept after a downgrade', () => {
  it('MK-3: counted header, the not-on-plan line and the link; notes on the four rows', () => {
    show(mk3Page, mk3Rows, { planActions: actions() })
    expect(header()).toMatch(/^3 resources/)
    const line = screen.getByTestId('not-on-plan-line')
    expect(text(line)).toBe(`${P.listNotOnPlan(4)} ${P.upgradeKeepCurrent}`)
    expect(within(line).getByRole('link', { name: P.upgradeKeepCurrent })).toHaveAttribute('href', '/settings/billing/upgrade')
    expect(notes()).toEqual(Array(4).fill(['not-counted-not_on_plan', 'Not on your current plan']))
    expect(screen.getByText('· 3 resources with no flagged issues')).toBeInTheDocument()
    // The line sits right after the header row, before the filters (locked render.tsx headerCount).
    expect(line.previousElementSibling?.querySelector('h2')).not.toBeNull()
    expect(line.nextElementSibling?.querySelector('[data-testid="all-resources-filters"]')).not.toBeNull()
  })
  it('MK-3: no link when Billing offers no upgrade, when held, or when the billing read failed (Q4)', () => {
    for (const a of [actions({ showUpgradeLink: false }), undefined]) {
      const v = show(mk3Page, mk3Rows, { planActions: a })
      expect(text(screen.getByTestId('not-on-plan-line'))).toBe(P.listNotOnPlan(4))
      expect(screen.queryByRole('link', { name: P.upgradeKeepCurrent })).toBeNull()
      v.unmount()
    }
  })
  it('MK-3, one retained row: singular', () => {
    const rows = [mk3Rows[0], mk3Rows[3]]
    show(page(rows, { countsExclude: (r) => r.not_counted_reason === 'not_on_plan', extra: { not_on_plan: 1 } }), rows, { planActions: actions({ showUpgradeLink: false }) })
    expect(text(screen.getByTestId('not-on-plan-line'))).toBe("1 resource from an earlier plan is listed but not counted here or toward your plan's resource limit. Their types aren't on your current plan, so they aren't updated.")
  })
  it('MK-3b: counted 0, the line, and the four rows listed: never "No resources discovered"', () => {
    show(mk3bPage, mk3bRows, { planActions: actions() })
    expect(header()).toBe('0 resources')
    expect(screen.getByTestId('not-on-plan-line')).toBeInTheDocument()
    expect(notes()).toHaveLength(4)
    expect(screen.queryByText(/No resources discovered/)).toBeNull()
  })
  it('MK-3b, filtered to a type with nothing: the filter-miss state, not the nothing-discovered one (listed 4, counted 0)', () => {
    show(page([], { extra: { not_on_plan: 0 } }), mk3bRows, { filters: { ...DEFAULT_FILTERS, type: 'ec2' } })
    expect(screen.queryByText('No resources discovered yet')).toBeNull()
    expect(screen.getByRole('button', { name: 'Clear filter' })).toBeInTheDocument()
  })
  it('a workspace with nothing listed still shows "No resources discovered yet" under any filter', () => {
    show(page([]), [], { filters: { ...DEFAULT_FILTERS, type: 'ec2' } })
    expect(screen.getByText('No resources discovered yet')).toBeInTheDocument()
  })
  it('MK-3c: filtered header names the retained part; no line', () => {
    show(mk3cPage, mk3Rows, { filters: REGION, planActions: actions() })
    expect(header()).toBe('6 resources matching current filters · 3 not on your current plan')
    expect(screen.queryByTestId('not-on-plan-line')).toBeNull()
    expect(screen.getByText('· 3 resources with no flagged issues matching current filters')).toBeInTheDocument()
  })
  it('Show = Needs attention alone counts as filtered: suffix, no line', () => {
    const needs = page(mk3Rows.filter((r) => r.needs_attention), { extra: { not_on_plan: 0 } })
    show(needs, mk3Rows, { filters: { ...DEFAULT_FILTERS, show: 'needs_attention' }, planActions: actions() })
    expect(screen.queryByTestId('not-on-plan-line')).toBeNull()
  })
})

describe('MK-4 / MK-4c: billing hold', () => {
  it('owner or admin, billable: the hold line with "Update billing" (Customer Portal); never an upgrade link', () => {
    const a = actions({ held: true, showUpgradeLink: false })
    show(mk4Page, mk4Rows, { planActions: a })
    expect(header()).toMatch(/^3 resources/)
    const line = screen.getByTestId('not-on-plan-line') // the locked testid for both lines
    expect(text(line)).toBe(`${P.holdLine(4)} ${P.updateBilling}`)
    const button = within(line).getByRole('button', { name: 'Update billing' })
    expect(button).toHaveAttribute('data-action', 'open-customer-portal')
    fireEvent.click(button)
    expect(a.onUpdateBilling).toHaveBeenCalledTimes(1)
    expect(notes()).toEqual(Array(4).fill(['not-counted-billing_hold', 'Not updated while billing needs attention']))
    expect(screen.queryByText(/not on your current plan/i)).toBeNull()
    expect(screen.queryByRole('link', { name: /upgrade/i })).toBeNull()
  })
  it('member, not billable, or the billing read failed: the sentence without the action', () => {
    for (const a of [actions({ held: true, showUpgradeLink: false, canUpdateBilling: false }), undefined]) {
      const v = show(mk4Page, mk4Rows, { planActions: a })
      expect(text(screen.getByTestId('not-on-plan-line'))).toBe(P.holdLine(4))
      expect(screen.queryByRole('button', { name: 'Update billing' })).toBeNull()
      v.unmount()
    }
  })
  it('the action is disabled while the portal opens', () => {
    show(mk4Page, mk4Rows, { planActions: actions({ held: true, showUpgradeLink: false, portalBusy: true }) })
    expect(screen.getByRole('button', { name: 'Update billing' })).toBeDisabled()
  })
  it('MK-4c: filtered, the held part with hold wording, never "not on your current plan" (FD-R2)', () => {
    show(mk4cPage, mk4Rows, { filters: REGION, planActions: actions({ held: true, showUpgradeLink: false }) })
    expect(header()).toBe('6 resources matching current filters · 3 not updated while billing needs attention')
    expect(screen.queryByTestId('not-on-plan-line')).toBeNull()
  })
  it('held with rows of both kinds (Q5): hold line first, then the not-on-plan line without a link', () => {
    const rows: Row[] = [mk4Rows[0], mk4Rows[3], row('pro-only', 'eks', 'us-east-1', { not_counted_reason: 'not_on_plan' })]
    const p = page(rows, { countsExclude: (r) => !!r.not_counted_reason, extra: { billing_hold: 1, not_on_plan: 1 } })
    // The link stays off because PlanActions says held (usePlanActions: showUpgradeLink = !held && showUpgrade).
    show(p, rows, { planActions: actions({ held: true, showUpgradeLink: false }) })
    const lines = [...document.querySelectorAll('[data-testid="not-on-plan-line"]')].map((l) => text(l))
    expect(lines).toEqual([`${P.holdLine(1)} ${P.updateBilling}`, P.listNotOnPlan(1)])
    expect(screen.queryByRole('link', { name: P.upgradeKeepCurrent })).toBeNull()
  })
})

describe('row details panel (N-4, founder Q6)', () => {
  it('All resources: the same note under the Issue value', () => {
    show(mk4Page, mk4Rows)
    fireEvent.click(screen.getByRole('button', { name: 'View details for checkout-fn' }))
    const details = document.getElementById('all-resources-details-' + mk4Rows[3].id)!
    const issue = [...details.querySelectorAll('dt')].find((dt) => dt.textContent === 'Issue')!.nextElementSibling!
    expect(text(issue)).toBe('—Not updated while billing needs attention')
    expect(within(details).getAllByTestId('not-counted-billing_hold')).toHaveLength(1)
  })
  it('What needs attention (the other place the panel is reused): the same note for a marked row', () => {
    const flagged: Row = row('flagged-fn', 'lambda', 'us-east-1', { needs_attention: true, priority_severity: 'high', reason: 'Placeholder high finding', attention_cause: 'finding', not_counted_reason: 'not_on_plan' })
    render(<AttentionTable state={{ status: 'ready', page: page([flagged]) }} totalResources={0} onViewAll={noop} onShowAll={noop} />)
    fireEvent.click(screen.getAllByRole('button', { name: 'View details for flagged-fn' })[0])
    const dd = [...document.querySelectorAll('dt')].find((dt) => dt.textContent === 'Issue')!.nextElementSibling!
    expect(text(dd)).toBe('Placeholder high findingNot on your current plan')
  })
  it('no reason, no note in the panel', () => {
    show(mk1bPage, mk1Rows)
    fireEvent.click(screen.getByRole('button', { name: 'View details for app-server' }))
    expect(notes()).toEqual([])
  })
})

describe('review L-2: no "0" in the empty-state sentences while rows are listed (counted 0)', () => {
  const MISS_NO_NUMBER = 'Try a different resource type, or clear filters to see all resources.'
  it('MK-3b, Type filter with no match: the filter-miss sentence without a number', () => {
    show(page([], { extra: { not_on_plan: 0 } }), mk3bRows, { filters: { ...DEFAULT_FILTERS, type: 'ec2' } })
    expect(screen.getByText(MISS_NO_NUMBER)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/\b0 resources?\b(?! matching)/)
  })
  it('MK-3b, Show = Needs attention with nothing flagged: the title without the "None of the 0" sentence', () => {
    show(page([], { extra: { not_on_plan: 0 } }), mk3bRows, { filters: { ...DEFAULT_FILTERS, show: 'needs_attention' } })
    expect(screen.getByText('Nothing needs attention right now')).toBeInTheDocument()
    expect(screen.queryByText(/None of the/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Show all resources' })).toBeInTheDocument()
  })
  it('counted total above 0: both sentences keep the counted number, as before', () => {
    const v = show(page([], { extra: { not_on_plan: 0 } }), mk3Rows, { filters: { ...DEFAULT_FILTERS, type: 'ec2' } })
    expect(screen.getByText('Try a different resource type, or clear filters to see all 3 resources.')).toBeInTheDocument()
    v.unmount()
    show(page([], { extra: { not_on_plan: 0 } }), mk3Rows, { filters: { ...DEFAULT_FILTERS, show: 'needs_attention' } })
    expect(screen.getByText('None of the 3 resources have a flagged issue.')).toBeInTheDocument()
  })
  it('nothing listed at all: the no-resources state, as before', () => {
    show(page([]), [], { filters: { ...DEFAULT_FILTERS, show: 'needs_attention' } })
    expect(screen.getByText('No resources discovered yet')).toBeInTheDocument()
  })
})
