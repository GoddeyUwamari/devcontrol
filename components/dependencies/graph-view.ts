/** Where the whole graph is on screen: the drawing's corner, and how large it is drawn. */
export interface View { x: number; y: number; zoom: number }
export interface Size { width: number; height: number }
export interface Box extends Size { x: number; y: number }

/** Kept free between a service and the edge, where the view has to move. */
const MARGIN = 12

/** How much smaller than before the panel opened the graph may get to show services beside the selected one. Further than that, it is shown instead of them. */
const SMALLEST = 0.5

const edges = (b: Box, view: View) => ({
  left: b.x * view.zoom + view.x, right: (b.x + b.width) * view.zoom + view.x,
  top: b.y * view.zoom + view.y, bottom: (b.y + b.height) * view.zoom + view.y,
})

const isWhole = (b: Box, view: View, size: Size) => {
  const e = edges(b, view)
  return e.left >= 0 && e.top >= 0 && e.right <= size.width && e.bottom <= size.height
}

/** Moves the view only as far as `boxes` need to be wholly visible, and zooms out only when they don't fit at the same zoom. */
function fit(boxes: Box[], view: View, size: Size): View {
  if (boxes.every((b) => isWhole(b, view, size))) return view
  const all = boxes.map((b) => edges(b, view))
  const left = Math.min(...all.map((e) => e.left))
  const top = Math.min(...all.map((e) => e.top))
  const width = Math.max(...all.map((e) => e.right)) - left
  const height = Math.max(...all.map((e) => e.bottom)) - top
  const scale = Math.min(1, (size.width - 2 * MARGIN) / width, (size.height - 2 * MARGIN) / height)
  const place = (start: number, length: number, room: number) => (start < 0 ? MARGIN : start + length > room ? room - MARGIN - length : start)
  return {
    x: place(left, width * scale, size.width) - (left - view.x) * scale,
    y: place(top, height * scale, size.height) - (top - view.y) * scale,
    zoom: view.zoom * scale,
  }
}

/** The view moved only as far as one service needs to be wholly visible. */
export const showBox = (box: Box, view: View, size: Size): View => fit([box], view, size)

/**
 * The view for a graph area that changed size, as it does when the panel beside
 * it opens, or where a service was `selected`. Every service that was wholly
 * visible in `before` still is, and so is the selected one. If they don't fit
 * together at half of `startZoom`, the zoom from before the panel opened, the
 * selected one wins. With nothing to do it is the same view.
 */
export function keepInView(boxes: Box[], before: { view: View; size: Size }, size: Size, selected?: Box, startZoom = before.view.zoom): View {
  const visible = boxes.filter((b) => isWhole(b, before.view, before.size))
  const smallest = startZoom * SMALLEST
  const all = fit(visible, before.view, size)
  const kept = all.zoom >= smallest ? all : before.view
  if (!selected || isWhole(selected, kept, size)) return kept
  const together = fit([...visible, selected], before.view, size)
  return together.zoom >= smallest ? together : showBox(selected, kept, size)
}
