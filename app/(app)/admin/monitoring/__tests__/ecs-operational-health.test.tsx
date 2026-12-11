/**
 * ECS UI follow-up on Operational Health (copy founder-approved Dec 4,
 * review-logs/ecs-fargate/ui-followup-copy.md §2): an ECS row is worded from the state the
 * backend sends (row.ecs) where it agrees with check_status. The neutral states read
 * "Scaled to zero", "Being deleted" or "Deleted", not "Stopped" / "Not checked while stopped"
 * (they were checked). check_status keeps the tone, filter and order. The Type column names
 * the launch type. The ECS card counts "scaled to zero or deleted". Fixtures only.
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { Breakdown, ObservabilityMetric, ObservabilityRow, ResourcesData, Source, TableBlock } from '../operational-health/observabilityTypes'
import { rowView, statusView, tableView, FIRST_PAGE } from '../operational-health/resourceTableModel'
import { monitorView, typeCards } from '../operational-health/operationalHealthModel'
import { ResourceTable } from '../operational-health/ResourceTable'
import { MEASURED_BY } from '../operational-health/operationalHealthCopy'
import type { ExplorerEvidence } from '../operational-health/discoveryEvidence'

vi.hoisted(() => {
  process.env.TZ = 'UTC'
})

const COMPLETE: ExplorerEvidence = { state: 'complete' }
const current = (label: string, value: number): ObservabilityMetric => ({ label, value, statistic: null, window: 'current' })
const ecs = (state: string, state_reason: string, launch_type = 'fargate', capacity_kinds: string[] = []) => ({ state, state_reason, launch_type, capacity_kinds })

const ecsRow = (over: Partial<ObservabilityRow> = {}): ObservabilityRow => ({
  resource_id: 'arn:aws:ecs:us-east-1:123456789012:service/c/api',
  resource_type: 'ecs',
  name: 'api',
  region: 'us-east-1',
  check_status: 'passing',
  unknown_reason: null,
  telemetry: 'reporting',
  activity: null,
  status_detail: null,
  last_seen: null,
  last_seen_source: null,
  metrics: [current('Running', 2), current('Desired', 2)],
  ...over,
})

const view = (row: ObservabilityRow) => statusView(row, '1h', 'us-east-1')

describe('statusView: an ECS row per state (copy §2)', () => {
  it.each<[string, Partial<ObservabilityRow>, string, string | null, string]>([
    ['running', { check_status: 'passing', ecs: ecs('running', 'tasks_meet_desired') }, 'Passing', null, 'success'],
    ['deploying', { check_status: 'needs_attention', ecs: ecs('deploying', 'rollout_in_progress') }, 'Needs attention', 'A deployment is in progress', 'warning'],
    ['deploying (task set)', { check_status: 'needs_attention', ecs: ecs('deploying', 'task_set_stabilizing') }, 'Needs attention', 'A deployment is in progress', 'warning'],
    ['below desired', { check_status: 'needs_attention', ecs: ecs('degraded', 'tasks_below_desired') }, 'Needs attention', 'Fewer tasks running than desired', 'warning'],
    ['no tasks running', { check_status: 'failing', ecs: ecs('degraded', 'no_tasks_running') }, 'Failing', 'No tasks running', 'danger'],
    ['deployment tasks failing', { check_status: 'needs_attention', ecs: ecs('degraded', 'deployment_tasks_failing') }, 'Needs attention', 'Tasks in the current deployment are failing', 'warning'],
    ['deployment tasks failing, 0 running', { check_status: 'failing', ecs: ecs('degraded', 'deployment_tasks_failing') }, 'Failing', 'Tasks in the current deployment are failing', 'danger'],
    ['deployment failed', { check_status: 'failing', ecs: ecs('deployment_failed', 'rollout_failed') }, 'Failing', 'The latest deployment failed to roll out', 'danger'],
    ['scaled to zero', { check_status: 'stopped', ecs: ecs('scaled_to_zero', 'desired_zero'), metrics: [current('Running', 0), current('Desired', 0)] }, 'Scaled to zero', 'Desired task count is 0', 'neutral'],
    ['scaled to zero, tasks stopping', { check_status: 'stopped', ecs: ecs('scaled_to_zero', 'desired_zero'), metrics: [current('Running', 2), current('Desired', 0)] }, 'Scaled to zero', 'Desired task count is 0; its tasks are stopping', 'neutral'],
    ['being deleted', { check_status: 'stopped', ecs: ecs('deleting', 'service_draining') }, 'Being deleted', 'ECS is deleting this service and stopping its tasks', 'neutral'],
    ['deleted', { check_status: 'stopped', ecs: ecs('inactive', 'service_inactive') }, 'Deleted', 'ECS lists this service as deleted', 'neutral'],
    ['couldn\'t check (counts missing)', { check_status: 'unknown', unknown_reason: 'not_supported', telemetry: 'unknown', metrics: [], ecs: ecs('couldnt_check', 'counts_missing') }, 'Unknown', "Couldn't check: ECS didn't return the desired and running task counts", 'warning'],
    ['couldn\'t check (not found)', { check_status: 'unknown', unknown_reason: 'not_supported', telemetry: 'unknown', metrics: [], ecs: ecs('couldnt_check', 'service_not_found') }, 'Unknown', "Couldn't check: ECS didn't find this service", 'warning'],
    ['couldn\'t check (API denied keeps its own reason)', { check_status: 'unknown', unknown_reason: 'access_denied', telemetry: 'unknown', metrics: [], ecs: ecs('couldnt_check', 'api_error') }, 'Unknown', "Couldn't check: access denied", 'warning'],
    ['couldn\'t check (throttled keeps its own reason)', { check_status: 'unknown', unknown_reason: 'throttled', telemetry: 'unknown', metrics: [], ecs: ecs('couldnt_check', 'api_error') }, 'Unknown', "Couldn't check: AWS throttled the request", 'warning'],
  ])('%s', (_name, over, label, reason, tone) => {
    expect(view(ecsRow(over))).toEqual({ label, reason, tone })
  })

  it('REGRESSION: a scaled-to-zero service was "Stopped · Not checked while stopped" (it was checked)', () => {
    const before = view(ecsRow({ check_status: 'stopped' }))
    expect(before).toEqual({ label: 'Stopped', reason: 'Not checked while stopped', tone: 'neutral' })
    const after = view(ecsRow({ check_status: 'stopped', ecs: ecs('scaled_to_zero', 'desired_zero') }))
    expect(after.label).toBe('Scaled to zero')
    expect(after.reason).not.toMatch(/not checked/i)
  })

  it('the neutral states are never green or red, and never "Passing" or "Failing"', () => {
    for (const [state, reason] of [['scaled_to_zero', 'desired_zero'], ['deleting', 'service_draining'], ['inactive', 'service_inactive']]) {
      const v = view(ecsRow({ check_status: 'stopped', ecs: ecs(state, reason) }))
      expect(v.tone).toBe('neutral')
      expect(v.label).not.toMatch(/Passing|Failing/)
    }
  })

  it.each<[string, Partial<ObservabilityRow>]>([
    ['no ecs block', { check_status: 'stopped' }],
    ['an unknown state', { check_status: 'stopped', ecs: ecs('paused', 'desired_zero') }],
    ['a state with a reason it cannot have', { check_status: 'stopped', ecs: ecs('scaled_to_zero', 'rollout_failed') }],
    ['a state that disagrees with check_status', { check_status: 'passing', ecs: ecs('scaled_to_zero', 'desired_zero') }],
    ['deployment failed on a passing row', { check_status: 'passing', ecs: ecs('deployment_failed', 'rollout_failed') }],
    ['couldn\'t check on a stopped row', { check_status: 'stopped', ecs: ecs('couldnt_check', 'counts_missing') }],
  ])('%s → reads by check_status alone (never a guess)', (_name, over) => {
    const plain: ObservabilityRow = { ...ecsRow(over) }
    delete plain.ecs
    expect(view(ecsRow(over))).toEqual(view(plain))
  })

  it('only ECS rows: an ecs block on another type is ignored', () => {
    const r = ecsRow({ resource_type: 'ec2', check_status: 'stopped', ecs: ecs('scaled_to_zero', 'desired_zero') })
    expect(view(r)).toEqual({ label: 'Stopped', reason: 'Not checked while stopped', tone: 'neutral' })
    expect(rowView(r, 0, '1h', 'us-east-1').type).toBe('EC2')
  })
})

describe('Type column (copy §2.2, D3)', () => {
  it.each([
    [ecs('running', 'tasks_meet_desired', 'fargate'), 'ECS · Fargate'],
    [ecs('running', 'tasks_meet_desired', 'fargate_spot'), 'ECS · Fargate Spot'],
    [ecs('running', 'tasks_meet_desired', 'ec2'), 'ECS · EC2'],
    [ecs('running', 'tasks_meet_desired', 'mixed', ['fargate', 'fargate_spot']), 'ECS · Fargate and Fargate Spot'],
    [ecs('running', 'tasks_meet_desired', 'mixed', ['fargate', 'custom']), 'ECS · Mixed capacity'],
    [ecs('running', 'tasks_meet_desired', 'unknown', ['custom']), 'ECS'],
    [undefined, 'ECS'],
  ])('%j → %s', (block, text) => {
    expect(rowView(ecsRow({ ecs: block }), 0, '1h', 'us-east-1').type).toBe(text)
  })
})

const ZERO: Breakdown = {
  count: 0, measured: 0, passing: 0, needs_attention: 0, failing: 0, check_unknown: 0, check_failed: 0,
  neutral: 0, stopped: 0, no_activity: 0, not_enough_traffic: 0, not_measured: 0, outside_scope: 0,
  reporting: 0, no_telemetry: 0, unknown: 0,
}
const resources = (types: Record<string, Partial<Breakdown>>, table?: TableBlock): Source<ResourcesData> => ({
  state: 'ok',
  data: {
    status: 'ok', region: 'us-east-1', account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete',
    checked_at: '2026-12-04T10:00:00.000Z', captured_at: '2026-12-04T10:00:00.000Z', inventory_capped: false, inventory_capped_reasons: [],
    type_breakdown: Object.fromEntries(Object.entries(types).map(([t, b]) => [t, { ...ZERO, ...b }])),
    fleet_summary: ZERO,
    multi_region_effective: true,
    ...(table ? { table } : {}),
  } as ResourcesData,
})

describe('By resource type card and What we monitor (copy §2.3, §2.4)', () => {
  it('the ECS card counts its stopped rows as "scaled to zero or deleted"; other types keep "stopped"', () => {
    const cards = typeCards(resources({
      ecs: { count: 4, measured: 2, passing: 2, reporting: 2, neutral: 2, stopped: 2 },
      ec2: { count: 2, measured: 1, passing: 1, reporting: 1, neutral: 1, stopped: 1 },
    }), COMPLETE)!
    expect(cards.find((c) => c.type === 'ecs')!.detail).toBe('2 scaled to zero or deleted')
    expect(cards.find((c) => c.type === 'ec2')!.detail).toBe('1 stopped')
    expect(cards.find((c) => c.type === 'ecs')!.measuredBy).toBe('running and desired tasks, deployments')
  })

  it('the What we monitor row names ECS\'s signals as "running and desired tasks, deployments"', () => {
    expect(MEASURED_BY.ecs).toBe('running and desired tasks, deployments')
    const { groups } = monitorView(
      resources({ ecs: { count: 1, measured: 1, passing: 1, reporting: 1 } }),
      { state: 'loading' }, { state: 'plan_required' }, { status: 'known', tier: 'pro' }, { label: 'See plans', href: '/pricing' }, COMPLETE,
    )
    const ecsRowView = groups.flatMap((g) => g.rows).find((r) => r.key === 'type:ecs')!
    expect(ecsRowView.signals).toBe('running and desired tasks, deployments')
  })
})

describe('the rendered table', () => {
  it('one row per state, with its label, reason, tone and type', () => {
    const rows: ObservabilityRow[] = [
      ecsRow({ name: 'svc-failed', check_status: 'failing', ecs: ecs('deployment_failed', 'rollout_failed') }),
      ecsRow({ name: 'svc-deploying', check_status: 'needs_attention', ecs: ecs('deploying', 'rollout_in_progress', 'ec2') }),
      ecsRow({ name: 'svc-couldnt', check_status: 'unknown', unknown_reason: 'not_supported', telemetry: 'unknown', metrics: [], ecs: ecs('couldnt_check', 'status_unrecognized', 'unknown') }),
      ecsRow({ name: 'svc-running', check_status: 'passing', ecs: ecs('running', 'tasks_meet_desired', 'mixed', ['fargate', 'fargate_spot']) }),
      ecsRow({ name: 'svc-zero', check_status: 'stopped', ecs: ecs('scaled_to_zero', 'desired_zero'), metrics: [current('Running', 0), current('Desired', 0)] }),
      ecsRow({ name: 'svc-deleting', check_status: 'stopped', ecs: ecs('deleting', 'service_draining') }),
      ecsRow({ name: 'svc-inactive', check_status: 'stopped', ecs: ecs('inactive', 'service_inactive') }),
    ]
    const table: TableBlock = { query: { ...FIRST_PAGE, page_size: 25, order: 'status' }, rows, total: rows.length, pages: 1, facets: { all: rows.length, attention: 2, types: { ecs: rows.length } } }
    const tv = tableView(resources({ ecs: { count: rows.length } }, table), FIRST_PAGE, new Date('2026-12-04T10:00:00Z'), undefined, COMPLETE)
    render(<ResourceTable view={tv} query={FIRST_PAGE} onQuery={() => {}} onRetry={() => {}} />)

    const cells = screen.getAllByTestId('resource-row').map((tr) => {
      const status = within(tr).getByTestId('row-status')
      return [tr.querySelector('th')!.textContent, tr.querySelectorAll('td')[0].textContent, status.textContent, status.getAttribute('data-tone')]
    })
    expect(cells).toEqual([
      ['svc-failedarn:aws:ecs:us-east-1:123456789012:service/c/api', 'ECS · Fargate', 'FailingThe latest deployment failed to roll out', 'danger'],
      ['svc-deployingarn:aws:ecs:us-east-1:123456789012:service/c/api', 'ECS · EC2', 'Needs attentionA deployment is in progress', 'warning'],
      ['svc-couldntarn:aws:ecs:us-east-1:123456789012:service/c/api', 'ECS', "UnknownCouldn't check: ECS returned a service status DevControl doesn't recognise", 'warning'],
      ['svc-runningarn:aws:ecs:us-east-1:123456789012:service/c/api', 'ECS · Fargate and Fargate Spot', 'Passing', 'success'],
      ['svc-zeroarn:aws:ecs:us-east-1:123456789012:service/c/api', 'ECS · Fargate', 'Scaled to zeroDesired task count is 0', 'neutral'],
      ['svc-deletingarn:aws:ecs:us-east-1:123456789012:service/c/api', 'ECS · Fargate', 'Being deletedECS is deleting this service and stopping its tasks', 'neutral'],
      ['svc-inactivearn:aws:ecs:us-east-1:123456789012:service/c/api', 'ECS · Fargate', 'DeletedECS lists this service as deleted', 'neutral'],
    ])
    expect(document.body.textContent).not.toMatch(/Not checked while stopped|Stopped/)
  })
})
