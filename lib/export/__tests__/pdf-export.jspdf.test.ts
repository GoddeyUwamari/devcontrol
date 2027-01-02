/**
 * The dependency report PDF (exportDependencyReport), generated with the real
 * jsPDF and jspdf-autotable. dependency-export-truth.test.ts replaces both
 * with fakes to pin the wording; this file checks the document jsPDF actually
 * produces: a complete PDF, the pages its content needs (60 dependencies make
 * the table paginate), the text on them, and the embedded graph image.
 * Only html-to-image is stubbed (jsdom cannot render), with a real PNG, and
 * doc.save keeps the bytes instead of downloading them.
 * Added with dependency batch A1 (jspdf 4.0.0 -> 4.2.1).
 *
 * Set PDF_SAMPLE_DIR to also write each document there for inspection.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { jsPDF } from 'jspdf'
import { LOOP_SENTENCE } from '@/lib/dependency-loop'
import { exportDependencyReport } from '../pdf-export'
import { prepareDependencyExport } from '@/components/dependencies/ExportMenu'
import type { CircularDependency, ServiceDependency } from '@/lib/types'

/** A valid 4x4 RGB PNG, encoded here (signature, IHDR, IDAT, IEND). */
function tinyPngDataUrl(): string {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, sum])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(4, 0); ihdr.writeUInt32BE(4, 4); ihdr[8] = 8; ihdr[9] = 2 // 8-bit RGB
  const rows = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0, ...Array(12).fill(0x25)])))
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0)),
  ])
  return `data:image/png;base64,${png.toString('base64')}`
}

vi.mock('html-to-image', () => ({ toPng: vi.fn(async () => tinyPngDataUrl()) }))

// The real jsPDF; only save() (set per instance, so not spy-able on the
// prototype) keeps the bytes instead of starting a download.
const saved = vi.hoisted(() => [] as Array<{ filename: string; bytes: Buffer }>)
vi.mock('jspdf', async (importActual) => {
  const actual = await importActual<typeof import('jspdf')>()
  class CapturingPdf extends actual.jsPDF {
    constructor(...args: ConstructorParameters<typeof actual.jsPDF>) {
      super(...args)
      this.save = ((filename?: string) => {
        saved.push({ filename: filename ?? '', bytes: Buffer.from(this.output('arraybuffer')) })
        return this
      }) as unknown as typeof this.save
    }
  }
  return { ...actual, jsPDF: CapturingPdf }
})

/** jsPDF text (uncompressed): every string drawn with Tj, unescaped and joined. */
function pdfText(buffer: Buffer): string {
  const raw = buffer.toString('latin1')
  const parts: string[] = []
  const re = /\(((?:\\.|[^\\)])*)\)\s*Tj/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw)) !== null) parts.push(m[1].replace(/\\([()\\])/g, '$1'))
  return parts.join(' ')
}

/** Structural checks for a complete PDF; returns its page count. */
function expectCompletePdf(buffer: Buffer): number {
  const raw = buffer.toString('latin1')
  expect(raw.startsWith('%PDF-1.')).toBe(true)
  expect(raw.trimEnd().endsWith('%%EOF')).toBe(true)
  expect(raw).toMatch(/\/Type \/Catalog/)
  expect(raw).toMatch(/\bstartxref\s+\d+\s+%%EOF/)
  const pageObjects = (raw.match(/\/Type \/Page\b(?!s)/g) ?? []).length
  const treeCount = Number(/\/Type \/Pages[\s\S]*?\/Count (\d+)/.exec(raw)?.[1])
  expect(treeCount).toBe(pageObjects)
  return pageObjects
}

function dep(i: number, isCritical: boolean): ServiceDependency {
  const n = String(i).padStart(2, '0')
  return {
    id: `d${n}`, organizationId: 'org', sourceServiceId: `svc-${n}`, targetServiceId: `svc-${n}-db`,
    sourceServiceName: `fixture-svc-${n}`, targetServiceName: `fixture-db-${n}`,
    dependencyType: 'data', isCritical, description: `fixture dependency ${n}`,
    createdBy: 'owner@example.invalid', createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
  }
}
const DEPS = Array.from({ length: 60 }, (_, i) => dep(i + 1, i % 4 === 0))
const CYCLES: CircularDependency[] = [
  {
    cycle: [{ serviceId: 'svc-01', serviceName: 'fixture-svc-01' }, { serviceId: 'svc-02', serviceName: 'fixture-svc-02' }],
    path: 'fixture-svc-01 → fixture-svc-02 → fixture-svc-01', dependencyIds: [], severity: 'error',
  },
]
const NOW = new Date('2026-10-19T12:00:00.000Z')

beforeEach(() => {
  saved.length = 0
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

function sample(name: string, bytes: Buffer): void {
  const dir = process.env.PDF_SAMPLE_DIR
  if (!dir) return
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, name), bytes)
}

describe('dependency report PDF (real jsPDF)', () => {
  it('with the graph: cover, summary, embedded graph, a two-page table, cycles', async () => {
    const { exportData, stats } = prepareDependencyExport(DEPS, CYCLES, NOW)
    const graph = document.createElement('div')
    graph.dataset.graphSize = '600 380'
    graph.dataset.graphCaption = 'billing-service and its direct neighbors'
    graph.innerHTML = '<div class="react-flow__viewport"></div><div class="react-flow__controls"></div>'
    const before = graph.outerHTML

    await exportDependencyReport(exportData, stats, graph, CYCLES[0].path)

    expect(saved).toHaveLength(1)
    expect(saved[0].filename).toMatch(/^devcontrol-dependency-report-\d{4}-\d{2}-\d{2}-\d{4}\.pdf$/)
    const pdf = saved[0].bytes
    sample('dependency-report.pdf', pdf)

    expect(expectCompletePdf(pdf)).toBe(6) // the table runs onto a second page
    const raw = pdf.toString('latin1')
    expect(raw).toMatch(/\/Subtype \/Image/)
    expect(raw).toMatch(/\/Width 4\s*\/Height 4/)
    const text = pdfText(pdf)
    expect(text).toContain('Service Dependencies')
    expect(text).toContain('Total Dependencies: 60')
    expect(text).toContain('Dependency Graph')
    expect(text).toContain('fixture-svc-01')
    expect(text).toContain('fixture-db-60')
    expect(text).toMatch(/Circular Dependencies\)?\D*fixture-svc-01 -> fixture-svc-02 -> fixture-svc-01\. These services depend on/) // no number before it
    expect(text).not.toMatch(/deployment issues|runtime failures/i)
    expect(text).not.toContain('(Graph could not be embedded in this report)')
    expect(text).toContain('Page 6 of 6')
    expect(text).toContain('billing-service and its direct neighbors')
    // Only the drawing is captured: the page and its controls aren't touched.
    expect(graph.outerHTML).toBe(before)
    expect((graph.querySelector('.react-flow__controls') as HTMLElement).style.display).toBe('')
  })

  it('a loop longer than one line wraps inside the page, whole (3br-8 L5)', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `a-rather-long-service-name-${String(i + 1).padStart(2, '0')}`)
    const { exportData, stats } = prepareDependencyExport(DEPS.slice(0, 3), CYCLES, NOW)
    await exportDependencyReport(exportData, stats, null, [...names, names[0]].join(' → '))

    const raw = saved[0].bytes.toString('latin1')
    const page = raw.slice(raw.indexOf(`(${names[0]} ->`))
    const lines = [...page.slice(0, page.indexOf('ET')).matchAll(/\(((?:\\.|[^\\)])*)\)\s*Tj/g)].map((m) => m[1].replace(/\\([()\\])/g, '$1'))
    expect(lines.length).toBeGreaterThan(3)
    expect(lines.join(' ')).toBe(`${[...names, names[0]].join(' -> ')}. ${LOOP_SENTENCE}`)
    const measure = new jsPDF({ unit: 'in', format: 'letter' })
    measure.setFontSize(11)
    for (const line of lines) expect(measure.getTextWidth(line), line).toBeLessThanOrEqual(7)
  })

  it('without the graph: no image and no graph page', async () => {
    const { exportData, stats } = prepareDependencyExport(DEPS.slice(0, 3), [], NOW)
    await exportDependencyReport(exportData, stats, null, null)

    const pdf = saved[0].bytes
    sample('dependency-report-no-graph.pdf', pdf)
    expect(expectCompletePdf(pdf)).toBe(3)
    expect(pdf.toString('latin1')).not.toMatch(/\/Subtype \/Image/)
    const text = pdfText(pdf)
    expect(text).not.toContain('Dependency Graph')
    expect(text).toContain('No circular dependencies detected')
    expect(text).toContain('Page 3 of 3')
  })
})
