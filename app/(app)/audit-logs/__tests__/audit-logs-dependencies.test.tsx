/**
 * /audit-logs and its CSV name the dependency an entry is about ("api-gateway →
 * auth-service"), from the names stored in the entry itself. Every other entry,
 * and one without names, reads as before. Service names are customer text: in
 * the file every cell is quoted and none runs as a formula.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import Papa from 'papaparse'

const getAll = vi.hoisted(() => vi.fn())
const demo = vi.hoisted(() => ({ on: false }))

vi.mock('@/lib/services/audit-logs.service', () => ({
  auditLogsService: { getAll, getActions: vi.fn(async () => []), getResourceTypes: vi.fn(async () => []) },
}))
vi.mock('@/lib/services/demo-mode.service', () => ({ demoModeService: { isEnabled: () => demo.on } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [], connection: 'connected' }) },
}))

import AuditLogsPage from '../page'

let nextId = 0
const entry = (fields: Record<string, unknown>) => ({
  id: String((nextId += 1)), user_email: 'owner@example.com', action: 'service.created', resource_type: 'service',
  created_at: '2027-01-01T00:00:00Z', ip_address: '203.0.113.9', metadata: {}, ...fields,
})
const dependency = (source: unknown, target: unknown, fields: Record<string, unknown> = {}) => entry({
  action: 'service_dependency.created', resource_type: 'service_dependency',
  metadata: { source_service_name: source, target_service_name: target, dependency_type: 'runtime' }, ...fields,
})

let csv: Blob | undefined
beforeEach(() => {
  csv = undefined
  demo.on = false
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (blob: Blob) => { csv = blob; return 'blob:x' }, revokeObjectURL: () => {} }))
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function show(data: ReturnType<typeof entry>[]) {
  getAll.mockResolvedValue({ total: data.length, data })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><AuditLogsPage /></QueryClientProvider>)
  await screen.findByText(`Showing ${data.length} ${data.length === 1 ? 'entry' : 'entries'}`)
}

async function exportCsv(): Promise<{ bytes: Buffer; text: string; rows: string[][] }> {
  fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }))
  const bytes = await new Promise<Buffer>((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(Buffer.from(reader.result as ArrayBuffer))
    reader.readAsArrayBuffer(csv!)
  })
  // As a spreadsheet reads it: the marker says "UTF-8" and is not text.
  const text = new TextDecoder('utf-8').decode(bytes)
  return { bytes, text, rows: Papa.parse<string[]>(text).data }
}
const resources = (rows: string[][]) => rows.slice(1).map((row) => row[3])

describe('which dependency an entry is about', () => {
  it('is in the resource column, the phone card and the CSV', async () => {
    await show([dependency('api-gateway', 'auth-service')])
    expect(screen.getAllByText('api-gateway → auth-service')).toHaveLength(2)
    expect(screen.queryByText('service_dependency')).toBeNull()
    expect(resources((await exportCsv()).rows)).toEqual(['api-gateway → auth-service'])
  })

  it('reads as the names were typed', async () => {
    await show([dependency('Auth&#x2F;JWT', 'O&#x27;Brien')])
    expect(screen.getAllByText("Auth/JWT → O'Brien")).toHaveLength(2)
    expect(resources((await exportCsv()).rows)).toEqual(["Auth/JWT → O'Brien"])
  })

  it.each([
    ['no metadata', { metadata: null }],
    ['no names', { metadata: { dependency_type: 'runtime' } }],
    ['one name only', { metadata: { source_service_name: 'api-gateway', target_service_name: null } }],
  ])('an entry with %s still shows, as its type', async (_label, fields) => {
    await show([dependency('', '', fields)])
    expect(screen.getAllByText('service_dependency')).toHaveLength(2)
    expect(resources((await exportCsv()).rows)).toEqual(['service_dependency'])
  })

  it('other entries are as before, whatever their metadata holds', async () => {
    await show([entry({ metadata: { source_service_name: 'x', target_service_name: 'y' } }), entry({ resource_type: null })])
    expect(screen.getAllByText('service')).toHaveLength(2)
    expect(screen.queryByText('x → y')).toBeNull()
    expect(resources((await exportCsv()).rows)).toEqual(['service', ''])
  })
})

describe('search', () => {
  const search = (text: string) => fireEvent.change(screen.getByPlaceholderText('Search by user, action, or resource...'), { target: { value: text } })

  it.each(['AUTH-serv', 'api-gateway → auth', "o'brien"])('finds a dependency by "%s"', async (text) => {
    await show([dependency('api-gateway', 'auth-service'), dependency('O&#x27;Brien', 'db'), entry({})])
    search(text)
    await waitFor(() => expect(screen.getByText('Showing 1 entry')).toBeTruthy())
    expect(screen.queryByText('service')).toBeNull()
  })

  it('still finds every other entry by its type', async () => {
    await show([dependency('a', 'b'), dependency('c', 'd', { action: 'x' }), entry({ action: 'y', resource_type: 'api_key' })])
    search('api_key')
    await waitFor(() => expect(screen.getByText('Showing 1 entry')).toBeTruthy())
    search('service_dependency')
    await waitFor(() => expect(screen.getByText('Showing 2 entries')).toBeTruthy())
  })
})

describe('the table has room for the dependency (3a-3)', () => {
  // jsdom lays nothing out: the widths themselves were measured in Chrome. These keep the numbers they depend on.
  const cells = (text: string) => screen.getAllByText(text)
  const minimums = (row: HTMLElement) =>
    row.style.gridTemplateColumns.match(/minmax\([^)]*\)|\S+/g)!.map((track) => parseInt(track.replace('minmax(', ''), 10))

  it('Resource is never narrower than the name, and the whole table fits a 1024px window', async () => {
    await show([dependency('api-gateway', 'auth-service')])
    const row = cells('api-gateway → auth-service')[0].parentElement!
    const columns = minimums(row)
    expect(columns).toHaveLength(8)
    expect(columns[4]).toBeGreaterThanOrEqual(168 + 8) // the name's measured width, and the cell's padding
    const PADDING = 32 // px-4
    expect(row.className).toContain('px-4')
    const total = columns.reduce((sum, width) => sum + width, PADDING)
    expect(row.className).toContain(`min-w-[${total}px]`)
    expect(total).toBeLessThanOrEqual(1024 - 15 - 112 - 2) // a scrollbar, the page's padding and the card's border
    expect(columns.slice(0, 5).reduce((sum, width) => sum + width, 16)).toBeLessThanOrEqual(768 - 15 - 48 - 2) // Resource ends inside a 768px window
    // The header lines up with the rows.
    expect(screen.getByText('Resource').parentElement!.style.gridTemplateColumns).toBe(row.style.gridTemplateColumns)
  })

  it('a long name, user or action wraps: none is cut off', async () => {
    const long = 'x'.repeat(255)
    await show([dependency(long, long, { user_email: `${long}@example.com` })])
    for (const cell of [...cells(`${long} → ${long}`), cells(`${long}@example.com`)[0], ...cells('service_dependency.created')]) {
      expect(cell.className).toContain('wrap-anywhere')
      expect(cell.className).not.toMatch(/truncate|overflow-hidden|line-clamp/)
    }
  })
})

describe('the CSV file', () => {
  const MARKER = Buffer.from([0xef, 0xbb, 0xbf])
  const expectOneMarker = (bytes: Buffer) => {
    expect(bytes.indexOf(MARKER)).toBe(0)
    expect(bytes.lastIndexOf(MARKER)).toBe(0)
  }

  it('starts with one UTF-8 marker, before the quoted header (3a-1)', async () => {
    await show([dependency('api-gateway', 'auth-service'), entry({})])
    const { bytes } = await exportCsv()
    expectOneMarker(bytes)
    expect(bytes.subarray(3).toString('utf8')).toBe(
      '"Time","User","Action","Resource","Status","Duration","IP"\r\n'
      + '"2027-01-01T00:00:00.000Z","owner@example.com","service_dependency.created","api-gateway → auth-service","","","203.0.113.9"\r\n'
      + '"2027-01-01T00:00:00.000Z","owner@example.com","service.created","service","","","203.0.113.9"')
  })

  it('has the one marker when the list is empty too', async () => {
    demo.on = true // the only way to export an empty list: a search in the demo that finds nothing
    getAll.mockResolvedValue({ total: 0, data: [] })
    render(<QueryClientProvider client={new QueryClient()}><AuditLogsPage /></QueryClientProvider>)
    fireEvent.change(screen.getByPlaceholderText('Search by user, action, or resource...'), { target: { value: 'finds nothing' } })
    await screen.findByText('Showing 0 entries')
    const { bytes } = await exportCsv()
    expectOneMarker(bytes)
    expect(bytes.subarray(3).toString('utf8')).toBe('"Time","User","Action","Resource","Status","Duration","IP"')
  })

  it('has every value under its own heading', async () => {
    await show([entry({ status: 'failed', duration: 1200 })])
    const [header, row] = (await exportCsv()).rows
    expect(Object.fromEntries(header.map((name, i) => [name, row[i]]))).toEqual({
      Time: '2027-01-01T00:00:00.000Z', User: 'owner@example.com', Action: 'service.created', Resource: 'service', Status: 'failed', Duration: '1200', IP: '203.0.113.9',
    })
  })

  it('quotes every cell, so a name cannot add a column or a row', async () => {
    await show([dependency('a,b&quot;c\nd', 'e')])
    const { text, rows } = await exportCsv()
    expect(rows).toEqual([
      ['Time', 'User', 'Action', 'Resource', 'Status', 'Duration', 'IP'],
      ['2027-01-01T00:00:00.000Z', 'owner@example.com', 'service_dependency.created', 'a,b"c\nd → e', '', '', '203.0.113.9'],
    ])
    expect(text).toContain('"Time","User","Action","Resource","Status","Duration","IP"')
    expect(text).toContain('"a,b""c\nd → e"')
  })

  it.each(['=', '+', '-', '@', '\t', '\r'])('a service name starting with %j is text, not a formula', async (start) => {
    await show([dependency(`${start}HYPERLINK(1)\nx`, 'db')])
    expect((await exportCsv()).text).toContain(`"'${start}HYPERLINK(1)\nx → db"`)
  })

  it.each([
    ['user', { user_email: '=1+1' }], ['action', { action: '=1+1' }], ['resource', { resource_type: '=1+1' }],
    ['status', { status: '=1+1' }], ['duration', { duration: '=1+1' }], ['IP', { ip_address: '=1+1' }],
  ])('so is the %s column', async (_column, fields) => {
    await show([entry(fields)])
    const { text } = await exportCsv()
    expect(text).toContain(`"'=1+1"`)
    expect(text).not.toContain('"=1+1"')
  })
})

it('the subtitle says what the page is (audit-2)', async () => {
  await show([entry({})])
  expect(screen.getByText('See who did what in DevControl, and when.')).toBeTruthy()
})
