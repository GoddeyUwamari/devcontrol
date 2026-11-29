/**
 * PR 2 follow-up: relabelling the score as a running state must not move any resource. Quadrant
 * and wasteful-list membership pinned (recorded on a7462423, before the relabel).
 */
import { describe, expect, it } from 'vitest'
import type { InfrastructureResource } from '@/lib/types'
import type { InventoryCostView } from '@/lib/inventory-cost-display'
import { buildEfficiencyModel, DEMO_EFFICIENCY_RESOURCES, DEMO_WASTEFUL_SAVINGS } from '../efficiency-model'

const P = (amount: number): InventoryCostView => ({ kind: 'priced', amount, basis: 'us-east-1 list-price estimate', detail: 'x' })
const res = (id: string, status: InfrastructureResource['status'], cost: InventoryCostView, resourceType = 'rds'): InfrastructureResource =>
  ({ id, serviceId: id, serviceName: id, resourceType: resourceType as never, awsId: id, awsRegion: 'us-east-1', status, cost, createdAt: '', updatedAt: '' })

const MIXED = [
  res('run-big', 'running', P(20000)),
  res('run-small', 'running', P(12)),
  res('avail', 'available', P(40)),
  res('vol', 'in-use', P(5), 'ebs'),
  res('stop-big', 'stopped', P(16000)),
  res('stop-small', 'stopped', P(3)),
  res('start-big', 'pending', P(30000)),
  res('start-small', 'pending', P(1)),
  res('nostate', null, P(7), 'lambda'),
  res('vm', 'stopped', { kind: 'not_running' }, 'ec2'),
  res('vm2', 'pending', { kind: 'no_price' }, 'ec2'),
]

describe('PR 2 follow-up: quadrant and wasteful membership unchanged by the running-state labels', () => {
  it('mixed inventory', () => {
    const m = buildEfficiencyModel(MIXED)
    expect(m.scatter.map((s) => [s.name, s.q])).toEqual([
      ['run-big', 'strategic'], ['run-small', 'efficient'], ['avail', 'efficient'], ['vol', 'efficient'],
      ['stop-big', 'low-roi'], ['stop-small', 'at-risk'], ['start-big', 'low-roi'], ['start-small', 'at-risk'], ['nostate', 'efficient'],
    ])
    expect(m.wasteful.map((w) => w.name)).toEqual(['start-big', 'stop-big', 'stop-small', 'start-small', 'vm'])
    expect(m.services.map((s) => s.name)).toEqual(['avail', 'nostate', 'run-big', 'run-small', 'vol', 'start-big', 'start-small', 'vm2', 'stop-big', 'stop-small', 'vm'])
  })

  it('demo inventory', () => {
    const m = buildEfficiencyModel(DEMO_EFFICIENCY_RESOURCES, DEMO_WASTEFUL_SAVINGS)
    expect(m.scatter.map((s) => [s.name, s.q])).toEqual([['rds-primary', 'efficient'], ['rds-replica', 'efficient'], ['lambda-api', 'efficient'], ['ebs-data-volume', 'efficient']])
    expect(m.wasteful.map((w) => [w.name, w.savings])).toEqual([['payment-processor', 497], ['staging-rds', 375], ['dev-ec2', null]])
  })
})
