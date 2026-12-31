/**
 * Operational Health discovery states (Dec 3), rendered: the page reads GET /api/services/coverage
 * with its own cycle, and "What we monitor", the by-type cards, the banner and the table show what
 * the home region's Resource Explorer search proved. Reproduces the original false "No ECS services
 * found" (no rows, inventory_capped false, Resource Explorer with no default view) for ECS, EKS,
 * DynamoDB and Aurora. Synthetic fixtures only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, within, fireEvent } from '@testing-library/react'
import OperationalHealthV2 from '../operational-health/OperationalHealthV2'
import { flaggedCoverage, homeOnlyCoverage } from './__fixtures__/discovery-coverage'

type Call = { path: string; signal?: AbortSignal; resolve: (v: unknown) => void; reject: (e: unknown) => void; done?: boolean }

const m = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; signal?: AbortSignal; resolve: (v: unknown) => void; reject: (e: unknown) => void; done?: boolean }>,
  plan: { status: 'known', tier: 'pro' } as { status: string; tier: string },
}))

vi.mock('@/lib/api', () => {
  const get = (path: string, config?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      m.calls.push({ path, signal: config?.signal, resolve, reject })
      config?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('canceled'), { name: 'CanceledError' })))
    })
  const api = { get, post: get, put: get, delete: get, patch: get }
  // The real helper (lib/api.ts): the Check again role reads GET /api/aws/accounts/checks through it.
  const handleApiResponse = (response: { data: { success: boolean; message?: string; data: unknown } }) => {
    if (!response.data.success) throw new Error(response.data.message || 'API request failed')
    return response.data.data
  }
  return { default: api, api, handleApiResponse }
})
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ status: m.plan.status, tier: m.plan.tier, isKnown: m.plan.status === 'known' }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const ZERO = { count: 0, measured: 0, passing: 0, needs_attention: 0, failing: 0, check_unknown: 0, check_failed: 0, neutral: 0, stopped: 0, no_activity: 0, not_enough_traffic: 0, not_measured: 0, outside_scope: 0, reporting: 0, no_telemetry: 0, unknown: 0 }
const passing = (n: number) => ({ ...ZERO, count: n, measured: n, passing: n, reporting: n })
const tableOf = (rows: Array<{ id: string; type: string; name: string }>) => ({
  query: { q: '', filter: 'all', page: 1, page_size: 25, order: 'status' },
  rows: rows.map((r) => ({ resource_id: r.id, resource_type: r.type, name: r.name, region: 'us-east-1', check_status: 'passing', unknown_reason: null, telemetry: 'reporting', activity: 'active', status_detail: null, last_seen: '2026-10-29T14:58:00.000Z', last_seen_source: 'datapoint', metrics: [] })),
  total: rows.length, pages: rows.length ? 1 : 0,
  facets: { all: rows.length, attention: 0, types: Object.fromEntries(rows.map((r) => [r.type, rows.filter((x) => x.type === r.type).length])) },
})

/** One passing EC2 instance, plus `extra` types; inventory_capped exactly false unless overridden. */
function resources(extra: Record<string, ReturnType<typeof passing>> = {}, over: Record<string, unknown> = {}) {
  const types = { ec2: passing(1), ...extra }
  const fleet = Object.values(types).reduce((f, b) => Object.fromEntries(Object.keys(f).map((k) => [k, f[k as keyof typeof f] + b[k as keyof typeof b]])) as typeof ZERO, { ...ZERO })
  const tableRows = [{ id: 'i-1', type: 'ec2', name: 'web' }, ...Object.entries(extra).map(([t], i) => ({ id: `${t}-${i}`, type: t, name: `${t}-one` }))]
  return {
    status: 'ok', region: 'us-east-1', account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete',
    checked_at: '2026-10-29T14:59:00.000Z', captured_at: '2026-10-29T14:59:00.000Z', inventory_capped: false, inventory_capped_reasons: [],
    type_breakdown: types, fleet_summary: fleet, table: tableOf(tableRows), ...over,
  }
}
const ALARMS_OK = { status: 'ok', reason: null, checked_at: '2026-10-29T14:59:00.000Z', region: 'us-east-1', in_alarm: [], in_alarm_complete: true, configured_count: 3, configured_count_complete: true, truncated: false }

const ok = (data: unknown) => ({ data: { success: true, data } })
const coverageOk = (coverage: unknown) => ({ data: { success: true, coverage } })

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve() })
}
async function answer(prefix: string, value: unknown, fail = false) {
  const call = [...m.calls].reverse().find((c) => c.path.startsWith(prefix) && !(c as Call).done) as Call | undefined
  if (!call) throw new Error(`no pending call for ${prefix}`)
  call.done = true
  if (fail) call.reject(value)
  else call.resolve(value)
  await flush()
}
/** Mounts the page and answers its three requests; `coverage` null leaves the coverage request pending. */
async function mount(res: unknown, coverage: unknown | null, coverageFails = false) {
  render(<OperationalHealthV2 />)
  await flush()
  await answer('/api/observability/resources', ok(res))
  await answer('/api/observability/alarms', ok(ALARMS_OK))
  if (coverageFails) await answer('/api/services/coverage', Object.assign(new Error('500'), { response: { status: 500 } }), true)
  else if (coverage !== null) await answer('/api/services/coverage', coverageOk(coverage))
}

const monitorRow = (type: string) => screen.getByTestId(`monitor-type:${type}`)
const chip = (type: string) => within(monitorRow(type)).getByTestId('monitor-chip')

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.parse('2026-10-29T15:00:00Z') })
  m.calls.length = 0
  m.plan = { status: 'known', tier: 'pro' }
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
})
afterEach(() => {
  vi.useRealTimers()
})

const TYPES = [
  { type: 'ecs', none: 'No ECS services found', plural: 'ECS services' },
  { type: 'eks', none: 'No EKS clusters found', plural: 'EKS clusters' },
  { type: 'dynamodb', none: 'No DynamoDB tables found', plural: 'DynamoDB tables' },
  { type: 'aurora', none: 'No Aurora clusters found', plural: 'Aurora clusters' },
]

describe('requests', () => {
  it('each cycle reads the coverage answer once, beside resources and alarms; never a legacy route', async () => {
    await mount(resources(), homeOnlyCoverage())
    expect(m.calls.map((c) => c.path.split('?')[0]).sort()).toEqual(['/api/observability/alarms', '/api/observability/resources', '/api/services/coverage'])
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    await flush()
    expect(m.calls.filter((c) => c.path === '/api/services/coverage')).toHaveLength(2)
  })
})

describe.each(TYPES)('$type', ({ type, none, plural }) => {
  it('REGRESSION: no rows, inventory_capped false, Resource Explorer with no default view → "Couldn\'t check" with the cause and fix, never "No … found"', async () => {
    await mount(resources(), homeOnlyCoverage({ warnings: ['resource_explorer_no_view'] }))
    expect(monitorRow(type)).toHaveAttribute('data-state', 'couldnt_check')
    expect(chip(type)).toHaveTextContent(/^Couldn't check$/)
    expect(chip(type)).toHaveAttribute('data-chip', 'warning')
    expect(monitorRow(type)).toHaveTextContent(`Resource Explorer has no default view in us-east-1, so DevControl couldn't list ${plural} there.`)
    expect(monitorRow(type)).toHaveTextContent('create a default view for us-east-1 in the AWS Resource Explorer console')
    expect(screen.queryByText(none)).toBeNull()
  })

  it('Resource Explorer not turned on → Couldn\'t check, naming the fix', async () => {
    await mount(resources(), homeOnlyCoverage({ warnings: ['resource_explorer_no_index'] }))
    expect(monitorRow(type)).toHaveAttribute('data-state', 'couldnt_check')
    expect(monitorRow(type)).toHaveTextContent(`Resource Explorer isn't turned on in us-east-1, so DevControl couldn't list ${plural} there. To fix this, turn on Resource Explorer in us-east-1`)
  })

  it('a failed Resource Explorer call → Couldn\'t check (none listed)', async () => {
    await mount(resources(), homeOnlyCoverage({ warnings: ['resource_explorer_failed'], home: { status: 'partial', last_error_code: 'resource_explorer_failed' } }))
    expect(monitorRow(type)).toHaveAttribute('data-state', 'couldnt_check')
    expect(screen.queryByText(none)).toBeNull()
  })

  it('scan cut-off (flagged: the home region ran past its deadline, the job completed) → Couldn\'t check', async () => {
    await mount(resources(), flaggedCoverage({ warnings: ['region_incomplete'], home: { state: 'not_checked_deadline', status: 'timed_out', error_code: 'region_deadline' } }))
    expect(monitorRow(type)).toHaveAttribute('data-state', 'couldnt_check')
    expect(monitorRow(type)).toHaveTextContent("us-east-1 couldn't be checked in the last scan")
  })

  it('the search complete and no rows → "No … found"', async () => {
    await mount(resources(), homeOnlyCoverage())
    expect(monitorRow(type)).toHaveAttribute('data-state', 'none_found')
    expect(chip(type)).toHaveTextContent(none)
  })

  it('the search complete and listed → Monitored (found)', async () => {
    await mount(resources({ [type]: passing(2) }), homeOnlyCoverage())
    expect(monitorRow(type)).toHaveAttribute('data-state', 'monitored')
    expect(chip(type)).toHaveAttribute('data-chip', 'monitored')
  })

  it('listed by an earlier scan, Resource Explorer failed this time → Partly checked (amber); the card and the table row stay', async () => {
    await mount(resources({ [type]: passing(2) }), homeOnlyCoverage({ warnings: ['resource_explorer_failed'], home: { status: 'partial', last_error_code: 'resource_explorer_failed' } }))
    expect(monitorRow(type)).toHaveAttribute('data-state', 'partly_checked')
    expect(chip(type)).toHaveTextContent(/^Partly checked$/)
    expect(chip(type)).toHaveAttribute('data-chip', 'warning')
    expect(monitorRow(type)).toHaveTextContent(`so the ${plural} listed may be incomplete or out of date. The next scan tries again.`)
    const card = screen.getByTestId(`type-card-${type}`)
    expect(card).toHaveTextContent('Partly checked')
    expect(card).toHaveTextContent('2 of 2 passing')
    expect(screen.getByText(`${type}-one`)).toBeTruthy()
  })

  it('the coverage answer failed → Couldn\'t check (unknown), never none found', async () => {
    await mount(resources(), null, true)
    expect(monitorRow(type)).toHaveAttribute('data-state', 'couldnt_check')
    expect(monitorRow(type)).toHaveTextContent("DevControl couldn't confirm what the last scan listed, so we can't say none exist.")
  })

  it('the coverage answer not in yet → Checking…, never none found', async () => {
    await mount(resources(), null)
    expect(monitorRow(type)).toHaveAttribute('data-state', 'checking')
  })
})

describe('flagged: another region\'s Resource Explorer gap', () => {
  it('a code from another region only leaves the home region\'s answer: "No … found"', async () => {
    await mount(resources(), flaggedCoverage({ warnings: ['resource_explorer_no_view'], other: { state: 'checked_with_warnings', error_code: 'resource_explorer_no_view' } }))
    expect(monitorRow('ecs')).toHaveAttribute('data-state', 'none_found')
  })
})

describe('refused access: the fix sentence follows the Connect AWS page\'s Check again rule (owner only)', () => {
  const CHECKS = { health: { state: 'not_checked_yet', lastResult: null, checkedAt: null, failingSince: null }, roleReplacedAt: null, permissionCheck: null, policyCheck: null, refusedSources: null }
  const OWNER_FIX = 'Use Check again under Integrations > Manage AWS connection to see which permission checks fail.'
  const MEMBER_FIX = 'Ask your workspace owner to use Check again under Integrations > Manage AWS connection to see which permission checks fail.'
  const denied = () => homeOnlyCoverage({ warnings: ['resource_explorer_denied'] })
  const checksCalls = () => m.calls.filter((c) => c.path === '/api/aws/accounts/checks')

  it('owner (GET /checks carries checkAgain) → "Use Check again …" on all four types', async () => {
    await mount(resources(), denied())
    expect(checksCalls()).toHaveLength(1)
    await answer('/api/aws/accounts/checks', ok({ ...CHECKS, checkAgain: { availableAt: null } }))
    for (const { type } of TYPES) {
      expect(monitorRow(type)).toHaveTextContent(OWNER_FIX)
      expect(monitorRow(type)).not.toHaveTextContent('Ask your workspace owner')
    }
  })

  it('member (no checkAgain) → "Ask your workspace owner …"', async () => {
    await mount(resources(), denied())
    await answer('/api/aws/accounts/checks', ok(CHECKS))
    for (const { type } of TYPES) expect(monitorRow(type)).toHaveTextContent(MEMBER_FIX)
  })

  it('unknown role (the read failed, or not answered yet) → the member wording, never the owner\'s', async () => {
    await mount(resources(), denied())
    for (const { type } of TYPES) expect(monitorRow(type)).toHaveTextContent(MEMBER_FIX)
    await answer('/api/aws/accounts/checks', Object.assign(new Error('500'), { response: { status: 500 } }), true)
    for (const { type } of TYPES) {
      expect(monitorRow(type)).toHaveTextContent(MEMBER_FIX)
      expect(monitorRow(type)).not.toHaveTextContent(/^.*\. Use Check again/)
    }
  })

  it('no refused-access reason → the role is never requested', async () => {
    await mount(resources(), homeOnlyCoverage({ warnings: ['resource_explorer_no_view'] }))
    expect(checksCalls()).toHaveLength(0)
  })

  it('the role is read once, not again on Refresh', async () => {
    await mount(resources(), denied())
    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }))
    await flush()
    await answer('/api/observability/resources', ok(resources()))
    await answer('/api/observability/alarms', ok(ALARMS_OK))
    await answer('/api/services/coverage', coverageOk(denied()))
    expect(checksCalls()).toHaveLength(1)
  })
})

describe('the rest of the page', () => {
  it('banner: green when the search is complete', async () => {
    await mount(resources(), homeOnlyCoverage())
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')
  })

  it('banner and table with no default view: never green, never "No resources found in us-east-1"', async () => {
    await mount(resources(), homeOnlyCoverage({ warnings: ['resource_explorer_no_view'] }))
    const banner = screen.getByTestId('health-banner')
    expect(banner).toHaveAttribute('data-kind', 'unconfirmed')
    expect(banner).toHaveTextContent("DevControl couldn't confirm that ECS, EKS, DynamoDB and Aurora were all listed in us-east-1.")
    expect(screen.getByText("This list may be incomplete: DevControl couldn't confirm that ECS, EKS, DynamoDB and Aurora were all listed in us-east-1.")).toBeTruthy()
  })

  it('unrelated rows keep their states under a Resource Explorer gap (EC2 monitored, Lambda none found, S3 no health metric)', async () => {
    await mount(resources(), homeOnlyCoverage({ warnings: ['resource_explorer_no_view'] }))
    expect(monitorRow('ec2')).toHaveAttribute('data-state', 'monitored')
    expect(monitorRow('lambda')).toHaveAttribute('data-state', 'none_found')
    expect(chip('lambda')).toHaveTextContent('No functions found')
    expect(monitorRow('s3')).toHaveAttribute('data-state', 'not_measured')
  })

  it('Free plan: these types are "Not included in your plan"; the banner stays green (its discovery lists none of them)', async () => {
    m.plan = { status: 'known', tier: 'free' }
    await mount(resources(), homeOnlyCoverage({ warnings: ['resource_explorer_no_view'] }))
    for (const { type } of TYPES) expect(monitorRow(type)).toHaveAttribute('data-state', 'not_in_plan')
    expect(screen.getByTestId('health-banner')).toHaveAttribute('data-kind', 'green')
  })
})
