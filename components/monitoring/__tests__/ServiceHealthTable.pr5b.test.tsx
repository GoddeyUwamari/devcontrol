/**
 * Multi-region PR-5b (locked mock board 0; lock record N-2, N-3): the Monitoring page's Resource Checks table and the
 * Dashboard's Monitoring row, from the backend's explicit per-row outcomes.
 *   not checked   badge AND status-dot tooltip = Operational Health's label, "{label} · {reason}" (U+00B7), from the row's
 *                 region and from_earlier_scan, the home region and multi_region_effective; never "No telemetry".
 *   check failed  "Undetermined"; dot tooltip = OH's reason, worst first; answered figures kept; never "No telemetry".
 *   answered, no datapoints  unchanged: "No telemetry received" and its tooltip.
 *   counts        7 monitored = 2 healthy + 1 attention + 4 undetermined; chip "1 need attention", warning.
 * Synthetic identifiers only.
 */
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { ServiceHealthTable, checkFailedReason, checkResultLabel, notCheckedLabel, NO_TELEMETRY_TOOLTIP } from '../ServiceHealthTable'
import { mapServiceRow } from '@/lib/resource-checks'
import { resourceChecksView } from '@/components/dashboard/resource-checks-section'
import { monitoringRowParts } from '@/app/(app)/dashboard/acrossDevControl'
import { notCheckedView } from '@/app/(app)/admin/monitoring/operational-health/resourceTableModel'

const HOME = 'us-east-1'
const EU = 'eu-west-1'

function wire(overrides: Record<string, unknown>) {
  return {
    resourceId: 'r', name: 'r', description: 'EC2', resourceType: 'ec2', status: 'healthy', uptime: 100, responseTimeMs: null, errorRate: null,
    critical: false, monitored: true, ...overrides,
  }
}
const placeholder = (name: string, region: string | null, extra: Record<string, unknown> = {}) =>
  wire({ name, resourceId: name, status: 'unknown', uptime: null, monitored: false, region, countedOnDashboard: false, checkOutcome: 'not_checked', ...extra })
const failed = (name: string, checkFailure: string, extra: Record<string, unknown> = {}) =>
  wire({ name, resourceId: name, status: 'unknown', uptime: null, monitored: true, checkOutcome: 'check_failed', checkFailure, ...extra })

/** A row of the table (its outer `px-6 py-4` block) and its status dot. */
const rowOf = (name: string) => screen.getByText(name, { selector: 'h4' }).closest('div.px-6.py-4') as HTMLElement
const dotOf = (name: string) => rowOf(name).querySelector('div.w-3.h-3') as HTMLElement

describe('mapServiceRow keeps the outcome fields (M-3)', () => {
  it('region, from_earlier_scan, checkOutcome and checkFailure pass through as sent', () => {
    expect(mapServiceRow(placeholder('eu-web', EU, { from_earlier_scan: true }))).toMatchObject({ region: EU, from_earlier_scan: true, checkOutcome: 'not_checked' })
    expect(mapServiceRow(placeholder('blank', null))).toMatchObject({ region: null, checkOutcome: 'not_checked' })
    expect(mapServiceRow(failed('api-alb', 'access_denied'))).toMatchObject({ checkOutcome: 'check_failed', checkFailure: 'access_denied' })
  })

  it('never invents one: absent stays absent; unknown values and a failure on a non-failed row are dropped', () => {
    const plain = mapServiceRow(wire({}))
    for (const key of ['region', 'from_earlier_scan', 'checkOutcome', 'checkFailure']) expect(plain).not.toHaveProperty(key)
    expect(mapServiceRow(wire({ checkOutcome: 'something_else', checkFailure: 'access_denied', from_earlier_scan: 'yes' }))).not.toHaveProperty('checkOutcome')
    expect(mapServiceRow(wire({ checkOutcome: 'something_else', checkFailure: 'access_denied' }))).not.toHaveProperty('checkFailure')
    expect(mapServiceRow(wire({ checkOutcome: 'not_checked', checkFailure: 'throttled' }))).not.toHaveProperty('checkFailure')
    expect(mapServiceRow(wire({ checkOutcome: 'check_failed', checkFailure: 'timeout' }))).not.toHaveProperty('checkFailure')
  })
})

describe('the four PR-5a not-checked labels (lock record N-2)', () => {
  const cases: Array<[string, ReturnType<typeof placeholder>, boolean | undefined, string]> = [
    ['OFF, from an earlier scan', placeholder('a', EU, { from_earlier_scan: true }), false, 'Not checked · In eu-west-1, outside us-east-1 · from an earlier scan'],
    ['OFF, in scope', placeholder('b', EU), false, 'Not checked · In eu-west-1, outside us-east-1'],
    ['ON', placeholder('c', EU), true, 'Not checked yet · In eu-west-1, outside us-east-1'],
    ['no region recorded (ON)', placeholder('d', null), true, 'Not checked · Region not recorded'],
    ['no region recorded (OFF, empty)', placeholder('e', ''), false, 'Not checked · Region not recorded'],
  ]
  it.each(cases)('%s', (_label, row, effective, text) => {
    const service = mapServiceRow(row)
    expect(notCheckedLabel(service, HOME, effective)).toBe(text)
    // The middle dot is U+00B7.
    expect(text.match(/ · /g)?.length).toBeGreaterThanOrEqual(1)
    // The same rule Operational Health uses.
    const view = notCheckedView(service, HOME, effective)
    expect(text).toBe(`${view.label} · ${view.reason}`)
  })

  it('badge and status-dot tooltip are the label; never "No telemetry received" or its tooltip', () => {
    const services = cases.map(([, row]) => mapServiceRow(row))
    render(<ServiceHealthTable services={services} rangeLabel="1h" homeRegion={HOME} multiRegionEffective={false} />)
    const a = within(rowOf('a'))
    expect(a.getByTestId('not-checked')).toHaveTextContent('Not checked · In eu-west-1, outside us-east-1 · from an earlier scan')
    expect(dotOf('a')).toHaveAttribute('title', 'Not checked · In eu-west-1, outside us-east-1 · from an earlier scan')
    expect(dotOf('d')).toHaveAttribute('title', 'Not checked · Region not recorded')
    expect(screen.queryByText('No telemetry received')).toBeNull()
    expect(document.querySelector(`[title="${NO_TELEMETRY_TOOLTIP}"]`)).toBeNull()
    expect(screen.queryByTestId('check-result')).toBeNull()
  })

  it('an older server or caller with no home region: the bare label, never a wrong region', () => {
    expect(notCheckedLabel(mapServiceRow(placeholder('x', EU)), undefined, false)).toBe('Not checked')
    expect(notCheckedLabel(mapServiceRow(placeholder('x', EU)), null, true)).toBe('Not checked yet')
    expect(notCheckedLabel(mapServiceRow(wire({})), HOME, true)).toBeNull()
  })
})

describe('failed rows: Undetermined, OH\'s reason in the dot tooltip, answered figures kept (N-3)', () => {
  it('strings and priority', () => {
    expect(checkFailedReason({ checkOutcome: 'check_failed', checkFailure: 'access_denied' })).toBe("Couldn't check: access denied")
    expect(checkFailedReason({ checkOutcome: 'check_failed', checkFailure: 'throttled' })).toBe("Couldn't check: AWS throttled the request")
    expect(checkFailedReason({ checkOutcome: 'check_failed', checkFailure: 'query_failed' })).toBe("Couldn't check: the query failed")
    expect(checkFailedReason({ checkOutcome: 'check_failed' })).toBe("Couldn't check: the query failed")
    expect(checkFailedReason({ checkOutcome: 'not_checked', checkFailure: 'throttled' })).toBeNull()
    expect(checkFailedReason({})).toBeNull()
    for (const f of ['access_denied', 'throttled', 'query_failed'] as const) expect(checkFailedReason({ checkOutcome: 'check_failed', checkFailure: f })).not.toMatch(/[‘’]/)
  })

  it('the table: "Undetermined", the reason on the dot only, figures from answered queries, no "No telemetry"', () => {
    const services = [
      failed('edge-alb', 'throttled', { resourceType: 'load-balancer', responseTimeMs: 120, metrics: [{ label: 'Requests/min', value: 90 }] }),
      failed('api-alb', 'access_denied', { resourceType: 'load-balancer', errorRate: 0.4, metrics: [{ label: 'Error rate', value: 0.4, unit: '%' }] }),
      failed('checkout-handler', 'query_failed', { resourceType: 'lambda', responseTimeMs: 85, metrics: [{ label: 'Invocations', value: 1240 }] }),
      // A failed row the evaluator could not count as monitored still never reads "no telemetry".
      failed('nightly-report', 'query_failed', { resourceType: 'lambda', monitored: false }),
      wire({ name: 'batch-import', resourceId: 'batch-import', resourceType: 'lambda', status: 'unknown', uptime: null, monitored: false }),
    ].map(mapServiceRow)
    render(<ServiceHealthTable services={services} rangeLabel="1h" homeRegion={HOME} multiRegionEffective={false} />)
    for (const name of ['edge-alb', 'api-alb', 'checkout-handler', 'nightly-report']) {
      expect(within(rowOf(name)).getByTestId('check-result')).toHaveTextContent('Undetermined')
      expect(within(rowOf(name)).queryByText('No telemetry received')).toBeNull()
    }
    expect(dotOf('edge-alb')).toHaveAttribute('title', "Couldn't check: AWS throttled the request")
    expect(dotOf('api-alb')).toHaveAttribute('title', "Couldn't check: access denied")
    expect(dotOf('checkout-handler')).toHaveAttribute('title', "Couldn't check: the query failed")
    expect(dotOf('nightly-report')).toHaveAttribute('title', "Couldn't check: the query failed")
    expect(rowOf('edge-alb').textContent).toContain('120ms')
    expect(rowOf('api-alb').textContent).toContain('0.4%')
    // Answered with no datapoints: unchanged.
    expect(within(rowOf('batch-import')).getByText('No telemetry received')).toBeInTheDocument()
    expect(dotOf('batch-import')).toHaveAttribute('title', NO_TELEMETRY_TOOLTIP)
  })

  it('checkResultLabel reads the explicit outcome first', () => {
    expect(checkResultLabel({ status: 'healthy', monitored: true, resourceType: 'ec2', uptime: '100%', checkOutcome: 'check_failed' })).toBe('Undetermined')
    expect(checkResultLabel({ status: 'unknown', monitored: false, resourceType: 'ec2', uptime: 'N/A', checkOutcome: 'not_checked' })).toBeNull()
  })
})

describe('final truth fix: EBS and Aurora lookup failures read "Undetermined" with the existing reason, never "No telemetry"', () => {
  // Rows as evaluateEbsVolumes / evaluateAuroraClusters now send them (reason null, monitored true, the outcome fields).
  const lookupFailed = (name: string, type: 'ebs' | 'aurora', checkFailure: string) =>
    failed(name, checkFailure, { resourceType: type, description: type === 'ebs' ? 'EBS · gp3' : 'Aurora cluster', reason: null, critical: type === 'aurora' })
  const cases = [
    ['vol-denied', 'ebs', 'access_denied', "Couldn't check: access denied"],
    ['vol-throttled', 'ebs', 'throttled', "Couldn't check: AWS throttled the request"],
    ['vol-broken', 'ebs', 'query_failed', "Couldn't check: the query failed"],
    ['db-denied', 'aurora', 'access_denied', "Couldn't check: access denied"],
    ['db-throttled', 'aurora', 'throttled', "Couldn't check: AWS throttled the request"],
    ['db-broken', 'aurora', 'query_failed', "Couldn't check: the query failed"],
  ] as const

  it('mapServiceRow keeps the explicit outcome for both types', () => {
    for (const [name, type, failure] of cases) {
      expect(mapServiceRow(lookupFailed(name, type, failure))).toMatchObject({ resourceType: type, checkOutcome: 'check_failed', checkFailure: failure, monitored: true })
    }
  })

  it('badge "Undetermined" and the existing tooltip per failure class; answered no-data rows unchanged', () => {
    const services = [
      ...cases.map(([name, type, failure]) => lookupFailed(name, type, failure)),
      // Successful lookups with no applicable telemetry: still "No telemetry received".
      wire({ name: 'vol-quiet', resourceId: 'vol-quiet', resourceType: 'ebs', description: 'EBS · gp3', status: 'unknown', uptime: null, monitored: false, reason: 'No volume status check data available for this volume' }),
      wire({ name: 'db-gone', resourceId: 'db-gone', resourceType: 'aurora', description: 'Aurora cluster', status: 'unknown', uptime: null, monitored: false, reason: "Cluster not found in this evaluation cycle's DescribeDBClusters result" }),
    ].map(mapServiceRow)
    render(<ServiceHealthTable services={services} rangeLabel="1h" homeRegion={HOME} multiRegionEffective={false} />)
    for (const [name, , , tooltip] of cases) {
      expect(within(rowOf(name)).getByTestId('check-result')).toHaveTextContent('Undetermined')
      expect(within(rowOf(name)).queryByText('No telemetry received')).toBeNull()
      expect(dotOf(name)).toHaveAttribute('title', tooltip)
    }
    for (const name of ['vol-quiet', 'db-gone']) {
      expect(within(rowOf(name)).getByText('No telemetry received')).toBeInTheDocument()
      expect(dotOf(name)).toHaveAttribute('title', NO_TELEMETRY_TOOLTIP)
      expect(within(rowOf(name)).queryByTestId('check-result')).toBeNull()
    }
  })
})

describe('§3.4 the Dashboard Monitoring row: 7 = 2 + 1 + 4, chip "1 need attention" in warning tone', () => {
  const services = [
    wire({ name: 'web-1' }), wire({ name: 'orders', resourceType: 'dynamodb', uptime: null }),
    wire({ name: 'slow-alb', resourceType: 'load-balancer', status: 'degraded', uptime: null, responseTimeMs: 740 }),
    failed('edge-alb', 'throttled', { resourceType: 'load-balancer' }), failed('api-alb', 'access_denied', { resourceType: 'load-balancer' }),
    failed('checkout-handler', 'query_failed', { resourceType: 'lambda' }), failed('cdn', 'throttled', { resourceType: 'cloudfront' }),
    wire({ name: 'batch-import', resourceType: 'lambda', status: 'unknown', uptime: null, monitored: false }),
    placeholder('eu-web', EU, { from_earlier_scan: true }), placeholder('blank-web', null),
  ]
  const summary = { total: 8, monitored: 7, healthy: 2, degraded: 1, critical: 0, down: 0 }
  const view = resourceChecksView({ status: 'ok', data: { healthSummary: summary, systemStatus: 'degraded', services, pagination: { shown: services.length, total: services.length, hasMore: false, cursor: null }, capturedAt: null, multiRegionEffective: false, region: HOME } } as never)

  it('the undetermined count is shown; the chip is amber at 1, green only at 0', () => {
    const parts = monitoringRowParts(view)
    expect(parts.text).toMatch(/^7 resources monitored · /)
    expect(parts.text).toContain('4 undetermined')
    expect(parts.chip).toEqual({ label: '1 need attention', tone: 'warning' })
    const zero = monitoringRowParts(resourceChecksView({ status: 'ok', data: { healthSummary: { ...summary, degraded: 0, healthy: 3 }, systemStatus: 'healthy', services, pagination: { shown: services.length, total: services.length, hasMore: false, cursor: null }, capturedAt: null } } as never))
    expect(zero.chip).toEqual({ label: '0 need attention', tone: 'success' })
  })
})
