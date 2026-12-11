/**
 * Multi-region PR-5b: Services Intelligence and the AI's resource health read a failed required CloudWatch check
 * (checkOutcome 'check_failed') as undetermined: never passing, never failing, never "no telemetry". Pure, synthetic.
 */
import type { CloudWatchServiceHealth } from '../cloudwatch.service'
import { resourceHealthFrom } from '../resource-health'
import { isCheckFailedRow, isCouldntCheckRow } from '../couldnt-check-row'

const EVALUATION = { capturedAt: '2026-01-02T03:00:00.000Z' }

function row(type: CloudWatchServiceHealth['resourceType'], overrides: Partial<CloudWatchServiceHealth> = {}): CloudWatchServiceHealth {
  return {
    resourceId: `synthetic-${type}`, resourceDbId: '40000000-0000-4000-8000-000000000001', resourceSortName: null, name: `synthetic-${type}`,
    description: 'synthetic', resourceType: type, status: 'unknown', uptime: null, responseTimeMs: null, errorRate: null, critical: false,
    monitored: true, checkOutcome: 'check_failed', checkFailure: 'throttled', ...overrides,
  }
}

const subject = (type: string) => ({ type, lifecycleState: type === 'ec2' ? 'running' : 'active', metadataType: type === 'load-balancer' ? 'application' : null })

describe('PR-5b: a failed required check in resource health', () => {
  it.each(['ec2', 'lambda', 'load-balancer', 'dynamodb', 'cloudfront', 'aurora'] as const)('%s: undetermined, never no_telemetry', (type) => {
    const health = resourceHealthFrom(subject(type), EVALUATION, row(type))
    expect(health.state).toBe('no_signal')
    expect(health.reasons).toEqual([{ kind: 'undetermined' }])
    expect(health.checks.map((c) => c.result)).toEqual(['undetermined'])
  })

  it('read before `monitored`: a failed row with monitored false is still undetermined, not no_telemetry', () => {
    const health = resourceHealthFrom(subject('lambda'), EVALUATION, row('lambda', { monitored: false }))
    expect(health.reasons).toEqual([{ kind: 'undetermined' }])
  })

  it('a failed EC2 check is the status check\'s, never the CPU threshold\'s', () => {
    const health = resourceHealthFrom(subject('ec2'), EVALUATION, row('ec2'))
    expect(health.checks.map((c) => c.name)).toEqual(['ec2_status_check'])
    // Unchanged: an answered EC2 row with no uptime still came from the CPU threshold.
    const cpu = resourceHealthFrom(subject('ec2'), EVALUATION, row('ec2', { status: 'healthy', checkOutcome: undefined, checkFailure: undefined }))
    expect(cpu.checks.map((c) => c.name)).toEqual(['ec2_cpu_threshold'])
  })

  it('a not-checked placeholder is not a failure (it never reaches this mapping as counted)', () => {
    expect(isCheckFailedRow(row('ec2', { checkOutcome: 'not_checked', monitored: false }))).toBe(false)
    expect(isCouldntCheckRow(row('ec2', { checkOutcome: 'not_checked', monitored: false, checkFailure: undefined }))).toBe(false)
  })

  it('an answered-empty row stays no_telemetry', () => {
    const health = resourceHealthFrom(subject('lambda'), EVALUATION, row('lambda', { monitored: false, checkOutcome: undefined, checkFailure: undefined }))
    expect(health.reasons).toEqual([{ kind: 'no_telemetry' }])
  })
})
