import { byName, sourceName, targetName } from './model'
import type { ServiceDependency } from '@/lib/types'

/**
 * Where each service goes and how each line runs, left to right: every service
 * one column right of everything that depends on it. The same dependencies
 * always give the same picture. Pure, and no layout package.
 */

export const NODE = { width: 148, height: 48 }
const COLUMN = 216
/** Room from one service to the next below it, and for a line that passes a column without stopping. */
interface Spacing { row: number; lane: number }
const ROOMY: Spacing = { row: 120, lane: 28 }
/** For a column of many services: the whole graph must still be worth looking at when it fits the screen. */
const TIGHT: Spacing = { row: 66, lane: 12 }
const ROOMY_SERVICES = 8
const SWEEPS = 6
/** Above this many cells, trying every swap costs more time than the crossings it removes are worth. */
const UNTANGLE_CELLS = 200

export interface Point { x: number; y: number }
export interface LaidOutNode extends Point { id: string; name: string }
/** `end` is the arrow's tip and `heading` the way it points. */
export interface LaidOutLine { id: string; path: string; label: Point; end: Point; heading: 'right' | 'down' | 'up' }
/** Everything is drawn inside `width` and `height`, from 0,0. */
export interface GraphLayout { nodes: LaidOutNode[]; lines: Map<string, LaidOutLine>; width: number; height: number }

interface Cell { key: string; id: string | null; column: number; y: number; before: Cell[]; after: Cell[] }

const mid = (a: Point, c1: Point, c2: Point, b: Point): Point => ({
  x: (a.x + 3 * c1.x + 3 * c2.x + b.x) / 8,
  y: (a.y + 3 * c1.y + 3 * c2.y + b.y) / 8,
})
const xy = (p: Point) => `${Math.round(p.x * 10) / 10} ${Math.round(p.y * 10) / 10}`

/** An S curve between two points; `bend` pushes its middle up or down, so parallel lines part. */
export function curve(a: Point, b: Point, bend = 0, vertical = false): { path: string; label: Point } {
  const c1 = vertical ? { x: a.x + bend, y: (a.y + b.y) / 2 } : { x: (a.x + b.x) / 2, y: a.y + bend }
  const c2 = vertical ? { x: b.x + bend, y: (a.y + b.y) / 2 } : { x: (a.x + b.x) / 2, y: b.y + bend }
  return { path: `M${xy(a)}C${xy(c1)} ${xy(c2)} ${xy(b)}`, label: mid(a, c1, c2, b) }
}

/** Dependencies of each pair, in one direction, with each one's place around the middle: 0, or -0.5 and 0.5, ... */
export function parallelSlots(deps: ServiceDependency[]): Map<string, number> {
  const pairs = new Map<string, ServiceDependency[]>()
  for (const dep of deps) {
    const key = `${dep.sourceServiceId}>${dep.targetServiceId}`
    pairs.set(key, [...(pairs.get(key) ?? []), dep])
  }
  return new Map([...pairs.values()].flatMap((rows) => rows.map((dep, i): [string, number] => [dep.id, i - (rows.length - 1) / 2])))
}

/** Columns by longest path, after setting aside the links that close a loop. Iterative: a long chain must not exhaust the stack. */
function columnsOf(ids: string[], targets: Map<string, string[]>): { column: Map<string, number>; closing: Set<string> } {
  const state = new Map<string, 'open' | 'done'>()
  const closing = new Set<string>()
  const finished: string[] = []
  for (const root of ids) {
    if (state.has(root)) continue
    state.set(root, 'open')
    const stack = [{ id: root, next: 0 }]
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      const target = (targets.get(top.id) ?? [])[top.next++]
      if (target === undefined) {
        state.set(top.id, 'done')
        finished.push(top.id)
        stack.pop()
      } else if (!state.has(target)) {
        state.set(target, 'open')
        stack.push({ id: target, next: 0 })
      } else if (state.get(target) === 'open') {
        closing.add(`${top.id}>${target}`)
      }
    }
  }
  const column = new Map(ids.map((id) => [id, 0]))
  for (const id of finished.reverse()) {
    for (const target of targets.get(id) ?? []) {
      if (!closing.has(`${id}>${target}`)) column.set(target, Math.max(column.get(target)!, column.get(id)! + 1))
    }
  }
  return { column, closing }
}

type Room = (a: Cell, b: Cell) => number
const roomFor = ({ row, lane }: Spacing): Room => (a, b) => (a.id && b.id ? row : a.id || b.id ? (row + lane) / 2 : lane)

/** Moves each cell of a column toward `wanted`, keeping the order and the room between them. */
function settle(cells: Cell[], roomBetween: Room, wanted: (cell: Cell) => number) {
  const want = cells.map(wanted)
  const down = [...want]
  for (let i = 1; i < cells.length; i++) down[i] = Math.max(down[i], down[i - 1] + roomBetween(cells[i - 1], cells[i]))
  const up = [...want]
  for (let i = cells.length - 2; i >= 0; i--) up[i] = Math.min(up[i], up[i + 1] - roomBetween(cells[i], cells[i + 1]))
  cells.forEach((cell, i) => { cell.y = (down[i] + up[i]) / 2 })
}

const average = (cells: Cell[], otherwise: number) => (cells.length === 0 ? otherwise : cells.reduce((sum, c) => sum + c.y, 0) / cells.length)

/** Lines that cross between the columns, by the order of the cells in each. */
function crossings(columns: Cell[][]): number {
  const order = new Map(columns.flatMap((list) => list.map((cell, i): [Cell, number] => [cell, i])))
  let n = 0
  for (const list of columns) {
    const ends = list.map((cell) => cell.after.map((next) => order.get(next)!))
    for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) for (const a of ends[i]) for (const b of ends[j]) if (a > b) n++
  }
  return n
}

/**
 * Swaps neighbors in a column while that removes crossings. Every other pass
 * also takes swaps that change nothing, which gets past orders no single swap
 * improves; the best order seen is kept.
 */
function untangle(columns: Cell[][]) {
  let best = { n: crossings(columns), order: columns.map((list) => [...list]) }
  for (let pass = 0; pass < SWEEPS && best.n > 0; pass++) {
    for (const list of columns) {
      for (let i = 1; i < list.length; i++) {
        const before = crossings(columns)
        ;[list[i - 1], list[i]] = [list[i], list[i - 1]]
        const after = crossings(columns)
        if (after > before || (after === before && pass % 2 === 0)) [list[i - 1], list[i]] = [list[i], list[i - 1]]
        else if (after < best.n) best = { n: after, order: columns.map((l) => [...l]) }
      }
    }
  }
  best.order.forEach((list, i) => { columns[i].splice(0, list.length, ...list) })
}

/** A line through `points`, its corners rounded. */
function rounded(points: Point[]): string {
  let path = `M${xy(points[0])}`
  for (let i = 1; i < points.length - 1; i++) {
    const [from, corner, to] = [points[i - 1], points[i], points[i + 1]]
    const toward = (end: Point) => {
      const length = Math.hypot(end.x - corner.x, end.y - corner.y) || 1
      const r = Math.min(18, length / 2)
      return { x: corner.x + ((end.x - corner.x) * r) / length, y: corner.y + ((end.y - corner.y) * r) / length }
    }
    path += `L${xy(toward(from))}Q${xy(corner)} ${xy(toward(to))}`
  }
  return `${path}L${xy(points[points.length - 1])}`
}

/** `services` are drawn even when no dependency names them, below the rest. */
export function layoutGraph(deps: ServiceDependency[], unlinked: { id: string; name: string }[] = []): GraphLayout {
  const services = new Map<string, { id: string; name: string }>()
  for (const dep of deps) {
    services.set(dep.sourceServiceId, { id: dep.sourceServiceId, name: sourceName(dep) })
    services.set(dep.targetServiceId, { id: dep.targetServiceId, name: targetName(dep) })
  }
  const ordered = [...services.values()].sort(byName)
  const place = new Map(ordered.map((s, i) => [s.id, i]))
  const targets = new Map<string, string[]>()
  for (const dep of deps) {
    const known = targets.get(dep.sourceServiceId) ?? []
    if (!known.includes(dep.targetServiceId)) targets.set(dep.sourceServiceId, [...known, dep.targetServiceId])
  }
  for (const list of targets.values()) list.sort((a, b) => place.get(a)! - place.get(b)!)
  const { column, closing } = columnsOf(ordered.map((s) => s.id), targets)

  // One cell per service, and one per column a longer line only passes through.
  const cells = new Map<string, Cell>()
  const columns: Cell[][] = []
  const addCell = (key: string, id: string | null, at: number): Cell => {
    const cell: Cell = { key, id, column: at, y: 0, before: [], after: [] }
    cells.set(key, cell)
    ;(columns[at] ??= []).push(cell)
    return cell
  }
  for (const s of ordered) addCell(s.id, s.id, column.get(s.id)!)
  const lanes = new Map<string, Cell[]>()
  for (const [source, list] of targets) {
    for (const target of list) {
      const key = `${source}>${target}`
      if (closing.has(key)) continue
      const through: Cell[] = []
      for (let at = column.get(source)! + 1; at < column.get(target)!; at++) through.push(addCell(`${key}@${at}`, null, at))
      lanes.set(key, through)
      const chain = [cells.get(source)!, ...through, cells.get(target)!]
      for (let i = 1; i < chain.length; i++) {
        chain[i - 1].after.push(chain[i])
        chain[i].before.push(chain[i - 1])
      }
    }
  }
  const roomBetween = roomFor(columns.some((list) => list.filter((cell) => cell.id).length > ROOMY_SERVICES) ? TIGHT : ROOMY)
  const centered = (list: Cell[]) => {
    let y = 0
    list.forEach((cell, i) => { y += i === 0 ? 0 : roomBetween(list[i - 1], cell); cell.y = y })
    list.forEach((cell) => { cell.y -= y / 2 })
  }
  columns.forEach(centered)
  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    const forward = sweep % 2 === 0
    for (const list of forward ? columns : [...columns].reverse()) {
      const wanted = new Map(list.map((cell) => [cell, average(forward ? cell.before : cell.after, cell.y)]))
      // Array.sort is stable, so equal cells keep their name order.
      list.sort((a, b) => wanted.get(a)! - wanted.get(b)!)
      settle(list, roomBetween, (cell) => wanted.get(cell)!)
    }
  }
  if (cells.size <= UNTANGLE_CELLS) {
    untangle(columns)
    columns.forEach(centered)
  }
  for (const list of columns) settle(list, roomBetween, (cell) => average([...cell.before, ...cell.after], cell.y))

  const top = Math.min(0, ...[...cells.values()].map((c) => c.y))
  // Room at both sides for a link that goes around a service in the first or last column.
  const margin = closing.size > 0 ? 44 : 0
  const columnX = (at: number) => margin + at * COLUMN
  const nodes: LaidOutNode[] = ordered.map((s) => ({ ...s, x: columnX(column.get(s.id)!), y: Math.round(cells.get(s.id)!.y - top) }))
  const linked = [...nodes]
  // Each link that closes a loop runs back in a lane of its own.
  const closingLane = new Map([...closing].sort().map((key, i) => [key, i * 12]))
  const bottom = nodes.reduce((max, n) => Math.max(max, n.y + NODE.height), 0) + 72 + closing.size * 12
  const perRow = Math.max(4, columns.length)
  ;[...unlinked].filter((s) => !services.has(s.id)).sort(byName).forEach((s, i) => {
    nodes.push({ id: s.id, name: s.name, x: columnX(i % perRow), y: bottom + Math.floor(i / perRow) * (NODE.height + 24) })
  })

  const at = new Map(nodes.map((n) => [n.id, n]))
  const slots = parallelSlots(deps)
  const lines = new Map(deps.map((dep): [string, LaidOutLine] => {
    const from = at.get(dep.sourceServiceId)!
    const to = at.get(dep.targetServiceId)!
    const slot = slots.get(dep.id)!
    const key = `${dep.sourceServiceId}>${dep.targetServiceId}`
    const centerY = NODE.height / 2
    if (closing.has(key)) {
      // The link that closes a loop runs back below every service between its
      // ends. Where a service sits right below an end, it goes around it.
      const lane = Math.max(...linked.filter((n) => n.x >= to.x && n.x <= from.x).map((n) => n.y + NODE.height)) + 30 + closingLane.get(key)! + slot * 12
      const below = (n: LaidOutNode) => linked.some((other) => other.x === n.x && other.y > n.y)
      const gutter = 24 + slot * 8
      const start = below(from)
        ? [{ x: from.x + NODE.width, y: from.y + centerY + slot * 9 }, { x: from.x + NODE.width + gutter, y: from.y + centerY + slot * 9 }, { x: from.x + NODE.width + gutter, y: lane }]
        : [{ x: from.x + NODE.width / 2 + slot * 14, y: from.y + NODE.height }, { x: from.x + NODE.width / 2 + slot * 14, y: lane }]
      const around = below(to)
      const finish = around
        ? [{ x: to.x - gutter, y: lane }, { x: to.x - gutter, y: to.y + centerY + slot * 9 }, { x: to.x - 2, y: to.y + centerY + slot * 9 }]
        : [{ x: to.x + NODE.width / 2 - slot * 14, y: lane }, { x: to.x + NODE.width / 2 - slot * 14, y: to.y + NODE.height + 2 }]
      const [right, left] = [start[start.length - 1], finish[0]]
      return [dep.id, {
        id: dep.id, path: rounded([...start, ...finish]), label: { x: (right.x + left.x) / 2, y: lane },
        end: finish[finish.length - 1], heading: around ? 'right' : 'up',
      }]
    }
    const a = { x: from.x + NODE.width, y: from.y + centerY + slot * 9 }
    const b = { x: to.x - 2, y: to.y + centerY + slot * 9 }
    const through = (lanes.get(key) ?? []).map((cell) => ({ x: columnX(cell.column), y: cell.y - top + centerY + slot * 9 }))
    if (through.length === 0) return [dep.id, { id: dep.id, ...curve(a, b, slot * 26), end: b, heading: 'right' }]
    let path = ''
    let label: Point | null = null
    let last: Point = a
    for (const lane of [...through, b]) {
      const part = curve(last, lane)
      path += label === null ? part.path : part.path.slice(part.path.indexOf('C'))
      label ??= part.label
      last = lane
      if (lane !== b) {
        last = { x: lane.x + NODE.width, y: lane.y }
        path += `L${xy(last)}`
      }
    }
    return [dep.id, { id: dep.id, path, label: label!, end: b, heading: 'right' }]
  }))
  const most = (values: number[]) => values.reduce((max, v) => Math.max(max, v), 0)
  return {
    nodes, lines,
    width: most(nodes.map((n) => n.x + NODE.width)) + margin,
    height: Math.max(most(nodes.map((n) => n.y + NODE.height)), most([...lines.values()].map((l) => l.label.y + 16))),
  }
}

// ── One service and its direct neighbors ────────────────────────────────────

export type NeighborSide = 'used-by' | 'depends-on'
export interface Neighbor extends LaidOutNode { side: NeighborSide; critical: boolean }
export interface FocusLayout {
  width: number
  height: number
  /** Box sizes: the service in the middle, and every neighbor. */
  center: Point & { width: number; height: number }
  neighbor: { width: number; height: number }
  neighbors: Neighbor[]
  lines: LaidOutLine[]
}

function neighborsOf(serviceId: string, deps: ServiceDependency[], side: NeighborSide) {
  const found = new Map<string, { id: string; name: string; critical: boolean; deps: ServiceDependency[] }>()
  for (const dep of deps) {
    if ((side === 'used-by' ? dep.targetServiceId : dep.sourceServiceId) !== serviceId) continue
    const [id, name] = side === 'used-by' ? [dep.sourceServiceId, sourceName(dep)] : [dep.targetServiceId, targetName(dep)]
    const entry = found.get(id) ?? { id, name, critical: false, deps: [] }
    entry.critical ||= dep.isCritical
    entry.deps.push(dep)
    found.set(id, entry)
  }
  return [...found.values()].sort(byName)
}

/** Left to right (the page) or top to bottom (a phone): used by, the service, depends on. Every neighbor is placed. */
export function layoutFocus(serviceId: string, deps: ServiceDependency[], vertical: boolean): FocusLayout {
  const sides = { 'used-by': neighborsOf(serviceId, deps, 'used-by'), 'depends-on': neighborsOf(serviceId, deps, 'depends-on') }
  const most = Math.max(sides['used-by'].length, sides['depends-on'].length)
  const neighbor = vertical ? { width: most <= 2 ? 120 : 108, height: 52 } : NODE
  const step = (n: number) => (vertical ? (n <= 2 ? 160 : 114) : n <= 2 ? 140 : n === 3 ? 110 : 72)
  const span = Math.max(...Object.values(sides).map((list) => (list.length - 1) * step(list.length)), 0)
  const width = vertical ? Math.max(356, span + neighbor.width + 20) : 600
  const height = vertical ? 330 : Math.max(380, span + NODE.height + 112)
  const center = vertical ? { x: width / 2 - 80, y: 138, width: 160, height: 52 } : { x: 226, y: height / 2 - NODE.height / 2, ...NODE }
  const neighbors: Neighbor[] = []
  const lines: LaidOutLine[] = []
  for (const side of ['used-by', 'depends-on'] as const) {
    const list = sides[side]
    const slots = parallelSlots(list.flatMap((n) => n.deps))
    list.forEach((n, i) => {
      const along = (i - (list.length - 1) / 2) * step(list.length)
      const node: Neighbor = {
        id: n.id, name: n.name, side, critical: n.critical,
        ...(vertical
          ? { x: width / 2 + along - neighbor.width / 2, y: side === 'used-by' ? 18 : 256 }
          : { x: side === 'used-by' ? 16 : 436, y: height / 2 + along - NODE.height / 2 }),
      }
      neighbors.push(node)
      const [from, to] = side === 'used-by' ? [{ ...node, ...neighbor }, center] : [center, { ...node, ...neighbor }]
      for (const dep of n.deps) {
        const slot = slots.get(dep.id)!
        const a = vertical ? { x: from.x + from.width / 2 + slot * 9, y: from.y + from.height } : { x: from.x + from.width, y: from.y + from.height / 2 + slot * 9 }
        const b = vertical ? { x: to.x + to.width / 2 + slot * 9, y: to.y - 2 } : { x: to.x - 2, y: to.y + to.height / 2 + slot * 9 }
        lines.push({ id: dep.id, ...curve(a, b, slot * 16, vertical), end: b, heading: vertical ? 'down' : 'right' })
      }
    })
  }
  return { width, height, center, neighbor, neighbors, lines }
}
