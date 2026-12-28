/**
 * Services polish and the app-wide white page (locked mock, Dec 25 2026):
 * - "View all {n}" on the Needs attention and No owner tag tiles and the owner card: real counts, the same lists as
 *   before, hidden at 0; the flag-off page keeps its own words;
 * - the region disclosure keeps native details/summary and its words, with a chevron;
 * - the violet accent bar on Region coverage is gone;
 * - the page and card tokens have a dark value, and no app page wrapper sets a grey of its own.
 */
process.env.TZ = 'UTC'

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ServicesPage from '../page'
import { SummaryTiles } from '../SummaryTiles'
import { UnownedCard } from '../UnownedCard'
import { TONE } from '../redesignTone'
import { APP_CARD } from '@/components/ui/app-card'
import { R_NOW, scanOf, tab1 } from './redesign-fixtures'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/services',
}))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ tier: 'pro', isPro: true }) }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' } }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => 'owner' }))
vi.mock('@/lib/hooks/use-registered-services', () => ({
  useRegisteredServices: () => ({ isPending: false, isError: false, isSuccess: true, data: REGISTERED, refetch: vi.fn() }),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
const REGISTERED = vi.hoisted(() => [
  { id: 'svc-1', name: 'checkout-api', owner: 'dana', teamName: 'payments', githubUrl: 'https://github.com/example/checkout-api', createdAt: '2026-10-02T12:00:00Z' },
  { id: 'svc-2', name: 'batch-worker', owner: null, teamName: null, githubUrl: null, createdAt: '2026-10-05T12:00:00Z' },
])
const mockGetServices = vi.fn()
const mockGetStats = vi.fn()
const mockGetCoverage = vi.fn()
vi.mock('@/lib/services/aws-services.service', () => ({
  default: {
    getServices: (...args: unknown[]) => mockGetServices(...args),
    getStats: () => mockGetStats(),
    getCoverage: () => mockGetCoverage(),
    discoverServices: vi.fn(),
  },
}))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'acct-1' }], connection: 'connected' }) } }))
vi.mock('@/lib/services/platform-stats.service', () => ({
  platformStatsService: {
    getCostSummary: async () => ({
      spend: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: null, data: null },
      monthOverMonth: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: null, data: null },
    }),
  },
}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: R_NOW })
  vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
  vi.stubEnv('NEXT_PUBLIC_SERVICES_REDESIGN', 'true')
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

async function showPage() {
  const scan = scanOf(tab1())
  mockGetCoverage.mockResolvedValue(scan.coverage)
  mockGetStats.mockResolvedValue(scan.stats)
  mockGetServices.mockImplementation(async (req: any = {}) => scan.list(req))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><ServicesPage /></QueryClientProvider>)
  await screen.findByTestId('organising-line')
  await screen.findByRole('table', { name: /All resources/ }).catch(() => null)
  return scan
}
const summary = () => screen.getByRole('region', { name: 'Summary' })
const tile = (name: string) => within(summary()).getByRole('heading', { level: 2, name }).parentElement!
const showFilter = () => within(screen.getByRole('heading', { name: 'All resources' }).closest('section')!).getByLabelText('Show') as HTMLSelectElement

describe('View all links', () => {
  it.each([
    ['Needs attention', 'needs_attention', (s: any) => s.needs_attention],
    ['No owner tag', 'unowned', (s: any) => s.ownership.unowned],
  ] as const)('%s tile: "View all {n} →" with the real count opens All resources with Show = %s', async (name, value, countOf) => {
    const scan = await showPage()
    const n = countOf(scan.stats)
    expect(n).toBeGreaterThan(0)
    fireEvent.click(await within(tile(name)).findByRole('button', { name: `View all ${n} →` }))
    expect(showFilter().value).toBe(value)
  })

  it('owner card: "View all {n}" opens the same list as the tile', async () => {
    const scan = await showPage()
    const n = (scan.stats as any).ownership.unowned
    const card = (await screen.findByRole('heading', { name: `${n} resources have no owner tag` })).closest('section')!
    fireEvent.click(within(card).getByRole('button', { name: `View all ${n}` }))
    expect(showFilter().value).toBe('unowned')
  })

  const tiles = (needs: number, unowned: number, redesign = true) => {
    const stats = { ...(scanOf(tab1()).stats as any), needs_attention: needs }
    stats.ownership = { ...stats.ownership, unowned }
    return (
      <SummaryTiles stats={{ stats, loading: false, unavailable: false } as any} coverage={tab1() as any}
        registered={{ count: 0, loading: false, error: false } as any} spend={{ data: undefined, loading: false, error: true } as any}
        onShowUnowned={vi.fn()} onShowNeedsAttention={vi.fn()} {...(redesign ? { redesign: { attentionScope: null } as any } : {})} />
    )
  }
  it('hidden at 0, each on its own count', () => {
    const view = render(tiles(0, 0))
    expect(screen.queryByRole('button', { name: /View all/ })).toBeNull()
    view.rerender(tiles(4, 0))
    expect(screen.getAllByRole('button', { name: /View all/ }).map((b) => b.textContent)).toEqual(['View all 4 →'])
    view.rerender(tiles(0, 7))
    expect(screen.getAllByRole('button', { name: /View all/ }).map((b) => b.textContent)).toEqual(['View all 7 →'])
  })

  it('flag off: the tiles and the card keep "Show them" and "Show the {n}", with no View all', () => {
    render(tiles(4, 7, false))
    expect(screen.getByRole('button', { name: 'Show them' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /View all/ })).toBeNull()
    const stats = scanOf(tab1()).stats as any
    render(<UnownedCard stats={stats} onShowUnowned={vi.fn()} />)
    expect(screen.getByRole('button', { name: `Show the ${stats.ownership.unowned}` })).toBeInTheDocument()
  })
})

describe('Region coverage', () => {
  it('the disclosure is a native details/summary with the same words, a chevron, and a 44 px phone height', async () => {
    await showPage()
    const card = document.getElementById('region-coverage')!
    const summaries = [...card.querySelectorAll('details > summary')]
    expect(summaries.length).toBeGreaterThan(0)
    const first = summaries[0]
    const details = first.parentElement as HTMLDetailsElement
    expect(first.textContent).toBe('Show regions')
    expect(first.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(first).toHaveClass('min-h-11', 'text-ui', 'font-medium')
    act(() => { details.open = true; fireEvent(details, new Event('toggle')) })
    expect(first.textContent).toBe('Hide regions')
  })

  it('no accent bar on the heading; stacked rows share one label column, on the text baseline', async () => {
    await showPage()
    const heading = screen.getByRole('heading', { name: /^Region coverage/ })
    expect(heading.className).not.toMatch(/border|accent|pl-/)
    expect(TONE).not.toHaveProperty('accentHeading')
    const rows = [...document.getElementById('region-coverage')!.querySelectorAll('li[data-row] dl')]
    expect(rows.length).toBeGreaterThan(1)
    for (const dl of rows) expect(dl).toHaveClass('grid-cols-[7.5rem_minmax(0,1fr)]', 'items-baseline')
  })
})

describe('Your services on a phone', () => {
  it('each value carries its column name as the stacked label; no text is added to the page', async () => {
    await showPage()
    const row = (await screen.findByText('checkout-api')).closest('tr')!
    expect([...row.querySelectorAll('td')].map((td) => td.getAttribute('data-label'))).toEqual([null, 'Owner', 'Team', 'Repository', 'Registered'])
    expect(row.querySelectorAll('td')[1].textContent).toBe('dana')
  })
})

describe('page and card tokens', () => {
  const css = fs.readFileSync(path.join(process.cwd(), 'app/globals.css'), 'utf8')
  it('white page through --background (which has the dark value); the card line and shadow have dark pairs', () => {
    expect(css).toMatch(/\[data-surface="app"\] \{\s*--app-page-bg: var\(--background\);/)
    const dark = css.match(/:root\[data-surface="app"\]\.dark,\s*\[data-surface="app"\]:is\(\.dark \*\) \{\s*--app-card-line: var\(--border\);\s*--app-card-shadow: ([^;]+);/)
    expect(dark?.[1]).toBe('0 0 #0000')
    expect(TONE.card).toContain(APP_CARD)
  })

  it('no (app) page wrapper sets a grey page background of its own', () => {
    const files: string[] = []
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === '__tests__') continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) walk(full)
        else if (e.name.endsWith('.tsx')) files.push(full)
      }
    }
    walk(path.join(process.cwd(), 'app', '(app)'))
    const GREY = /(?<![\w:-])bg-(?:(?:gray|slate|zinc|neutral)-(?:50|100)|\[#F[89]FAF[BC]\]|\[var\(--surface-1\)\])(?![\w/-])/i
    const hits = files.flatMap((f) => fs.readFileSync(f, 'utf8').split('\n')
      .filter((l) => (l.includes('min-h-screen') && GREY.test(l)) || (/minHeight: '100vh'/.test(l) && /#F[89]FAF[BC]/i.test(l)))
      .map((l) => `${path.relative(process.cwd(), f)}: ${l.trim()}`))
    expect(hits).toEqual([])
  })
})
