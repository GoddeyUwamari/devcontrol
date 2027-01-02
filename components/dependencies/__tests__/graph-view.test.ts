import { describe, expect, it } from 'vitest'
import { keepInView, showBox } from '../graph-view'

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

describe('the selected service (3bf-7)', () => {
  const area = { width: 800, height: 400 }
  it('cut off: the view moves only as far as needed, at the same zoom', () => {
    // The third box ends at 848, and its bottom at 448.
    const view = { x: 100, y: 300, zoom: 1 }
    expect(keepInView(boxes, { view, size: area }, area, boxes[2])).toEqual({ x: 800 - 12 - 748, y: 400 - 12 - 148, zoom: 1 })
  })
  it('cut off on the left or at the top: the same', () => {
    expect(keepInView(boxes, { view: { x: -50, y: -120, zoom: 1 }, size: area }, area, boxes[0])).toEqual({ x: 12, y: 12 - 100, zoom: 1 })
  })
  it('wholly visible already: exactly the same view', () => {
    const view = { x: 20, y: 5, zoom: 1 }
    expect(keepInView(boxes, { view, size: area }, area, boxes[1])).toBe(view)
  })
  it('it fits beside the visible ones only a little smaller: zooms out that much, and all are visible', () => {
    const size = { width: 700, height: 400 }
    const view = keepInView(boxes, { view: { x: 10, y: 5, zoom: 1 }, size }, size, boxes[2])
    expect(view.zoom).toBeCloseTo((700 - 24) / 748)
    expect(inside(view, size)).toEqual([true, true, true])
  })
  it('it is too far away to fit with them: it wins, and the zoom stays', () => {
    const far = { x: 5000, y: 100, width: 148, height: 48 }
    const view = keepInView([...boxes, far], { view: { x: 10, y: 5, zoom: 1 }, size: area }, area, far)
    expect(view).toEqual({ x: 800 - 12 - 5148, y: 5, zoom: 1 })
  })
  it('showBox moves one box into view and never changes the zoom for it', () => {
    expect(showBox(boxes[2], { x: 100, y: 5, zoom: 1 }, area)).toEqual({ x: 40, y: 5, zoom: 1 })
  })
})

describe('from service to service (3bh-2)', () => {
  const area = { width: 800, height: 400 }
  const far = { x: 5000, y: 100, width: 148, height: 48 }
  it('never below half the zoom from before the panel opened, whatever the zoom is now', () => {
    const before = { view: { x: 10, y: 50, zoom: 0.55 }, size: area }
    // 0.55 to 0.49 would fit them all, and is less than half of 1.
    const next = { x: 1436, y: 100, width: 148, height: 48 }
    expect(keepInView([...boxes, next], before, area, next, 1)).toEqual({ x: 800 - 12 - 1584 * 0.55, y: 50, zoom: 0.55 })
    expect(keepInView([...boxes, next], before, area, next, 0.9).zoom).toBeCloseTo((800 - 24) / 1584)
    expect(keepInView([...boxes, far], before, area, far, 1).zoom).toBe(0.55)
  })
  it('a smaller area cannot take it below half either: the selected one wins', () => {
    const size = { width: 380, height: 400 }
    const view = keepInView(boxes, { view: { x: 10, y: 50, zoom: 0.55 }, size: area }, size, boxes[2], 1)
    expect(view).toEqual({ x: 380 - 12 - 748 * 0.55, y: 50, zoom: 0.55 })
  })
})
