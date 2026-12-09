/**
 * Operational Health (O1) page: requests and rendering.
 * - one /resources and one /alarms per mount, range change, Refresh and poll; Refresh alone bypasses
 *   the resources cache; never a legacy /api/cloudwatch/* or /api/prometheus/* request;
 * - a response for an older range or an earlier cycle never overwrites a newer one; no overlapping cycles;
 * - 60 s poll, paused while the tab is hidden; becoming visible refreshes once, then the poll resumes (D14);
 * - unmount aborts and stops polling;
 * - SLOs: one request per page load, Enterprise only (D13);
 * - every plan gets the page (no gate); rendered states, "—" never 0.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, fireEvent, within } from '@testing-library/react'
import OperationalHealthV2 from '../operational-health/OperationalHealthV2'
import { homeOnlyCoverage } from './__fixtures__/discovery-coverage'

type Call = { path: string; signal?: AbortSignal; resolve: (v: unknown) => void; reject: (e: unknown) => void }

const m = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; signal?: AbortSignal; resolve: (v: unknown) => void; reject: (e: unknown) => void }>,
  plan: { status: 'known', tier: 'pro' } as { status: string; tier: string },
  visibility: 'visible' as 'visible' | 'hidden',
  // When set, an aborted request still answers later (its response was already on the wire).
  ignoreAbort: false,
}))

vi.mock('@/lib/api', () => {
  const get = (path: string, config?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      m.calls.push({ path, signal: config?.signal, resolve, reject })
      if (!m.ignoreAbort) config?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('canceled'), { name: 'CanceledError' })))
    })
  const api = { get, post: get, put: get, delete: get, patch: get }
  return {
    default: api,
    api,
    handleApiResponse: (response: { data: { success: boolean; data: unknown } }) => {
      if (!response.data.success) throw new Error('API request failed')
      return response.data.data
    },
  }
})
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ status: m.plan.status, tier: m.plan.tier, isKnown: m.plan.status === 'known' }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const ZERO = { count: 0, measured: 0, passing: 0, needs_attention: 0, failing: 0, check_unknown: 0, check_failed: 0, neutral: 0, stopped: 0, no_activity: 0, not_enough_traffic: 0, not_measured: 0, outside_scope: 0, reporting: 0, no_telemetry: 0, unknown: 0 }
const EC2 = { ...ZERO, count: 2, measured: 2, passing: 2, reporting: 2 }

const resourcesOk = (range = '1h', over: Record<string, unknown> = {}) => ({
  status: 'ok', region: 'us-east-1', account_count: 1, multiple_accounts: false, range, collection: 'complete',
  checked_at: '2026-10-29T14:59:00.000Z', captured_at: '2026-10-29T14:59:00.000Z', inventory_capped: false, inventory_capped_reasons: [],
  type_summary: { ec2: { count: 2, passing: 2, needs_attention: 0, failing: 0, other: 0 } },
  type_breakdown: { ec2: EC2 }, fleet_summary: EC2, resources: [], pagination: { shown: 0, total: 2, has_more: false, cursor: null },
  ...over,
})
const ALARMS_OK = { status: 'ok', reason: null, checked_at: '2026-10-29T14:59:00.000Z', region: 'us-east-1', in_alarm: [], in_alarm_complete: true, configured_count: 3, configured_count_complete: true, truncated: false }

const ok = (data: unknown) => ({ data: { success: true, data } })
const httpError = (status: number) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: {} } })

const paths = () => m.calls.map((c) => c.path)
const resourceCalls = () => m.calls.filter((c) => c.path.startsWith('/api/observability/resources'))
const alarmCalls = () => m.calls.filter((c) => c.path === '/api/observability/alarms')
const sloCalls = () => m.calls.filter((c) => c.path === '/api/slos/evaluate')

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve() })
}

/** Answers the latest unanswered call for a path prefix. */
async function answer(prefix: string, value: unknown, fail = false) {
  const call = [...m.calls].reverse().find((c) => c.path.startsWith(prefix) && !(c as Call & { done?: boolean }).done) as (Call & { done?: boolean }) | undefined
  if (!call) throw new Error(`no pending call for ${prefix}; calls: ${paths().join(', ')}`)
  call.done = true
  if (fail) call.reject(value)
  else call.resolve(value)
  await flush()
}

/** The coverage answer of a scan that completed with no warning: discovery, Resource Explorer's included, is complete. */
const COVERAGE_COMPLETE = homeOnlyCoverage()
const coverageOk = (coverage: unknown) => ({ data: { success: true, coverage } })

/** Answers the page requests of the current cycle (coverage too, discovery states, Dec 3). */
async function settle(resources: unknown = resourcesOk(), alarms: unknown = ALARMS_OK, coverage: unknown = COVERAGE_COMPLETE) {
  await answer('/api/observability/resources', ok(resources))
  await answer('/api/observability/alarms', ok(alarms))
  await answer('/api/services/coverage', coverageOk(coverage))
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  await flush()
}

function setVisibility(v: 'visible' | 'hidden') {
  m.visibility = v
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.parse('2026-10-29T15:00:00Z') })
  m.calls.length = 0
  m.plan = { status: 'known', tier: 'pro' }
  m.visibility = 'visible'
  m.ignoreAbort = false
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => m.visibility })
  global.fetch = vi.fn(() => Promise.reject(new Error('the page must not use fetch'))) as unknown as typeof fetch
})
afterEach(() => {
  vi.useRealTimers()
})

describe('requests', () => {
  it('mount: one resources (1h, 1 legacy row plus the table) and one alarms request; no legacy route, no SLO request below Enterprise', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    expect(paths().sort()).toEqual(['/api/observability/alarms', '/api/observability/resources?range=1h&pageSize=1&table=1&filter=all&page=1&lb_response_time=1', '/api/services/coverage'])
    await settle()
    expect(global.fetch).not.toHaveBeenCalled()
    expect(paths().some((p) => p.startsWith('/api/cloudwatch') || p.startsWith('/api/prometheus') || p.startsWith('/api/alerts'))).toBe(false)
  })

  it('a range change: one new pair for the new range; the range-dependent tiles go back to loading', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    expect(screen.getByTestId('tile-checks')).not.toHaveAttribute('aria-busy')
    fireEvent.click(screen.getByRole('button', { name: 'Last 7d' }))
    await flush()
    expect(resourceCalls().map((c) => c.path)).toEqual(['/api/observability/resources?range=1h&pageSize=1&table=1&filter=all&page=1&lb_response_time=1', '/api/observability/resources?range=7d&pageSize=1&table=1&filter=all&page=1&lb_response_time=1'])
    expect(alarmCalls()).toHaveLength(2)
    expect(screen.getByTestId('tile-checks')).toHaveAttribute('aria-busy', 'true')
  })

  it('an older range’s late response never overwrites the newer one', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    const first = resourceCalls()[0]
    fireEvent.click(screen.getByRole('button', { name: 'Last 7d' }))
    await flush()
    // The 1h cycle was aborted; its signal says so.
    expect(first.signal?.aborted).toBe(true)
    // Even if the 1h response arrived anyway, it is not applied.
    first.resolve(ok(resourcesOk('1h', { fleet_summary: { ...EC2, failing: 2, passing: 0 } })))
    await flush()
    expect(screen.getByTestId('tile-checks')).toHaveAttribute('aria-busy', 'true')
    await settle(resourcesOk('7d'))
    expect(within(screen.getByTestId('tile-checks')).getByText('measured passing', { exact: false })).toBeInTheDocument()
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')
  })

  it('1h → 7d → 1h: the first 1h cycle’s answer, arriving after the latest one, is dropped', async () => {
    m.ignoreAbort = true
    render(<OperationalHealthV2 />)
    await flush()
    const first = resourceCalls()[0]
    fireEvent.click(screen.getByRole('button', { name: 'Last 7d' }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Last 1h' }))
    await flush()
    expect(resourceCalls()).toHaveLength(3)
    expect(first.signal?.aborted).toBe(true)
    await settle()
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')
    // Same range as the latest cycle, so only the cycle guard can drop it.
    first.resolve(ok(resourcesOk('1h', { fleet_summary: { ...EC2, failing: 2, passing: 0 } })))
    await flush()
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')
    expect(screen.getByTestId('tile-checks')).toHaveTextContent('2 of 2 measured passing')
  })

  it('a response whose range differs from the one asked for is never shown under it', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle(resourcesOk('24h'))
    expect(within(screen.getByTestId('tile-checks')).getByText("Couldn't load checks.")).toBeInTheDocument()
  })

  it('Refresh: resources with refresh=true, alarms unchanged; disabled while a cycle runs (no overlap)', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    expect(refresh).toBeDisabled()
    await settle()
    expect(refresh).not.toBeDisabled()
    fireEvent.click(refresh)
    await flush()
    expect(resourceCalls().at(-1)!.path).toBe('/api/observability/resources?range=1h&pageSize=1&table=1&filter=all&page=1&lb_response_time=1&refresh=true')
    expect(alarmCalls().at(-1)!.path).toBe('/api/observability/alarms')
    expect(refresh).toBeDisabled()
  })

  it('while a poll is in flight Refresh does nothing; a range change replaces the poll and its late answer is dropped', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    await advance(60_000)
    const poll = resourceCalls().at(-1)!
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await flush()
    expect(resourceCalls()).toHaveLength(2)
    expect(poll.signal?.aborted).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Last 3h' }))
    await flush()
    expect(poll.signal?.aborted).toBe(true)
    poll.resolve(ok(resourcesOk('1h', { fleet_summary: { ...EC2, failing: 2, passing: 0 } })))
    await flush()
    expect(screen.getByTestId('tile-checks')).toHaveAttribute('aria-busy', 'true')
    await settle(resourcesOk('3h'))
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')
  })

  it('polls every 60 s after a cycle settles, and never starts one while another is in flight', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    await advance(59_000)
    expect(resourceCalls()).toHaveLength(1)
    await advance(1_000)
    expect(resourceCalls()).toHaveLength(2)
    expect(resourceCalls()[1].path).toBe('/api/observability/resources?range=1h&pageSize=1&table=1&filter=all&page=1&lb_response_time=1')
    // Still in flight: no second poll however long it takes.
    await advance(180_000)
    expect(resourceCalls()).toHaveLength(2)
    expect(alarmCalls()).toHaveLength(2)
    await settle()
    await advance(60_000)
    expect(resourceCalls()).toHaveLength(3)
  })

  it('D14: no polling while hidden; becoming visible refreshes once at once, then the poll resumes', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    setVisibility('hidden')
    await advance(600_000)
    expect(resourceCalls()).toHaveLength(1)
    setVisibility('visible')
    await flush()
    expect(resourceCalls()).toHaveLength(2)
    expect(alarmCalls()).toHaveLength(2)
    await settle()
    await advance(60_000)
    expect(resourceCalls()).toHaveLength(3)
  })

  it('D14: a cycle that settles while hidden schedules no poll', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    setVisibility('hidden')
    await settle()
    await advance(600_000)
    expect(resourceCalls()).toHaveLength(1)
  })

  it('unmount aborts the cycle and stops polling', async () => {
    const { unmount } = render(<OperationalHealthV2 />)
    await flush()
    await settle()
    await advance(60_000)
    const inFlight = resourceCalls().at(-1)!
    unmount()
    expect(inFlight.signal?.aborted).toBe(true)
    await advance(600_000)
    expect(resourceCalls()).toHaveLength(2)
  })
})

describe('SLOs (D13)', () => {
  it('Enterprise: one request per page load, not on the poll or Refresh', async () => {
    m.plan = { status: 'known', tier: 'enterprise' }
    render(<OperationalHealthV2 />)
    await flush()
    expect(sloCalls()).toHaveLength(1)
    await answer('/api/slos/evaluate', ok([{ evaluation: { status: 'healthy' } }, { evaluation: { status: 'breached' } }]))
    await settle()
    for (let i = 0; i < 3; i++) {
      await advance(60_000)
      await settle()
    }
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await flush()
    await settle()
    expect(sloCalls()).toHaveLength(1)
    expect(screen.getByTestId('monitor-slos')).toHaveTextContent('2 set · 1 at risk')
  })

  it('Enterprise, the evaluation fails: Couldn’t check and Retry, never 0', async () => {
    m.plan = { status: 'known', tier: 'enterprise' }
    render(<OperationalHealthV2 />)
    await flush()
    await answer('/api/slos/evaluate', httpError(500), true)
    const row = screen.getByTestId('monitor-slos')
    expect(row).toHaveTextContent("Couldn't check")
    expect(row.textContent).not.toMatch(/\b0\b/)
    fireEvent.click(within(row).getByRole('button', { name: 'Retry' }))
    await flush()
    expect(sloCalls()).toHaveLength(2)
  })

  it('Enterprise, but the server says TIER_REQUIRED: On Revenue Protection', async () => {
    m.plan = { status: 'known', tier: 'enterprise' }
    render(<OperationalHealthV2 />)
    await flush()
    await answer('/api/slos/evaluate', Object.assign(new Error('402'), { response: { status: 402, data: { code: 'TIER_REQUIRED', details: { requiredTier: 'enterprise' }, upgrade: { url: '/x' } } } }), true)
    expect(screen.getByTestId('monitor-slos')).toHaveTextContent('On Revenue Protection')
  })

  it.each(['free', 'starter', 'pro'])('%s: On Revenue Protection with no SLO request', async (tier) => {
    m.plan = { status: 'known', tier }
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    expect(sloCalls()).toHaveLength(0)
    expect(screen.getByTestId('monitor-slos')).toHaveTextContent('On Revenue Protection')
  })

  it('plan still loading: no SLO request yet', async () => {
    m.plan = { status: 'loading', tier: 'free' }
    render(<OperationalHealthV2 />)
    await flush()
    expect(sloCalls()).toHaveLength(0)
    expect(screen.getByTestId('monitor-slos')).toHaveTextContent('Checking…')
  })
})

describe('rendering', () => {
  it.each(['free', 'starter', 'pro', 'enterprise'])('the page is on every plan (%s): no upgrade gate, the same page requests', async (tier) => {
    m.plan = { status: 'known', tier }
    render(<OperationalHealthV2 />)
    await flush()
    expect(screen.getByRole('heading', { level: 1, name: 'Operational Health' })).toBeInTheDocument()
    expect(resourceCalls()).toHaveLength(1)
    expect(alarmCalls()).toHaveLength(1)
    await settle()
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')
    expect(screen.queryByTestId('health-plan-note') !== null).toBe(tier === 'free')
    // Connected: the legend has no "Needs AWS" entry (PR3).
    expect(screen.getByTestId('health-monitor-legend')).not.toHaveTextContent('Needs AWS')
  })

  it('connected and healthy: header, green banner with its scope, tiles, type card, console links', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    expect(screen.getByTestId('health-pill')).toHaveTextContent('CloudWatch connected')
    expect(screen.getByTestId('health-last-check')).toHaveTextContent(/^Last successful check today, /)
    expect(screen.getByTestId('health-banner')).toHaveTextContent('2 of 2 measured resources are passing')
    expect(screen.getByTestId('tile-checks')).toHaveTextContent('2 of 2 measured passing')
    expect(screen.getByTestId('tile-alarms')).toHaveTextContent('0in ALARM3configured')
    expect(screen.getByTestId('tile-region')).toHaveTextContent('us-east-1')
    expect(screen.getByTestId('type-card-ec2')).toHaveTextContent('EC2 · 2')
    expect(screen.getByRole('link', { name: 'Open in CloudWatch ↗' })).toHaveAttribute('href', 'https://console.aws.amazon.com/cloudwatch/home?region=us-east-1')
    expect(screen.getByRole('link', { name: 'View alarms in CloudWatch ↗' })).toHaveAttribute('href', 'https://console.aws.amazon.com/cloudwatch/home?region=us-east-1#alarmsV2:')
    expect(screen.getByRole('link', { name: 'Costs →' })).toHaveAttribute('href', '/costs')
  })

  it('resources fail (503) and alarms fail: every data tile is "—" with a reason, never 0', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await answer('/api/observability/resources', httpError(503), true)
    await answer('/api/observability/alarms', httpError(500), true)
    for (const id of ['tile-checks', 'tile-telemetry', 'tile-alarms', 'tile-region']) {
      const tile = screen.getByTestId(id)
      expect(within(tile).getByTestId('tile-dash')).toBeInTheDocument()
      expect(tile.textContent).not.toMatch(/\b0\b/)
    }
    expect(screen.getByTestId('tile-alarms')).toHaveTextContent("Couldn't read CloudWatch alarms.")
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'source_failed')
    expect(screen.getByTestId('health-banner')).toHaveTextContent("DevControl couldn't reach AWS right now.")
    expect(screen.queryByRole('link', { name: 'Open in CloudWatch ↗' })).toBeNull()
  })

  it('after a good answer, a failed read (account lookup or sweep): the error state, never the earlier data, empty or 0', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')

    fireEvent.click(screen.getByLabelText('Refresh'))
    await flush()
    await settle({ status: 'failed', reason: 'query_failed', account_count: 1, multiple_accounts: false, region: null, checked_at: null, type_summary: null, resources: null, pagination: null })

    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'source_failed')
    expect(screen.getByTestId('table-error')).toBeInTheDocument()
    for (const id of ['tile-checks', 'tile-telemetry']) {
      const tile = screen.getByTestId(id)
      expect(within(tile).getByTestId('tile-dash')).toBeInTheDocument()
      expect(tile).toHaveTextContent("Couldn't load checks.")
      expect(tile.textContent).not.toMatch(/\b0\b/)
    }
  })

  it('not connected: the shared not-connected card in place of the banner, no console link', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle(
      { status: 'not_connected', account_count: 0, multiple_accounts: false, region: null, checked_at: null, type_summary: null, resources: null, pagination: null },
      { ...ALARMS_OK, status: 'error', reason: 'not_connected', region: null, in_alarm: null, in_alarm_complete: null, configured_count: null, configured_count_complete: null, truncated: null }
    )
    // PR3: PR2's NotConnectedCard (components/aws/not-connected.tsx), not the page's own banner.
    const card = screen.getByTestId('not-connected-card')
    expect(within(card).getByRole('heading', { level: 2, name: 'No AWS account connected' })).toBeInTheDocument()
    expect(within(card).getByRole('link', { name: 'Connect AWS account' })).toHaveAttribute('href', '/connect-aws')
    expect(screen.queryByTestId('health-banner')).toBeNull()
    expect(screen.queryByText("CloudWatch isn't connected yet")).toBeNull()
    expect(screen.queryByRole('link', { name: 'Connect AWS →' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open in CloudWatch ↗' })).toBeNull()
  })

  it('PR3 not connected (Visibility plan): "Needs AWS" rows, no controls, pill, notes, lists or See plans; What we monitor kept', async () => {
    m.plan = { status: 'known', tier: 'free' }
    vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
    vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'true')
    render(<OperationalHealthV2 />)
    await flush()
    await settle(
      { status: 'not_connected', account_count: 0, multiple_accounts: false, region: null, checked_at: null, type_summary: null, resources: null, pagination: null },
      { ...ALARMS_OK, status: 'error', reason: 'not_connected', region: null, in_alarm: null, in_alarm_complete: null, configured_count: null, configured_count_complete: null, truncated: null }
    )
    // One way to connect: the shared card.
    expect(screen.getAllByRole('link', { name: /Connect AWS/ }).map((link) => link.textContent)).toEqual(['Connect AWS account'])
    // Header: title and description only.
    expect(screen.getByRole('heading', { level: 1, name: 'Operational Health' })).toBeInTheDocument()
    expect(screen.getByText("Which resources are healthy, which need attention, and what we can't see yet.")).toBeInTheDocument()
    for (const id of ['health-controls', 'health-range', 'health-header-row2', 'health-pill', 'health-range-note']) expect(screen.queryByTestId(id)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull()
    expect(document.body).not.toHaveTextContent('AWS not connected')
    // Tiles keep "—" without the repeated line; the Region card has no explanation or coverage link.
    for (const id of ['tile-checks', 'tile-telemetry', 'tile-alarms', 'tile-region']) expect(within(screen.getByTestId(id)).getByTestId('tile-dash')).toBeInTheDocument()
    expect(document.body).not.toHaveTextContent('AWS isn’t connected.')
    expect(screen.queryByTestId('region-caption')).toBeNull()
    expect(within(screen.getByTestId('tile-region')).queryByRole('link')).toBeNull()
    // Nothing to list.
    expect(screen.queryByTestId('active-alarms')).toBeNull()
    expect(screen.queryByTestId('resource-table')).toBeNull()
    // What we monitor: "Needs AWS" (solid outline) where the reason is the connection; plan chips stay; no See plans.
    for (const key of ['type:ec2', 'type:ebs', 'type:rds', 'alarms']) {
      const row = screen.getByTestId(`monitor-${key}`)
      expect(row).toHaveAttribute('data-state', 'needs_aws')
      const chip = within(row).getByTestId('monitor-chip')
      expect(chip).toHaveTextContent(/^Needs AWS$/)
      expect(chip).toHaveAttribute('data-chip', 'needs_aws')
      expect(chip.className).not.toContain('border-dashed')
      expect(row).not.toHaveTextContent("Couldn't check")
    }
    expect(within(screen.getByTestId('monitor-type:lambda')).getByTestId('monitor-chip')).toHaveTextContent('Not included in your plan')
    expect(within(screen.getByTestId('monitor-slos')).getByTestId('monitor-chip')).toHaveTextContent('On Revenue Protection')
    expect(screen.queryByTestId('health-plan-note')).toBeNull()
    expect(screen.queryByRole('link', { name: /See plans/ })).toBeNull()
    // The legend gains "Needs AWS · connect AWS to check", styled as the other entries.
    const legend = within(screen.getByTestId('health-monitor-legend')).getAllByRole('listitem')
    expect(legend.map((item) => item.textContent)).toEqual(['Monitoredchecked now', 'None foundchecked, but you have none', "Not measured yetDevControl doesn't check this yet", 'Needs AWSconnect AWS to check'])
    expect(within(legend[3]).getByTestId('monitor-chip')).toHaveAttribute('data-chip', 'needs_aws')
    expect(legend[3].className).toBe(legend[0].className)
    expect(screen.getByRole('link', { name: 'SLO report →' })).toBeInTheDocument()
    vi.unstubAllEnvs()
  })

  it('Retry in the banner runs a cache-bypassing cycle', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle(resourcesOk('1h', { collection: 'partial' }))
    fireEvent.click(within(screen.getByTestId('health-banner')).getByRole('button', { name: 'Retry' }))
    await flush()
    expect(resourceCalls().at(-1)!.path).toContain('refresh=true')
  })

  it('Retry on the alarms tile and row re-requests /alarms only (no resources sweep)', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await answer('/api/observability/resources', ok(resourcesOk()))
    await answer('/api/observability/alarms', httpError(500), true)
    await answer('/api/services/coverage', coverageOk(COVERAGE_COMPLETE))
    const before = resourceCalls().length
    fireEvent.click(within(screen.getByTestId('tile-alarms')).getByRole('button', { name: 'Retry' }))
    await flush()
    expect(resourceCalls()).toHaveLength(before)
    expect(alarmCalls()).toHaveLength(2)
    await answer('/api/observability/alarms', httpError(500), true)
    fireEvent.click(within(screen.getByTestId('monitor-alarms')).getByRole('button', { name: 'Retry' }))
    await flush()
    expect(resourceCalls()).toHaveLength(before)
    expect(alarmCalls()).toHaveLength(3)
    await answer('/api/observability/alarms', ok(ALARMS_OK))
    expect(screen.getByTestId('tile-alarms')).toHaveTextContent('0in ALARM3configured')
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')
  })

  it('an alarms retry is superseded by a cycle that starts after it', async () => {
    m.ignoreAbort = true
    render(<OperationalHealthV2 />)
    await flush()
    await answer('/api/observability/resources', ok(resourcesOk()))
    await answer('/api/observability/alarms', httpError(500), true)
    fireEvent.click(within(screen.getByTestId('tile-alarms')).getByRole('button', { name: 'Retry' }))
    await flush()
    const retry = alarmCalls().at(-1)!
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await flush()
    expect(retry.signal?.aborted).toBe(true)
    await settle()
    // The retry's late answer (2 in ALARM) must not replace the newer cycle's.
    retry.resolve(ok({ ...ALARMS_OK, in_alarm: [{}, {}] }))
    await flush()
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')
  })

  it('F3: an older backend’s ok answer (no fleet_summary / type_breakdown) renders the source-failed state', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    const old: Record<string, unknown> = resourcesOk()
    delete old.fleet_summary
    delete old.type_breakdown
    await settle(old)
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'source_failed')
    expect(within(screen.getByTestId('tile-checks')).getByText("Couldn't load checks.")).toBeInTheDocument()
  })

  it('stopped resources only: never red or amber', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    const stopped = { ...ZERO, count: 2, neutral: 2, stopped: 2 }
    await settle(resourcesOk('1h', { type_breakdown: { ec2: stopped }, fleet_summary: stopped }))
    const banner = screen.getByTestId('health-banner')
    expect(banner).toHaveAttribute('data-kind', 'nothing_measured')
    expect(banner).toHaveAttribute('data-tone', 'neutral')
  })

  it('O4: Traffic lists the load balancer response time and 5xx rate as two rows with one state', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    const rt = screen.getByTestId('monitor-type:load-balancer')
    const fiveXx = screen.getByTestId('monitor-type:load-balancer:5xx')
    expect(rt).toHaveTextContent('Load balancers · response time (average)')
    expect(fiveXx).toHaveTextContent('Load balancers · 5xx rate')
    expect(rt).toHaveAttribute('data-state', 'none_found')
    expect(fiveXx).toHaveAttribute('data-state', 'none_found')
    expect(rt).toHaveTextContent('No load balancers found')
    expect(fiveXx).toHaveTextContent('No load balancers found')
    expect(screen.queryByText(/Application Load Balancers only/)).toBeNull()
  })

  it('O4: the issues banner says the resources are listed first below', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    const failing = { ...ZERO, count: 2, measured: 2, passing: 1, failing: 1, reporting: 2 }
    await settle(resourcesOk('1h', { type_breakdown: { ec2: failing }, fleet_summary: failing }))
    const banner = screen.getByTestId('health-banner')
    expect(banner).toHaveAttribute('data-kind', 'issues')
    expect(within(banner).getByText("They're listed first below.")).toBeInTheDocument()
  })
})

// ── PR 3d-2: D9 region caption and link, O3 link label ──

describe('PR 3d-2 wording and links', () => {
  afterEach(() => { vi.unstubAllEnvs() })
  const caption = () => within(screen.getByTestId('tile-region')).getByTestId('region-caption').textContent

  it.each(['eu-west-2', 'us-east-1'])('D9: the caption names the server\'s region (%s), the same value as the tile', async (region) => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle(resourcesOk('1h', { region }), { ...ALARMS_OK, region })
    expect(screen.getByTestId('tile-region')).toHaveTextContent(region)
    // EKS health truth (board 0 row 10, locked Dec 8) replaced the caption's second sentence.
    expect(caption()).toBe(`This page checks your home region, ${region}. EKS clusters in other regions are checked and listed, but not counted. Other resources in other regions aren't checked here yet.`)
    if (region !== 'us-east-1') expect(screen.getByTestId('tile-region').textContent).not.toContain('us-east-1')
  })

  it('D9: no region to name (resources and alarms failed): the old caption, never a guessed region', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await answer('/api/observability/resources', httpError(503), true)
    await answer('/api/observability/alarms', httpError(500), true)
    expect(caption()).toBe("This page checks one AWS region. Resources in other regions aren't checked yet.")
  })

  it('D9: "Region coverage →" to the card with the Services V2 and M6 flags on; none without them (no card to land on)', async () => {
    vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
    vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'true')
    const { unmount } = render(<OperationalHealthV2 />)
    await flush()
    await settle()
    expect(within(screen.getByTestId('tile-region')).getByRole('link', { name: 'Region coverage →' })).toHaveAttribute('href', '/services#region-coverage')
    unmount()
    vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'false')
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    expect(within(screen.getByTestId('tile-region')).queryByRole('link')).toBeNull()
  })

  it('O3: "Services & Ownership →" to /services; "All services →" is gone', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    expect(screen.getByRole('link', { name: 'Services & Ownership →' })).toHaveAttribute('href', '/services')
    expect(screen.queryByRole('link', { name: 'All services →' })).toBeNull()
  })
})

// ── Operational Health tidy (founder-approved mock): presentation only ──

describe('tidy: header', () => {
  const testIds = (el: Element) => [...el.querySelectorAll('[data-testid]')].map((x) => x.getAttribute('data-testid'))

  it('title on its own line; row 1 description then one row of range, Refresh, console link; row 2 connection then the range note', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    const header = screen.getByTestId('health-header')
    expect([...header.children].map((c) => c.tagName + (c.getAttribute('data-testid') ? `#${c.getAttribute('data-testid')}` : ''))).toEqual(['H1', 'DIV#health-header-row1', 'DIV#health-header-row2'])
    expect(header.children[0]).toHaveTextContent(/^Operational Health$/)

    const row1 = screen.getByTestId('health-header-row1')
    expect(row1.children[0]).toHaveTextContent(/^Which resources are healthy, which need attention, and what we can't see yet\.$/)
    const controls = within(screen.getByTestId('health-controls'))
    const range = screen.getByRole('group', { name: 'Time range' })
    const names = ['Last 5m', 'Last 15m', 'Last 1h', 'Last 3h', 'Last 24h', 'Last 7d']
    // Accessible names and phone text: "Last <range>"; from md one "Last" leads short ranges ("Last 5m · 15m · …").
    expect(within(range).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(names)
    expect(within(range).getAllByRole('button').map((b) => b.textContent)).toEqual(names)
    for (const b of within(range).getAllByRole('button')) expect(b.firstElementChild!.className.split(/\s+/)).toEqual(['md:hidden'])
    const lead = within(range).getByTestId('health-range-lead')
    expect(lead).toHaveTextContent(/^Last$/)
    expect(lead).toHaveAttribute('aria-hidden', 'true')
    expect(lead.className.split(/\s+/)).toEqual(expect.arrayContaining(['hidden', 'md:flex']))
    expect(range.firstElementChild).toBe(lead)
    expect(within(range).getByRole('button', { name: 'Last 1h' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(range).getAllByRole('button').filter((b) => b.getAttribute('aria-pressed') === 'true')).toHaveLength(1)
    const order = [range, controls.getByRole('button', { name: 'Refresh' }), controls.getByRole('link', { name: 'Open in CloudWatch ↗' })]
    for (let i = 1; i < order.length; i++) expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The controls never wrap from md up (one row, the same height).
    expect(screen.getByTestId('health-controls').className).toMatch(/(^|\s)md:flex-nowrap(\s|$)/)

    const row2 = screen.getByTestId('health-header-row2')
    expect(testIds(row2)).toEqual(['health-pill', 'health-last-check', 'health-range-note'])
    expect(row2).toHaveTextContent(/^CloudWatch connectedLast successful check today, .+The range applies to metric checks\. Status checks and alarms show the current state\.$/)
    expect(screen.getByTestId('health-range-note').className).toMatch(/(^|\s)lg:text-right(\s|$)/)
    // Visual order is DOM order: no reversing or reordering classes anywhere in the header.
    expect(header.outerHTML).not.toMatch(/(^|[\s"])(?:[\w-]+:)?(?:order-|flex-(?:row|col)-reverse)/)
  })

  it('a range button still changes the range (one new pair of requests) and moves the selection', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    fireEvent.click(screen.getByRole('button', { name: 'Last 7d' }))
    await flush()
    expect(resourceCalls().at(-1)!.path).toContain('range=7d')
    expect(screen.getByRole('button', { name: 'Last 7d' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Last 1h' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('the page uses the app\'s standard width and gutters (the same tokens as Infrastructure)', async () => {
    const { readFileSync } = await import('fs')
    const infra = readFileSync('app/(app)/infrastructure/page.tsx', 'utf8').match(/<div className="([^"]*max-w-\[1320px\][^"]*)"/)![1].split(/\s+/)
    const widthTokens = (classes: string[]) => classes.filter((c) => /^(?:[a-z]+:)?(?:max-w-|mx-|px-|py-)/.test(c)).sort()
    render(<OperationalHealthV2 />)
    await flush()
    expect(widthTokens(screen.getByTestId('health-page').className.split(/\s+/))).toEqual(widthTokens(infra))
  })
})

describe('tidy: banner coverage', () => {
  it('green: the measured-checks qualification, then "{m} of {t} resources have health checks."', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    const banner = screen.getByTestId('health-banner')
    expect(within(banner).getByRole('heading', { level: 2 })).toHaveTextContent('No issues detected in measured checks')
    expect(within(banner).getByText(/^2 of 2 measured resources are passing, and no CloudWatch alarms are in ALARM\./)).toBeInTheDocument()
    expect(within(banner).getByText('2 of 2 resources have health checks.')).toBeInTheDocument()
    expect(banner.textContent).not.toContain('S3')
  })

  it('green with S3 buckets: "…; S3 buckets have no health metric.", and they are never counted as healthy', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    const s3 = { ...ZERO, count: 3, not_measured: 3 }
    const fleet = { ...EC2, count: 5, not_measured: 3 }
    await settle(resourcesOk('1h', { type_breakdown: { ec2: EC2, s3 }, fleet_summary: fleet }))
    const banner = screen.getByTestId('health-banner')
    expect(banner).toHaveAttribute('data-kind', 'green')
    expect(within(banner).getByText('2 of 5 resources have health checks; S3 buckets have no health metric.')).toBeInTheDocument()
    expect(banner).toHaveTextContent('2 of 2 measured resources are passing')
  })

  it('the issues banner is unchanged: no coverage sentence', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    const failing = { ...ZERO, count: 2, measured: 2, passing: 1, failing: 1, reporting: 2 }
    await settle(resourcesOk('1h', { type_breakdown: { ec2: failing }, fleet_summary: failing }))
    expect(screen.getByTestId('health-banner').textContent).not.toMatch(/health checks/)
  })
})

describe('tidy: what we monitor', () => {
  const monitor = () => screen.getByRole('region', { name: 'What we monitor' })

  it('intro line and the three-chip legend', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    expect(within(monitor()).getByTestId('health-monitor-intro')).toHaveTextContent(/^Every check DevControl runs, and whether your account has that resource type\.$/)
    const legend = within(monitor()).getByRole('list', { name: 'Status key' })
    const items = within(legend).getAllByRole('listitem')
    expect(items.map((li) => [within(li).getByTestId('monitor-chip').getAttribute('data-chip'), li.textContent])).toEqual([
      ['monitored', 'Monitoredchecked now'],
      ['none', 'None foundchecked, but you have none'],
      ['not_measured', "Not measured yetDevControl doesn't check this yet"],
    ])
    expect(within(items[2]).getByTestId('monitor-chip').className).toMatch(/(^|\s)border-dashed(\s|$)/)
  })

  it('two columns from lg: Compute and Traffic left; Storage and databases, Alerting, Configuration right', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    const columns = screen.getByTestId('health-monitor-columns')
    expect(columns.className).toMatch(/(^|\s)grid-cols-1(\s|$)/)
    expect(columns.className).toMatch(/(^|\s)lg:grid-cols-2(\s|$)/)
    const headings = (id: string) => within(screen.getByTestId(id)).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)
    expect(headings('health-monitor-column-1')).toEqual(['Compute', 'Traffic'])
    expect(headings('health-monitor-column-2')).toEqual(['Storage and databases', 'Alerting', 'Configuration'])
  })

  it('each row: the service in bold, its signals muted after " · ", the status chip; unmeasured rows use the dashed chip', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    const label = (key: string) => within(screen.getByTestId(`monitor-${key}`)).getByTestId('monitor-label')
    const ec2 = label('type:ec2')
    expect(ec2.children[0]).toHaveTextContent(/^EC2$/)
    expect(ec2.children[0].className).toMatch(/(^|\s)font-semibold(\s|$)/)
    expect(ec2.children[1].textContent).toBe(' · status checks, CPU')
    expect(ec2.children[1].className).toMatch(/(^|\s)text-ink-muted(\s|$)/)
    expect(label('type:load-balancer')).toHaveTextContent(/^Load balancers · response time \(average\)$/)
    expect(label('type:load-balancer:5xx')).toHaveTextContent(/^Load balancers · 5xx rate$/)
    expect(label('static:SQS').children).toHaveLength(1)
    expect(within(screen.getByTestId('monitor-type:cloudfront')).getByTestId('monitor-chip')).toHaveTextContent(/^No distributions found$/)
    for (const li of within(monitor()).getAllByRole('listitem').filter((x) => x.getAttribute('data-state'))) {
      const chip = within(li).getByTestId('monitor-chip')
      if (li.getAttribute('data-state') === 'not_measured') {
        expect(chip.getAttribute('data-chip')).toBe('not_measured')
        expect(chip.textContent).toMatch(/^(Not measured yet|No health metric)$/)
      } else {
        expect(chip.getAttribute('data-chip')).not.toBe('not_measured')
      }
      if (chip.getAttribute('data-chip') === 'monitored') expect(li.getAttribute('data-state')).toBe('monitored')
    }
  })

  it('every row from before is still rendered, with its status (healthy, Pro)', async () => {
    const { readFileSync } = await import('fs')
    const before = JSON.parse(readFileSync('app/(app)/admin/monitoring/__tests__/__fixtures__/ophealth-tidy/monitor-rows-before.json', 'utf8'))['healthy-pro'] as Array<{ rows: Array<{ key: string; state: string; stateText: string }> }>
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    const rendered = within(monitor()).getAllByRole('listitem').filter((x) => x.getAttribute('data-state'))
    const rows = before.flatMap((g) => g.rows)
    expect(rendered).toHaveLength(rows.length)
    for (const row of rows) {
      const li = screen.getByTestId(`monitor-${row.key}`)
      expect(li).toHaveAttribute('data-state', row.state)
      expect(within(li).getByTestId('monitor-chip')).toHaveTextContent(row.stateText === 'No CloudFront distributions found' ? 'No distributions found' : row.stateText)
    }
  })

  it('"Set up SLOs →" stays under Configuration', async () => {
    m.plan = { status: 'known', tier: 'enterprise' }
    render(<OperationalHealthV2 />)
    await flush()
    await answer('/api/slos/evaluate', ok([]))
    await settle()
    const slos = screen.getByTestId('monitor-slos')
    expect(within(slos).getByTestId('monitor-chip')).toHaveTextContent('None set')
    expect(within(slos).getByRole('link', { name: 'Set up SLOs →' })).toHaveAttribute('href', '/monitoring/slos')
    expect(screen.getByTestId('health-monitor-column-2').contains(slos)).toBe(true)
  })
})

describe('tidy: 390 px (no page-level horizontal scroll; screenshots record scrollWidth)', () => {
  const cls = (el: Element) => el.className.split(/\s+/)

  it('phone: the range is a 3-per-row grid of 44 px buttons; Refresh and the console link share one row, 44 px tall', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    const range = screen.getByRole('group', { name: 'Time range' })
    expect(cls(range)).toEqual(expect.arrayContaining(['grid', 'grid-cols-3', 'md:flex', 'md:flex-nowrap']))
    for (const b of within(range).getAllByRole('button')) expect(cls(b)).toContain('min-h-11')
    const refresh = screen.getByRole('button', { name: 'Refresh' })
    const link = screen.getByRole('link', { name: 'Open in CloudWatch ↗' })
    expect(refresh.parentElement).toBe(link.parentElement)
    expect(cls(refresh.parentElement!)).toEqual(expect.arrayContaining(['flex', 'flex-nowrap']))
    expect(cls(refresh)).toEqual(expect.arrayContaining(['min-h-11', 'w-11']))
    expect(cls(link)).toContain('min-h-11')
    // Stacked below md: description above the controls, the controls in a column.
    expect(cls(screen.getByTestId('health-header-row1'))).toEqual(expect.arrayContaining(['flex', 'flex-col', 'xl:flex-row']))
    expect(cls(screen.getByTestId('health-controls'))).toEqual(expect.arrayContaining(['flex', 'flex-col', 'md:flex-row']))
  })

  it('the table scroll boxes are the containing block for their cells\' sr-only text, so it scrolls with them and never widens the page', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle(resourcesOk('1h', { table: { query: { q: '', filter: 'all', page: 1, page_size: 25, order: 'status' }, rows: [{ resource_id: 'i-1', resource_type: 'ec2', name: 'api', region: 'us-east-1', check_status: 'passing', unknown_reason: null, telemetry: 'reporting', activity: 'active', status_detail: null, last_seen: '2026-10-29T14:58:00.000Z', last_seen_source: 'datapoint', metrics: [] }], total: 1, pages: 1, facets: { all: 1, attention: 0, types: { ec2: 1 } } } }), { ...ALARMS_OK, in_alarm: [{ name: 'a', type: 'metric', namespace: 'AWS/EC2', metric: 'CPUUtilization', comparison: 'GreaterThanThreshold', threshold: 90, state_since: '2026-10-29T14:40:00.000Z', resource: null }] })
    for (const id of ['resource-table-scroll', 'alarms-table-scroll']) expect(cls(screen.getByTestId(id))).toEqual(expect.arrayContaining(['relative', 'overflow-x-auto']))
  })

  it('phone: each row\'s chip sits under its label (the 3d-2 overflow was a chip that could not shrink beside a long label)', async () => {
    render(<OperationalHealthV2 />)
    await flush()
    await settle()
    for (const li of within(screen.getByRole('region', { name: 'What we monitor' })).getAllByRole('listitem').filter((x) => x.getAttribute('data-state'))) {
      const line = within(li).getByTestId('monitor-label').parentElement!
      expect(cls(line)).toEqual(expect.arrayContaining(['flex', 'flex-col', 'sm:flex-row']))
      expect(cls(line)).not.toContain('flex-row')
      expect(cls(within(li).getByTestId('monitor-chip'))).toContain('max-w-full')
    }
  })
})
