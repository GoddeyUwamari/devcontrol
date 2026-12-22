/**
 * The Dashboard's Monitoring row when something failed (P1, P2, PB-1, PB-3, PB-4): from the endpoint's
 * body to the row's text and chip. Every wording is imported from the Operational Health source it is
 * locked in. Synthetic identifiers only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { partialPageCheckResults } from '@/backend/src/services/check-results-by-type'
import { isCouldntCheckRow } from '@/backend/src/services/couldnt-check-row'
import { evaluateEksClusterState, legacyEksStatusOf } from '@/backend/src/services/eks-cluster-health'
import { requestCloudWatchMetrics } from '@/lib/resource-checks'
import { useResourceChecks } from '@/lib/hooks/useResourceChecks'
import { resourceChecksView, type ResourceChecksView } from '../resource-checks-section'
import { monitoringRowParts, monitoringRowText } from '@/app/(app)/dashboard/acrossDevControl'
import { CONNECTION_FAILED_LABEL, STATE_LABEL } from '@/app/(app)/admin/monitoring/operational-health/operationalHealthCopy'
import { headerView } from '@/app/(app)/admin/monitoring/operational-health/operationalHealthModel'

type Json = Record<string, unknown>
const respond = (body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => body })))
afterEach(() => { vi.unstubAllGlobals() })

async function rowFor(body: unknown) {
  respond(body)
  const { result } = renderHook(() => useResourceChecks(true, 'org-1'))
  await waitFor(() => expect(result.current.status).not.toBe('loading'))
  return monitoringRowParts(resourceChecksView(result.current))
}

const svc = (resourceType: string, i: number, extra: Json = {}): Json => ({
  resourceId: `${resourceType}-${i}`, name: `${resourceType}-${i}`, description: '', resourceType, status: 'healthy', uptime: resourceType === 'ec2' ? 100 : null,
  responseTimeMs: null, errorRate: null, critical: false, monitored: true, ...extra,
})
const many = (type: string, count: number, extra: Json = {}) => Array.from({ length: count }, (_, i) => svc(type, i, extra))
const failed = (checkFailure = 'query_failed'): Json => ({ status: 'unknown', uptime: null, monitored: true, checkOutcome: 'check_failed', checkFailure })
const ok = (services: Json[], summary: Json, over: Json = {}) => ({
  success: true, connected: true,
  data: {
    healthSummary: { total: services.length, monitored: services.length, healthy: 0, degraded: 0, critical: 0, down: 0, ecs: { scaledToZero: 0, deleting: 0, inactive: 0 }, ...summary },
    systemStatus: 'healthy', services, capturedAt: null, pagination: { shown: services.length, total: services.length, hasMore: false, cursor: null }, ...over,
  },
})
const NO_RESULTS = 'No check results yet'

describe('the connection failed (P1)', () => {
  it('reads the label Operational Health shows, with no chip', async () => {
    expect(await rowFor({ success: true, data: null, connected: false, reason: 'connection_failed' })).toEqual({ text: CONNECTION_FAILED_LABEL, chip: null })
    const pill = headerView({ state: 'ok', data: { status: 'failed', reason: 'connection_failed' } } as never, { state: 'loading' } as never).pill
    expect(pill?.text).toBe(CONNECTION_FAILED_LABEL)
    expect(CONNECTION_FAILED_LABEL).toBe("Couldn't connect to AWS")
  })

  it('"Not connected" only when no account is connected (no reason)', async () => {
    expect((await rowFor({ success: true, data: null, connected: false })).text).toBe('Not connected')
  })

  it('a reason this client does not know is not claimed as a connection failure', async () => {
    respond({ success: true, data: null, connected: false, reason: 'something_new' })
    expect(await requestCloudWatchMetrics()).toEqual({ kind: 'not_connected' })
  })

  it('a server error or a network failure: neither "Not connected" nor "Couldn\'t connect to AWS"', async () => {
    expect((await rowFor({ success: false, error: 'Failed to fetch CloudWatch metrics' })).text).toBe('Could not be retrieved')
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network') }))
    expect(await requestCloudWatchMetrics()).toEqual({ kind: 'failed' })
  })
})

describe('one type failed among several (P2, PB-3)', () => {
  it('the total is unchanged and the failed type reads "couldn\'t check"; passing types keep their results', async () => {
    const passing = await rowFor(ok([...many('ec2', 10), ...many('lambda', 5)], { healthy: 15 }))
    const failure = await rowFor(ok([...many('ec2', 10), ...many('lambda', 5, failed())], { healthy: 10 }))
    expect(passing.text).toBe('15 resources monitored · EC2 (10): status checks passing · Lambda (5): within thresholds')
    expect(failure.text).toBe("15 resources monitored · EC2 (10): status checks passing · Lambda (5): couldn't check · 5 undetermined")
  })

  it('an issue in another type still sets the chip; the failed one is not counted as attention', async () => {
    const services = [svc('ec2', 0), svc('load-balancer', 0, { status: 'degraded' }), svc('lambda', 0, failed('throttled'))]
    const { text, chip } = await rowFor(ok(services, { healthy: 1, degraded: 1 }, { systemStatus: 'degraded' }))
    expect(chip).toEqual({ label: '1 need attention', tone: 'warning' })
    expect(text).toMatch(/^3 resources monitored · /)
    expect(text).toContain("Lambda: couldn't check · 1 undetermined")
  })

  it('part of a type failed: both results are named', async () => {
    expect((await rowFor(ok([svc('ec2', 0), svc('ec2', 1, failed('access_denied'))], { healthy: 1 }))).text)
      .toBe("2 resources monitored · EC2 (2): 1 status checks passing, 1 couldn't check · 1 undetermined")
  })

  it('checked with no result is not called "couldn\'t check"', async () => {
    expect((await rowFor(ok([svc('ec2', 0), svc('ebs', 0, { status: 'unknown' })], { healthy: 1 }))).text)
      .toBe('2 resources monitored · EC2: status checks passing · 1 undetermined')
  })

  it('more pages to come and nothing failed: the total and the undetermined count stay; the per-type part is left out as before', async () => {
    const { text } = await rowFor(ok(many('ec2', 25), { total: 60, monitored: 60, healthy: 40 }, { pagination: { shown: 25, total: 60, hasMore: true, cursor: 'c' } }))
    expect(text).toBe('60 resources monitored · 20 undetermined')
  })
})

describe('no resource has a result (PB-4)', () => {
  const line = (view: ResourceChecksView) => monitoringRowText(view)
  it.each([
    ['every required query failed', many('ec2', 3, failed('access_denied'))],
    ['an ECS service DevControl could not read', [svc('ecs', 0, { status: 'unknown', monitored: false, ecs: { state: 'couldnt_check', stateReason: 'api_error', launchType: 'unknown', launchTypeUnknownReason: 'not_returned', capacityProviders: [], desiredCount: null, runningCount: null, pendingCount: null, deployment: null } })]],
    ['an EKS cluster whose describe was refused', [svc('eks', 0, { status: 'unknown', monitored: false, eks: { lifecycle: null, health: 'couldnt_check', severity: null, couldntCheckReason: 'describe_refused', issues: [], version: null } })]],
  ])('%s: "Couldn\'t check", no chip', async (_label, services) => {
    expect(await rowFor(ok(services, {}))).toEqual({ text: STATE_LABEL.couldnt_check, chip: null })
  })

  it('keeps naming EKS clusters in other regions', async () => {
    const eks = { creating: 0, updating: 0, deleting: 0, notFound: 0, outsideHomeRegion: 2, creatingWithoutHealthData: 0, deletingOrDeleted: 0, outsideHomeRegionExisting: 2 }
    expect((await rowFor(ok([svc('lambda', 0, failed())], { eks }))).text).toBe("Couldn't check · 2 EKS clusters in other regions not counted")
  })

  it.each([
    ['nothing found', [], {}],
    ['only resources that sent no telemetry', many('lambda', 2, { status: 'unknown', monitored: false }), { monitored: 0 }],
    ['checked, with no result', many('ebs', 2, { status: 'unknown' }), {}],
    ['the only failed row is not counted here (another region)', [svc('eks', 0, { status: 'unknown', ...failed(), countedOnDashboard: false })], { total: 0, monitored: 0 }],
  ])('%s: "No check results yet" stays', async (_label, services, summary) => {
    respond(ok(services as Json[], summary as Json))
    const r = await requestCloudWatchMetrics()
    expect(line(resourceChecksView(r.kind === 'ok' ? { status: 'ok', data: r.data } : { status: 'failed' }))).toBe(NO_RESULTS)
  })
})

describe('more than 25 resources (F1): the row reads the whole fleet, never the first page', () => {
  /** The first page of a fleet, with the field the backend's own function sends for it. */
  const firstPage = (fleet: Json[], summary: Json) => {
    const checkResults = partialPageCheckResults(fleet as never, 25)
    return ok(fleet.slice(0, 25), { total: fleet.length, monitored: fleet.length, ...summary }, {
      pagination: { shown: 25, total: fleet.length, hasMore: true, cursor: 'c' }, ...(checkResults ? { checkResults } : {}),
    })
  }

  it('40 resources, every check failing: "Couldn\'t check"', async () => {
    expect(await rowFor(firstPage([...many('ec2', 30, failed()), ...many('lambda', 10, failed('throttled'))], {}))).toEqual({ text: STATE_LABEL.couldnt_check, chip: null })
  })

  it('no result anywhere and the failures only beyond the first page: "Couldn\'t check", never "No check results yet"', async () => {
    const fleet = [...many('ec2', 30, { status: 'unknown', monitored: false }), ...many('lambda', 5, failed())]
    expect((await rowFor(firstPage(fleet, { monitored: 5 }))).text).toBe(STATE_LABEL.couldnt_check)
  })

  it('failures only beyond the first page, the rest passing: named and counted from the whole fleet', async () => {
    expect((await rowFor(firstPage([...many('ec2', 30), ...many('lambda', 5, failed())], { healthy: 30 }))).text)
      .toBe("35 resources monitored · EC2 (30): status checks passing · Lambda (5): couldn't check · 5 undetermined")
  })

  it('passes, issues and failures across pages: the same text as when every row is on one page', async () => {
    const eks = { status: 'unknown', monitored: false, eks: { lifecycle: null, health: 'couldnt_check', severity: null, couldntCheckReason: 'describe_refused', issues: [], version: null } }
    const ecs = (state: string, stateReason: string) => ({ ecs: { state, stateReason, launchType: 'fargate', launchTypeUnknownReason: null, capacityProviders: [], desiredCount: null, runningCount: null, pendingCount: null, deployment: null } })
    const fleet = [
      ...many('ec2', 20), ...many('ec2', 4, { uptime: null }), ...many('ec2', 3, failed()), ...many('load-balancer', 2, { status: 'degraded' }),
      ...many('lambda', 6), ...many('lambda', 2, failed()), ...many('lambda', 3, { status: 'unknown', monitored: false }),
      svc('ecs', 0, ecs('running', 'tasks_meet_desired')), svc('ecs', 1, { status: 'unknown', monitored: false, ...ecs('couldnt_check', 'api_error') }),
      svc('eks', 0, eks), ...many('ebs', 1, { status: 'unknown' }), svc('ec2', 99, { ...failed(), countedOnDashboard: false }),
    ]
    const summary = { total: 44, monitored: 41, healthy: 31, degraded: 2 }
    const paged = await rowFor(firstPage(fleet, summary))
    expect(paged).toEqual(await rowFor(ok(fleet, summary)))
    expect(paged).toEqual({
      text: "41 resources monitored · EC2 (27): 20 status checks passing, 4 within thresholds, 3 couldn't check · ALB (2): threshold exceeded · Lambda (8): 6 within thresholds, 2 couldn't check"
        + " · ECS (2): 1 running, 1 couldn't check · EKS: couldn't check · 8 undetermined",
      chip: { label: '2 need attention', tone: 'warning' },
    })
  })

  it('no failure anywhere and no result: "No check results yet" stays', async () => {
    expect((await rowFor(firstPage(many('lambda', 40, { status: 'unknown', monitored: false }), { monitored: 0 }))).text).toBe(NO_RESULTS)
  })
})

describe('an EKS cluster being deleted, with no health data from AWS (review M-1)', () => {
  /** The row's fields as the backend's own evaluator gives them for one DescribeCluster answer. */
  const eksRow = (status: string) => {
    const eks = evaluateEksClusterState({ cluster: { status, version: '1.30' } } as never)
    return svc('eks', 0, { ...legacyEksStatusOf(eks), countedOnDashboard: true, eks })
  }
  const DELETED = { eks: { creating: 0, updating: 0, deleting: 1, notFound: 0, outsideHomeRegion: 0, creatingWithoutHealthData: 0, deletingOrDeleted: 1, outsideHomeRegionExisting: 0 } }

  it('10 EC2 passing: counted as deleted, never "EKS: couldn\'t check"', async () => {
    const cluster = eksRow('DELETING')
    expect(cluster.eks).toMatchObject({ lifecycle: 'deleting', health: 'couldnt_check' })
    expect(isCouldntCheckRow(cluster as never)).toBe(false)
    expect((await rowFor(ok([...many('ec2', 10), cluster], { monitored: 10, healthy: 10, ...DELETED }))).text)
      .toBe('10 resources monitored · EC2 (10): status checks passing · 1 deleted')
  })

  it('beside resources checked with no result: "No check results yet", not "Couldn\'t check"', async () => {
    expect((await rowFor(ok([...many('ebs', 2, { status: 'unknown' }), eksRow('DELETING')], { monitored: 2, ...DELETED }))).text).toBe(NO_RESULTS)
  })

  it('an active cluster with no health data is still named', async () => {
    const cluster = eksRow('ACTIVE')
    expect(isCouldntCheckRow(cluster as never)).toBe(true)
    expect((await rowFor(ok([svc('ec2', 0), cluster], { healthy: 1 }))).text)
      .toBe("2 resources monitored · EC2: status checks passing · EKS: couldn't check · 1 undetermined")
  })
})

it('"Couldn\'t check" needs the summary to count something undetermined: a failed row alone never decides it (review L-1)', async () => {
  expect((await rowFor(ok([svc('lambda', 0, failed())], { total: 1, monitored: 0 }))).text).toBe(NO_RESULTS)
})

describe('the account lookup itself failed: the endpoint\'s 500 (R2)', () => {
  it('"Could not be retrieved", no chip, one request and no retry', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ success: false, error: 'Failed to fetch CloudWatch metrics' }) }))
      vi.stubGlobal('fetch', fetchMock)
      const { result, rerender } = renderHook(() => useResourceChecks(true, 'org-1'))
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(monitoringRowParts(resourceChecksView(result.current))).toEqual({ text: 'Could not be retrieved', chip: null })
      rerender()
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000) })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally { vi.useRealTimers() }
  })
})
