/**
 * Placeholder-costs PR 2, D4 and F-8: the Cost Efficiency page's resource sections.
 *   - F-8: the efficiency score no longer uses cost. Lifecycle state is the only factor left and
 *     carries the full weight (stopped 15, starting 35, otherwise 100); changing any cost input
 *     never moves it. The explanation says so.
 *   - Every figure is a priced one from the backend rule, with its basis and K of N; an unpriced
 *     resource is never plotted, averaged, summed or listed as $0.
 *   - The demo inventory follows the same rule (item 3).
 */
import { describe, expect, it } from 'vitest'
import type { InfrastructureResource } from '@/lib/types'
import type { InventoryCostView } from '@/lib/inventory-cost-display'
import {
  buildEfficiencyModel,
  DEMO_EFFICIENCY_RESOURCES,
  describeNotRunning,
  deriveEfficiencyScore,
  EFFICIENCY_SCORE_BY_STATE,
  RUNNING_STATE_EXPLANATION,
} from '../efficiency-model'

const P = (amount: number, basis = 'us-east-1 list-price estimate'): InventoryCostView => ({ kind: 'priced', amount, basis, detail: 'x' })
const res = (id: string, status: InfrastructureResource['status'], cost: InventoryCostView, resourceType = 'rds', serviceName = id): InfrastructureResource =>
  ({ id, serviceId: id, serviceName, resourceType: resourceType as never, awsId: id, awsRegion: 'us-east-1', status, cost, createdAt: '', updatedAt: '' })

const COSTS: InventoryCostView[] = [P(0.4), P(60), P(250), P(600), P(1200), P(99999), { kind: 'no_price' }, { kind: 'not_running' }, { kind: 'no_direct_charge' }, { kind: 'no_billable_usage' }]

describe('F-8: the efficiency score does not use cost', () => {
  it.each([['running'], ['stopped'], ['pending'], [null], ['in-use']] as const)('status %p: the score is the same for every cost input', (status) => {
    const scores = new Set(COSTS.map((cost) => deriveEfficiencyScore({ status, cost } as never)))
    expect(scores.size).toBe(1)
  })

  it('the state carries the full weight: stopped 15, starting 35, running (or no state) 100', () => {
    expect(EFFICIENCY_SCORE_BY_STATE).toEqual({ stopped: 15, pending: 35, other: 100 })
    expect(deriveEfficiencyScore({ status: 'stopped' })).toBe(15)
    expect(deriveEfficiencyScore({ status: 'pending' })).toBe(35)
    expect(deriveEfficiencyScore({ status: 'running' })).toBe(100)
    expect(deriveEfficiencyScore({ status: null })).toBe(100)
  })

  it('the old cost buckets are gone: a $1,200 and a $0.40 running resource score alike', () => {
    expect(deriveEfficiencyScore(res('a', 'running', P(1200)))).toBe(deriveEfficiencyScore(res('b', 'running', P(0.4))))
  })

  it('the explanation says it is the lifecycle state, not utilization, and cost is not part of it', () => {
    expect(RUNNING_STATE_EXPLANATION).toContain("Running state is the resource's lifecycle state: Running, Starting or Stopped")
    expect(RUNNING_STATE_EXPLANATION).toContain('cost is not part of it')
    expect(RUNNING_STATE_EXPLANATION).not.toMatch(/%|\befficient\b|efficiency score/i)
  })

  it('wasteful membership and quadrants follow the state alone: re-pricing the same resources moves nothing but positions', () => {
    const a = buildEfficiencyModel([res('x', 'stopped', P(1)), res('y', 'running', P(5))])
    const b = buildEfficiencyModel([res('x', 'stopped', P(9000)), res('y', 'running', P(2))])
    expect(a.wasteful.map((w) => w.name)).toEqual(b.wasteful.map((w) => w.name))
    expect(a.scatter.map((s) => s.y)).toEqual(b.scatter.map((s) => s.y))
  })
})

describe('D4: priced figures only, never $0 for a missing price', () => {
  const resources = [
    res('db', 'running', P(124.83)),
    res('fn', 'running', P(0.4, 'us-east-1 list price, before free tier'), 'lambda'),
    res('vm', 'running', { kind: 'no_price' }, 'ec2'),
    res('stopped-vm', 'stopped', { kind: 'not_running' }, 'ec2'),
    res('starting-vm', 'pending', { kind: 'no_price' }, 'ec2'),
    res('net', null, { kind: 'no_direct_charge' }, 'vpc'),
  ]
  const m = buildEfficiencyModel(resources)

  it('Cost Per Resource averages over the K priced resources, with the basis and K of N', () => {
    expect(m.costPerResource.amount).toBeCloseTo((124.83 + 0.4) / 2, 10)
    expect(m.costPerResource.value).toBe('$62.62')
    expect(m.costPerResource.note).toBe('Average of the priced resources · us-east-1 list-price estimates; Lambda before free tier · 2 of 4 priced · 2 not running, with no direct charge, or with no billable usage')
  })

  it('Stopped or Starting sums priced figures only; here none is priced, so "No price" with K of N -- never a running-rate $ or $0', () => {
    expect(m.notRunning.value).toBe('No price')
    expect(m.notRunning.note).toBe('0 of 1 priced · 1 not running, with no direct charge, or with no billable usage')
    expect(m.notRunning.amount).toBeNull()
  })

  it('the scatter plots priced resources only, at the unrounded figure', () => {
    expect(m.scatter.map((s) => [s.name, s.x])).toEqual([['db', 124.83], ['fn', 0.4]])
    expect(m.unplotted).toBe(4)
  })

  it('the wasteful list is the stopped and starting resources, each with the rule\'s words, priced first', () => {
    expect(m.wasteful.map((w) => [w.name, w.cost.kind, w.issue])).toEqual([
      ['stopped-vm', 'not_running', 'Resource not running'],
      ['starting-vm', 'no_price', 'Resource not running'],
    ])
    for (const w of m.wasteful) expect(w.savings).toBeNull()
  })

  it('a service total is its priced figures with K of N, or "No price"; never "$0/mo"', () => {
    const by = Object.fromEntries(m.services.map((s) => [s.name, s.cost]))
    expect(by.db).toMatchObject({ value: '$124.83', amount: 124.83 })
    expect(by.vm).toMatchObject({ value: 'No price', amount: null })
    expect(by.net).toMatchObject({ value: 'No direct charge', amount: null })
    for (const s of m.services) expect(`${s.cost.value}`).not.toMatch(/^\$0(\.00)?$/)
  })
})

describe('item 3: the demo inventory follows the rule', () => {
  const demo = buildEfficiencyModel(DEMO_EFFICIENCY_RESOURCES)

  it('priced demo rows are only those the rule could price, each with its basis', () => {
    const priced = DEMO_EFFICIENCY_RESOURCES.filter((r) => r.cost.kind === 'priced')
    expect(priced.map((r) => [r.resourceType, r.awsRegion])).toEqual([['rds', 'us-east-1'], ['rds', 'us-east-1'], ['lambda', 'us-east-1'], ['ebs', 'us-east-1']])
    for (const r of DEMO_EFFICIENCY_RESOURCES.filter((x) => ['eks', 'ec2', 'cloudfront'].includes(x.resourceType as string) || x.awsRegion !== 'us-east-1')) {
      expect(r.cost.kind).not.toBe('priced')
    }
  })

  it('the demo tiles, scatter and lists carry the same basis and K of N as real mode', () => {
    expect(demo.costPerResource.note).toContain('4 of 9 priced · 3 not running, with no direct charge, or with no billable usage')
    expect(demo.scatter).toHaveLength(4)
    expect(demo.notRunning.value).toBe('No price')
    expect(JSON.stringify(demo)).not.toMatch(/1456|1243|2341|1876|938\.15/)
  })
})

describe('review N-1: the Stopped or Starting tile when nothing is stopped or starting', () => {
  it('three running resources: "None" and "None stopped or starting of 3", never "No discovered resources"', () => {
    const m = buildEfficiencyModel([
      res('db', 'running', P(124.83)),
      res('vm', 'running', { kind: 'no_price' }, 'ec2'),
      res('net', 'running', { kind: 'no_direct_charge' }, 'vpc'),
    ])
    expect(m.notRunning.value).toBe('None')
    expect(m.notRunning.note).toBe('None stopped or starting of 3')
    expect(m.notRunning.amount).toBeNull()
    expect(JSON.stringify(m.notRunning)).not.toMatch(/No discovered resources|\$/)
    // The same page's other tile still counts the account's resources.
    expect(m.costPerResource.note).toContain('1 of 2 priced')
  })

  it('resources with no lifecycle state are not stopped or starting either', () => {
    expect(describeNotRunning([res('net', null, { kind: 'no_direct_charge' }, 'vpc')])).toMatchObject({ value: 'None', note: 'None stopped or starting of 1', amount: null })
  })

  it('zero resources: the existing empty wording stays', () => {
    const m = buildEfficiencyModel([])
    expect(m.notRunning).toMatchObject({ value: '—', note: 'No discovered resources', amount: null })
  })

  it('some stopped: unchanged -- the priced sum with basis and K of N, or the rule\'s words', () => {
    const resources = [
      res('db', 'running', P(124.83)),
      res('stopped-db', 'stopped', P(20)),
      res('starting-db', 'pending', P(5.5)),
      res('stopped-vm', 'stopped', { kind: 'not_running' }, 'ec2'),
    ]
    expect(describeNotRunning(resources)).toMatchObject({
      value: '$25.50',
      note: 'us-east-1 list-price estimate · 2 of 2 priced · 1 not running, with no direct charge, or with no billable usage',
      amount: 25.5,
    })
    expect(describeNotRunning([res('stopped-vm', 'stopped', { kind: 'not_running' }, 'ec2')])).toMatchObject({
      value: 'Not running: no instance-hour charge',
      note: '1 not running, with no direct charge, or with no billable usage',
      amount: null,
    })
  })
})
