/**
 * largestEstimatedCosts (placeholder-costs PR 2, C2): one row per resource (never merged by
 * name), priced figures from the backend rule only -- no "No price", not-running, no-direct-
 * charge or $0 resource -- at most 5 rows largest first, each with its own basis, bars relative
 * to the largest, and no percentage. largestEstimatedCostsCoverage gives the header's K of N.
 */
import { describe, it, expect } from 'vitest'
import { largestEstimatedCosts, largestEstimatedCostsCoverage } from '../costByResource'
import { LAMBDA_PRICE_BASIS, type InventoryCostView } from '@/lib/inventory-cost-display'

const BASIS = 'us-east-1 list-price estimate'
const p = (amount: number, basis = BASIS): InventoryCostView => ({ kind: 'priced', amount, basis, detail: 'instance hours only' })
const NO_PRICE: InventoryCostView = { kind: 'no_price' }
const r = (id: string, serviceName: string, cost: InventoryCostView) => ({ id, serviceName, awsId: `aws-${id}`, cost })

describe('largestEstimatedCosts', () => {
  it('T5.1 keeps two resources with the same name apart', () => {
    const rows = largestEstimatedCosts([r('a', 'web', p(10)), r('b', 'web', p(20))])
    expect(rows.map((row) => [row.id, row.cost])).toEqual([['b', 20], ['a', 10]])
  })

  it('T5.2 leaves out resources with no price, a genuine zero in words, or a $0 figure', () => {
    expect(largestEstimatedCosts([
      r('a', 'a', NO_PRICE), r('b', 'b', p(0)), r('c', 'c', p(7)),
      r('d', 'd', { kind: 'not_running' }), r('e', 'e', { kind: 'no_direct_charge' }), r('f', 'f', { kind: 'no_billable_usage' }),
    ]).map((row) => row.id)).toEqual(['c'])
    expect(largestEstimatedCosts([r('a', 'a', NO_PRICE), r('b', 'b', NO_PRICE)])).toEqual([])
  })

  it('T5.3 returns at most 5 rows, largest first, bars relative to the largest, and no percentage', () => {
    const rows = largestEstimatedCosts([10, 70, 20, 35, 60, 5, 40].map((cost, i) => r(`r${i}`, `n${i}`, p(cost))))
    expect(rows.map((row) => row.cost)).toEqual([70, 60, 40, 35, 20])
    expect(rows[0].barWidth).toBe(100)
    expect(rows.find((row) => row.cost === 35)!.barWidth).toBe(50)
    for (const row of rows) expect(row).not.toHaveProperty('pct')
  })

  it('PR 2: each row keeps its own basis; the header names K of N and Lambda when a Lambda figure is in it', () => {
    const resources = [r('a', 'db', p(124.83)), r('b', 'fn', p(0.41, LAMBDA_PRICE_BASIS)), r('c', 'eks', NO_PRICE), r('d', 'vpc', { kind: 'no_direct_charge' })]
    expect(largestEstimatedCosts(resources).map((row) => row.basis)).toEqual([BASIS, LAMBDA_PRICE_BASIS])
    expect(largestEstimatedCostsCoverage(resources)).toMatchObject({
      basis: 'us-east-1 list-price estimates; Lambda before free tier',
      coverage: '2 of 3 priced · 1 not running, with no direct charge, or with no billable usage',
    })
    expect(largestEstimatedCostsCoverage([r('a', 'db', p(10))]).basis).toBe(BASIS)
  })
})
