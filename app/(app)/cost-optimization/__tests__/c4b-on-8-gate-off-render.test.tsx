/**
 * C4b-on ON-8, gate off: the whole Cost Optimization and Costs pages render byte for byte what they did before
 * ON-8, in every existing state, from response bodies as the server sends them with the gate off (no
 * ec2_rightsizing block, no AWS evidence), read by the real services.
 * The committed snapshot was written by this same file on ON-8's base (e6f5438d). Never update it with -u.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { cloneElement } from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.setConfig({ testTimeout: 20_000 })
// Dates on the pages are in the viewer's time zone: pinned, so the record is the same on every machine.
const env = vi.hoisted(() => { process.env.TZ = 'UTC'; return { demo: false, bodies: {} as Record<string, unknown> } })
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return { ...actual, ResponsiveContainer: ({ children }: { children: React.ReactElement<{ width?: number; height?: number }> }) => cloneElement(children, { width: 600, height: 240 }) }
})
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() } }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ isPro: true, isKnown: true, tier: 'pro', holdReasonFor: () => undefined }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => 'admin' }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => env.demo }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))
vi.mock('@/lib/services/platform-stats.service', () => ({
  platformStatsService: {
    getCostSummary: async () => ({
      spend: { state: 'available', source: 'AWS Cost Explorer', provenance: 'actual', asOf: '2026-12-31T09:00:00.000Z', coverage: null, reason: null, data: { amount: 16.91, basis: 'billed_month_to_date', lastDayInProgress: false } },
      monthOverMonth: { state: 'unavailable', source: 'DevControl month-over-month comparison', provenance: 'derived', asOf: null, coverage: null, reason: null, data: null },
    }),
  },
}))
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: async () => ({ account: { connected: true, status: 'active', home_region: 'us-east-1' } }) } }))
vi.mock('@/lib/services/nl-query.service', () => ({ nlQueryService: { executeQuery: vi.fn() } }))
/** Every other read goes through the real services to this: a body, 'pending' (never answers) or 'error'. */
vi.mock('@/lib/api', () => {
  const get = vi.fn((url: string) => {
    const key = Object.keys(env.bodies).sort((a, b) => b.length - a.length).find((prefix) => url.startsWith(prefix))
    if (!key) throw new Error(`no body for ${url}`)
    const body = env.bodies[key]
    if (body === 'pending') return new Promise(() => {})
    return body === 'error' ? Promise.reject(new Error('Request failed with status code 500')) : Promise.resolve({ data: body })
  })
  const api = { get, post: vi.fn(async () => ({ data: { success: true, data: null } })) }
  return { api, default: api, handleApiResponse: (response: { data: { data: unknown } }) => response.data.data }
})

import CostOptimizationPage from '../page'
import CostsPage from '../../costs/page'

const NOW = new Date('2026-12-31T15:00:00.000Z')
const ok = (data: unknown, extra: Record<string, unknown> = {}) => ({ success: true, data, ...extra })
const RULES = [
  ['ec2_idle', 'EC2', 'Low-activity EC2 instances', 'Idle Instance'], ['ebs_unattached', 'EBS', 'Unattached volumes', 'Unattached EBS Volume'],
  ['rds_idle', 'RDS', 'Idle RDS instances', 'Idle RDS Instance'], ['s3_lifecycle', 'S3', 'S3 lifecycle rules', 'S3 Lifecycle Optimization'],
].map(([id, service, name, issue]) => ({ id, service, name, issue, detail: `${name} detail`, status: 'implemented', configurable: false, parameters: [] }))
const CATALOG = {
  rules: [...RULES, { id: 'ec2_rightsizing', service: 'EC2', name: 'EC2 rightsizing', detail: 'Planned', status: 'planned', configurable: false, parameters: [] }],
  summary: { totalRules: 5, implementedCount: 4, plannedCount: 1, services: ['EC2', 'EBS', 'RDS', 'S3'].map((service) => ({ service, displayName: service, implementedCount: 1, plannedCount: 0, totalCount: 1 })) },
}
const CHECKS = RULES.map(({ id, issue }) => ({ rule_id: id, issue, outcome: 'complete', detected: 0, unknown: 0 }))
const run = (over: Record<string, unknown> = {}) => ({
  id: 'run', status: 'completed', run_state: 'completed', source: 'discovery', started_at: '2026-12-31T12:59:00.000Z', completed_at: '2026-12-31T13:00:00.000Z', created_at: '2026-12-31T12:59:00.000Z',
  error_message: null, recommendations_found: 0, total_potential_savings: null, detected_count: 0, new_count: 0, refreshed_count: 0, persisted_count: 0,
  suppressed_resolved_count: 0, suppressed_dismissed_count: 0, duplicate_count: 0, failed_detector_count: 0, unknown_resource_count: 0, checks: CHECKS, ...over,
})
const PARTIAL = run({ run_state: 'partial', failed_detector_count: 1, checks: CHECKS.map((c, i) => (i === 1 ? { ...c, outcome: 'failed', failure_reason: 'timeout' } : c)) })
const UNKNOWN = run({ unknown_resource_count: 2, checks: CHECKS.map((c, i) => (i === 3 ? { ...c, unknown: 2 } : c)) })
const stats = (active: number, over: Record<string, unknown> = {}) => ({
  total_recommendations: active, active_recommendations: active, total_potential_savings: '0', potential_savings_by_resource_type: {}, potential_savings_ceiling: '0',
  potential_savings_ceiling_by_resource_type: {}, estimated_findings: 0, unestimated_findings: 0, aws_figure_findings: 0, by_severity: { high: 0, medium: 0, low: active }, ...over,
})
const LOW_ACTIVITY = { rule_version: 2, rule: { id: 'ec2_low_activity', version: 2 }, savings_basis: 'estimated:list_price', instance_type: 't3.medium' }
const finding = (id: string, over: Record<string, unknown>) => ({
  id, resource_id: `placeholder-${id}`, resource_name: `name-${id}`, resource_type: 'EC2', issue: 'Idle Instance', description: 'Placeholder text -- one.', potential_savings: '0.00',
  severity: 'LOW', status: 'ACTIVE', aws_region: 'us-east-1', metadata: {}, created_at: '2026-12-30T12:00:00.000Z', updated_at: '2026-12-30T12:00:00.000Z', resolved_at: null, ...over,
})
const FINDINGS = [
  finding('list', { potential_savings: '30.00', metadata: LOW_ACTIVITY }),
  finding('default', { potential_savings: '50.00', metadata: { ...LOW_ACTIVITY, price_source: 'default_unlisted_type' } }),
  // Stored by a rightsizing run before the gate was turned off: DevControl's own outcome is always served, AWS's evidence is not.
  finding('outcome', { potential_savings: '30.00', metadata: { ...LOW_ACTIVITY, devcontrol_low_activity: { kind: 'low_activity', reason: null } } }),
  finding('withheld', { metadata: { ...LOW_ACTIVITY, savings_basis: 'aws_estimate', price_source: 'default_unlisted_type', devcontrol_low_activity: { kind: 'low_activity', reason: null } } }),
  finding('ceiling', { resource_type: 'S3', issue: 'S3 Lifecycle Optimization', potential_savings: '4.00', metadata: { savings_basis: 'ceiling:all_ia' } }),
  finding('none', { resource_type: 'RDS', issue: 'Idle RDS Instance', severity: 'HIGH' }),
  finding('subcent', { resource_type: 'EBS', issue: 'Unattached EBS Volume', metadata: { savings_basis: 'estimated:list_price', savings_unrounded_usd: 0.004 } }),
]
const HIDDEN = { latestRun: null, summary: { resolved: 0, dismissed: 0, stillDetected: { count: 0, estimatedMonthlySavings: 0, ceilingMonthlySavings: 0, ceilingByResourceType: {} }, notConfirmed: 0 }, items: [] }
const RESULT = {
  id: 'result', state: 'completed', completedAt: '2026-12-31T13:00:00.000Z', checksTotal: 4, checksRan: 4, failedChecks: [], services: ['EC2', 'EBS', 'RDS', 'S3'],
  newCount: 0, openCount: 0, stillOpen: 0, unknownResourceCount: 0, message: null, findingsUnchanged: false,
}
const LIST = '/api/cost-recommendations?', STATS = '/api/cost-recommendations/stats', RUNS = '/api/cost-recommendations/analysis-runs?', MINE = '/api/cost-recommendations/analysis-runs/my-result'
const ACCOUNTS = '/api/aws/accounts', JOBS = '/api/aws-resources/discovery/jobs', RULE_LIST = '/api/cost-recommendations/optimization-rules', HIDDEN_LIST = '/api/cost-recommendations/hidden'
const BASE: Record<string, unknown> = {
  [LIST]: ok([]), [STATS]: ok(stats(0)), [RUNS]: ok([run()]), [MINE]: ok(null), [RULE_LIST]: ok(CATALOG), [HIDDEN_LIST]: ok(HIDDEN), [JOBS]: ok([]),
  [ACCOUNTS]: ok([{ id: 'account', region: 'us-east-1', status: 'active' }], { connection: { state: 'connected' } }),
}
const OPEN = { [LIST]: ok(FINDINGS), [STATS]: ok(stats(7, { total_potential_savings: '110.00', estimated_findings: 3, potential_savings_ceiling: '4.00', potential_savings_ceiling_by_resource_type: { S3: 4 }, by_severity: { high: 1, medium: 0, low: 6 } })), [RUNS]: ok([run({ new_count: 1, refreshed_count: 6, detected_count: 7, persisted_count: 7 })]) }

const STATES: [string, Record<string, unknown>, number?][] = [
  ['findings', OPEN],
  ['findings, statistics failed', { ...OPEN, [STATS]: 'error' }],
  ['nothing open, every check passed', {}],
  ['nothing open, resources not fully checked', { [RUNS]: ok([UNKNOWN]) }],
  ['nothing open, partial run', { [RUNS]: ok([PARTIAL]) }],
  ['failed run', { [RUNS]: ok([run({ status: 'failed', run_state: 'failed', checks: null, new_count: null })]) }],
  ['interrupted run', { [RUNS]: ok([run({ run_state: 'interrupted', checks: null, new_count: null })]) }],
  ['running', { [RUNS]: ok([run({ status: 'running', run_state: 'running', completed_at: null, checks: null, new_count: null })]) }],
  ['run without counts', { [RUNS]: ok([run({ new_count: null, checks: null })]) }],
  ['never run', { [RUNS]: ok([]) }],
  ['not connected', { [ACCOUNTS]: ok([], { connection: { state: 'not_connected' } }), [RUNS]: ok([]) }],
  ['findings failed to load', { [LIST]: 'error' }],
  ['runs failed to load', { [RUNS]: 'error' }],
  ['loading', { [LIST]: 'pending', [STATS]: 'pending', [RUNS]: 'pending', [ACCOUNTS]: 'pending' }, 4],
  ['banner: complete', { [MINE]: ok(RESULT) }],
  ['banner: complete, one new', { ...OPEN, [MINE]: ok({ ...RESULT, newCount: 1, openCount: 7, stillOpen: 6 }) }],
  ['banner: a failed check', { [MINE]: ok({ ...RESULT, state: 'partial', checksRan: 3, failedChecks: [{ reason: 'timeout', count: 1 }] }) }],
  ['banner: a failed check, no reason recorded', { [MINE]: ok({ ...RESULT, state: 'partial', checksRan: 3 }) }],
  ['banner: resources not fully checked', { [MINE]: ok({ ...RESULT, unknownResourceCount: 2 }) }],
  ['banner: failed', { [MINE]: ok({ ...RESULT, state: 'failed', checksRan: 0, message: 'None of the cost checks could complete. Try again.' }) }],
]

beforeEach(() => {
  env.demo = false
  localStorage.clear()
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })))
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

async function html(Page: () => React.ReactNode, bodies: Record<string, unknown>, pending = 0): Promise<string> {
  env.bodies = { ...BASE, ...bodies }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { container } = render(<QueryClientProvider client={client}><Page /></QueryClientProvider>)
  await waitFor(() => expect(client.isFetching()).toBeLessThanOrEqual(pending), { timeout: 5_000 })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  expect(client.isFetching()).toBeLessThanOrEqual(pending)
  return container.innerHTML
}

describe.each([['Cost Optimization', CostOptimizationPage], ['Costs', CostsPage]] as const)('%s', (_page, Page) => {
  it.each(STATES)('%s', async (_name, bodies, pending) => {
    const first = await html(Page, bodies, pending)
    expect(first.length).toBeGreaterThan(1_000)
    // None of ON-8's words, the "Last analysis" line's included (founder decision copy-4). The check's name alone is today's: planned.
    expect(first).not.toMatch(/EC2 rightsizing (wasn't|results|needs|is |was )|1 check didn't run|Compute Optimizer|AWS estimate|No AWS figure|What each check found|data-tone="neutral"/i)
    expect(first).toMatchSnapshot()
  })
  it('demo mode', async () => {
    env.demo = true
    expect(await html(Page, {})).toMatchSnapshot()
  })
})
