import { describe, expect, it } from 'vitest'
import { keepInView } from '../graph-view'

const boxes = [0, 300, 600].map((x) => ({ x, y: 100, width: 148, height: 48 }))
const inside = (view: { x: number; y: number; zoom: number }, size: { width: number; height: number }) =>
  boxes.map((b) => b.x * view.zoom + view.x >= 0 && (b.x + b.width) * view.zoom + view.x <= size.width && b.y * view.zoom + view.y >= 0 && (b.y + b.height) * view.zoom + view.y <= size.height)

describe('a graph area that changes size (3br-1)', () => {
  it('nothing would be cut off: the view is exactly as it was', () => {
    const view = { x: 20, y: 5, zoom: 0.7 }
    expect(keepInView(boxes, { view, size: { width: 1200, height: 400 } }, { width: 700, height: 400 })).toBe(view)
  })
  it('there is room: it moves sideways only as far as needed, at the same zoom', () => {
    const size = { width: 900, height: 400 }
    const view = keepInView(boxes, { view: { x: 300, y: 5, zoom: 1 }, size: { width: 1200, height: 400 } }, size)
    expect(view).toEqual({ x: 900 - 12 - 748, y: 5, zoom: 1 })
    expect(inside(view, size)).toEqual([true, true, true])
  })
  it('there is no room at that zoom: it zooms out only as far as needed', () => {
    const size = { width: 600, height: 400 }
    const view = keepInView(boxes, { view: { x: 10, y: 5, zoom: 1 }, size: { width: 1200, height: 400 } }, size)
    expect(view.zoom).toBeCloseTo((600 - 24) / 748)
    expect(inside(view, size)).toEqual([true, true, true])
  })
  it('a service already outside is not pulled in', () => {
    const view = { x: -400, y: 0, zoom: 1 }
    expect(keepInView(boxes, { view, size: { width: 500, height: 400 } }, { width: 360, height: 400 })).toBe(view)
  })
})
