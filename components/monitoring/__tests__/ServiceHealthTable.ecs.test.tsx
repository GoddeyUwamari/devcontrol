/**
 * ECS UI follow-up on /admin/monitoring's Resource Checks table (copy §4): each ECS
 * service shows its state as the check chip and its launch type as a second chip; a
 * couldn't-check service shows "Undetermined" with DevControl's reason, in place of
 * "No telemetry received". Fixtures only.
 */
import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { ServiceHealthTable } from '../ServiceHealthTable'
import { TimeRangeSelector } from '../TimeRangeSelector'
import { mapServiceRow } from '@/lib/resource-checks'

const ecsBlock = (state: string, stateReason: string, over: Record<string, unknown> = {}) => ({
  state, stateReason, launchType: 'fargate', launchTypeUnknownReason: null, capacityProviders: [],
  desiredCount: 2, runningCount: 2, pendingCount: 0, deployment: null, ...over,
})
/** As AWS returns a deleted service, or one scaled to 0 after its deployment failed: the state must come from `state`, never from desired 0. */
const DESIRED_ZERO = { desiredCount: 0, runningCount: 0 }
const raw = (name: string, status: string, monitored: boolean, ecs?: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  resourceId: `arn:aws:ecs:us-east-1:123456789012:service/c/${name}`, name, description: 'ECS · c', resourceType: 'ecs', status,
  uptime: null, responseTimeMs: null, errorRate: null, critical: false, monitored, ...(ecs ? { ecs } : {}), ...extra,
})

const renderRows = (rows: unknown[]) => render(<ServiceHealthTable services={rows.map(mapServiceRow)} rangeLabel="1h" />)
const rowOf = (name: string) => screen.getByText(name).closest('.px-6') as HTMLElement

describe('ECS rows: state chip and launch type chip', () => {
  it.each([
    ['running', 'healthy', true, ecsBlock('running', 'tasks_meet_desired'), 'Running', 'bg-green-500'],
    ['deploying', 'degraded', true, ecsBlock('deploying', 'rollout_in_progress'), 'Deploying', 'bg-amber-500'],
    ['below desired', 'degraded', true, ecsBlock('degraded', 'tasks_below_desired'), 'Fewer tasks than desired', 'bg-amber-500'],
    ['no tasks', 'critical', true, ecsBlock('degraded', 'no_tasks_running'), 'No tasks running', 'bg-red-600'],
    ['deployment tasks failing', 'degraded', true, ecsBlock('degraded', 'deployment_tasks_failing'), 'Deployment tasks failing', 'bg-amber-500'],
    ['deployment failed', 'critical', true, ecsBlock('deployment_failed', 'rollout_failed', DESIRED_ZERO), 'Deployment failed', 'bg-red-600'],
    ['scaled to zero', 'unknown', true, ecsBlock('scaled_to_zero', 'desired_zero'), 'Scaled to zero', 'bg-gray-300'],
    ['being deleted', 'unknown', true, ecsBlock('deleting', 'service_draining', DESIRED_ZERO), 'Being deleted', 'bg-gray-300'],
    ['deleted', 'unknown', true, ecsBlock('inactive', 'service_inactive', DESIRED_ZERO), 'Deleted', 'bg-gray-300'],
  ])('%s', (name, status, monitored, ecs, label, dot) => {
    renderRows([raw(name, status, monitored, ecs)])
    const row = rowOf(name)
    expect(within(row).getByTestId('check-result')).toHaveTextContent(label)
    expect(within(row).getByTestId('launch-type')).toHaveTextContent('Fargate')
    expect(row.querySelector('.rounded-full.w-3')!.className).toContain(dot)
    expect(within(row).queryByText('No telemetry received')).toBeNull()
    expect(within(row).queryByTestId('ecs-couldnt-check')).toBeNull()
  })

  it.each([
    ['Fargate Spot', { launchType: 'fargate_spot' }],
    ['EC2', { launchType: 'ec2' }],
    ['Fargate and Fargate Spot', { launchType: 'mixed', capacityProviders: [{ kind: 'fargate', weight: 1, base: 0 }, { kind: 'fargate_spot', weight: 1, base: 0 }] }],
  ])('launch type "%s"', (text, over) => {
    renderRows([raw('svc', 'healthy', true, ecsBlock('running', 'tasks_meet_desired', over))])
    expect(screen.getByTestId('launch-type')).toHaveTextContent(text)
  })

  it('no launch type chip when ECS named none (D3), nor for a custom capacity provider', () => {
    renderRows([
      raw('a', 'healthy', true, ecsBlock('running', 'tasks_meet_desired', { launchType: 'unknown', launchTypeUnknownReason: 'not_returned' })),
      raw('b', 'healthy', true, ecsBlock('running', 'tasks_meet_desired', { launchType: 'unknown', launchTypeUnknownReason: 'custom_capacity_provider', capacityProviders: [{ kind: 'custom', weight: 1, base: 0 }] })),
    ])
    expect(screen.queryByTestId('launch-type')).toBeNull()
    expect(screen.getAllByTestId('check-result').map((c) => c.textContent)).toEqual(['Running', 'Running'])
  })
})

describe('couldn\'t check: listed as Undetermined, with DevControl\'s reason', () => {
  it.each([
    ['counts_missing', "Couldn't check: ECS didn't return the desired and running task counts"],
    ['api_error', "Couldn't check: DevControl couldn't reach ECS for this service"],
    ['status_unrecognized', "Couldn't check: ECS returned a service status DevControl doesn't recognise"],
  ])('%s', (reason, text) => {
    renderRows([raw('svc', 'unknown', false, ecsBlock('couldnt_check', reason))])
    const row = rowOf('svc')
    expect(within(row).getByTestId('check-result')).toHaveTextContent('Undetermined')
    expect(within(row).getByTestId('ecs-couldnt-check')).toHaveTextContent(text)
    expect(within(row).queryByText('No telemetry received')).toBeNull()
    const dot = row.querySelector('.rounded-full.w-3')!
    expect(dot.className).toContain('bg-gray-300')
    expect(dot.getAttribute('title')).toBe(text)
  })

  it('S-1: AWS text on the row is never shown', () => {
    renderRows([raw('svc', 'unknown', false, ecsBlock('couldnt_check', 'describe_failure', { failures: [{ reason: 'SENTINEL' }] }), { reason: 'SENTINEL legacy reason' })])
    expect(document.body.textContent).not.toContain('SENTINEL')
    expect(document.body.innerHTML).not.toContain('SENTINEL')
  })
})

describe('rows without a state block read exactly as before', () => {
  it('an unmonitored ECS row keeps "No telemetry received" and its inventory tooltip', () => {
    renderRows([raw('old', 'unknown', false)])
    const row = rowOf('old')
    expect(within(row).getByText('No telemetry received')).toBeInTheDocument()
    expect(within(row).queryByTestId('check-result')).toBeNull()
    expect(within(row).queryByTestId('launch-type')).toBeNull()
    expect(row.querySelector('.rounded-full.w-3')!.getAttribute('title')).toBe('No telemetry was received for this resource in this window — status from inventory only')
  })

  it('a monitored ECS row keeps its check label', () => {
    renderRows([raw('old', 'down', true)])
    expect(screen.getByTestId('check-result')).toHaveTextContent('Service inactive')
  })
})

describe('phone widths (below sm): rows and the range buttons wrap; sm and up is unchanged', () => {
  // The browser check (no horizontal scroll at 390, byte-identical 1280 render) is the screenshot run:
  // ui-followup-shots/shoot.mjs exits 1 on any scroll wider than the viewport. This pins the classes it relies on.
  const classesOf = (el: Element | null) => (el?.getAttribute('class') ?? '').split(/\s+/)

  it('a row stacks, its name and chips wrap, and its metrics wrap under the name, only below sm', () => {
    renderRows([raw('a-service-with-a-long-name', 'unknown', true, ecsBlock('scaled_to_zero', 'desired_zero', { launchType: 'mixed', capacityProviders: [{ kind: 'fargate', weight: 1, base: 0 }, { kind: 'fargate_spot', weight: 1, base: 0 }] }))])
    const chip = screen.getByTestId('check-result')
    const chips = chip.parentElement!
    const row = chips.parentElement!.parentElement!.parentElement!
    const metrics = row.children[1]
    // A long name never squeezes the status dot (row left side: dot, then name).
    expect(classesOf(row.children[0].children[0])).toContain('shrink-0')
    expect(classesOf(row)).toEqual(['flex', 'items-center', 'justify-between', 'max-sm:flex-col', 'max-sm:items-start', 'max-sm:gap-3'])
    expect(classesOf(chips)).toEqual(['flex', 'items-center', 'gap-2', 'max-sm:flex-wrap'])
    expect(classesOf(metrics)).toEqual(['flex', 'items-center', 'gap-8', 'max-sm:flex-wrap', 'max-sm:gap-x-6', 'max-sm:gap-y-2', 'max-sm:pl-7'])
    // Every added class is a below-sm variant, so the layout from sm up is the one before.
    for (const el of [row, chips, metrics, row.children[0], chips.parentElement!, chips.querySelector('h4')!]) {
      for (const c of classesOf(el)) if (!['flex', 'items-center', 'justify-between', 'gap-2', 'gap-4', 'gap-8', 'font-semibold', 'text-gray-900'].includes(c)) expect(c).toMatch(/^max-sm:/)
    }
  })

  it('the range buttons wrap below sm', () => {
    render(<TimeRangeSelector selected="1h" onChange={() => {}} onRefresh={() => {}} />)
    const group = screen.getByRole('button', { name: 'Last 1h' }).parentElement
    expect(classesOf(group)).toEqual(['flex', 'items-center', 'gap-2', 'bg-white', 'border', 'rounded-lg', 'p-1', 'max-sm:flex-wrap'])
  })
})
