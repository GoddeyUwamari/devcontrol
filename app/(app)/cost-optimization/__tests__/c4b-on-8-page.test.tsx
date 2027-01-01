/**
 * C4b-on ON-8: the real Cost Optimization and Costs pages, gate on, from response bodies as ON-7 sends them, read by
 * the real services. Placeholder data. Expected new text comes from the locked files, as later ruled (c4b-on-8-strings.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cloneElement } from 'react'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.setConfig({ testTimeout: 20_000 })
const env = vi.hoisted(() => { process.env.TZ = 'UTC'; return { demo: false, bodies: {} as Record<string, unknown> } })
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
vi.mock('recharts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('recharts')>()
  return { ...actual, ResponsiveContainer: ({ children }: { children: React.ReactElement<{ width?: number; height?: number }> }) => cloneElement(children, { width: 600, height: 240 }) }
})
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() } }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ isPro: true, isKnown: true, tier: 'pro', holdReasonFor: () => undefined }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => 'owner' }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => env.demo }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))
vi.mock('@/lib/services/platform-stats.service', () => ({
  platformStatsService: { getCostSummary: async () => ({
    spend: { state: 'unavailable', source: 'AWS Cost Explorer', provenance: 'actual', asOf: null, coverage: null, reason: null, data: null },
    monthOverMonth: { state: 'unavailable', source: 'DevControl month-over-month comparison', provenance: 'derived', asOf: null, coverage: null, reason: null, data: null },
  }) },
}))
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: async () => ({ account: { connected: true, status: 'active', home_region: 'us-east-1' } }) } }))
vi.mock('@/lib/services/nl-query.service', () => ({ nlQueryService: { executeQuery: vi.fn() } }))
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
import locked from './c4b-on-8-strings'

const L = locked.mock, A = locked.addendum
const ok = (data: unknown, extra: Record<string, unknown> = {}) => ({ success: true, data, ...extra })
const RULES = [
  ['ec2_idle', 'EC2', 'Low-activity EC2 instances', 'Idle Instance'], ['s3_lifecycle', 'S3', 'S3 lifecycle rules', 'S3 Lifecycle Optimization'], ['ec2_rightsizing', 'EC2', 'EC2 rightsizing', 'EC2 Rightsizing'],
].map(([id, service, name, issue]) => ({ id, service, name, issue, detail: 'detail', status: 'implemented', configurable: false, parameters: [] }))
const CATALOG = { rules: RULES, summary: { totalRules: 3, implementedCount: 3, plannedCount: 0, services: [['EC2', 2], ['S3', 1]].map(([service, count]) => ({ service, displayName: service, implementedCount: count, plannedCount: 0, totalCount: count })) } }
type Check = Record<string, unknown>
/** The run's checks: `rightsizing` over a check that read AWS's records in full; null for a run without it. */
const checks = (rightsizing: Check | null, s3: Check = {}) => [
  { rule_id: 'ec2_idle', issue: 'Idle Instance', outcome: 'complete', detected: 0, unknown: 0 },
  { rule_id: 's3_lifecycle', issue: 'S3 Lifecycle Optimization', outcome: 'complete', detected: 0, unknown: 0, ...s3 },
  ...(rightsizing ? [{ rule_id: 'ec2_rightsizing', issue: 'EC2 Rightsizing', outcome: 'complete', detected: 0, unknown: 0, ...rightsizing }] : []),
]
const inState = (state?: unknown, counts: object = {}) => ({ ec2_rightsizing: { state, ...counts } })
const run = (list: Check[], over: Record<string, unknown> = {}) => ok([{
  id: 'run', status: 'completed', run_state: 'completed', source: 'discovery', started_at: '2026-12-31T12:59:00.000Z', completed_at: '2026-12-31T13:00:00.000Z', created_at: '2026-12-31T12:59:00.000Z',
  error_message: null, recommendations_found: 0, total_potential_savings: null, detected_count: 0, new_count: 0, refreshed_count: 0, persisted_count: 0,
  suppressed_resolved_count: 0, suppressed_dismissed_count: 0, duplicate_count: 0, failed_detector_count: 0, unknown_resource_count: 0, checks: list, ...over,
}])
const BLOCK = {
  entitled: true, planHold: null, regionAvailable: true, updatePrompt: false, readiness: 'available', messageKey: 'available', hold: null, failure: null,
  checkedAt: '2026-12-31T13:00:00.000Z', policyCheckedAt: null, owner: true, findingsEvaluatedAt: null, hiddenFindings: false,
}
const stats = (active: number, over: Record<string, unknown> = {}) => ok({
  total_recommendations: active, active_recommendations: active, total_potential_savings: '0', potential_savings_by_resource_type: {}, potential_savings_ceiling: '0',
  potential_savings_ceiling_by_resource_type: {}, estimated_findings: 0, unestimated_findings: active, aws_figure_findings: 0, by_severity: { high: 0, medium: 0, low: active }, ec2_rightsizing: BLOCK, ...over,
})
const LIST = '/api/cost-recommendations?', STATS = '/api/cost-recommendations/stats', RUNS = '/api/cost-recommendations/analysis-runs?', MINE = '/api/cost-recommendations/analysis-runs/my-result'
const BASE: Record<string, unknown> = {
  [LIST]: ok([]), [STATS]: stats(0), [RUNS]: run(checks(inState('checked'))), [MINE]: ok(null), '/api/cost-recommendations/optimization-rules': ok(CATALOG),
  '/api/cost-recommendations/hidden': ok({ latestRun: null, summary: { resolved: 0, dismissed: 0, stillDetected: { count: 0, estimatedMonthlySavings: 0, ceilingMonthlySavings: 0, ceilingByResourceType: {} }, notConfirmed: 0 }, items: [] }),
  '/api/aws-resources/discovery/jobs': ok([]), '/api/aws/accounts': ok([{ id: 'account', region: 'ca-west-1', status: 'active' }], { connection: { state: 'connected' } }),
}

beforeEach(() => {
  env.demo = false
  vi.useFakeTimers({ now: new Date('2026-12-31T15:00:00.000Z'), toFake: ['Date'] })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })))
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

async function open(bodies: Record<string, unknown> = {}, Page: () => React.ReactNode = CostOptimizationPage, pending = 0) {
  env.bodies = { ...BASE, ...bodies }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { container, unmount } = render(<QueryClientProvider client={client}><Page /></QueryClientProvider>)
  await waitFor(() => expect(client.isFetching()).toBeLessThanOrEqual(pending), { timeout: 5_000 })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  return { container, unmount, client }
}
const text = (testId: string) => screen.queryByTestId(testId)?.textContent ?? null

// ── Findings ──
const usd = (value: number) => ({ currency: 'USD', value })
const finding = (issue: string, metadata: object, over: object = {}) => ({
  id: 'f', resource_id: 'i-0aaaaaaaaaaaaaaaa', resource_name: 'name', resource_type: 'EC2', issue, description: 'Placeholder text.', potential_savings: '0.00', severity: 'LOW', status: 'ACTIVE',
  aws_region: 'us-east-1', metadata, created_at: '2026-12-31T12:00:00.000Z', updated_at: '2026-12-31T12:00:00.000Z', resolved_at: null, ...over,
})
const IDLE_BY_AWS = 'Idle instance, reported by AWS'
const over = (estimate: object | null, more: object = {}) => finding('EC2 Rightsizing', {
  instance_type: 'm6i.2xlarge', savings_basis: 'aws_estimate',
  ec2_rightsizing: { first_found_at: '2026-12-02T12:00:00.000Z', aws_recommendation: { recommended_instance_type: 'm6i.large' }, ...(estimate ? { aws_compute_optimizer_estimate: estimate } : {}), ...more },
})
const awsIdle = (monthly: unknown, kind: string | null = 'after', outcome: object = { kind: 'not_low_activity', reason: 'cpu_peak' }, more: object = {}) => finding(IDLE_BY_AWS, {
  savings_basis: 'aws_estimate', aws_idle_estimate: { monthly, kind, source: null }, devcontrol_low_activity: outcome, ec2_rightsizing: { first_found_at: '2026-12-02T12:00:00.000Z', ...more },
})
const LOW = { rule_version: 2, rule: { id: 'ec2_low_activity', version: 2 }, instance_type: 't3.medium', savings_basis: 'estimated:list_price' }
const lowActivity = (metadata: object, savings = '30.00') => finding('Idle Instance', { ...LOW, devcontrol_low_activity: { kind: 'low_activity', reason: null }, ...metadata }, { potential_savings: savings })
async function card(row: object, bodies: Record<string, unknown> = {}) {
  const page = await open({ [LIST]: ok([row]), [STATS]: stats(1), ...bodies })
  return { ...page, card: screen.getByTestId('opportunity-card'), savings: text('opportunity-savings') }
}
const STORAGE = "Doesn't include storage, which is still billed while an instance is stopped."

describe('a finding\'s figure', () => {
  const estimate = (after: unknown, onDemand: unknown, source: string | null = 'CostExplorerRightsizing') => ({ on_demand_monthly: onDemand, after_discounts_monthly: after, savings_estimation_source: source })
  it.each<[string, object, string]>([
    ['after discounts', over(estimate(usd(58), usd(91))), `$58/mo${L['fig-after']}${L['fig-basis'].CostExplorerRightsizing}`],
    ['On-Demand, source unknown', over(estimate(null, usd(91), 'placeholder')), `$91/mo${L['fig-ondemand']}${L['fig-basis'].unknown}`],
    ['under a cent', over(estimate(null, usd(0.004), null)), `Less than $0.01/mo${L['fig-ondemand']}${L['fig-basis'].unknown}`],
    ['$0 after discounts, $58 On-Demand', over(estimate(usd(0), usd(58))), A.A1[0]],
    ['$0 On-Demand', over(estimate(null, usd(0))), A.A2[0]],
    ['another currency', over(estimate({ currency: 'CNY', value: 9 }, null)), L['fig-nonusd']],
    ['AWS gave none', over(estimate(null, null)), L['fig-none']],
    ['a previous AWS account\'s, withheld', over(null), 'No dollar estimate'],
    ['an amount whose kind isn\'t readable: never named On-Demand', awsIdle(usd(34), 'placeholder_kind'), 'No dollar estimate'],
    ['idle, with a figure', awsIdle(usd(34), 'ondemand'), `$34/mo if it's no longer needed${L['fig-ondemand']}${L['fig-basis'].unknown}${STORAGE}`],
    ['idle, no figure: no storage note', awsIdle(null, null), L['fig-none']],
    ['idle, $0 after discounts', awsIdle(usd(0)), A.A1[0]],
  ])('%s', async (_name, row, expected) => {
    expect((await card(row)).savings).toBe(expected)
  })
  it('low activity with a list price: DevControl\'s headline, AWS\'s figure under it', async () => {
    const { savings } = await card(lowActivity({ aws_idle_estimate: { monthly: usd(28), kind: 'after', source: 'CostExplorerRightsizing' } }))
    expect(savings).toBe(`$30/mo if it's no longer neededEstimated from list price for t3.medium in us-east-1. ${STORAGE}${L['idle-aws-under']}`)
  })
  it.each([['$0', usd(0)], ['another currency', { currency: 'CNY', value: 9 }], ['none', null]])('a list price, and AWS gave %s: nothing said about AWS\'s figure', async (_name, monthly) => {
    expect((await card(lowActivity({ aws_idle_estimate: { monthly, kind: monthly ? 'after' : null, source: null } }))).savings).not.toMatch(/AWS/)
  })
  const DEFAULT = { savings_basis: 'aws_estimate', price_source: 'default_unlisted_type' }
  it('no list price, AWS\'s figure in place of the $50 default: the card says it\'s in no total', async () => {
    const shown = await card(lowActivity({ ...DEFAULT, aws_idle_estimate: { monthly: usd(61), kind: 'after', source: 'CostExplorerRightsizing' } }, '0.00'))
    expect(shown.savings).toBe(`$61/mo if it's no longer needed${L['fig-after']}${L['fig-basis'].CostExplorerRightsizing}${STORAGE}`)
    expect(shown.card).toHaveTextContent(`Placeholder text. ${L['idle-default-total']}`)
  })
  it('the same with AWS\'s figure withheld: "No dollar estimate", and nothing about AWS', async () => {
    const shown = await card(lowActivity(DEFAULT, '0.00'))
    expect(shown.savings).toBe('No dollar estimate')
    expect(shown.card).not.toHaveTextContent(/AWS|price, so/)
    expect(text('signals')).toBeNull()
  })
})

describe('what each check found', () => {
  const DEV = L['sig-dev']
  it.each<[string, object, string, boolean]>([
    ['cpu_peak', { kind: 'not_low_activity', reason: 'cpu_peak' }, DEV.cpu_peak, true],
    ['network', { kind: 'not_low_activity', reason: 'network' }, DEV.network, true],
    ['load_balancer', { kind: 'not_low_activity', reason: 'load_balancer' }, DEV.load_balancer, false],
    ['auto_scaling', { kind: 'not_low_activity', reason: 'auto_scaling' }, DEV.auto_scaling, false],
    ['too_new_or_restarted', { kind: 'couldnt_check', reason: 'too_new_or_restarted' }, DEV.too_new_or_restarted, false],
    ['cloudwatch_failed', { kind: 'couldnt_check', reason: 'cloudwatch_failed' }, DEV.cloudwatch, false],
    ['cloudwatch_incomplete', { kind: 'couldnt_check', reason: 'cloudwatch_incomplete' }, DEV.cloudwatch, false],
    ['topology_unreadable', { kind: 'couldnt_check', reason: 'topology_unreadable' }, DEV.topology_unreadable, false],
  ])('AWS says idle, DevControl %s', async (_name, outcome, line, disagree) => {
    await card(awsIdle(usd(34), 'after', outcome))
    expect(text('signals')).toBe(`${L['sig-title']}${line}${L['sig-aws-idle']}`)
    expect(text('checks-disagree')).toBe(disagree ? L.chip : null)
  })
  it('both say idle: they agree', async () => {
    await card(lowActivity({ aws_idle_estimate: { monthly: usd(28), kind: 'after', source: null } }))
    expect(text('signals')).toBe(`${L['sig-title']}${L['sig-dev-idle']}${L['sig-aws-idle']}`)
    expect(text('checks-disagree')).toBeNull()
  })
  it.each([[usd(9), 0], [usd(0), 1], [null, 1]])('low activity, AWS says over-provisioned (%j): they disagree; its figure only when there is one', async (monthly, form) => {
    await card(lowActivity({ aws_rightsizing_signal: { finding: 'OVER_PROVISIONED', recommended_instance_type: 't3.small', monthly, kind: monthly ? 'after' : null, source: null } }))
    expect(text('signals')).toBe(`${L['sig-title']}${L['sig-dev-idle']}${L['sig-aws-over'][form]}`)
    expect(text('checks-disagree')).toBe(L.chip)
  })
  it('DevControl\'s outcome alone (always served, even with the gate off): no block', async () => {
    await card(lowActivity({}), { [STATS]: stats(1, { ec2_rightsizing: undefined }) })
    expect(text('signals')).toBeNull()
  })
})

describe('back after a dismissal, and the footer', () => {
  const AT = '2026-12-16T12:00:00.000Z'
  it.each<[string, object, string]>([
    ['recommended type', over(null, { reopened: { kind: 'recommended_type', from: 'm6i.xlarge', at: AT } }), L['reopened-rec']],
    ['instance type', over(null, { reopened: { kind: 'instance_type', from: 'r6i.4xlarge', at: AT } }), L['reopened-type'].replace('r6i.2xlarge', 'm6i.2xlarge')],
    ['now idle', awsIdle(usd(40), 'after', {}, { reopened: { kind: 'category', from: 'over_provisioned', at: AT } }), L['reopened-kind'][0]],
    ['now over-provisioned', over(null, { reopened: { kind: 'category', from: 'idle', at: AT } }), L['reopened-kind'][1]],
  ])('%s', async (_name, row, expected) => {
    await card(row)
    expect(text('reopened-line')).toBe(expected)
    // Dec 2 is when it was first found; the row itself was written on Dec 31.
    expect(text('opportunity-meta')).toBe(`Found Dec 2, 2026 · ${L['back-on']} · EC2 rightsizing`)
  })
  it('never dismissed: no line, no "Back"', async () => {
    await card(awsIdle(usd(40)))
    expect(text('reopened-line')).toBeNull()
    expect(text('opportunity-meta')).toBe('Found Dec 2, 2026 · EC2 rightsizing')
  })
  it('no first-found date: never the row\'s own', async () => {
    await card(finding('EC2 Rightsizing', {}))
    expect(text('opportunity-meta')).toBe('EC2 rightsizing')
  })
})

// ── Text about the latest run ──
const NOT_READ = ['not_enrolled', 'enrollment_pending', 'enrollment_failed', 'not_available_in_region', 'update_connection', 'not_capable']
const UNCHECKED = { unknown_resource_count: 2 }
const withUnknown = (body: string) => body.replace('DevControl runs the checks again', "2 resources couldn't be fully checked (S3). DevControl runs the checks again")
const NO_RECORD = (too_new: number, no_recommendation: number) => inState('checked', { excluded: { too_new }, not_flagged: { no_recommendation } })

describe('nothing open', () => {
  const tick = () => screen.getByTestId('empty-state').querySelector('.text-green-700') !== null
  it.each<[string, Check, string, string]>([
    ...NOT_READ.map((state): [string, Check, string, string] => [state, inState(state), A.A6[0], 'None found in the checks that ran']),
    ['active_not_ready', inState('active_not_ready'), A.A7[0], 'None found in the checks that ran'],
    ['instances without a recommendation', NO_RECORD(2, 1), L['empty-body'][0], 'None found'],
    ['one reason only', NO_RECORD(0, 3), `${A.A9b[2].replace('{n}', '3')} DevControl's other checks found nothing to act on. DevControl runs the checks again on a schedule and lists anything new here.`, 'None found'],
  ])('%s: says what wasn\'t checked; no tick, never "passed all"', async (_name, rightsizing, body, tile) => {
    const first = await open({ [RUNS]: run(checks(rightsizing)) })
    expect(screen.getByRole('heading', { name: L['empty-heading'] })).toBeVisible()
    expect(text('empty-all-checks-body')).toBe(body)
    expect(tick()).toBe(false)
    expect(text('savings-no-figure')).toBe(tile)
    expect(within(screen.getByTestId('empty-state')).getAllByRole('link')).toHaveLength(2)
    first.unmount()
    await open({ [RUNS]: run(checks(rightsizing, { unknown: 2 }), UNCHECKED) })
    expect(text('empty-all-checks-body')).toBe(withUnknown(body))
    expect(tick()).toBe(false)
  })
  it.each<[string, Check]>([['checked, nothing left out', NO_RECORD(0, 0)], ['no_instances', inState('no_instances')]])('%s: today\'s text and tick', async (_name, rightsizing) => {
    await open({ [RUNS]: run(checks(rightsizing)) })
    expect(text('empty-all-checks-body')).toMatch(/^Your resources passed all 3 active checks/)
    expect(tick()).toBe(true)
    expect(text('savings-no-figure')).toBe('None found')
  })
  it.each([['no state', {}], ['an unknown state', inState('placeholder_state')]])('%s: no conclusion', async (_name, rightsizing) => {
    await open({ [RUNS]: run(checks(rightsizing)) })
    expect(text('empty-state')).toBe('No active recommendations to review')
    expect(text('savings-no-figure')).toBe('None found in the checks that ran')
  })
  // ON-8 review, L-2: a count that is missing or unreadable is never taken as 0.
  it.each<[string, object]>([
    ['no counts', {}],
    ['one missing', { excluded: { too_new: 0 }, not_flagged: {} }],
    ['the other missing', { not_flagged: { no_recommendation: 0 } }],
    ['one readable, above 0', { excluded: { too_new: 2 } }],
    ['text', { excluded: { too_new: '2' }, not_flagged: { no_recommendation: 1 } }],
    ['null', { excluded: { too_new: 0 }, not_flagged: { no_recommendation: null } }],
    ['below 0', { excluded: { too_new: -1 }, not_flagged: { no_recommendation: 0 } }],
    ['not whole', { excluded: { too_new: 0 }, not_flagged: { no_recommendation: 1.5 } }],
  ])('checked, its counts not readable (%s): no conclusion, no tick, no number', async (_name, counts) => {
    await open({ [RUNS]: run(checks(inState('checked', counts))) })
    expect(text('empty-state')).toBe('No active recommendations to review')
    expect(tick()).toBe(false)
    expect(text('savings-no-figure')).toBe('None found in the checks that ran')
    expect(text('summary-lines')).not.toMatch(/recommendation\b/)
    // It was checked, so the line must not say that wasn't recorded.
    expect(text('last-analysis')).toBe('Last analysisabout 2 hours ago (scheduled)')
  })
  it('the run was read as not enrolled; the account is ready now: still that run\'s text', async () => {
    await open({ [RUNS]: run(checks(inState('not_enrolled'))) })
    expect(text('rightsizing-notice')).toBeNull()
    expect(text('empty-all-checks-body')).toBe(A.A6[0])
  })
})

describe('the Summary', () => {
  const lines = () => within(screen.getByTestId('summary-lines')).getAllByRole('listitem').map((item) => item.textContent)
  it.each([[2, 1, L['norec-summary'][0]], [3, 0, A.A9a[1].replace('{n}', '3')], [0, 3, A.A9b[1].replace('{n}', '3')]])('too new %i, other %i', async (tooNew, other, line) => {
    await open({ [RUNS]: run(checks(NO_RECORD(tooNew, other))) })
    expect(lines()).toContain(line)
  })
  it('still analyzing, with counts: incomplete counts are not given as the number without a recommendation', async () => {
    await open({ [RUNS]: run(checks({ ...NO_RECORD(2, 1), ec2_rightsizing: { ...NO_RECORD(2, 1).ec2_rightsizing, state: 'active_not_ready' } })) })
    expect(text('summary-lines')).not.toMatch(/recommendation\b/)
    expect(text('empty-all-checks-body')).toBe(A.A7[0])
  })
  it.each([[1, 0], [3, 1]])('AWS\'s figures on %i findings: on the tile and in the Summary, in no total', async (count, form) => {
    await card(awsIdle(usd(34)), { [STATS]: stats(1, { aws_figure_findings: count }) })
    expect(text('savings-aws-line')).toBe(L['aws-bullet'][form])
    expect(lines()).toContain(L['aws-bullet'][form])
    expect(text('savings-no-figure')).toBe('No dollar estimate')
  })
})

describe('the "Last analysis" line', () => {
  const failed = { outcome: 'failed', failure_reason: 'timeout' }
  const note = () => screen.queryByTestId('last-analysis-rightsizing')
  it.each([
    ...NOT_READ.map((state): [string, Check, string] => [state, inState(state), A['L-1'][0]]),
    ['active_not_ready', inState('active_not_ready'), A['L-2'][0]],
    ['no state (copy-4)', {}, A['C-8'][0].slice(0, -1)],
    ['an unknown state (copy-4)', inState('placeholder_state'), A['C-8'][0].slice(0, -1)],
  ])('%s: grey, beside another check\'s failure too', async (_name, rightsizing, words) => {
    const first = await open({ [RUNS]: run(checks(rightsizing)) })
    expect(text('last-analysis')).toBe(`Last analysisabout 2 hours ago (scheduled)· ${words}`)
    expect(note()!.className).toBe('')
    first.unmount()
    await open({ [RUNS]: run(checks(rightsizing, failed), { run_state: 'partial' }) })
    expect(text('last-analysis-problem')).toBe("· 1 check couldn't run")
    expect(note()).toHaveTextContent(words)
  })
  it('the rightsizing check failed: counted once, and nothing added', async () => {
    await open({ [RUNS]: run(checks(failed), { run_state: 'partial' }) })
    expect(text('last-analysis')).toBe("Last analysisabout 2 hours ago (scheduled)· 1 check couldn't run")
  })
  it.each<[string, Check | null]>([['read in full', inState('checked')], ['no instances', inState('no_instances')], ['no rightsizing check in the run', null]])('%s: nothing added', async (_name, rightsizing) => {
    await open({ [RUNS]: run(checks(rightsizing)) })
    expect(text('last-analysis')).toBe('Last analysisabout 2 hours ago (scheduled)')
  })
  it.each(['failed', 'interrupted'])('a run that %s: nothing added', async (run_state) => {
    await open({ [RUNS]: run(checks(inState('not_enrolled')), { run_state }) })
    expect(text('last-analysis')).toBe("Last analysisabout 2 hours ago (scheduled)· didn't finish")
  })
})

describe('the account notice and the disclaimer', () => {
  const OLD = /based on DevControl's recommendation methodology/
  it('region: the notice and the Coverage note', async () => {
    await open({ [STATS]: stats(0, { ec2_rightsizing: { ...BLOCK, readiness: 'not_available_in_region', messageKey: 'not_available_in_region' } }) })
    expect(text('rightsizing-notice-text')).toBe(L['n-region'].replace('{region}', 'ca-west-1'))
    expect(text('coverage-rightsizing-note')).toBe(L['cov-notrunning'])
  })
  it('a plan without it: the plan message alone, with no account detail', async () => {
    await open({ [RUNS]: run(checks(null)), [STATS]: stats(0, { ec2_rightsizing: { ...BLOCK, entitled: false, readiness: null, messageKey: 'plan', checkedAt: null } }) })
    expect(text('rightsizing-notice')).toMatch(new RegExp(`^${L['notice-title']}${L['n-plan'][0]}See plans`))
    expect(text('last-analysis-rightsizing')).toBeNull()
    expect(text('empty-all-checks-body')).toMatch(/passed all 2 active checks/)
  })
  it.each(['payment', 'subscription_inactive'])('billing hold (%s): no plan offer anywhere', async (planHold) => {
    const { container } = await open({ [STATS]: stats(0, { ec2_rightsizing: { ...BLOCK, entitled: false, readiness: null, messageKey: 'plan', planHold, hiddenFindings: true } }) })
    expect(text('rightsizing-notice-text')).toMatch(/^This feature is paused because/)
    expect(container.textContent).not.toMatch(/See plans|move to Pro|on Pro and above|Pro plan/)
  })
  describe('the Coverage card during a billing hold (on8-3), from a catalog fetched before it began', () => {
    const held = (planHold: string | null) => stats(0, { ec2_rightsizing: { ...BLOCK, entitled: planHold === null, readiness: planHold ? null : 'available', messageKey: planHold ? 'plan' : 'available', planHold } })
    const names = () => within(screen.getByTestId('check-names')).getAllByRole('listitem').map((item) => item.textContent)
    it.each(['payment', 'subscription_inactive'])('%s: EC2 rightsizing is neither listed nor counted', async (planHold) => {
      await open({ [STATS]: held(planHold) })
      expect(text('coverage-card-line')).toBe('AWS cost optimization · 2 active checks')
      expect(text('coverage-services-line')).toBe('EC2 · S3')
      expect(text('coverage-rightsizing-note')).toBeNull()
      expect(text('coverage-line')).toBe('2 active checks across EC2 · S3.')
      expect(names()).toEqual(['Low-activity EC2 instances', 'S3 lifecycle rules'])
      expect(text('checks-count-note')).toMatch(/^2 active checks/)
      expect(text('checks-section')).not.toMatch(/rightsizing/i)
    })
    it('the statistics fail on a later read: the hold last served still applies', async () => {
      const { client } = await open({ [STATS]: held('payment') })
      expect(text('rightsizing-notice')).not.toBeNull()
      env.bodies[STATS] = 'error'
      await act(async () => { await client.refetchQueries({ queryKey: ['cost-recommendations-stats'] }) })
      // The page has drawn the failure: no account message without the statistics.
      await waitFor(() => expect(text('rightsizing-notice')).toBeNull())
      expect(text('coverage-card-line')).toBe('AWS cost optimization · 2 active checks')
      expect(text('checks-section')).not.toMatch(/rightsizing/i)
    })
    it('a cached run with unchecked resources still names each service (N-1)', async () => {
      const gaps = run(checks({ ...inState('checked'), unknown: 1 }, { unknown: 2 }), { unknown_resource_count: 3 })
      for (const planHold of ['payment', 'subscription_inactive', null]) {
        const { unmount } = await open({ [STATS]: held(planHold), [RUNS]: gaps })
        expect(text('last-analysis-problem')).toBe("· 3 resources couldn't be fully checked (S3: 2, EC2: 1)")
        unmount()
      }
    })
    it('a service with no other check is not listed either', async () => {
      const rules = RULES.filter((rule) => rule.id !== 'ec2_idle')
      const services = ['EC2', 'S3'].map((service) => ({ service, displayName: service, implementedCount: 1, plannedCount: 0, totalCount: 1 }))
      await open({ [STATS]: held('payment'), '/api/cost-recommendations/optimization-rules': ok({ rules, summary: { totalRules: 2, implementedCount: 2, plannedCount: 0, services } }) })
      expect(text('coverage-card-line')).toBe('AWS cost optimization · 1 active check')
      expect(text('coverage-services-line')).toBe('S3')
    })
    it('no hold: listed and counted', async () => {
      await open({ [STATS]: held(null) })
      expect(text('coverage-card-line')).toBe('AWS cost optimization · 3 active checks')
      expect(names()).toContain('EC2 rightsizing')
    })
  })
  it('the disclaimer names AWS\'s estimates where there can be any', async () => {
    const { container } = await open()
    expect(container).toHaveTextContent(L.disclaimer)
    expect(container).not.toHaveTextContent(OLD)
  })
  it('the statistics failed, and a card shows AWS\'s figure: the same', async () => {
    const { container } = await card(awsIdle(usd(34)), { [STATS]: 'error' })
    expect(container).toHaveTextContent(L.disclaimer)
    expect(text('rightsizing-notice')).toBeNull()
  })
  it.each([['demo mode', true, {}, 0], ['loading', false, { [LIST]: 'pending', [STATS]: 'pending', [RUNS]: 'pending' }, 3], ['not connected', false, { '/api/aws/accounts': ok([], { connection: { state: 'not_connected' } }) }, 0]])('%s: nothing new', async (_name, demo, bodies, pending) => {
    env.demo = demo
    const { container } = await open({ [STATS]: stats(0, { ec2_rightsizing: { ...BLOCK, messageKey: 'turning_on', readiness: 'enrollment_pending' } }), [RUNS]: run(checks(inState('not_enrolled'))), ...bodies }, CostOptimizationPage, pending)
    for (const id of ['rightsizing-notice', 'coverage-rightsizing-note', 'last-analysis-rightsizing', 'savings-aws-line']) expect(text(id)).toBeNull()
    expect(container).not.toHaveTextContent(L.disclaimer)
  })
})

// ── The result banner, on both pages ──
const RESULT = { id: 'mine', state: 'completed', completedAt: '2026-12-31T13:00:00.000Z', checksTotal: 3, checksRan: 2, failedChecks: [], services: ['EC2', 'S3'], newCount: 0, openCount: 0, stillOpen: 0, unknownResourceCount: 0, message: null, findingsUnchanged: false }
const UP_TO_DATE = 'Findings from the completed checks are up to date.'
describe.each([['Cost Optimization', CostOptimizationPage], ['Costs', CostsPage]] as const)('the result banner on %s', (_page, Page) => {
  it.each<[string, object, string, string, string]>([
    ['B-1', { ec2RightsizingState: 'not_enrolled' }, 'neutral', 'lucide-info', `2 of 3 checks ran. ${A['C-2'][0]} ${UP_TO_DATE}`],
    ['B-2', { ec2RightsizingState: 'active_not_ready', checksRan: 3 }, 'neutral', 'lucide-info', `3 of 3 checks ran. ${A['C-7'][0]} ${UP_TO_DATE}`],
    ['B-3', { ec2RightsizingState: null }, 'warning', 'lucide-triangle-alert', `2 of 3 checks ran. ${A['C-8'][0]} ${UP_TO_DATE}`],
    ['B-4', { ec2RightsizingState: 'not_capable', state: 'partial', checksRan: 1, failedChecks: [{ reason: 'timeout', count: 1 }] }, 'warning', 'lucide-triangle-alert', `1 of 3 checks ran. 1 check couldn't run because of a timeout. ${A['C-6'][0]} ${UP_TO_DATE}`],
    ['a failed check on a completed result, no state recorded (L-1)', { ec2RightsizingState: null, failedChecks: [{ reason: 'timeout', count: 1 }] }, 'warning', 'lucide-triangle-alert', `2 of 3 checks ran. 1 check couldn't run because of a timeout. ${UP_TO_DATE}`],
    ['the check itself failed: told once', { ec2RightsizingState: null, state: 'partial', failedChecks: [{ reason: 'timeout', count: 1 }] }, 'warning', 'lucide-triangle-alert', `2 of 3 checks ran. 1 check couldn't run because of a timeout. ${UP_TO_DATE}`],
  ])('%s', async (_name, over, tone, icon, description) => {
    await open({ [MINE]: ok({ ...RESULT, ...over }) }, Page)
    const banner = screen.getByTestId('scan-result-banner')
    expect(banner).toHaveAttribute('data-tone', tone)
    expect(banner.querySelector('svg')).toHaveClass(icon)
    expect(text('scan-result-title')).toBe('Cost analysis completed with gaps')
    expect(text('scan-result-description')).toBe(description)
  })
})
