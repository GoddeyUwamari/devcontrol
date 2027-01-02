/** The picture of the graph holds everything drawn, whatever the zoom, and is scaled down rather than cut off. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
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
