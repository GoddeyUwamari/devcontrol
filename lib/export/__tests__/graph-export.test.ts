/** The picture of the graph holds everything drawn, whatever the zoom, and is scaled down rather than cut off. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toPng } from 'html-to-image'
import { captionLines, captureGraph, exportGraphToPNG } from '../graph-export'

vi.mock('html-to-image', () => ({ toPng: vi.fn().mockResolvedValue('data:image/png;base64,') }))

function graph(size: string, drawing = '<div class="react-flow__viewport" style="transform: scale(0.1)"></div>') {
  const element = document.createElement('div')
  element.dataset.graphSize = size
  element.dataset.graphCaption = 'Full graph: 95 services, 186 dependencies'
  element.innerHTML = `${drawing}<button>Zoom in</button>`
  return element
}

beforeEach(() => vi.mocked(toPng).mockClear())

describe('captureGraph', () => {
  it.each(['.react-flow__viewport', '[data-graph-drawing]'])('captures the whole drawing (%s) at full size, not the zoom on screen, and leaves the page alone', async (selector) => {
    const element = graph('800 400', selector.startsWith('.') ? undefined : '<div data-graph-drawing></div>')
    const before = element.outerHTML
    const picture = await captureGraph(element)
    const [target, options] = vi.mocked(toPng).mock.calls[0]
    expect(target).toBe(element.querySelector(selector))
    expect(options).toMatchObject({ width: 800, height: 400, pixelRatio: 2, style: { transform: 'none', width: '800px', height: '400px' } })
    expect(picture).toMatchObject({ width: 800, height: 400, caption: 'Full graph: 95 services, 186 dependencies' })
    expect(element.outerHTML).toBe(before)
  })
  it.each(['30000 9000', '4000 30000', '8000 8000', '100 60000'])('a graph of %s is scaled to what a browser can draw', async (size) => {
    const { width, height, ratio } = await captureGraph(graph(size))
    expect(Math.max(width, height) * ratio).toBeLessThanOrEqual(16_000.01)
    expect(width * height * ratio ** 2).toBeLessThanOrEqual(15_000_001)
    expect(`${width} ${height}`).toBe(size)
  })
  it.each(['0 0', ''])('an empty graph (%j) is an error, not an empty picture', async (size) => {
    await expect(captureGraph(graph(size))).rejects.toThrow('Graph is empty')
    await expect(exportGraphToPNG(graph(size))).rejects.toThrow('Failed to export graph as PNG')
    expect(toPng).not.toHaveBeenCalled()
  })
})

describe('captionLines', () => {
  const measure = (text: string) => text.length * 10
  it('a caption that fits is one line, as it is', () => {
    expect(captionLines('svc and its direct neighbors · Critical only', 440, measure)).toEqual(['svc and its direct neighbors · Critical only'])
  })
  it('a long one wraps at spaces, and inside a word only when the word is longer than a line; nothing is lost', () => {
    const caption = `svc and its direct neighbors · matching “orders ${'x'.repeat(70)}”`
    const lines = captionLines(caption, 300, measure)
    expect(lines[0]).toBe('svc and its direct neighbors ·')
    for (const line of lines) expect(measure(line)).toBeLessThanOrEqual(300)
    expect(lines.join('').replace(/ /g, '')).toBe(caption.replace(/ /g, ''))
  })
})

// 3bh-3: the picture itself, drawn on a canvas that records what is put on it.
describe('the PNG picture', () => {
  const LETTER = 12
  let getContext: { mock: { contexts: unknown[] } }
  let texts: { text: string; x: number; y: number }[]
  const ctx = {
    measureText: (text: string) => ({ width: text.length * LETTER }), fillRect: vi.fn(), drawImage: vi.fn(),
    fillText: (text: string, x: number, y: number) => { texts.push({ text, x, y }) },
  }
  beforeEach(() => {
    texts = []
    ctx.drawImage.mockClear()
    vi.stubGlobal('Image', class { width = 600; height = 300; onload = () => {}; set src(_: string) { queueMicrotask(() => this.onload()) } })
    getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,')
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.mocked(toPng).mockResolvedValue('data:image/png;base64,') })
  const draw = async (caption: string) => {
    const element = graph('300 150')
    element.dataset.graphCaption = caption
    await exportGraphToPNG(element)
    const canvas = getContext.mock.contexts.at(-1) as HTMLCanvasElement
    return { lines: texts.filter(({ text }) => !text.startsWith('DevControl - ')), graphTop: ctx.drawImage.mock.calls[0][2] as number, width: canvas.width, height: canvas.height }
  }
  it('a short caption is one line above the graph', async () => {
    const { lines, graphTop } = await draw('svc and its direct neighbors')
    expect(lines.map((l) => l.text)).toEqual(['svc and its direct neighbors'])
    expect(lines[0].y).toBeLessThan(graphTop)
  })
  it('a long caption is drawn whole, in lines that fit the picture, and the graph starts below the last one', async () => {
    const short = await draw('svc')
    texts = []; ctx.drawImage.mockClear()
    const caption = `svc and its direct neighbors · matching “orders ${'x'.repeat(300)}”`
    const { lines, graphTop, width, height } = await draw(caption)
    expect(lines.length).toBeGreaterThan(3)
    expect(lines.map((l) => l.text).join('').replace(/ /g, '')).toBe(caption.replace(/ /g, ''))
    for (const { text, x } of lines) expect(x + text.length * LETTER, text).toBeLessThanOrEqual(width)
    expect(width).toBeLessThan(1100)
    lines.slice(1).forEach((line, i) => expect(line.y - lines[i].y).toBeGreaterThanOrEqual(24))
    expect(graphTop).toBeGreaterThan(lines.at(-1)!.y + 12)
    // The picture is taller by as much as the graph moved down; a canvas has a whole number of pixels.
    expect(Math.abs(height - short.height - (graphTop - short.graphTop))).toBeLessThan(1)
  })
})
