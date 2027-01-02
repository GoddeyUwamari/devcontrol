/**
 * /dependencies shows only what service_dependencies, the organization's
 * registered services and the loop check hold -- no demo data, no generated
 * metrics, no browser cache -- and never another organization's rows.
 *
 * Runs the REAL AuthProvider, the REAL page and the REAL service modules. The
 * network is faked one level lower, at the axios instance, answering with the
 * JSON the backend routes send (backend/src/controllers/dependencies.controller.ts,
 * backend/src/routes/services.routes.ts GET /registered). Also faked: the
 * router (useSearchParams follows window.history, as Next's does), React Flow's
 * canvas, next/dynamic's loader, the screen width and the file-writing exports.
 * The session's organization and role are the access token's claims.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { render, screen, act, waitFor, fireEvent, within } from '@testing-library/react'
import { AxiosError } from 'axios'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import DependenciesPage from '../page'
import { LOADING_TIMEOUT_MS } from '@/components/dependencies/DependenciesView'
import { AuthProvider, useAuth } from '@/lib/contexts/auth-context'
import api from '@/lib/api'
import { authService } from '@/lib/services/auth.service'
import { organizationsService } from '@/lib/services/organizations.service'
import { exportDependenciesToCSV } from '@/lib/export/csv-export'
import { exportDependencyReport } from '@/lib/export/pdf-export'
import { exportGraphToPNG } from '@/lib/export/graph-export'

const toasts = vi.hoisted(() => [] as { message: string; id: unknown }[])
vi.mock('sonner', () => ({
  toast: Object.assign((message: string, options?: { id?: unknown }) => { toasts.push({ message, id: options?.id }) }, { success: () => {}, error: () => {} }),
}))

vi.mock('next/navigation', async () => {
  const React = await import('react')
  const listeners = new Set<() => void>()
  const subscribe = (f: () => void) => { listeners.add(f); window.addEventListener('popstate', f); return () => { listeners.delete(f); window.removeEventListener('popstate', f) } }
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = window.history[method].bind(window.history)
    window.history[method] = (...args: Parameters<History['pushState']>) => { original(...args); listeners.forEach((f) => f()) }
  }
  const router = { push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} }
  return {
    useRouter: () => router,
    usePathname: () => '/dependencies',
    useSearchParams: () => new URLSearchParams(React.useSyncExternalStore(subscribe, () => window.location.search, () => '')),
  }
})

// next/dynamic -> React.lazy, so the real graph renders.
vi.mock('next/dynamic', async () => {
  const React = await import('react')
  return {
    default: (loader: () => Promise<React.ComponentType>) => {
      const Lazy = React.lazy(async () => ({ default: await loader() }))
      return (props: object) => React.createElement(React.Suspense, { fallback: null }, React.createElement(Lazy, props))
    },
  }
})

// React Flow's canvas needs layout APIs jsdom lacks. The page's own node and line components render, without the canvas.
const flow = vi.hoisted(() => ({
  fitView: [] as unknown[],
  /** The view after Fit to screen, and where the page has since put it. */
  view: { x: 0, y: 0, zoom: 1 },
  nodes: [] as { id: string; position: { x: number; y: number } }[],
}))
vi.mock('@xyflow/react', () => {
  const api = {
    zoomIn: () => {}, zoomOut: () => {}, setCenter: () => {}, getZoom: () => 1, screenToFlowPosition: (p: unknown) => p,
    fitView: async (options: unknown) => { flow.fitView.push(options); flow.view = { x: 0, y: 0, zoom: 1 } },
    getViewport: () => flow.view, setViewport: async (view: typeof flow.view) => { flow.view = view },
  }
  /* eslint-disable @typescript-eslint/no-explicit-any */
  return {
    ReactFlowProvider: ({ children }: any) => children,
    Handle: ({ type }: any) => <i data-handle={type} />,
    EdgeLabelRenderer: ({ children }: any) => <foreignObject>{children}</foreignObject>,
    Position: { Left: 'left', Right: 'right' },
    useReactFlow: () => api,
    ReactFlow: ({ nodes, edges, nodeTypes, edgeTypes }: any) => { flow.nodes = nodes; return (
      <div data-testid="whole-graph" className="react-flow__viewport">
        {nodes.map((n: any) => { const View = nodeTypes[n.type]; return <div key={n.id} data-node={n.id}><View id={n.id} data={n.data} /></div> })}
        <svg>{edges.map((e: any) => { const View = edgeTypes[e.type]; return <View key={e.id} id={e.id} data={e.data} /> })}</svg>
      </div>
    ) },
  }
  /* eslint-enable @typescript-eslint/no-explicit-any */
})
vi.mock('@xyflow/react/dist/style.css', () => ({}))

// The helpers that build and download files; their output is tested in lib/export/__tests__.
vi.mock('@/lib/export/csv-export', () => ({ exportDependenciesToCSV: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/export/pdf-export', () => ({ exportDependencyReport: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/export/graph-export', () => ({ exportGraphToPNG: vi.fn().mockResolvedValue(undefined) }))

const ORG = {
  a: { id: '00000000-0000-4000-8000-00000000000a', name: 'Org A', slug: 'org-a' },
  b: { id: '00000000-0000-4000-8000-00000000000b', name: 'Org B', slug: 'org-b' },
} as const
const USER = { id: '00000000-0000-4000-8000-0000000000aa', email: 'user@example.invalid', fullName: 'User' }

/** An unsigned JWT-shaped access token scoped to `organizationId` with `role`. */
function accessTokenFor(organizationId: string, role = 'owner'): string {
  const payload = btoa(JSON.stringify({ userId: USER.id, organizationId, role, type: 'access' }))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.c2lnbmF0dXJl`
}
function signInAs(org: { id: string }, role = 'owner') {
  localStorage.setItem('accessToken', accessTokenFor(org.id, role))
  localStorage.setItem('refreshToken', 'refresh-token')
  localStorage.setItem('user', JSON.stringify(USER))
}
const signInNextAs = (org: typeof ORG.a | typeof ORG.b) => vi.spyOn(authService, 'login').mockResolvedValue({
  accessToken: accessTokenFor(org.id), refreshToken: 'refresh-token', user: USER, organization: org,
} as never)

// ── Backend rows, exactly as the routes return them. All made up. ────────────

const registered = (name: string, over: object = {}) => ({
  id: `id-${name}`, name, owner: '', team_id: null, team_name: null, github_url: null, status: 'active', created_at: '2026-10-01T12:00:00.000Z', ...over,
})
function depRow(id: string, source: string, target: string, over: object = {}) {
  return {
    id, organization_id: ORG.a.id, source_service_id: `id-${source}`, target_service_id: `id-${target}`, dependency_type: 'runtime', description: null,
    is_critical: false, metadata: {}, created_by: 'a.chen@example.invalid', created_at: '2026-12-12T12:00:00.000Z', updated_at: '2026-12-12T12:00:00.000Z',
    source_service_name: source, target_service_name: target, source_service_status: 'active', target_service_status: 'active', ...over,
  }
}
const SERVICES = [
  registered('api-gateway', { owner: 'Ana Chen', team_name: 'Platform', github_url: 'https://github.com/example/api-gateway' }),
  ...['web-app', 'mobile-bff', 'auth-service', 'orders-service', 'billing-service', 'postgres-main', 'redis-cache', 'queue-worker', 'spare-one', 'spare-two'].map((n) => registered(n)),
]
const ROWS = [
  depRow('d1', 'web-app', 'api-gateway'),
  depRow('d2', 'mobile-bff', 'api-gateway'),
  depRow('d3', 'api-gateway', 'auth-service', { is_critical: true, description: 'Validates Auth&#x2F;JWT tokens' }),
  depRow('d4', 'api-gateway', 'orders-service'),
  depRow('d5', 'api-gateway', 'billing-service'),
  depRow('d6', 'auth-service', 'postgres-main', { dependency_type: 'data', is_critical: true, updated_at: '2026-12-20T12:00:00.000Z' }),
  depRow('d7', 'orders-service', 'postgres-main', { dependency_type: 'data' }),
  depRow('d8', 'orders-service', 'redis-cache', { dependency_type: 'data' }),
  depRow('d9', 'billing-service', 'queue-worker', { dependency_type: 'deployment' }),
]
const LOOP_ROWS = [
  depRow('l1', 'orders-service', 'inventory-service'), depRow('l2', 'inventory-service', 'pricing-service'),
  depRow('l3', 'pricing-service', 'orders-service'), depRow('l4', 'pricing-service', 'orders-service', { dependency_type: 'data' }),
  depRow('l5', 'api-gateway', 'orders-service'), depRow('l6', 'orders-service', 'postgres-main', { dependency_type: 'data' }),
]
const LOOP_SERVICES = ['api-gateway', 'orders-service', 'inventory-service', 'pricing-service', 'postgres-main'].map((n) => registered(n))
const cycleOf = (...names: string[]) => ({
  cycle: names.map((n) => ({ service_id: `id-${n}`, service_name: n })), path: [...names, names[0]].join(' → '), dependency_ids: [], severity: 'error',
})
const LOOP = cycleOf('orders-service', 'inventory-service', 'pricing-service')
/** `n` services in all: ROWS' and enough more. */
const manyServices = (n: number) => [...SERVICES, ...Array.from({ length: n - SERVICES.length }, (_, i) => registered(`extra-${String(i).padStart(3, '0')}`))]

// ── The fake server ─────────────────────────────────────────────────────────

type Handler = () => unknown | Promise<unknown>
let server: { list: Handler; cycles: Handler; registered: Handler }
const httpError = (status: number, data: unknown = { success: false, error: 'Request failed' }) =>
  new AxiosError(`Request failed with status code ${status}`, 'ERR', undefined, undefined, { status, data, statusText: '', headers: {}, config: {} as never })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}
async function routeGet(url: string): Promise<{ data: unknown }> {
  if (url === '/api/services/registered') { const services = (await server.registered()) as unknown[]; return { data: { success: true, services, total: services.length } } }
  if (url === '/api/dependencies') { const rows = (await server.list()) as unknown[]; return { data: { success: true, data: rows, total: rows.length } } }
  if (url === '/api/dependencies/cycles') return { data: { success: true, data: await server.cycles(), message: 'ok' } }
  throw httpError(404, { success: false, error: `unexpected GET ${url}` })
}
const calls = (url: string) => vi.mocked(api.get).mock.calls.filter(([u]) => u === url).length

/** What the retired page made up. None of it may come back. */
const FABRICATED = /\d+\s?ms\b|\d+(\.\d+)?%|\/mo\b|req\/min|AI Analysis|AI Insight|Recommended Actions|confidence|Combined latency|Healthy|Add Alert|Real-time|Demo|vs last|Coming soon|No data yet|network conditions/i

function AuthControls() {
  const { login, logout } = useAuth()
  return <><button onClick={() => login(USER.email, 'password')}>test: log in</button><button onClick={() => logout()}>test: log out</button></>
}
async function mountPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><AuthProvider><AuthControls /><DependenciesPage /></AuthProvider></QueryClientProvider>)
  await act(async () => {})
  return client
}
/** Signed in, mounted and loaded. */
async function show({ query = '', role = 'owner', phone = false }: { query?: string; role?: string; phone?: boolean } = {}) {
  isPhone = phone
  window.history.replaceState(null, '', `/dependencies${query}`)
  signInAs(ORG.a, role)
  const client = await mountPage()
  await screen.findAllByText(/^\d+ dependenc(y|ies)/)
  return client
}
let isPhone = false
const press = (el: HTMLElement) => act(async () => { fireEvent.click(el) })
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const tab = (name: string | RegExp) => screen.getByRole('tab', { name })
const search = () => new URLSearchParams(window.location.search)
const box = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}, depends on`) })
const openMenu = (trigger: HTMLElement) => act(async () => { fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' }) })
const choose = async (trigger: HTMLElement, name: string | RegExp, role = 'menuitem') => { await openMenu(trigger); await press(await screen.findByRole(role, { name })) }
const type = async (text: string) => { fireEvent.change(screen.getByRole('searchbox'), { target: { value: text } }); await waitFor(() => expect(search().get('q') ?? '').toBe(text)) }
/** The label ends 171 px (measured in Chrome) from the window's left edge; the graph's own edge is 17 px in (16 and its border) on a phone, more elsewhere. */
const expectClearOfLiveLabel = (row: Element) => {
  const padding = [...row.classList].map((c) => /^pl-(\d+)$/.exec(c)?.[1]).find(Boolean)
  expect(17 + Number(padding ?? 0) * 4).toBeGreaterThan(171)
}
const rowTexts = () => screen.getAllByRole('row').slice(1).map((r) => [...r.children].slice(0, 5).map((c) => c.textContent).join('|'))

beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) Element.prototype.hasPointerCapture = () => false
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
  if (!Element.prototype.releasePointerCapture) Element.prototype.releasePointerCapture = () => {}
  if (!globalThis.ResizeObserver) globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
})
beforeEach(() => {
  localStorage.clear()
  window.history.replaceState(null, '', '/dependencies')
  isPhone = false
  toasts.length = 0
  flow.fitView.length = 0
  window.matchMedia = ((query: string) => ({ matches: isPhone && query === '(max-width: 767px)', media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })) as never
  for (const f of [exportDependenciesToCSV, exportDependencyReport, exportGraphToPNG]) vi.mocked(f).mockClear()
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  vi.spyOn(authService, 'getCurrentUser').mockResolvedValue({ ...USER, organizations: [ORG.a, ORG.b] } as never)
  vi.spyOn(authService, 'logout').mockResolvedValue(undefined as never)
  vi.spyOn(organizationsService, 'getAll').mockResolvedValue([ORG.a, ORG.b] as never)
  server = { list: () => ROWS, cycles: () => [], registered: () => SERVICES }
  vi.spyOn(api, 'get').mockImplementation(((url: string) => routeGet(url)) as never)
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('graph view', () => {
  it('opens first with 50 services or fewer: counts from the rows, every linked service and dependency drawn', async () => {
    await show()
    for (const text of ['Service dependencies', 'Dependencies your team has recorded between registered services.', '9 dependencies', '2 critical', 'Runtime 5', 'Data 3', 'Deployment 1']) expect(screen.getByText(text)).toBeInTheDocument()
    expect(tab('Graph')).toHaveAttribute('aria-selected', 'true')
    expect(await screen.findByText('No circular dependencies found')).toBeInTheDocument()
    expect((await screen.findAllByRole('img', { name: / depends on / })).map((l) => l.getAttribute('data-line')).sort()).toEqual(ROWS.map((r) => r.id))
    expect(document.querySelectorAll('[data-service-box]')).toHaveLength(9)
    expect(screen.getByText('Each arrow points to the service depended on')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(FABRICATED)
  })
  it.each([false, true])('the title is 24 px (phone: %s)', async (phone) => {
    await show({ phone })
    expect(screen.getByRole('heading', { level: 1 })).toHaveClass('text-title', 'app-title-compact')
    const css = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8')
    // Declared once, outside any @media: 1.5rem at every width.
    expect(css.match(/^\[data-surface="app"\] \.app-title-compact \{\n {2}--app-text-title: 1\.5rem;/gm)).toHaveLength(1)
    expect(css.match(/app-title-compact/g)).toHaveLength(1)
  })
  it('every service has the two connection points React Flow needs to draw its lines', async () => {
    // The real library draws no line to a service without them; this canvas stand-in would.
    await show()
    await screen.findByTestId('whole-graph')
    const services = [...document.querySelectorAll('[data-node]')]
    expect(services).toHaveLength(9)
    for (const s of services) expect([...s.querySelectorAll('[data-handle]')].map((h) => h.getAttribute('data-handle'))).toEqual(['target', 'source'])
  })
  it('critical is a word, not only a color', async () => {
    await show()
    const line = await screen.findByRole('img', { name: 'api-gateway depends on auth-service, Runtime, critical' })
    expect(line).toHaveAttribute('data-tone', 'critical')
    expect(within(screen.getByTestId('whole-graph')).getAllByText('Critical')).toHaveLength(2)
  })
  it('services without dependencies: counted, and drawn with Show all', async () => {
    await show()
    expect(await screen.findByText(/2 services without dependencies aren't in the graph ·/)).toBeInTheDocument()
    await press(button('Show all'))
    expect(box('spare-one')).toBeInTheDocument()
    expect(box('spare-two')).toBeInTheDocument()
    expect(search().get('unlinked')).toBe('1')
  })
  it('Hide takes them out again, closes the panel of one of them, and keeps the focus on the button', async () => {
    await show({ query: '?other=1' })
    const toggle = await screen.findByRole('button', { name: 'Show all' })
    toggle.focus()
    await press(toggle)
    expect(screen.getByText(/^2 services without dependencies ·/)).toBeInTheDocument()
    expect(button('Hide')).toHaveFocus()
    await press(box('spare-one'))
    expect(screen.getByRole('complementary', { name: 'Selected service' })).toHaveTextContent('spare-one')
    button('Hide').focus()
    await press(button('Hide'))
    expect(screen.queryByRole('button', { name: /^spare-/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    expect(window.location.search).toBe('?other=1')
    expect(button('Show all')).toHaveFocus()
  })
  it('Hide leaves a linked service selected', async () => {
    await show({ query: '?service=id-api-gateway&unlinked=1' })
    await press(await screen.findByRole('button', { name: 'Hide' }))
    expect(window.location.search).toBe('?service=id-api-gateway')
  })
  it('the legend starts to the right of the "Live updates paused" label', async () => {
    await show()
    await screen.findByTestId('whole-graph')
    expectClearOfLiveLabel(document.querySelector('[data-graph-legend]')!.parentElement!)
  })
})

// 3br-1
describe('the graph keeps the view the person has', () => {
  /** The graph area's size, which jsdom doesn't work out, and its size observers. */
  let size = { width: 1200, height: 472 }
  const observers = new Set<() => void>()
  const resize = (next: typeof size) => act(async () => { size = next; observers.forEach((seen) => seen()) })
  beforeEach(() => {
    size = { width: 1200, height: 472 }
    observers.clear()
    vi.stubGlobal('ResizeObserver', class { seen: () => void; constructor(seen: () => void) { this.seen = seen } observe() { observers.add(this.seen) } unobserve() {} disconnect() { observers.delete(this.seen) } })
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => size.width)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => size.height)
  })
  afterEach(() => { vi.unstubAllGlobals() })
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)) })

  it('fits once; selecting, closing, a dialog and a reload with the same data leave it alone; a new dependency fits it again', async () => {
    server.list = () => structuredClone(ROWS)
    await show()
    await screen.findByTestId('whole-graph')
    await settle()
    expect(flow.fitView).toHaveLength(1)
    const mine = { x: -40, y: 12, zoom: 1.44 }
    flow.view = mine
    await press(box('api-gateway'))
    await press(button('Close panel'))
    await press(button('Add dependency'))
    await press(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }))
    await press(button('Refresh'))
    await settle()
    expect(flow.fitView).toHaveLength(1)
    expect(flow.view).toEqual(mine)
    // Only words changed: the same boxes and lines are drawn in the same places.
    server.list = () => structuredClone(ROWS).map((r) => ({ ...r, description: 'new words' }))
    await press(button('Refresh'))
    await settle()
    expect(flow.fitView).toHaveLength(1)
    server.list = () => [...ROWS, depRow('d10', 'queue-worker', 'redis-cache')]
    await press(button('Refresh'))
    await waitFor(() => expect(flow.fitView).toHaveLength(2))
    await press(button('Fit to screen'))
    expect(flow.fitView).toHaveLength(3)
  })
  it('a shown loop that is no longer known changes no box or line, so the view stays', async () => {
    server.list = () => LOOP_ROWS; server.registered = () => LOOP_SERVICES; server.cycles = () => [LOOP]
    await show()
    await press(await screen.findByRole('button', { name: 'Show in graph' }))
    await settle()
    const fits = flow.fitView.length
    server.cycles = () => { throw httpError(500) }
    await press(button('Refresh'))
    await screen.findByText("Couldn't check for circular dependencies.")
    await settle()
    expect(flow.fitView).toHaveLength(fits)
    // Asked for again, it is centered again.
    server.cycles = () => [LOOP]
    await press(button('Try again'))
    await press(await screen.findByRole('button', { name: 'Show in graph' }))
    await waitFor(() => expect(flow.fitView).toHaveLength(fits + 1))
  })
  it('the panel makes the graph narrower: what was visible stays visible, and closing it gives the same view back', async () => {
    await show()
    await screen.findByTestId('whole-graph')
    await settle()
    const mine = { x: 150, y: 10, zoom: 1 }
    flow.view = mine
    await resize({ width: 880, height: 472 })
    expect(flow.fitView).toHaveLength(1)
    expect(flow.view.x).toBeLessThan(150)
    await resize({ width: 1200, height: 472 })
    expect(flow.view).toEqual(mine)
  })

  // 3bf-7
  const place = (name: string) => box(name).closest('[data-node]')!.getAttribute('data-node')!
  const whole = (name: string) => {
    const { x, y } = flow.nodes.find((n) => n.id === place(name))!.position
    const [left, top] = [x * flow.view.zoom + flow.view.x, y * flow.view.zoom + flow.view.y]
    return left >= 0 && top >= 0 && left + 148 * flow.view.zoom <= size.width && top + 48 * flow.view.zoom <= size.height
  }
  /** Puts half of the service past the right edge. */
  const cutOff = (name: string) => { flow.view = { x: size.width - 74 - flow.nodes.find((n) => n.id === place(name))!.position.x, y: 10, zoom: 1 } }

  it.each([['the area stays the same size', false], ['the panel makes it narrower', true]])('selecting a service that is partly cut off shows all of it; closing gives the view back (%s)', async (_name, narrower) => {
    await show()
    await screen.findByTestId('whole-graph')
    await settle()
    cutOff('queue-worker')
    const mine = flow.view
    expect(whole('queue-worker')).toBe(false)
    await press(box('queue-worker'))
    if (narrower) await resize({ width: 880, height: 472 })
    expect(whole('queue-worker')).toBe(true)
    expect(flow.view.zoom).toBe(1)
    // The next one is visible already: nothing moves.
    const now = flow.view
    await press(box('redis-cache'))
    expect(flow.view).toEqual(now)
    await press(button('Close panel'))
    if (narrower) await resize({ width: 1200, height: 472 })
    expect(flow.view).toEqual(mine)
    expect(flow.fitView).toHaveLength(1)
  })
  it('a service reached with Tab is moved into view only as far as needed, not to the middle', async () => {
    await show()
    await screen.findByTestId('whole-graph')
    await settle()
    cutOff('queue-worker')
    const { x } = flow.view
    const matches = Element.prototype.matches
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) { return selector === ':focus-visible' ? this === document.activeElement : matches.call(this, selector) })
    await act(async () => { box('queue-worker').focus() })
    expect(whole('queue-worker')).toBe(true)
    expect(flow.view).toEqual({ x: x - 74 - 12, y: 10, zoom: 1 })
  })

  // 3bh-2
  const CHAIN = Array.from({ length: 24 }, (_, i) => `link-${String(i).padStart(2, '0')}`)
  const showChain = async () => {
    server.registered = () => CHAIN.map((n) => registered(n))
    server.list = () => CHAIN.slice(1).map((n, i) => depRow(`c${i}`, CHAIN[i], n))
    await show()
    await screen.findByTestId('whole-graph')
    await settle()
  }
  /** Outwards from the middle: each is beside what is visible, or far from it. */
  const ROUTE = [3, 7, 0, 9, 12, 5, 16, 20, 2, 23].map((i) => CHAIN[i])
  const byKeyboard = () => {
    const matches = Element.prototype.matches
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) { return selector === ':focus-visible' ? this === document.activeElement : matches.call(this, selector) })
  }
  it.each(['click', 'Tab'])('many services in a row with the panel open (%s): never below half the first zoom, each one whole, and closing gives the first view back', async (how) => {
    await showChain()
    const mine = { x: 30, y: 40, zoom: 1 }
    flow.view = mine
    await press(box(ROUTE[0]))
    await resize({ width: 880, height: 472 })
    if (how === 'Tab') byKeyboard()
    let smallest = 1
    for (const name of ROUTE) {
      if (how === 'Tab') await act(async () => { box(name).focus() })
      await press(box(name))
      expect(whole(name), name).toBe(true)
      smallest = Math.min(smallest, flow.view.zoom)
      expect(smallest, name).toBeGreaterThanOrEqual(0.5)
    }
    await press(button('Close panel'))
    await resize({ width: 1200, height: 472 })
    expect(flow.view).toEqual(mine)
  })
  it('zoomed by hand on the way: that view is the new start, for the limit and for closing', async () => {
    await showChain()
    flow.view = { x: 30, y: 40, zoom: 1 }
    await press(box(ROUTE[0]))
    await press(box(ROUTE[3]))
    expect(flow.view.zoom).toBeLessThan(1)
    const byHand = { x: 20, y: 40, zoom: 0.4 }
    flow.view = byHand
    for (const name of ROUTE) { await press(box(name)); expect(flow.view.zoom).toBeGreaterThanOrEqual(0.2) }
    expect(flow.view.zoom).toBeLessThan(0.4)
    await press(button('Close panel'))
    expect(flow.view).toEqual(byHand)
  })
})

describe('service panel', () => {
  it('shows stored fields, direct dependents and both lists; the owner exactly as stored', async () => {
    await show()
    await press(await screen.findByRole('button', { name: /^api-gateway, depends on 3 services, used by 2/ }))
    const panel = screen.getByRole('complementary', { name: 'Selected service' })
    for (const text of ['Platform team · Owner: Ana Chen', 'Registered status: active', '2 services depend directly on api-gateway', "mobile-bff and web-app. Services further along aren't counted.", 'Depends on · 3', 'Used by · 2', 'Runtime · Validates Auth/JWT tokens']) expect(panel).toHaveTextContent(text)
    expect(within(panel).getByRole('link', { name: 'Repository' })).toHaveAttribute('href', 'https://github.com/example/api-gateway')
    expect(within(panel).getByRole('link', { name: 'View Full Service' })).toHaveAttribute('href', '/services')
    expect(search().get('service')).toBe('id-api-gateway')
    expect(panel.textContent).not.toMatch(FABRICATED)
  })
  it('missing fields read "No team" and "No owner"', async () => {
    await show({ query: '?service=id-web-app' })
    expect(await screen.findByText('No team · No owner')).toBeInTheDocument()
    expect(screen.getByText('0 services depend directly on web-app')).toBeInTheDocument()
  })
  it('"Add a dependency for X" opens Add with X chosen', async () => {
    await show({ query: '?service=id-api-gateway' })
    await press(button('Add a dependency for api-gateway'))
    expect(within(await screen.findByRole('dialog', { name: 'Add dependency' })).getByLabelText('Service')).toHaveValue('id-api-gateway')
  })
  it('Escape closes it and gives the focus back; Escape in a dialog closes only the dialog', async () => {
    await show()
    const opener = await screen.findByRole('button', { name: /^api-gateway, depends on/ })
    opener.focus()
    await press(opener)
    const edit = button('Edit dependency on auth-service')
    await press(edit)
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('complementary', { name: 'Selected service' })).toBeInTheDocument()
    await waitFor(() => expect(edit).toHaveFocus())
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('complementary')).not.toBeInTheDocument())
    await waitFor(() => expect(box('api-gateway')).toHaveFocus())
  })
})

describe('dependency panel', () => {
  it('shows the recorded row, and opens either service', async () => {
    await show()
    await press(await screen.findByRole('img', { name: /^api-gateway depends on auth-service/ }) as unknown as HTMLElement)
    const panel = screen.getByRole('complementary', { name: 'Selected dependency' })
    const value = (name: string) => within(panel).getByText(name, { selector: 'dt' }).nextElementSibling!.textContent
    expect(panel).toHaveTextContent('api-gateway depends on auth-service.')
    expect(['Type', 'Critical', 'Description', 'Recorded by', 'Last edited'].map(value)).toEqual(['Runtime', 'Critical', 'Validates Auth/JWT tokens', 'a.chen@example.invalid', 'Not edited'])
    expect(value('Recorded on')).toMatch(/^Dec 12/)
    await press(within(panel).getByRole('button', { name: 'Open auth-service' }))
    expect(screen.getByRole('complementary', { name: 'Selected service' })).toHaveTextContent('auth-service')
  })
  it('an edited one shows when; without a description it says so; markup is text', async () => {
    server.list = () => [depRow('x', 'web-app', 'api-gateway', { updated_at: '2026-12-20T12:00:00.000Z', description: '&lt;b&gt;x&lt;&#x2F;b&gt;' }), depRow('y', 'web-app', 'redis-cache')]
    await show({ query: '?dependency=x' })
    const panel = await screen.findByRole('complementary', { name: 'Selected dependency' })
    expect(panel).toHaveTextContent('<b>x</b>')
    expect(within(panel).getByText('Last edited').nextElementSibling!.textContent).toMatch(/^Dec 20/)
    await act(async () => { window.history.pushState(null, '', '/dependencies?dependency=y') })
    expect(screen.getByRole('complementary')).toHaveTextContent('No description')
  })
  it('a link to something deleted or unknown opens the page without a panel', async () => {
    await show({ query: '?dependency=gone&service=nobody' })
    await screen.findByTestId('whole-graph')
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  })
})

describe('list view', () => {
  it('every row, by service name, with who recorded it and when it was edited', async () => {
    await show()
    await press(tab('List'))
    expect(rowTexts()).toEqual([
      'api-gateway|auth-service|Runtime|Critical|Validates Auth/JWT tokens', 'api-gateway|billing-service|Runtime|—|No description', 'api-gateway|orders-service|Runtime|—|No description',
      'auth-service|postgres-main|Data|Critical|No description', 'billing-service|queue-worker|Deployment|—|No description', 'mobile-bff|api-gateway|Runtime|—|No description',
      'orders-service|postgres-main|Data|—|No description', 'orders-service|redis-cache|Data|—|No description', 'web-app|api-gateway|Runtime|—|No description',
    ])
    expect(screen.getAllByRole('row')[4]).toHaveTextContent(/a\.chen@example\.invalidDec 12.* · edited Dec 20/)
    for (const text of ['Sorted by service name', 'The page link includes your filters']) expect(screen.getByText(text)).toBeInTheDocument()
  })
  it('hundreds of dependencies: none is cut off', async () => {
    server.list = () => Array.from({ length: 400 }, (_, i) => depRow(`n${i}`, `s${i}`, `t${i}`))
    await show({ query: '?view=list' })
    // Not by role: working out 400 rows' roles is slow enough to time out on a busy machine.
    expect(document.querySelectorAll('tbody tr')).toHaveLength(400)
  })
})

describe('search and filters', () => {
  it('live in the link, narrow the rows, say what they left, and clear', async () => {
    await show({ query: '?view=list&other=1' })
    await choose(button('Type: All'), 'Data', 'menuitemradio')
    expect(screen.getByText('Showing 3 of 9 · Data')).toBeInTheDocument()
    await press(screen.getByRole('checkbox', { name: 'Critical only' }))
    expect(screen.getByText('Showing 1 of 9 · Data · Critical only')).toBeInTheDocument()
    await type('postgres')
    expect(rowTexts()).toEqual(['auth-service|postgres-main|Data|Critical|No description'])
    expect(window.location.search).toBe('?other=1&view=list&q=postgres&type=data&critical=1')
    await press(button('Clear search and filters'))
    expect(window.location.search).toBe('?other=1&view=list')
    expect(screen.getByRole('searchbox')).toHaveValue('')
    expect(rowTexts()).toHaveLength(9)
  })
  it('search finds a type', async () => {
    await show({ query: '?view=list' })
    await type('deployment')
    expect(rowTexts()).toEqual(['billing-service|queue-worker|Deployment|—|No description'])
  })
  it('no match says what was searched, in both views, and Clear brings everything back', async () => {
    await show({ query: '?view=list&q=payments&type=data' })
    expect(screen.getByText('No dependencies match')).toBeInTheDocument()
    expect(screen.getByText('Nothing matches “payments” with the type Data.')).toBeInTheDocument()
    await press(tab('Graph'))
    expect(screen.getByText('No dependencies match')).toBeInTheDocument()
    await press(button('Clear search and filters'))
    expect(await screen.findByTestId('whole-graph')).toBeInTheDocument()
  })
  it('a shared link opens filtered, in the graph too; Back undoes a filter', async () => {
    await show({ query: '?critical=1' })
    expect(await screen.findAllByRole('img', { name: / depends on / })).toHaveLength(2)
    await press(screen.getByRole('checkbox', { name: 'Critical only' }))
    expect(screen.getAllByRole('img', { name: / depends on / })).toHaveLength(9)
    await act(async () => { window.history.back(); await new Promise((r) => setTimeout(r, 50)) })
    expect(screen.getAllByRole('img', { name: / depends on / })).toHaveLength(2)
  })
})

describe('circular dependencies', () => {
  beforeEach(() => { server.list = () => LOOP_ROWS; server.registered = () => LOOP_SERVICES; server.cycles = () => [LOOP] })

  it('the alert names the loop, and the panel lists every dependency of it', async () => {
    await show()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Circular dependency foundorders-service → inventory-service → pricing-service → orders-service. These services depend on each other in a loop. To break the loop, delete every dependency between one pair of them.')
    const panel = screen.getByRole('complementary', { name: 'Dependencies in the loop' })
    expect(within(panel).getAllByRole('listitem')).toHaveLength(4)
    expect(panel).toHaveTextContent('pricing-service depends on orders-service in two ways, so both would need deleting to break the loop there.')
    expect(panel).toHaveTextContent("Delete every dependency between one pair to break the loop. Editing one can't, because its services stay the same. DevControl then checks again and shows any other loop it finds.")
    await screen.findByTestId('whole-graph')
    expect(document.querySelectorAll('[data-service-box][data-tone=loop]')).toHaveLength(3)
    expect(screen.getAllByText('In the loop')).toHaveLength(3)
  })
  it('several loops: the first is shown, with no total anywhere', async () => {
    server.cycles = () => [LOOP, cycleOf('x', 'y')]
    await show()
    await screen.findByRole('alert')
    expect(document.body.textContent).not.toMatch(/\d+ (circular|loops?|cycles?)/i)
  })
  it('Show in graph draws and centers the loop whatever the filters', async () => {
    await show({ query: '?view=list&q=postgres' })
    await press(await screen.findByRole('button', { name: 'Show in graph' }))
    expect(tab('Graph')).toHaveAttribute('aria-selected', 'true')
    for (const name of ['orders-service', 'inventory-service', 'pricing-service', 'postgres-main']) expect(await screen.findByRole('button', { name: new RegExp(`^${name}, `) })).toBeInTheDocument()
    await waitFor(() => expect(flow.fitView.at(-1)).toMatchObject({ nodes: LOOP.cycle.map((s) => ({ id: s.service_id })) }))
  })
  // 3br-2. Every line drawn is counted, and only a graph of everything is called full.
  it.each([
    ['?view=graph&critical=1', 5], // the loop's four and the critical one outside it
    ['?view=graph&q=nothing-like-this', 4],
  ])('the loop with a filter on (%s): the page and the picture say how many are drawn', async (query, lines) => {
    server.list = () => LOOP_ROWS.map((r) => ({ ...r, is_critical: r.id === 'l6' }))
    await show({ query })
    await press(await screen.findByRole('button', { name: 'Show in graph' }))
    const text = `Showing ${lines} of 6 dependencies, including the loop`
    await waitFor(() => expect(document.querySelectorAll('[data-line]')).toHaveLength(lines))
    expect(screen.getByText(text)).toBeInTheDocument()
    expect(document.querySelector('[data-graph-caption]')).toHaveAttribute('data-graph-caption', text)
    expect(document.body.textContent).not.toMatch(/Showing 0 of|Showing \d of 6 ·/)
  })
  it('the loop with no filter: everything is drawn, and it is the full graph', async () => {
    await show()
    await press(await screen.findByRole('button', { name: 'Show in graph' }))
    await waitFor(() => expect(document.querySelectorAll('[data-line]')).toHaveLength(6))
    expect(document.querySelector('[data-graph-caption]')).toHaveAttribute('data-graph-caption', 'Full graph: 5 services, 6 dependencies')
  })
  // 3br-5
  it.each([['', false], ['', true], ['?view=graph', true]])('the next check fails (%s, phone %s): the earlier loop is nowhere on the page', async (query, phone) => {
    await show({ query, phone })
    await press(await screen.findByRole('button', { name: 'Show in graph' }))
    await waitFor(() => expect(screen.getAllByText('In the loop').length).toBeGreaterThan(0))
    server.cycles = () => { throw httpError(500) }
    if (phone) await choose(button('Export and refresh'), 'Refresh'); else await press(button('Refresh'))
    expect(await screen.findByText("Couldn't check for circular dependencies.")).toBeInTheDocument()
    expect(screen.queryByText('In the loop')).not.toBeInTheDocument()
    expect(screen.queryByText('Circular dependency found')).not.toBeInTheDocument()
    expect(screen.queryByRole('complementary', { name: 'Dependencies in the loop' })).not.toBeInTheDocument()
    expect(document.querySelectorAll('[data-tone=loop]')).toHaveLength(0)
    expect(document.body.innerHTML).not.toMatch(/, in the loop/)
  })
  it('a check that works again finds the loop, but the graph waits to be asked before showing it', async () => {
    await show({ query: '?view=graph&q=postgres' })
    await press(await screen.findByRole('button', { name: 'Show in graph' }))
    await waitFor(() => expect(document.querySelectorAll('[data-line]')).toHaveLength(5))
    server.cycles = () => { throw httpError(500) }
    await press(button('Refresh'))
    await waitFor(() => expect(document.querySelectorAll('[data-line]')).toHaveLength(1))
    server.cycles = () => [LOOP]
    await press(button('Try again'))
    await screen.findByRole('alert')
    expect(document.querySelectorAll('[data-line]')).toHaveLength(1)
  })
  it('leaving the graph ends Show in graph: coming back, the filters decide again (3br-8 L5)', async () => {
    await show({ query: '?view=graph&q=postgres' })
    await press(await screen.findByRole('button', { name: 'Show in graph' }))
    await waitFor(() => expect(document.querySelectorAll('[data-line]')).toHaveLength(5))
    await press(tab('List'))
    await press(tab('Graph'))
    await waitFor(() => expect(document.querySelectorAll('[data-line]')).toHaveLength(1))
    expect(screen.getByText('Showing 1 of 6')).toBeInTheDocument()
  })
  it('names are decoded and markup stays text', async () => {
    const evil = '&lt;script&gt;window.__pwned = 1&lt;&#x2F;script&gt;'
    server.list = () => LOOP_ROWS.map((r) => ({ ...r, source_service_name: r.source_service_name.replace('pricing-service', evil), target_service_name: r.target_service_name.replace('pricing-service', evil) }))
    server.cycles = () => [{ ...LOOP, cycle: LOOP.cycle.map((s) => ({ ...s, service_name: s.service_name.replace('pricing-service', evil) })) }]
    await show()
    expect(await screen.findByRole('alert')).toHaveTextContent('<script>window.__pwned = 1</script>')
    expect(document.querySelector('[role=alert] script')).toBeNull()
    expect((window as { __pwned?: unknown }).__pwned).toBeUndefined()
  })
  it('while checking, it says so, never that there is none', async () => {
    server.cycles = () => new Promise(() => {})
    await show()
    expect(screen.getByText('Checking for circular dependencies…')).toBeInTheDocument()
    expect(screen.queryByText(/No circular/)).not.toBeInTheDocument()
  })
  it('a failed check is not "none", and can be tried again', async () => {
    server.cycles = () => { throw httpError(500) }
    await show()
    expect(await screen.findByText("Couldn't check for circular dependencies.")).toBeInTheDocument()
    expect(screen.getByText(/Your dependencies loaded, but there may be a loop that isn't shown\./)).toBeInTheDocument()
    expect(screen.queryByText(/No circular/)).not.toBeInTheDocument()
    server.cycles = () => []
    await press(button('Try again'))
    expect(await screen.findByText('No circular dependencies found')).toBeInTheDocument()
  })
  it('a loop the list does not have yet: both are read once more, then the check counts as failed', async () => {
    server.list = () => LOOP_ROWS.slice(0, 1)
    await show()
    expect(await screen.findByText("Couldn't check for circular dependencies.")).toBeInTheDocument()
    expect(calls('/api/dependencies/cycles')).toBe(2)
    expect(calls('/api/dependencies')).toBe(2)
  })
})

describe('above 50 services', () => {
  it('50 opens the graph; 51 opens the list on Services with the focused graph', async () => {
    server.registered = () => manyServices(50)
    await show()
    expect(tab('Graph')).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('tab', { name: /^Services/ })).not.toBeInTheDocument()
  })
  it('51: the banner, both tabs, every service, and the graph on the most connected one', async () => {
    server.registered = () => manyServices(51)
    await show()
    expect(tab('List')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('51 registered services, 9 dependencies.')).toBeInTheDocument()
    expect(screen.getByText(/With more than 50 services, the list opens first and the graph starts with one service and its direct neighbors\. Open the full graph to see every recorded dependency\./)).toBeInTheDocument()
    expect(tab('Services · 51')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getAllByRole('row')).toHaveLength(52)
    expect(screen.getByText(/42 services without dependencies are in the list but not the graph/)).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Focused graph' })).toHaveTextContent('api-gateway and its direct neighborsUsed by 2 · Depends on 3')
    expect(await screen.findByText('No circular dependencies found')).toBeInTheDocument()
    expect(button('Type: All')).toBeInTheDocument()
    await press(tab('Dependencies · 9'))
    expect(screen.getAllByRole('row')).toHaveLength(10)
  })
  it('search matches services and moves the graph to the most connected match; a neighbor moves it again', async () => {
    server.registered = () => manyServices(60)
    await show()
    await type('service')
    expect(screen.getByText('3 services match')).toBeInTheDocument()
    const graph = () => screen.getByRole('region', { name: 'Focused graph' })
    expect(graph()).toHaveTextContent('orders-service and its direct neighbors')
    await press(within(graph()).getByRole('button', { name: /^redis-cache/ }))
    expect(graph()).toHaveTextContent('redis-cache and its direct neighbors')
  })
  it('one and zero are worded as such', async () => {
    server.registered = () => manyServices(60)
    await show()
    await type('redis')
    expect(screen.getByText('1 service matches')).toBeInTheDocument()
    await type('nothing-like-this')
    expect(screen.getByText('0 services match')).toBeInTheDocument()
    await type('')
    await press(tab('Graph'))
    await press(within(screen.getByRole('region', { name: 'Focused graph' })).getByRole('button', { name: /^auth-service/ }))
    expect(screen.getByText('1 service depends directly on auth-service')).toBeInTheDocument()
  })
  it('one service with a filter on: the heading, its counts and the picture say what is drawn (3br-2)', async () => {
    server.registered = () => manyServices(60)
    await show({ query: '?view=graph&service=id-api-gateway&critical=1' })
    const graph = screen.getByRole('region', { name: 'Focused graph' })
    expect(graph.querySelectorAll('[data-line]')).toHaveLength(1)
    expect(graph).toHaveTextContent('api-gateway and its direct neighbors · Critical onlyUsed by 0 · Depends on 1')
    expect(graph.querySelector('[data-graph-caption]')).toHaveAttribute('data-graph-caption', 'api-gateway and its direct neighbors · Critical only')
  })
  // 3bf-1
  it.each([
    ['&q=%20orders%20', ' · matching “orders”', 'Used by 0 · Depends on 1'],
    ['&q=auth&critical=1', ' · matching “auth” · Critical only', 'Used by 0 · Depends on 1'],
    ['&q=%3Cimg%20src%3Dx%3E', ' · matching “<img src=x>”', 'Used by 1 · Depends on 0'],
    ['&q=%20%20', '', 'Used by 2 · Depends on 3'],
  ])('one service with a search on (%s): the heading and the picture name it, as plain text', async (query, words, counts) => {
    server.registered = () => manyServices(60)
    server.list = () => ROWS.map((r) => (r.id === 'd1' ? { ...r, description: 'Uses &lt;img src=x&gt; tags' } : r))
    await show({ query: `?view=graph&service=id-api-gateway${query}` })
    const graph = screen.getByRole('region', { name: 'Focused graph' })
    expect(graph.firstElementChild!.textContent).toBe(`api-gateway and its direct neighbors${words}${counts}`)
    expect(graph.querySelector('[data-graph-caption]')).toHaveAttribute('data-graph-caption', `api-gateway and its direct neighbors${words}`)
    expect(graph.querySelector('img')).toBeNull()
  })
  // 3bh-1: the graph shows one service's share of the matches, so the line counts matches and not what is shown.
  it.each([
    [true, '?view=graph&q=orders', '3 of 9 match', 'orders-service', 'api-gateway'],
    [true, '?view=graph&q=deployment', '1 of 9 matches', 'billing-service', 'queue-worker'],
    [true, '?view=graph&critical=1', '2 of 9 match · Critical only', 'auth-service', 'postgres-main'],
    [false, '?view=graph&q=orders', '3 of 9 match', 'orders-service', 'api-gateway'],
    [false, '?view=graph&type=deployment', '1 of 9 matches · Deployment', 'billing-service', 'queue-worker'],
  ])('one service, phone %s, %s: the count line says how many match, on the neighbor too', async (phone, query, line, first, neighbor) => {
    server.registered = () => manyServices(60)
    await show({ phone, query })
    const graph = screen.getByRole('region', { name: phone ? 'Dependency graph' : 'Focused graph' })
    expect(graph.firstElementChild).toHaveTextContent(`${first} and its direct neighbors`)
    expect(screen.getByText(line)).toHaveAttribute('role', 'status')
    await press(box(neighbor))
    expect(graph.firstElementChild).toHaveTextContent(`${neighbor} and its direct neighbors`)
    expect(screen.getByText(line)).toHaveAttribute('role', 'status')
    expect(document.body.textContent).not.toMatch(/Showing \d/)
  })
  it('the list and the whole graph still say how many are shown (3bh-1)', async () => {
    server.registered = () => manyServices(60)
    await show({ query: '?view=graph&graph=full&q=orders' })
    expect(screen.getByText('Showing 3 of 9')).toBeInTheDocument()
    expect(document.querySelector('[data-graph-caption]')).toHaveAttribute('data-graph-caption', 'Showing 3 of 9')
    await press(tab('List'))
    await press(tab(/^Dependencies/))
    expect(screen.getByText('Showing 3 of 9')).toBeInTheDocument()
  })
  it('on the Services tab a search picks the service and hides none of its neighbors, so the heading names no search (3bf-1)', async () => {
    server.registered = () => manyServices(60)
    await show({ query: '?q=api' })
    const graph = screen.getByRole('region', { name: 'Focused graph' })
    expect(graph.querySelectorAll('[data-line]')).toHaveLength(5)
    expect(graph.firstElementChild!.textContent).toBe('api-gateway and its direct neighborsUsed by 2 · Depends on 3')
  })
  it('the full graph is one press away and draws every recorded dependency; Show all in graph adds the rest', async () => {
    server.registered = () => manyServices(60)
    await show()
    await press(button('Open full graph'))
    await screen.findByTestId('whole-graph')
    expect(document.querySelectorAll('[data-service-box]')).toHaveLength(9)
    await press(button('Show all in graph'))
    await waitFor(() => expect(document.querySelectorAll('[data-service-box]')).toHaveLength(60))
    expect(screen.getByText(/^51 services without dependencies ·/)).toBeInTheDocument()
    await press(button('Hide'))
    expect(document.querySelectorAll('[data-service-box]')).toHaveLength(9)
    expect(window.location.search).toBe('?view=graph&graph=full')
  })
  it('Back to one service returns to the service the graph was on, and keeps the focus on the button', async () => {
    server.registered = () => manyServices(60)
    await show({ query: '?view=graph&service=id-orders-service&other=1' })
    const toggle = button('Open full graph')
    toggle.focus()
    await press(toggle)
    await screen.findByTestId('whole-graph')
    await press(button('Show all in graph'))
    button('Back to one service').focus()
    await press(button('Back to one service'))
    expect(screen.queryByTestId('whole-graph')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Focused graph' })).toHaveTextContent('orders-service and its direct neighbors')
    expect(window.location.search).toBe('?other=1&view=graph&service=id-orders-service&details=1')
    expect(button('Open full graph')).toHaveFocus()
  })
  it('the banner offers the full graph only while it is not open (3br-8 N1)', async () => {
    server.registered = () => manyServices(60)
    await show()
    expect(document.body.textContent).toContain('Open the full graph to see every recorded dependency.')
    await press(button('Open full graph'))
    expect(document.body.textContent).toContain('the graph starts with one service and its direct neighbors.')
    expect(document.body.textContent).not.toContain('Open the full graph')
  })
  it('the hint under one service is clear of the live label (3br-8 N2)', async () => {
    server.registered = () => manyServices(60)
    await show({ query: '?view=graph' })
    const hint = screen.getByText('Select a neighbor to show its dependencies.')
    expectClearOfLiveLabel(hint)
    // 3bf-5c: where the full graph's legend is.
    expect(hint).toHaveClass('text-right', 'pr-4')
  })
  it.each([
    [53, '43 other services without dependencies are in the list but not the graph'],
    [0, null],
  ])('a service without dependencies that is in the graph is not counted as outside it (3br-8 N4, %s more)', async (_n, text) => {
    // All but one linked, or the many as they are.
    server.registered = () => manyServices(53)
    if (!text) server.list = () => [...ROWS, ...manyServices(53).slice(10).map((s, i) => depRow(`x${i}`, 'api-gateway', s.name))]
    await show({ query: '?view=graph&service=id-spare-one' })
    expect(screen.getByRole('region', { name: 'Focused graph' })).toHaveTextContent('spare-one and its direct neighbors')
    if (text) expect(document.body.textContent).toContain(text)
    else expect(document.body.textContent).not.toMatch(/without dependencies/)
  })
  it('one other service without dependencies is worded as one (3br-8 N4)', async () => {
    server.registered = () => manyServices(53)
    server.list = () => [...ROWS, ...manyServices(53).slice(11).map((s, i) => depRow(`x${i}`, 'api-gateway', s.name))]
    await show({ query: '?view=graph&service=id-spare-one' })
    expect(document.body.textContent).toContain('1 other service without dependencies is in the list but not the graph')
  })
  it('Back to one service goes to the one selected in the full graph, or to the most connected after a reload', async () => {
    server.registered = () => manyServices(60)
    await show({ query: '?view=graph&graph=full' })
    await screen.findByTestId('whole-graph')
    await press(button('Back to one service'))
    expect(screen.getByRole('region', { name: 'Focused graph' })).toHaveTextContent('api-gateway and its direct neighbors')
    await press(button('Open full graph'))
    await screen.findByTestId('whole-graph')
    await press(box('redis-cache'))
    await press(button('Back to one service'))
    expect(screen.getByRole('region', { name: 'Focused graph' })).toHaveTextContent('redis-cache and its direct neighbors')
  })
  it('the Graph tab shows one service with its panel; closing the panel keeps the graph on it', async () => {
    server.registered = () => manyServices(60)
    await show({ query: '?service=id-orders-service' })
    await press(tab('Graph'))
    expect(screen.getByRole('complementary', { name: 'Selected service' })).toHaveTextContent('orders-service')
    await press(button('Close panel'))
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Focused graph' })).toHaveTextContent('orders-service and its direct neighbors')
  })
  it('Show in graph draws the loop alone', async () => {
    server.list = () => LOOP_ROWS
    server.cycles = () => [LOOP]
    server.registered = () => [...LOOP_SERVICES, ...Array.from({ length: 60 }, (_, i) => registered(`x${i}`))]
    await show()
    await press(await screen.findByRole('button', { name: 'Show in graph' }))
    await screen.findByTestId('whole-graph')
    expect(document.querySelectorAll('[data-service-box]')).toHaveLength(3)
    expect(document.querySelectorAll('[data-line]')).toHaveLength(4)
  })
})

describe('on a phone', () => {
  it('opens the list as cards, with the counts and loop result under the title', async () => {
    await show({ phone: true })
    expect(await screen.findByText('9 dependencies · 2 critical · no circular dependencies found')).toBeInTheDocument()
    const cards = within(screen.getByRole('list', { name: 'Dependencies' })).getAllByRole('listitem')
    expect(cards).toHaveLength(9)
    expect(cards[0]).toHaveTextContent('api-gateway → auth-serviceRuntimeCritical')
  })
  it('the title row\'s menu has Refresh and Export', async () => {
    await show({ phone: true })
    const before = calls('/api/dependencies')
    await choose(button('Export and refresh'), 'Refresh')
    await waitFor(() => expect(calls('/api/dependencies')).toBe(before + 1))
    await choose(button('Export and refresh'), /Export as CSV/)
    await waitFor(() => expect(exportDependenciesToCSV).toHaveBeenCalledTimes(1))
  })
  it('filters: a sheet that counts what is left, a count on the button, and Clear filters', async () => {
    await show({ phone: true })
    await press(button('Filters'))
    const sheet = await screen.findByRole('dialog', { name: 'Filters' })
    await press(within(sheet).getByRole('checkbox', { name: 'Critical only' }))
    await press(within(sheet).getByRole('button', { name: 'Show 2 dependencies' }))
    expect(button('Filters · 1')).toBeInTheDocument()
    expect(screen.getByText('Showing 2 of 9 · Critical only')).toBeInTheDocument()
    await press(button('Clear filters'))
    expect(button('Filters')).toBeInTheDocument()
  })
  // 3br-6
  it('filters wait for the Show button: the number follows the choices, and the page does not', async () => {
    await show({ phone: true, query: '?type=runtime' })
    await press(button('Filters · 1'))
    const sheet = within(await screen.findByRole('dialog', { name: 'Filters' }))
    expect(sheet.getByRole('button', { name: 'Show 5 dependencies' })).toBeInTheDocument()
    await press(sheet.getByRole('radio', { name: 'Data' }))
    expect(sheet.getByRole('button', { name: 'Show 3 dependencies' })).toBeInTheDocument()
    await press(sheet.getByRole('checkbox', { name: 'Critical only' }))
    expect(sheet.getByRole('button', { name: 'Show 1 dependency' })).toBeInTheDocument()
    expect(window.location.search).toBe('?type=runtime')
    await press(sheet.getByRole('button', { name: 'Show 1 dependency' }))
    expect(window.location.search).toBe('?type=data&critical=1')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
  // 3bf-8. The second link is in an order the page doesn't write; the third has a value it can't read.
  it.each(['', '?critical=1&q=auth', '?type=nonsense&critical=1'])('Show with nothing changed (%s): no step for Back, and the same link', async (query) => {
    await show({ phone: true, query })
    const push = vi.spyOn(window.history, 'pushState'), replace = vi.spyOn(window.history, 'replaceState')
    await press(button(/^Filters/))
    await press(within(await screen.findByRole('dialog', { name: 'Filters' })).getByRole('button', { name: /^Show \d/ }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(push).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(window.location.search).toBe(query)
  })
  it.each(['Close filters', 'Escape'])('filters closed with %s: nothing changes, and the next opening starts from what is on', async (how) => {
    await show({ phone: true, query: '?type=runtime' })
    await press(button('Filters · 1'))
    const sheet = within(await screen.findByRole('dialog', { name: 'Filters' }))
    await press(sheet.getByRole('button', { name: 'Clear' }))
    expect(sheet.getByRole('button', { name: 'Show 9 dependencies' })).toBeInTheDocument()
    if (how === 'Escape') await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' }) }); else await press(sheet.getByRole('button', { name: how }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(window.location.search).toBe('?type=runtime')
    await press(button('Filters · 1'))
    expect(within(await screen.findByRole('dialog', { name: 'Filters' })).getByRole('radio', { name: 'Runtime' })).toBeChecked()
  })
  it('one service with a long search on: the whole search is in the title, which can wrap anywhere (3bf-1)', async () => {
    const long = 'x'.repeat(300)
    server.list = () => ROWS.map((r) => ({ ...r, description: long }))
    await show({ phone: true, query: `?view=graph&q=${long}` })
    const title = screen.getByRole('region', { name: 'Dependency graph' }).firstElementChild!
    expect(title).toHaveTextContent(`and its direct neighbors · matching “${long}”`)
    expect(title).toHaveClass('[overflow-wrap:anywhere]')
  })
  it.each(['?service=id-api-gateway&details=1', '?dependency=d6'])('a details page (%s): the name is clear of the focus ring around the back arrow (3bf-5b)', async (query) => {
    await show({ phone: true, query })
    // The ring ends 4 px outside the button: gap-1 put the name right at it.
    const gap = [...(await screen.findByRole('button', { name: 'Back to dependencies' })).parentElement!.classList].map((c) => /^gap-(\d+)$/.exec(c)?.[1]).find(Boolean)
    expect(Number(gap) * 4).toBeGreaterThanOrEqual(12)
  })
  it('a card opens the dependency as a page of its own; Back closes it', async () => {
    await show({ phone: true })
    await press(screen.getByRole('button', { name: /^api-gateway → auth-service/ }))
    const page = await screen.findByRole('dialog', { name: 'api-gateway → auth-service' })
    expect(page).toHaveTextContent('api-gateway depends on auth-service.')
    await press(within(page).getByRole('button', { name: 'Back to dependencies' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })
  it('the graph starts on the most connected service, opens its details, and lists services without dependencies', async () => {
    await show({ phone: true })
    await press(tab('Graph'))
    expect(screen.getByRole('region', { name: 'Dependency graph' })).toHaveTextContent('api-gateway and its direct neighbors')
    expect(screen.getByText('Each arrow points to the service depended on. Tap a neighbor to show its dependencies.')).toBeInTheDocument()
    await press(button('Show all'))
    expect(within(screen.getByRole('list', { name: 'Services' })).getAllByRole('listitem')).toHaveLength(2)
    // 3bf-5a: no dot that could end a line on its own.
    expect(screen.getByText(/without dependencies/, { selector: 'span' }).textContent).toBe('2 services without dependencies Hide')
    // 3br-7: under the title, above the graph, at full width.
    const hint = screen.getByText(/^Each arrow points/)
    expect(hint.previousElementSibling).toHaveTextContent(/^api-gateway and its direct neighbors$/)
    expect(hint.compareDocumentPosition(document.querySelector('[data-graph-drawing]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(hint.className).not.toMatch(/\bp[lx]-(?!3\.5)/)
    // Room to scroll the last control clear of the live label, which floats 46 px above the window's bottom.
    expect(screen.getByRole('heading', { level: 1 }).closest('.mx-auto')).toHaveClass('max-md:pb-16')
    await press(button('Hide'))
    expect(screen.queryByRole('list', { name: 'Services' })).not.toBeInTheDocument()
    expect(button('Show all')).toBeInTheDocument()
    expect(screen.getByText(/without dependencies/, { selector: 'span' }).textContent).toBe("2 services without dependencies aren't in the graph Show all")
    await press(button('See api-gateway details'))
    const page = await screen.findByRole('dialog', { name: 'api-gateway' })
    expect(page).toHaveTextContent('2 services depend directly on api-gateway')
    expect(within(page).getByRole('button', { name: 'Add a dependency for api-gateway' })).toBeInTheDocument()
  })
  it('a loop: the alert, and its dependencies listed under the graph', async () => {
    server.list = () => LOOP_ROWS; server.cycles = () => [LOOP]; server.registered = () => LOOP_SERVICES
    await show({ phone: true })
    expect(await screen.findByText('6 dependencies · 0 critical · circular dependency found')).toBeInTheDocument()
    await press(button('Show in graph'))
    expect(within(screen.getByRole('complementary', { name: 'Dependencies in the loop' })).getAllByRole('listitem')).toHaveLength(4)
  })
  it('above 50: both tabs, as cards', async () => {
    server.registered = () => manyServices(60)
    await show({ phone: true })
    expect(within(screen.getByRole('list', { name: 'Services' })).getAllByRole('listitem')).toHaveLength(60)
    await press(tab('Dependencies · 9'))
    expect(within(screen.getByRole('list', { name: 'Dependencies' })).getAllByRole('listitem')).toHaveLength(9)
  })
})

describe('first load, empty and errors are different things', () => {
  it('loading', async () => {
    signInAs(ORG.a)
    server.list = () => new Promise(() => {})
    await mountPage()
    expect(await screen.findByRole('status')).toHaveTextContent('Loading dependencies…')
    expect(screen.queryByText(/No dependencies recorded/)).not.toBeInTheDocument()
  })
  it('slow: says so after the timeout, and blames nothing it has not seen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    signInAs(ORG.a)
    server.list = () => new Promise(() => {})
    await mountPage()
    expect(screen.queryByText('This is taking longer than usual')).not.toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(LOADING_TIMEOUT_MS) })
    expect(screen.getByText('This is taking longer than usual')).toBeInTheDocument()
    expect(screen.getByText("We're still loading your dependencies. You can wait or try refreshing.")).toBeInTheDocument()
    expect(button('Refresh')).toBeInTheDocument()
  })
  it('empty: says so, counts the registered services, and an owner can add', async () => {
    signInAs(ORG.a)
    server.list = () => []
    await mountPage()
    expect(await screen.findByText('No dependencies recorded yet')).toBeInTheDocument()
    expect(screen.getByText(/You have 11 registered services\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Manage services' })).toHaveAttribute('href', '/services')
    await press(button('Add dependency'))
    expect(await screen.findByRole('dialog', { name: 'Add dependency' })).toBeInTheDocument()
  })
  it.each([
    [0, 'Register your services first', /Dependencies connect services you've registered on the Services page\. Register at least two to record a dependency between them\./],
    [1, 'Register one more service', /A dependency connects two services, and you've registered one so far: api-gateway\./],
  ])('%i registered services: "%s"', async (n, title, sentence) => {
    signInAs(ORG.a)
    server.list = () => []
    server.registered = () => SERVICES.slice(0, n)
    await mountPage()
    expect(await screen.findByText(title)).toBeInTheDocument()
    expect(screen.getByText(sentence)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Go to Services' })).toHaveAttribute('href', '/services')
    expect(screen.getByRole('link', { name: 'Add a service' })).toHaveAttribute('href', '/services/new')
    expect(screen.queryByRole('button', { name: 'Add dependency' })).not.toBeInTheDocument()
  })
  it.each(['list', 'registered'] as const)('a failed %s request is an error with a retry, never an empty workspace', async (which) => {
    const good = server[which]
    server[which] = () => { throw new AxiosError('Network Error', 'ERR_NETWORK') }
    signInAs(ORG.a)
    await mountPage()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load your dependenciesYour recorded dependencies weren't changed. Try loading them again.")
    expect(screen.queryByText(/No dependencies recorded|Register/)).not.toBeInTheDocument()
    server[which] = good
    await press(button('Try again'))
    expect(await screen.findByText('9 dependencies')).toBeInTheDocument()
  })
})

describe('changes from the page', () => {
  const deleteFirstRow = async () => { await press(button('Delete dependency api-gateway → auth-service')); await press(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' })) }

  it('after a confirmed change: one message, the list and the loop check are read again, and focus goes to the title', async () => {
    vi.spyOn(api, 'delete').mockResolvedValue({ data: { success: true, message: 'ok' } } as never)
    await show({ query: '?view=list' })
    await waitFor(() => expect(screen.getByText('No circular dependencies found')).toBeInTheDocument())
    const before = calls('/api/dependencies/cycles')
    server.list = () => ROWS.filter((r) => r.id !== 'd3')
    await deleteFirstRow()
    expect(await screen.findByText('8 dependencies')).toBeInTheDocument()
    expect(calls('/api/dependencies/cycles')).toBe(before + 1)
    expect(toasts).toEqual([{ message: 'Dependency deleted: api-gateway → auth-service. Recorded in the audit log.', id: 'dependency-change' }])
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus())
  })
  // 3br-4
  it.each([
    ['add', 'the list', 'post', async () => {
      await press(button('Add dependency'))
      const dialog = within(await screen.findByRole('dialog'))
      fireEvent.change(dialog.getByLabelText('Service'), { target: { value: 'id-web-app' } })
      fireEvent.change(dialog.getByLabelText('Depends on'), { target: { value: 'id-auth-service' } })
      await press(dialog.getByRole('button', { name: 'Add dependency' }))
    }],
    ['edit', 'the list', 'put', async () => { await press(button('Edit dependency api-gateway → auth-service')); await press(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save changes' })) }],
    ['delete', 'the list', 'delete', deleteFirstRow],
    ['delete', 'the services', 'delete', deleteFirstRow],
  ] as const)('a confirmed %s, then %s cannot be read again: never says the dependencies were not changed', async (_kind, part, method, act_) => {
    vi.spyOn(api, method).mockResolvedValue({ data: { success: true, data: ROWS[2], changed: true } } as never)
    await show({ query: '?view=list' })
    const down = () => { throw new AxiosError('Network Error', 'ERR_NETWORK') }
    if (part === 'the list') server.list = down; else server.registered = down
    await act_()
    expect(await screen.findByText("Couldn't load your dependencies")).toBeInTheDocument()
    expect(toasts[0].message).toMatch(/Recorded in the audit log\.$/)
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load your dependenciesTry loading them again.")
    expect(document.body.textContent).not.toContain("weren't changed")
  })
  it('an edit that changed nothing: one message, which does not mention the audit log', async () => {
    vi.spyOn(api, 'put').mockResolvedValue({ data: { success: true, data: ROWS[2], changed: false } } as never)
    await show({ query: '?view=list' })
    await press(button('Edit dependency api-gateway → auth-service'))
    await press(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(toasts).toEqual([{ message: 'No changes were needed. This dependency already has these details.', id: 'dependency-change' }]))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
  it('a role that changed: the message, and no more add, edit or delete', async () => {
    vi.spyOn(api, 'delete').mockRejectedValue(httpError(403, { error: 'Insufficient permissions', required: ['owner', 'admin'], current: 'member' }))
    await show({ query: '?view=list' })
    await deleteFirstRow()
    await waitFor(() => expect(toasts.map((t) => t.message)).toEqual(['Your role changed. You can no longer change dependencies.']))
    expect(screen.queryByRole('button', { name: /^(Edit|Delete|Add) dependency/ })).not.toBeInTheDocument()
    expect(screen.getByText('You can view dependencies. Only owners and admins can add, edit or delete them.')).toBeInTheDocument()
  })
  it('an unconfirmed change, then a failed reload: the page does not claim nothing changed', async () => {
    vi.spyOn(api, 'delete').mockRejectedValue(new AxiosError('timeout', 'ECONNABORTED'))
    await show({ query: '?view=list' })
    await deleteFirstRow()
    server.list = () => { throw new AxiosError('Network Error', 'ERR_NETWORK') }
    await press(await screen.findByRole('button', { name: 'Refresh list' }))
    expect(await screen.findByText("Couldn't load your dependencies")).toBeInTheDocument()
    expect(document.body.textContent).not.toContain("weren't changed")
  })
})

describe('roles', () => {
  it.each(['member', 'viewer'].flatMap((role) => ['?view=list', '?service=id-api-gateway', '?dependency=d3'].map((query) => [role, query])))('%s, %s: reads everything, and is offered no change', async (role, query) => {
    await show({ role, query })
    expect(await screen.findByText('You can view dependencies. Only owners and admins can add, edit or delete them.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^(Edit|Delete|Add)/ })).not.toBeInTheDocument()
    expect(button('Refresh')).toBeInTheDocument()
    expect(button('Export')).toBeInTheDocument()
  })
  it.each(['owner', 'admin'])('%s: can add, edit and delete', async (role) => {
    await show({ role, query: '?view=list' })
    expect(await screen.findByRole('button', { name: 'Add dependency' })).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^Edit dependency/ })).toHaveLength(9)
    expect(screen.getAllByRole('button', { name: /^Delete dependency/ })).toHaveLength(9)
    expect(screen.queryByText(/You can view dependencies/)).not.toBeInTheDocument()
  })
})

describe('exports', () => {
  const csv = async () => { await choose(button('Export'), /Export as CSV/); await waitFor(() => expect(exportDependenciesToCSV).toHaveBeenCalled()); return vi.mocked(exportDependenciesToCSV).mock.calls.at(-1)! }

  it('with no filter, CSV and PDF hold every dependency, in the page\'s order', async () => {
    await show()
    await screen.findByText('No circular dependencies found')
    const [rows, stats] = await csv()
    expect(rows.map((r) => `${r.serviceName}>${r.dependsOn}`)).toEqual(['api-gateway>auth-service', 'api-gateway>billing-service', 'api-gateway>orders-service', 'auth-service>postgres-main', 'billing-service>queue-worker', 'mobile-bff>api-gateway', 'orders-service>postgres-main', 'orders-service>redis-cache', 'web-app>api-gateway'])
    expect(stats).toMatchObject({ totalDependencies: 9, criticalDependencies: 2, circularDependencyFound: false })
    expect(stats.outOf).toBeUndefined()
  })
  it('with a filter, only what is on screen, and how many there are', async () => {
    await show({ query: '?critical=1' })
    const [rows, stats] = await csv()
    expect(rows).toHaveLength(2)
    expect(stats.outOf).toBe(9)
  })
  it('the Services tab: every dependency, or those of the matching services', async () => {
    server.registered = () => manyServices(60)
    await show()
    expect((await csv())[0]).toHaveLength(9)
    await type('auth')
    expect((await csv())[0].map((r) => `${r.serviceName}>${r.dependsOn}`)).toEqual(['api-gateway>auth-service', 'auth-service>postgres-main'])
  })
  it('PNG and the PDF\'s picture are the open graph, which says what it is', async () => {
    await show()
    await screen.findByTestId('whole-graph')
    await choose(button('Export'), /Export Graph as PNG/)
    await waitFor(() => expect(exportGraphToPNG).toHaveBeenCalledTimes(1))
    const element = vi.mocked(exportGraphToPNG).mock.calls[0][0]
    expect(element.dataset.graphCaption).toBe('Full graph: 9 services, 9 dependencies')
    expect(element.textContent).not.toMatch(/JWT|&/)
    await choose(button('Export'), /Export Report as PDF/)
    await waitFor(() => expect(exportDependencyReport).toHaveBeenCalledTimes(1))
    expect(vi.mocked(exportDependencyReport).mock.calls[0][2]).toBe(element)
  })
  it('one service\'s neighbors are never called the full graph', async () => {
    server.registered = () => manyServices(60)
    await show()
    await choose(button('Export'), /Export Graph as PNG/)
    await waitFor(() => expect(exportGraphToPNG).toHaveBeenCalledTimes(1))
    expect(vi.mocked(exportGraphToPNG).mock.calls[0][0].dataset.graphCaption).toBe('api-gateway and its direct neighbors')
  })
  it('from the list: no PNG, and the PDF has no picture', async () => {
    await show({ query: '?view=list' })
    await openMenu(button('Export'))
    expect(await screen.findByRole('menuitem', { name: /View graph tab first/ })).toHaveAttribute('aria-disabled', 'true')
    await press(screen.getByRole('menuitem', { name: /Export Report as PDF/ }))
    await waitFor(() => expect(exportDependencyReport).toHaveBeenCalledTimes(1))
    expect(vi.mocked(exportDependencyReport).mock.calls[0][2]).toBeNull()
  })
  it('the PDF gets the one loop shown; a failed check is unknown, not "none"', async () => {
    server.list = () => LOOP_ROWS; server.cycles = () => [LOOP, cycleOf('x', 'y')]; server.registered = () => LOOP_SERVICES
    await show()
    await screen.findByRole('alert')
    await choose(button('Export'), /Export Report as PDF/)
    await waitFor(() => expect(exportDependencyReport).toHaveBeenCalledTimes(1))
    expect(vi.mocked(exportDependencyReport).mock.calls[0][3]).toBe('orders-service → inventory-service → pricing-service → orders-service')
    server.cycles = () => { throw httpError(500) }
    await press(button('Refresh'))
    await screen.findByText("Couldn't check for circular dependencies.")
    await choose(button('Export'), /Export Report as PDF/)
    await waitFor(() => expect(exportDependencyReport).toHaveBeenCalledTimes(2))
    const [, stats, , loop] = vi.mocked(exportDependencyReport).mock.calls[1]
    expect([stats.circularDependencyFound, loop]).toEqual([null, null])
  })
})

describe('no demo data, no browser cache', () => {
  it('a leftover demo-mode flag changes nothing', async () => {
    localStorage.setItem('devcontrol_demo_mode', 'true')
    signInAs(ORG.a)
    server.list = () => []
    await mountPage()
    expect(await screen.findByText('No dependencies recorded yet')).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/demo|sample/i)
  })
  it('nothing about dependencies is written to localStorage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    await show({ query: '?view=list' })
    expect(setItem.mock.calls.map(([key]) => key).filter((key) => key.startsWith('dependencies_cache'))).toEqual([])
    for (let i = 0; i < localStorage.length; i++) expect(localStorage.getItem(localStorage.key(i)!)).not.toMatch(/postgres-main|JWT/)
  })
})

describe('organization isolation', () => {
  const B_ROWS = [depRow('b1', 'bravo-one', 'bravo-two', { organization_id: ORG.b.id })]
  const B_SERVICES = [registered('bravo-one'), registered('bravo-two')]

  it('every query is keyed by the session\'s organization', async () => {
    const client = await show()
    await screen.findByText('No circular dependencies found')
    const queries = client.getQueryCache().getAll().filter((q) => q.queryKey[0] === 'dependencies')
    // Before the token is read the keys carry null and stay disabled.
    for (const q of queries.filter((x) => x.queryKey[1] === null)) expect([q.state.data, q.state.dataUpdatedAt, q.state.fetchStatus]).toEqual([undefined, 0, 'idle'])
    const fetched = queries.filter((q) => q.queryKey[1] !== null)
    expect(fetched.map((q) => q.queryKey[2]).sort()).toEqual(['cycles', 'list', 'services'])
    for (const q of fetched) expect(q.queryKey[1]).toBe(ORG.a.id)
  })
  it('signing in as another organization: no row, name, selection or search of the previous one, while loading or after', async () => {
    const client = await show({ query: '?view=list&service=id-api-gateway&q=gateway&keep=1' })
    await screen.findAllByText('api-gateway')
    const rows = deferred<unknown[]>()
    server.list = () => rows.promise
    server.registered = () => B_SERVICES
    signInNextAs(ORG.b)
    await press(screen.getByText('test: log in'))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Loading dependencies…'))
    expect(client.getQueryData(['dependencies', ORG.a.id, 'list'])).toBeUndefined()
    expect(document.body.textContent).not.toMatch(/gateway/)
    expect(window.location.search).toBe('?keep=1')
    await act(async () => { rows.resolve(B_ROWS) })
    expect(await screen.findByText('1 dependency')).toBeInTheDocument()
    expect(screen.getByRole('searchbox')).toHaveValue('')
    expect(document.body.textContent).not.toMatch(/gateway/)
    expect(client.getQueryData(['dependencies', ORG.a.id, 'list'])).toBeUndefined()
  })
  it('an open dialog goes with its organization, and its answer is not announced in the next', async () => {
    const answer = deferred<unknown>()
    vi.spyOn(api, 'delete').mockReturnValue(answer.promise as never)
    await show({ query: '?view=list' })
    await press(button('Delete dependency api-gateway → auth-service'))
    await press(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    server.list = () => B_ROWS
    server.registered = () => B_SERVICES
    signInNextAs(ORG.b)
    await press(screen.getByText('test: log in'))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await act(async () => { answer.resolve({ data: { success: true } }) })
    expect(toasts).toEqual([])
  })
  it('signing in as another organization whose load fails: an error, never the previous rows', async () => {
    await show()
    server.list = () => { throw new AxiosError('Network Error', 'ERR_NETWORK') }
    signInNextAs(ORG.b)
    await press(screen.getByText('test: log in'))
    expect(await screen.findByText("Couldn't load your dependencies")).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/gateway|No dependencies recorded/)
  })
  it('logging out drops the rows from the cache and the page', async () => {
    const client = await show()
    await press(screen.getByText('test: log out'))
    await waitFor(() => expect(screen.queryByText('9 dependencies')).not.toBeInTheDocument())
    expect(client.getQueryData(['dependencies', ORG.a.id, 'list'])).toBeUndefined()
  })
  it('another tab signs in as a different organization: the load in flight is discarded, not stored or shown', async () => {
    const client = await show()
    const inFlight = deferred<unknown[]>()
    server.list = () => inFlight.promise
    let refetch!: Promise<unknown>
    await act(async () => { refetch = client.refetchQueries({ queryKey: ['dependencies', ORG.a.id, 'list'] }).catch(() => {}) })
    localStorage.setItem('accessToken', accessTokenFor(ORG.b.id))
    await act(async () => { inFlight.resolve(B_ROWS); await refetch })
    expect((client.getQueryData(['dependencies', ORG.a.id, 'list']) as { id: string }[]).map((d) => d.id)).toEqual(ROWS.map((r) => r.id))
    expect(client.getQueryState(['dependencies', ORG.a.id, 'list'])?.error?.name).toBe('SessionOrganizationChangedError')
    expect(await screen.findByText(/Your session switched to a different organization/)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/bravo/)
  })
})
