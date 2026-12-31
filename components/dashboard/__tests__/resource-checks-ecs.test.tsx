/**
 * ECS UI follow-up on the Dashboard (copy founder-approved Dec 4,
 * review-logs/ecs-fargate/ui-followup-copy.md §3–§4):
 *   - the Resource checks list shows each ECS service's state and launch type;
 *   - a couldn't-check ECS service is listed as "Undetermined" (count-vs-list ruling),
 *     so the labelled rows always number healthSummary.monitored;
 *   - scaled to zero and deleted are counted on their own (D2), never as undetermined;
 *   - chip tones follow the counted (legacy) status: the neutral states are never green or red.
 * All figures are fixtures.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ResourceChecksSection, resourceChecksView, type ResourceChecksView } from '../resource-checks-section'
import { monitoringRowParts, monitoringRowText } from '@/app/(app)/dashboard/acrossDevControl'
import { checkCountsFrom, mapServiceRow } from '@/lib/resource-checks'
import { checkResultLabel } from '@/components/monitoring/ServiceHealthTable'

type Results = Extract<ResourceChecksView, { kind: 'results' }>

const ecsBlock = (state: string, stateReason: string, over: Record<string, unknown> = {}) => ({
  state, stateReason, launchType: 'fargate', launchTypeUnknownReason: null, capacityProviders: [],
  desiredCount: 2, runningCount: 2, pendingCount: 0, deployment: null, ...over,
})
/** As AWS returns a deleted service, or one scaled to 0 after its deployment failed: the state must come from `state`, never from desired 0. */
const DESIRED_ZERO = { desiredCount: 0, runningCount: 0 }
const ecsRow = (id: string, status: string, monitored: boolean, ecs: Record<string, unknown> | undefined) => ({
  resourceId: `arn:aws:ecs:us-east-1:123456789012:service/c/${id}`, name: id, description: '', resourceType: 'ecs', status,
  uptime: null, responseTimeMs: null, errorRate: null, critical: false, monitored, ...(ecs ? { ecs } : {}),
})
const ec2Row = (id: string) => ({ resourceId: id, name: id, description: '', resourceType: 'ec2', status: 'healthy', uptime: 100, responseTimeMs: null, errorRate: null, critical: false, monitored: true })

/** One service per state, with the legacy status/monitored the backend gives it (ecs-service-health.ts legacyEcsStatusOf). */
const PER_STATE = [
  { id: 'svc-running', status: 'healthy', monitored: true, ecs: ecsBlock('running', 'tasks_meet_desired'), label: 'Running' },
  { id: 'svc-deploying', status: 'degraded', monitored: true, ecs: ecsBlock('deploying', 'rollout_in_progress'), label: 'Deploying' },
  { id: 'svc-below', status: 'degraded', monitored: true, ecs: ecsBlock('degraded', 'tasks_below_desired'), label: 'Fewer tasks than desired' },
  { id: 'svc-none', status: 'critical', monitored: true, ecs: ecsBlock('degraded', 'no_tasks_running'), label: 'No tasks running' },
  { id: 'svc-depfail', status: 'degraded', monitored: true, ecs: ecsBlock('degraded', 'deployment_tasks_failing'), label: 'Deployment tasks failing' },
  { id: 'svc-failed', status: 'critical', monitored: true, ecs: ecsBlock('deployment_failed', 'rollout_failed', DESIRED_ZERO), label: 'Deployment failed' },
  { id: 'svc-zero', status: 'unknown', monitored: true, ecs: ecsBlock('scaled_to_zero', 'desired_zero'), label: 'Scaled to zero' },
  { id: 'svc-deleting', status: 'unknown', monitored: true, ecs: ecsBlock('deleting', 'service_draining', DESIRED_ZERO), label: 'Being deleted' },
  { id: 'svc-inactive', status: 'unknown', monitored: true, ecs: ecsBlock('inactive', 'service_inactive', DESIRED_ZERO), label: 'Deleted' },
  { id: 'svc-couldnt', status: 'unknown', monitored: false, ecs: ecsBlock('couldnt_check', 'counts_missing'), label: 'Undetermined' },
]

const viewOf = (services: unknown[], healthSummary: Record<string, unknown>, hasMore = false) =>
  resourceChecksView({ status: 'ok', data: { healthSummary, services, pagination: { shown: services.length, total: services.length, hasMore, cursor: null }, capturedAt: null } } as never) as Results

describe('Resource checks list: ECS state per service (copy §4)', () => {
  it.each(PER_STATE)('$id → "$label"', ({ id, status, monitored, ecs, label }) => {
    const row = mapServiceRow(ecsRow(id, status, monitored, ecs))
    expect(checkResultLabel(row)).toBe(label)
  })

  it('rows read "ECS · Fargate · {service}", or "ECS · {service}" when ECS named no launch type (D3)', () => {
    const view = viewOf(
      [
        ecsRow('api', 'healthy', true, ecsBlock('running', 'tasks_meet_desired')),
        ecsRow('worker', 'healthy', true, ecsBlock('running', 'tasks_meet_desired', { launchType: 'unknown', launchTypeUnknownReason: 'custom_capacity_provider', capacityProviders: [{ kind: 'custom', weight: 1, base: 0 }] })),
        ecsRow('batch', 'healthy', true, ecsBlock('running', 'tasks_meet_desired', { launchType: 'mixed', capacityProviders: [{ kind: 'fargate', weight: 1, base: 0 }, { kind: 'fargate_spot', weight: 1, base: 0 }] })),
      ],
      { total: 3, healthy: 3, degraded: 0, critical: 0, down: 0, monitored: 3, ecs: { scaledToZero: 0, deleting: 0, inactive: 0 } },
    )
    expect(view.rows.map((r) => [r.typeLabel, r.launchType, r.shortId])).toEqual([
      ['ECS', 'Fargate', 'api'],
      ['ECS', null, 'worker'],
      ['ECS', 'Fargate and Fargate Spot', 'batch'],
    ])
    expect(view.caption).toBe('ECS (3): running')
  })

  it('an ECS row without a state block reads as before (today\'s check label)', () => {
    expect(checkResultLabel(mapServiceRow(ecsRow('old', 'healthy', true, undefined)))).toBe('No issues detected')
    expect(checkResultLabel(mapServiceRow(ecsRow('old', 'down', true, undefined)))).toBe('Service inactive')
    expect(checkResultLabel(mapServiceRow(ecsRow('old', 'unknown', false, undefined)))).toBeNull()
  })

  it('an unmonitored ECS row in any state but couldn\'t check stays unlisted (it isn\'t counted either)', () => {
    expect(checkResultLabel(mapServiceRow(ecsRow('x', 'healthy', false, ecsBlock('running', 'tasks_meet_desired'))))).toBeNull()
  })
})

describe('count-vs-list (founder ruling): the list shows every service the counts include', () => {
  // healthSummary as fleetHealthOf builds it for PER_STATE plus one EC2 instance: the
  // couldn't-check service is in `monitored` though its row is unmonitored.
  const summary = { total: 11, healthy: 2, degraded: 3, critical: 2, down: 0, monitored: 11, ecs: { scaledToZero: 1, deleting: 1, inactive: 1 } }
  const services = [ec2Row('i-0aaa'), ...PER_STATE.map((s) => ecsRow(s.id, s.status, s.monitored, s.ecs))]

  it('labelled rows on a complete page = healthSummary.monitored, and each count has its rows', () => {
    const labelled = services.map(mapServiceRow).filter((r) => checkResultLabel(r) !== null)
    expect(labelled).toHaveLength(summary.monitored)
    const counts = checkCountsFrom(summary)
    const by = (l: string) => labelled.filter((r) => checkResultLabel(r) === l).length
    expect(counts).toMatchObject({ reporting: 11, noIssues: 2, withIssues: 5, undetermined: 1, scaledToZero: 1, deleted: 2 })
    expect(by('Undetermined')).toBe(counts.undetermined)
    expect(by('Scaled to zero')).toBe(counts.scaledToZero)
    expect(by('Being deleted') + by('Deleted')).toBe(counts.deleted)
    expect(counts.noIssues + counts.withIssues + counts.undetermined + counts.scaledToZero + counts.deleted).toBe(counts.reporting)
  })

  it('the section lists 6 rows and "+N more" for the rest: shown + more = monitored', () => {
    const view = viewOf(services, summary)
    expect(view.rows).toHaveLength(6)
    expect(view.rows.length + view.moreCount).toBe(summary.monitored)
  })

  it('a couldn\'t-check service alone is listed, not only counted', () => {
    const view = viewOf([ecsRow('svc-couldnt', 'unknown', false, ecsBlock('couldnt_check', 'api_error'))], { total: 1, healthy: 0, degraded: 0, critical: 0, down: 0, monitored: 1, ecs: { scaledToZero: 0, deleting: 0, inactive: 0 } })
    // No result to pass or fail, because the only check failed (PB-4): never "No check results yet".
    expect(view).toEqual({ kind: 'line', line: "Couldn't check" })
    const withEc2 = viewOf(
      [ec2Row('i-0aaa'), ecsRow('svc-couldnt', 'unknown', false, ecsBlock('couldnt_check', 'api_error'))],
      { total: 2, healthy: 1, degraded: 0, critical: 0, down: 0, monitored: 2, ecs: { scaledToZero: 0, deleting: 0, inactive: 0 } },
    )
    expect(withEc2.rows.map((r) => r.label)).toEqual(['Status checks passing', 'Undetermined'])
    expect(withEc2.moreCount).toBe(0)
    expect(withEc2.undetermined).toBe(1)
  })
})

describe('Dashboard counts (copy §3, D2)', () => {
  const view = (ecs: Record<string, number> | undefined, monitored = 12, healthy = 9) =>
    viewOf([ec2Row('i-0aaa')], { total: 12, healthy, degraded: 0, critical: 0, down: 0, monitored, ...(ecs ? { ecs } : {}) })

  it('Monitoring row: "… · 1 undetermined · 1 scaled to zero · 1 deleted"; the chip is unchanged', () => {
    const v = view({ scaledToZero: 1, deleting: 0, inactive: 1 })
    expect(v).toMatchObject({ reporting: 12, undetermined: 1, scaledToZero: 1, deleted: 1 })
    expect(monitoringRowParts(v)).toEqual({ text: '12 resources monitored · EC2: status checks passing · 1 undetermined · 1 scaled to zero · 1 deleted', chip: { label: '0 need attention', tone: 'success' } })
    expect(monitoringRowText(v)).toBe('12 resources monitored · EC2: status checks passing · No issues detected · 1 undetermined · 1 scaled to zero · 1 deleted')
  })

  it('being deleted and deleted are one "N deleted" part', () => {
    const v = view({ scaledToZero: 0, deleting: 2, inactive: 1 })
    expect(monitoringRowParts(v).text).toBe('12 resources monitored · EC2: status checks passing · 3 deleted')
  })

  it('without neutral services (or an older answer with no ecs counts) the row reads exactly as before', () => {
    const before = '12 resources monitored · EC2: status checks passing · 3 undetermined'
    expect(monitoringRowParts(view({ scaledToZero: 0, deleting: 0, inactive: 0 })).text).toBe(before)
    expect(monitoringRowParts(view(undefined)).text).toBe(before)
  })

  it('an unreadable count is 0: those services stay undetermined rather than vanish', () => {
    const v = view({ scaledToZero: -1, deleting: 1.5, inactive: Number.NaN } as never)
    expect(v).toMatchObject({ undetermined: 3, scaledToZero: 0, deleted: 0 })
  })
})

describe('only ECS services scaled to zero or deleted reported (founder-approved line, Dec 4)', () => {
  const only = (ecs: Record<string, number>, extra: Record<string, number> = {}) => {
    const neutral = ecs.scaledToZero + ecs.deleting + ecs.inactive
    return viewOf([], { total: neutral, healthy: 0, degraded: 0, critical: 0, down: 0, monitored: neutral, ecs, ...extra })
  }

  it.each([
    [{ scaledToZero: 2, deleting: 0, inactive: 0 }, '2 ECS services, all scaled to zero or deleted · nothing running to check'],
    [{ scaledToZero: 1, deleting: 1, inactive: 1 }, '3 ECS services, all scaled to zero or deleted · nothing running to check'],
    [{ scaledToZero: 0, deleting: 0, inactive: 1 }, '1 ECS service, scaled to zero or deleted · nothing running to check'],
    [{ scaledToZero: 1, deleting: 0, inactive: 0 }, '1 ECS service, scaled to zero or deleted · nothing running to check'],
  ])('%j → "%s", never "No check results yet"', (ecs, line) => {
    const view = only(ecs)
    expect(view).toEqual({ kind: 'line', line })
    // The Monitoring row shows the same line, with no chip (there is no count to show).
    expect(monitoringRowParts(view)).toEqual({ text: line, chip: null })
    expect(monitoringRowText(view)).toBe(line)
  })

  it('an undetermined resource among them has no result: "No check results yet" stays', () => {
    expect(only({ scaledToZero: 1, deleting: 0, inactive: 0 }, { monitored: 2, total: 2 })).toEqual({ kind: 'line', line: 'No check results yet' })
  })

  it('with any passing or failing resource, the counts show as before', () => {
    expect(only({ scaledToZero: 2, deleting: 0, inactive: 0 }, { healthy: 1, monitored: 3, total: 3 })).toMatchObject({ kind: 'results', passing: 1, reporting: 3, scaledToZero: 2 })
    expect(only({ scaledToZero: 2, deleting: 0, inactive: 0 }, { critical: 1, monitored: 3, total: 3 })).toMatchObject({ kind: 'results', withIssues: 1, scaledToZero: 2 })
  })

  it('nothing reporting at all: "No check results yet" (unchanged)', () => {
    expect(viewOf([], { total: 2, healthy: 0, degraded: 0, critical: 0, down: 0, monitored: 0, ecs: { scaledToZero: 0, deleting: 0, inactive: 0 } })).toEqual({ kind: 'line', line: 'No check results yet' })
  })
})

describe('the rendered section', () => {
  class EnterAtOnce {
    constructor(private cb: IntersectionObserverCallback) {}
    observe() { setTimeout(() => act(() => this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver))) }
    unobserve() {}
    disconnect() {}
    takeRecords() { return [] }
  }
  afterEach(() => vi.unstubAllGlobals())

  it('summary badges and row chips; the neutral states are never green or red', async () => {
    const services = [ec2Row('i-0aaa'), ...PER_STATE.slice(5).map((s) => ecsRow(s.id, s.status, s.monitored, s.ecs))]
    const body = {
      success: true,
      data: {
        healthSummary: { total: 6, healthy: 1, degraded: 0, critical: 1, down: 0, monitored: 6, ecs: { scaledToZero: 1, deleting: 1, inactive: 1 } },
        services, pagination: { shown: 6, total: 6, hasMore: false, cursor: null }, capturedAt: new Date().toISOString(),
      },
    }
    vi.stubGlobal('IntersectionObserver', EnterAtOnce)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => body })))
    render(<ResourceChecksSection isDemoActive={false} organizationId="org-1" />)
    await waitFor(() => expect(screen.getByTestId('resource-checks-value')).toHaveTextContent('1 of 6'))

    expect(screen.getByTestId('resource-checks-undetermined')).toHaveTextContent('1 undetermined')
    expect(screen.getAllByTestId('resource-checks-neutral').map((b) => b.textContent)).toEqual(['1 scaled to zero', '2 deleted'])
    // Not every reporting resource passed: never the success icon.
    expect(screen.queryByTestId('resource-checks-icon-pass')).toBeNull()

    const rows = screen.getAllByTestId('resource-checks-row')
    expect(rows.map((r) => r.querySelector('.truncate')!.textContent)).toEqual([
      'EC2 · i-0aaa', 'ECS · Fargate · svc-failed', 'ECS · Fargate · svc-zero', 'ECS · Fargate · svc-deleting', 'ECS · Fargate · svc-inactive', 'ECS · Fargate · svc-couldnt',
    ])
    const chip = (i: number) => within(rows[i]).getByTestId('resource-checks-row-result')
    expect(rows.map((_, i) => chip(i).textContent)).toEqual(['Status checks passing', 'Deployment failed', 'Scaled to zero', 'Being deleted', 'Deleted', 'Undetermined'])

    // Tones, read from the section's own badges: neutral (undetermined), danger (with issues), success (EC2 passing).
    const neutral = screen.getByTestId('resource-checks-undetermined').getAttribute('style')
    const danger = screen.getByTestId('resource-checks-chip').getAttribute('style')
    const success = chip(0).getAttribute('style')
    expect(new Set([neutral, danger, success]).size).toBe(3)
    expect(chip(1).getAttribute('style')).toBe(danger)
    for (const i of [2, 3, 4, 5]) expect(chip(i).getAttribute('style')).toBe(neutral)
    for (const b of screen.getAllByTestId('resource-checks-neutral')) expect(b.getAttribute('style')).toBe(neutral)
    expect(screen.queryByTestId('resource-checks-more')).toBeNull()

    // The info panel's counting note (copy §3).
    fireEvent.click(screen.getByTestId('evidence-info-button'))
    expect(document.body.textContent).toContain(
      'A resource whose check produced no result is included in M, shown as undetermined, and never counted as passing. An ECS service scaled to zero or deleted is included in M and shown on its own, never as passing or as an issue.',
    )
  })

  it('no issues, nothing undetermined, one service scaled to zero: not every resource passed, so never the success icon', async () => {
    const body = {
      success: true,
      data: {
        healthSummary: { total: 2, healthy: 1, degraded: 0, critical: 0, down: 0, monitored: 2, ecs: { scaledToZero: 1, deleting: 0, inactive: 0 } },
        services: [ec2Row('i-0aaa'), ecsRow('svc-zero', 'unknown', true, ecsBlock('scaled_to_zero', 'desired_zero'))],
        pagination: { shown: 2, total: 2, hasMore: false, cursor: null }, capturedAt: new Date().toISOString(),
      },
    }
    vi.stubGlobal('IntersectionObserver', EnterAtOnce)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => body })))
    render(<ResourceChecksSection isDemoActive={false} organizationId="org-1" />)
    await waitFor(() => expect(screen.getByTestId('resource-checks-value')).toHaveTextContent('1 of 2'))
    expect(screen.getByTestId('resource-checks-chip')).toHaveTextContent('No issues detected')
    expect(screen.queryByTestId('resource-checks-undetermined')).toBeNull()
    expect(screen.getAllByTestId('resource-checks-neutral').map((b) => b.textContent)).toEqual(['1 scaled to zero'])
    expect(screen.queryByTestId('resource-checks-icon-pass')).toBeNull()
    expect(screen.getByTestId('resource-checks-icon-neutral')).toBeInTheDocument()
  })

  it('renders the all-scaled-to-zero line in the summary and details, never "No check results yet"', async () => {
    const body = {
      success: true,
      data: {
        healthSummary: { total: 2, healthy: 0, degraded: 0, critical: 0, down: 0, monitored: 2, ecs: { scaledToZero: 1, deleting: 0, inactive: 1 } },
        services: [ecsRow('svc-zero', 'unknown', true, ecsBlock('scaled_to_zero', 'desired_zero')), ecsRow('svc-gone', 'unknown', true, ecsBlock('inactive', 'service_inactive', DESIRED_ZERO))],
        pagination: { shown: 2, total: 2, hasMore: false, cursor: null }, capturedAt: new Date().toISOString(),
      },
    }
    vi.stubGlobal('IntersectionObserver', EnterAtOnce)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => body })))
    render(<ResourceChecksSection isDemoActive={false} organizationId="org-1" />)
    const line = '2 ECS services, all scaled to zero or deleted · nothing running to check'
    await waitFor(() => expect(screen.getByTestId('resource-checks-state')).toHaveTextContent(line))
    expect(screen.getByTestId('resource-checks-details-state')).toHaveTextContent(line)
    expect(document.body.textContent).not.toContain('No check results yet')
    // Neither passing nor an issue: the neutral icon.
    expect(screen.getByTestId('resource-checks-icon-neutral')).toBeInTheDocument()
  })

  it('S-1: no AWS text reaches the page, whatever the row carries', () => {
    const raw = ecsRow('svc', 'unknown', false, ecsBlock('couldnt_check', 'describe_failure', { failures: [{ reason: 'SENTINEL failure' }], rolloutStateReason: 'SENTINEL rollout' }))
    const row = { ...raw, reason: 'SENTINEL legacy reason' }
    const view = viewOf([ec2Row('i-0aaa'), row], { total: 2, healthy: 1, degraded: 0, critical: 0, down: 0, monitored: 2 })
    expect(JSON.stringify(view)).not.toContain('SENTINEL')
  })
})
