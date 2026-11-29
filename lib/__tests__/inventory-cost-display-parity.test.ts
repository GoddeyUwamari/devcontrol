/**
 * Placeholder-costs PR 2: the page-side display of an inventory cost
 * (lib/inventory-cost-display.ts) words and adds up the backend rule's results
 * exactly as the backend does (backend/src/services/inventory-cost.ts). There is
 * no pricing on the page: every amount is the backend rule's. This test fails if
 * the wording, the K of N, the total basis or the cents formatting diverge, and
 * pins the page rules: "No price" is never $0, a genuine zero keeps its words,
 * and an old or malformed payload is "No price".
 */
import { describe, expect, it } from 'vitest'
import * as page from '../inventory-cost-display'
import * as rule from '../../backend/src/services/inventory-cost'
import { infrastructureService } from '../services/infrastructure.service'
import { vi } from 'vitest'

const ROWS: rule.InventoryCostRow[] = [
  { resource_type: 'rds', region: 'us-east-1', status: 'available', stored_monthly_cost: '75.00', metadata: { engine: 'mysql', multi_az: false, db_instance_class: 'db.m5.large' } },
  { resource_type: 'ebs', region: 'us-east-1', status: 'in-use', stored_monthly_cost: '1', metadata: { volume_type: 'gp2', size_gb: 0.01 } },
  { resource_type: 'ebs', region: 'us-east-1', status: 'in-use', stored_monthly_cost: '1', metadata: { volume_type: 'gp2', size_gb: 3.65 } },
  { resource_type: 'lambda', region: 'us-east-1', status: 'active', stored_monthly_cost: '0.4', metadata: { architecture: 'x86_64', cost_basis: 'usage_based: x', usage_state: 'normal_usage', invocations_30d: 1000000, avg_duration_ms: 100, memory: 128 } },
  { resource_type: 'ec2', region: 'us-east-1', status: 'running', stored_monthly_cost: '50.00', metadata: {} },
  { resource_type: 'ec2', region: 'us-east-1', status: 'stopped', stored_monthly_cost: '50.00', metadata: { instance_state: 'stopped' } },
  { resource_type: 'vpc', region: 'us-east-1', status: 'not_applicable', stored_monthly_cost: '0.00', metadata: {} },
  { resource_type: 'eks', region: 'us-east-1', status: 'active', stored_monthly_cost: '73.00', metadata: {} },
  { resource_type: 's3', region: 'us-east-1', status: 'not_applicable', stored_monthly_cost: '5.00', metadata: {} },
]
// The API sends the rule's result as JSON.
const views = ROWS.map((r) => page.toInventoryCostView(JSON.parse(JSON.stringify(rule.inventoryCost(r)))))
const backendCosts = ROWS.map((r) => rule.inventoryCost(r))

describe('the page and the backend share one wording', () => {
  it('every label and phrase is the same text', () => {
    for (const k of ['INVENTORY_PRICE_BASIS', 'LAMBDA_PRICE_BASIS', 'NO_PRICE_TEXT', 'NOT_RUNNING_TEXT', 'NO_DIRECT_CHARGE_TEXT', 'NO_BILLABLE_USAGE_TEXT',
      'VPC_SEPARATE_CHARGES_LINE', 'LAMBDA_TOTAL_QUALIFIER', 'INVENTORY_TOTAL_BASIS_WITH_LAMBDA', 'EXCLUDED_GROUP_TEXT'] as const) {
      expect({ k, v: (page as Record<string, unknown>)[k] }).toEqual({ k, v: (rule as Record<string, unknown>)[k] })
    }
  })

  it('the API payload is read back as the same result, kind by kind', () => {
    expect(views.map((v) => v.kind)).toEqual(backendCosts.map((c) => c.kind))
    expect(views.map(page.pricedAmount)).toEqual(backendCosts.map((c) => (c.kind === 'priced' ? c.amount : null)))
  })

  it('the same total, K of N, M and basis as aggregateInventoryCosts', () => {
    const p = page.aggregateInventoryCostViews(views)
    const b = rule.aggregateInventoryCosts(backendCosts)
    expect(p).toEqual(b)
    expect(page.inventoryCoverageText(p)).toBe(rule.inventoryCoverageText(b))
    expect(page.inventoryTotalBasis(p)).toBe(rule.inventoryTotalBasis(b))
    expect(page.inventoryCoverageText(p)).toBe('4 of 7 priced · 2 not running, with no direct charge, or with no billable usage')
  })

  it('cents formatting matches the backend, incl. the half-cent and sub-cent cases', () => {
    for (const x of [0.001, 0.0049, 0.005, 0.365, 1.005, 14.235, 124.83, 1234.5]) {
      expect({ x, page: page.formatInventoryUsd(x) }).toEqual({ x, page: rule.formatInventoryUsd(x) })
    }
    expect(page.formatInventoryUsd(0.365)).toBe('$0.37')
    expect(page.formatInventoryUsd(0.001)).toBe('<$0.01')
  })
})

describe('page rules', () => {
  it('a non-priced kind is words, never a money figure', () => {
    const words = views.filter((v) => v.kind !== 'priced').map(page.inventoryCostText)
    expect(words).toEqual(['No price', 'Not running: no instance-hour charge', 'No direct charge', 'No price', 'No price'])
    for (const v of views.filter((x) => x.kind !== 'priced')) {
      expect(`${page.inventoryCostText(v)} ${page.inventoryCostExplanation(v)}`).not.toMatch(/\$\s*0|\$/)
    }
    expect(page.inventoryCostExplanation({ kind: 'no_direct_charge' })).toBe('No direct charge. NAT gateways, endpoints and data transfer are charged separately.')
  })

  it.each([
    [undefined], [null], [73], ['73.00'], [{}], [{ kind: 'priced' }], [{ kind: 'priced', amount: 'x', basis: 'b' }],
    [{ kind: 'priced', amount: Number.NaN, basis: 'b' }], [{ kind: 'priced', amount: -1, basis: 'b' }], [{ kind: 'priced', amount: 9 }], [{ kind: 'other' }],
  ])('a malformed or old cost payload %j is "No price"', (raw) => {
    expect(page.toInventoryCostView(raw).kind).toBe('no_price')
  })

  it('a total: priced figures only, an average over K; nothing priced is "No price"; all genuine zeros keep their words', () => {
    const avg = page.describeInventoryTotal(views, 'average')
    const total = page.aggregateInventoryCostViews(views).amount!
    expect(avg.amount).toBeCloseTo(total / 4, 10)
    expect(avg.note).toBe('Average of the priced resources · us-east-1 list-price estimates; Lambda before free tier · 4 of 7 priced · 2 not running, with no direct charge, or with no billable usage')
    expect(page.describeInventoryTotal([{ kind: 'no_price' }, { kind: 'not_running' }])).toMatchObject({ value: 'No price', amount: null })
    expect(page.describeInventoryTotal([{ kind: 'not_running' }, { kind: 'not_running' }])).toMatchObject({ value: 'Not running: no instance-hour charge', note: '2 not running, with no direct charge, or with no billable usage' })
    expect(page.describeInventoryTotal([])).toMatchObject({ value: '—', note: 'No discovered resources' })
    for (const v of [page.describeInventoryTotal([{ kind: 'no_price' }]), page.describeInventoryTotal([{ kind: 'no_direct_charge' }])]) {
      expect(`${v.value} ${v.note}`).not.toMatch(/\$/)
    }
  })
})

describe('the GET /api/infrastructure mapper keeps the rule result and drops any stored figure', () => {
  it('maps cost through; costPerMonth and cost_per_month never become a figure', async () => {
    const api = await import('../api')
    vi.spyOn(api.default, 'get').mockResolvedValue({ data: { success: true, data: [
      { id: 'a', resourceType: 'rds', cost: { kind: 'priced', amount: 124.83, basis: 'us-east-1 list-price estimate', detail: 'instance hours only' } },
      { id: 'b', resourceType: 'eks', costPerMonth: 73 },
      { id: 'c', resource_type: 'ec2', cost_per_month: '50.00' },
    ] } } as never)
    const rows = await infrastructureService.getAll()
    expect(rows.map((r) => r.cost)).toEqual([
      { kind: 'priced', amount: 124.83, basis: 'us-east-1 list-price estimate', detail: 'instance hours only' },
      page.NO_PRICE_VIEW,
      page.NO_PRICE_VIEW,
    ])
    for (const r of rows) expect(r).not.toHaveProperty('costPerMonth')
  })
})
