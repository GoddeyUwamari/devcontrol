/**
 * PR 2 follow-up: with cost removed (F-8) the efficiency score is the running state only
 * (stopped 15 / starting 35 / running 100), so the page shows the running state, never a
 * percentage or an "efficient" claim tied to it:
 *   - the scatter's axis is "Running state" with Stopped / Starting / Running ticks, the tooltip
 *     names the resource's state, and the quadrants are named in running-state and cost terms;
 *   - the wasteful table's "Running state" column reads Stopped / Starting;
 *   - "Running state by service" counts stopped and starting resources;
 *   - the info note says utilization-based efficiency returns with CPU and network usage;
 *   - the demo goes through the same code.
 * All figures are test fixtures, not production data.
 */
import { cloneElement } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
const charts = vi.hoisted(() => ({ open: false, demo: false }))
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return {
    ...actual,
    ResponsiveContainer: (props: React.ComponentProps<typeof actual.ResponsiveContainer>) =>
      charts.open ? cloneElement(props.children as React.ReactElement<{ width?: number; height?: number }>, { width: 600, height: 240 }) : <actual.ResponsiveContainer {...props} />,
    Tooltip: (props: React.ComponentProps<typeof actual.Tooltip>) =>
      charts.open ? <actual.Tooltip {...props} active defaultIndex={0} /> : <actual.Tooltip {...props} />,
    Bar: (props: React.ComponentProps<typeof actual.Bar>) => <actual.Bar {...props} isAnimationActive={false} />,
    Scatter: (props: React.ComponentProps<typeof actual.Scatter>) => <actual.Scatter {...props} isAnimationActive={false} />,
  }
})
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
import { render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import EfficiencyPage from '../page'
import { RUNNING_STATE_EXPLANATION, runningStateBandLabel, runningStateLabel, serviceRunningStateText, UTILIZATION_NOTE } from '../efficiency-model'

vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ status: 'known', isKnown: true, isPro: true, canAccess: true }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => charts.demo }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: () => ({ enabled: false }) }))
vi.mock('@/lib/services/platform-stats.service', () => ({
  platformStatsService: { getCostSummary: async () => ({ spend: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null }, monthOverMonth: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: 'fixture', data: null } }), getDashboardStats: async () => ({}) },
}))
const mockGetAllResources = vi.fn()
vi.mock('@/lib/services/infrastructure.service', () => ({ infrastructureService: { getAll: () => mockGetAllResources() } }))
vi.mock('@/lib/services/cost-recommendations.service', () => ({ costRecommendationsService: { getStats: async () => ({ totalPotentialSavings: 0, activeRecommendations: 0 }) } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, status: 'active' }], connection: 'connected' }) },
}))
vi.mock('@/lib/services/anomaly.service', () => ({ anomalyService: { getAnomalies: async () => ({ anomalies: [] }) } }))

const priced = (amount: number) => ({ kind: 'priced', amount, basis: 'us-east-1 list-price estimate', detail: 'instance hours only' })
const ROWS = [
  { id: 'a', serviceName: 'orders-db', resourceType: 'rds', status: 'running', cost: priced(124.83), awsRegion: 'us-east-1' },
  { id: 'b', serviceName: 'reports-db', resourceType: 'rds', status: 'stopped', cost: { kind: 'not_running' }, awsRegion: 'us-east-1' },
  { id: 'c', serviceName: 'batch-vm', resourceType: 'ec2', status: 'pending', cost: { kind: 'no_price' }, awsRegion: 'us-east-1' },
  { id: 'd', serviceName: 'orders-db', resourceType: 'rds', status: 'pending', cost: priced(60), awsRegion: 'us-east-1' },
]

let client: QueryClient
const renderPage = () => render(<QueryClientProvider client={client}><EfficiencyPage /></QueryClientProvider>)
/** The 12px-rounded section card a heading sits in. */
const card = (heading: string) => screen.getByText(heading).closest('[style*="border-radius: 12px"]') as HTMLElement
/** Text and title attributes of an element, where a percentage or efficiency claim could hide. */
const allText = (el: HTMLElement) => [el.textContent ?? '', ...Array.from(el.querySelectorAll('[title],[aria-label]')).flatMap((n) => [n.getAttribute('title') ?? '', n.getAttribute('aria-label') ?? ''])].join(' ')
/** Everything but the info note may mention efficiency; nothing may show a percentage. */
const assertNoScoreClaim = (el: HTMLElement) => {
  const text = allText(el).split(UTILIZATION_NOTE).join(' ')
  expect(text).not.toMatch(/%/)
  expect(text).not.toMatch(/efficien/i)
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  charts.open = false
  charts.demo = false
  mockGetAllResources.mockResolvedValue(ROWS)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [] }) }))
})
afterEach(() => { vi.unstubAllGlobals() })

describe('the model words', () => {
  it('bands by score: Stopped, Starting, Running', () => {
    expect([15, 35, 100].map(runningStateBandLabel)).toEqual(['Stopped', 'Starting', 'Running'])
  })

  it('a resource reads Running / Starting / Stopped; any other state as discovered; none is "—", never "Running"', () => {
    expect(runningStateLabel({ status: 'running', resourceType: 'ec2' } as never)).toBe('Running')
    expect(runningStateLabel({ status: 'pending', resourceType: 'ec2' } as never)).toBe('Starting')
    expect(runningStateLabel({ status: 'stopped', resourceType: 'rds' } as never)).toBe('Stopped')
    expect(runningStateLabel({ status: 'in-use', resourceType: 'ebs' } as never)).toBe('in-use')
    expect(runningStateLabel({ status: 'available', resourceType: 'ebs' } as never)).toBe('available (unattached)')
    expect(runningStateLabel({ status: null, resourceType: 'lambda' } as never)).toBe('—')
  })

  it('a service counts its stopped and starting resources', () => {
    expect(serviceRunningStateText([100, 15, 35, 35])).toBe('1 stopped · 2 starting of 4')
    expect(serviceRunningStateText([100, 100])).toBe('None stopped or starting of 2')
  })

  it('the explanation ends with the info note and claims no efficiency', () => {
    expect(UTILIZATION_NOTE).toBe('Utilization-based efficiency returns when CPU and network usage are available.')
    expect(RUNNING_STATE_EXPLANATION.endsWith(UTILIZATION_NOTE)).toBe(true)
    expect(RUNNING_STATE_EXPLANATION.split(UTILIZATION_NOTE).join('')).not.toMatch(/%|efficien/i)
  })
})

describe('real mode: running state, not a percentage', () => {
  it('the scatter is "Running state vs cost", with Stopped / Starting / Running ticks and the state in its tooltip', async () => {
    charts.open = true
    renderPage()
    await screen.findByText('Running state vs cost')
    const scatter = card('Running state vs cost')
    for (const tick of ['Stopped', 'Starting', 'Running']) expect(within(scatter).getAllByText(tick).length).toBeGreaterThan(0)
    expect(within(scatter).getByTestId('scatter-tooltip-state').textContent).toMatch(/^Running state: (Running|Starting)$/)
    expect(within(scatter).getByTestId('utilization-note').textContent).toBe(UTILIZATION_NOTE)
    expect(within(scatter).getByTestId('running-state-info').getAttribute('title')).toBe(RUNNING_STATE_EXPLANATION)
    // The quadrant filter and legend are in running-state terms.
    expect(within(scatter).getByRole('combobox', { name: 'Quadrant' })).toBeInTheDocument()
    for (const label of ['Running · higher cost', 'Running · lower cost', 'Stopped or starting · lower cost', 'Stopped or starting · higher cost']) {
      expect(within(scatter).getAllByText(label).length).toBeGreaterThan(0)
    }
    assertNoScoreClaim(scatter)
  })

  it('the quadrant cards are named in running-state and cost terms; counts unchanged', async () => {
    renderPage()
    await screen.findByText('orders-db', { selector: 'td' })
    const lowCostRunning = screen.getAllByText('Running · lower cost').map((el) => el.closest('[style*="border-radius: 10px"]')).find(Boolean) as HTMLElement
    const lowCostStarting = screen.getAllByText('Stopped or starting · lower cost').map((el) => el.closest('[style*="border-radius: 10px"]')).find(Boolean) as HTMLElement
    expect(within(lowCostRunning).getByText('1')).toBeInTheDocument()
    expect(within(lowCostStarting).getByText('1')).toBeInTheDocument()
    for (const old of ['At Risk', 'Low ROI', 'Strategic', 'Efficient']) expect(screen.queryByText(old)).toBeNull()
    for (const el of [lowCostRunning, lowCostStarting]) assertNoScoreClaim(el)
  })

  it('the wasteful table has a "Running state" column: Stopped / Starting, never a percentage', async () => {
    renderPage()
    await screen.findByText('Top wasteful resources')
    const wasteful = card('Top wasteful resources')
    await within(wasteful).findAllByText('reports-db')
    expect(within(wasteful).getByText('Running state')).toBeInTheDocument()
    expect(within(wasteful).queryByText('Efficiency')).toBeNull()
    expect(within(wasteful).getAllByTestId('wasteful-state').map((el) => el.textContent)).toEqual(['Starting', 'Stopped', 'Starting'])
    // Only "Efficiency analysis not available" could mention efficiency there, and no row here has it.
    assertNoScoreClaim(wasteful)
  })

  it('"Running state by service" counts stopped and starting resources', async () => {
    renderPage()
    await screen.findByText('Running state by service')
    const services = card('Running state by service')
    await within(services).findByText('orders-db')
    expect(within(services).getAllByTestId('service-running-state').map((el) => el.textContent)).toEqual([
      '1 starting of 2', '1 starting of 1', '1 stopped of 1',
    ])
    assertNoScoreClaim(services)
  })
})

describe('demo: the same code', () => {
  it('wasteful rows read Stopped / Stopped / Starting; the service list counts; no percentage tied to the state', async () => {
    charts.demo = true
    renderPage()
    const wasteful = card('Top wasteful resources')
    expect(within(wasteful).getAllByTestId('wasteful-state').map((el) => el.textContent)).toEqual(['Stopped', 'Stopped', 'Starting'])
    assertNoScoreClaim(wasteful)
    const services = card('Running state by service')
    expect(within(services).getAllByTestId('service-running-state').length).toBeGreaterThan(0)
    assertNoScoreClaim(services)
    assertNoScoreClaim(card('Running state vs cost'))
  })
})
