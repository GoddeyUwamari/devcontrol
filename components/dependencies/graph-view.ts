/** Where the whole graph is on screen: the drawing's corner, and how large it is drawn. */
export interface View { x: number; y: number; zoom: number }
export interface Size { width: number; height: number }
export interface Box extends Size { x: number; y: number }

/** Kept free between a service and the edge, where the view has to move. */
const MARGIN = 12

/**
 * The view for a graph area that changed size, as it does when the panel beside
 * it opens. Every service that was wholly visible in `before` still is: if any
 * would be cut off, the view moves, and zooms out only when they don't fit at
 * the same zoom. Otherwise it is the same view.
 */
export function keepInView(boxes: Box[], before: { view: View; size: Size }, size: Size): View {
  const { view } = before
  const edges = (b: Box) => ({
    left: b.x * view.zoom + view.x, right: (b.x + b.width) * view.zoom + view.x,
    top: b.y * view.zoom + view.y, bottom: (b.y + b.height) * view.zoom + view.y,
  })
  const visible = boxes.map(edges).filter((e) => e.left >= 0 && e.top >= 0 && e.right <= before.size.width && e.bottom <= before.size.height)
  if (visible.every((e) => e.right <= size.width && e.bottom <= size.height)) return view

  const left = Math.min(...visible.map((e) => e.left))
  const top = Math.min(...visible.map((e) => e.top))
  const width = Math.max(...visible.map((e) => e.right)) - left
  const height = Math.max(...visible.map((e) => e.bottom)) - top
  const scale = Math.min(1, (size.width - 2 * MARGIN) / width, (size.height - 2 * MARGIN) / height)
  const place = (start: number, length: number, room: number) => (start + length <= room ? start : room - MARGIN - length)
  return {
    x: place(left, width * scale, size.width) - (left - view.x) * scale,
    y: place(top, height * scale, size.height) - (top - view.y) * scale,
    zoom: view.zoom * scale,
  }
}
