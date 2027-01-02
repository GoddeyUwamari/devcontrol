/** Where the graph puts things: every service and dependency given is drawn, none on top of another, and the same each time. */
import { describe, expect, it } from 'vitest'
import { layoutFocus, layoutGraph, NODE } from '../graph-layout'
import { dep, NINE, service } from './fixtures'
import type { ServiceDependency } from '@/lib/types'

interface Box { x: number; y: number }
function overlapping(boxes: Box[], width: number, height: number): number {
  const sorted = [...boxes].sort((a, b) => a.x - b.x)
  let n = 0
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length && sorted[j].x < sorted[i].x + width; j++) if (Math.abs(sorted[i].y - sorted[j].y) < height) n++
  }
  return n
}
/** A made-up workspace of `services` in layers, each row linking a lower number to a higher one. */
function workspace(services: number, dependencies: number): ServiceDependency[] {
  const rows = new Map<string, ServiceDependency>()
  let seed = 7
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
  for (let i = 1; i < services; i++) rows.set(`${Math.floor(i / 3)}-${i}`, dep(`d${i}`, `s${Math.floor(i / 3)}`, `s${i}`))
  while (rows.size < dependencies) {
    const [a, b] = [random(services), random(services)].sort((x, y) => x - y)
    // Keyed and named by the pair: a pair drawn twice is one row.
    if (a !== b) rows.set(`${a}-${b}`, dep(`r${a}-${b}`, `s${a}`, `s${b}`))
  }
  return [...rows.values()]
}

describe('the whole graph', () => {
  it('draws every service and dependency; each service is right of everything that depends on it', () => {
    const { nodes, lines } = layoutGraph(NINE, [])
    const at = new Map(nodes.map((n) => [n.id, n]))
    expect(nodes).toHaveLength(9)
    expect(lines.size).toBe(9)
    for (const d of NINE) expect(at.get(d.sourceServiceId)!.x).toBeLessThan(at.get(d.targetServiceId)!.x)
    expect(overlapping(nodes, NODE.width, NODE.height)).toBe(0)
  })
  it('the order of the rows changes nothing', () => {
    expect(layoutGraph([...NINE].reverse(), [])).toEqual(layoutGraph(NINE, []))
  })
  it('loops, and a pair in two ways, are drawn with a line each', () => {
    const loop = [dep('1', 'a', 'b'), dep('2', 'b', 'c'), dep('3', 'c', 'a'), dep('4', 'c', 'a', { dependencyType: 'data' })]
    const { nodes, lines } = layoutGraph(loop, [])
    expect(nodes).toHaveLength(3)
    expect(new Set([...lines.values()].map((l) => l.path)).size).toBe(4)
    expect([...lines.values()].map((l) => `${l.path} ${l.label.x} ${l.label.y}`).join()).not.toMatch(/NaN|undefined/)
  })
  it('services without dependencies go below the rest', () => {
    const { nodes } = layoutGraph(NINE, [service('lonely'), service('other')])
    expect(nodes).toHaveLength(11)
    const lowest = Math.max(...nodes.filter((n) => !['lonely', 'other'].includes(n.name)).map((n) => n.y))
    for (const n of nodes.filter((x) => ['lonely', 'other'].includes(x.name))) expect(n.y).toBeGreaterThan(lowest)
    expect(overlapping(nodes, NODE.width, NODE.height)).toBe(0)
  })
  it.each([[112, 186], [500, 800], [1500, 2500]])('%i services and %i dependencies: nothing is left out or overlaps', (services, dependencies) => {
    const rows = workspace(services, dependencies)
    const { nodes, lines } = layoutGraph(rows, [])
    expect([nodes.length, lines.size]).toEqual([services, dependencies])
    expect(overlapping(nodes, NODE.width, NODE.height)).toBe(0)
  })
  it('a chain of 3,000 services does not overflow the stack', () => {
    expect(layoutGraph(Array.from({ length: 2999 }, (_, i) => dep(`c${i}`, `s${i}`, `s${i + 1}`)), []).nodes).toHaveLength(3000)
  })
})

describe('one service and its neighbors', () => {
  it.each([false, true])('only direct neighbors, used by before depends on (vertical: %s)', (vertical) => {
    const layout = layoutFocus('id-api-gateway', NINE, vertical)
    const names = (side: string) => layout.neighbors.filter((n) => n.side === side).map((n) => n.name)
    expect(names('used-by')).toEqual(['mobile-bff', 'web-app'])
    expect(names('depends-on')).toEqual(['auth-service', 'billing-service', 'orders-service'])
    expect(layout.lines).toHaveLength(5)
    expect(layout.neighbors.find((n) => n.name === 'auth-service')!.critical).toBe(true)
  })
  it.each([false, true])('40 neighbors are all drawn, inside the area, none overlapping (vertical: %s)', (vertical) => {
    const layout = layoutFocus('id-hub', Array.from({ length: 40 }, (_, i) => dep(`n${i}`, 'hub', `t${i}`)), vertical)
    expect(layout.neighbors).toHaveLength(40)
    expect(overlapping(layout.neighbors, layout.neighbor.width, layout.neighbor.height)).toBe(0)
    for (const n of layout.neighbors) {
      expect(n.x).toBeGreaterThanOrEqual(0)
      expect(n.y).toBeGreaterThanOrEqual(0)
      expect(n.x + layout.neighbor.width).toBeLessThanOrEqual(layout.width)
      expect(n.y + layout.neighbor.height).toBeLessThanOrEqual(layout.height)
    }
  })
  it('a service on both sides is drawn on both sides', () => {
    expect(layoutFocus('id-a', [dep('1', 'a', 'b'), dep('2', 'b', 'a')], false).neighbors.map((n) => n.side)).toEqual(['used-by', 'depends-on'])
  })
})
