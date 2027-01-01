/**
 * Multi-region PR-5b, founder D14: the Operational Health sweep's and the SLO checks' CloudWatch clients make ONE
 * attempt per request; nothing else changes. Proven on the EFFECTIVE configuration the SDK resolves (client
 * config.maxAttempts()), by counting attempts against a failing request handler, and by a static guard on the call
 * sites. No AWS call is made: synthetic credentials, and every request is answered by an in-test handler.
 * AWS_MAX_ATTEMPTS is set only inside a test to a synthetic value, restored after, and never printed.
 */
import fs from 'fs'
import path from 'path'
import { AWSClientFactory, MONITORING_CLOUDWATCH_MAX_ATTEMPTS } from '../aws-client-factory.service'
import { MONITORING_CLIENT_OPTIONS } from '../cloudwatch.service'
import { GetMetricDataCommand } from '@aws-sdk/client-cloudwatch'

const CREDS = { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key', sessionToken: 'test-session-token' }
const HOME = 'us-east-1'

async function effectiveMaxAttempts(client: any): Promise<number> {
  return await client.config.maxAttempts()
}

/** The client's attempts at one request whose every attempt fails with a retryable transient error. */
async function attemptsFor(client: any): Promise<number> {
  let attempts = 0
  client.config.requestHandler = {
    handle: async () => {
      attempts += 1
      throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError', code: 'ECONNRESET', $metadata: {} })
    },
    destroy: () => {},
  }
  await expect(
    client.send(new GetMetricDataCommand({ MetricDataQueries: [], StartTime: new Date(0), EndTime: new Date(1000) }))
  ).rejects.toThrow()
  return attempts
}

describe('D14: the monitoring option', () => {
  const saved = process.env.AWS_MAX_ATTEMPTS
  afterEach(() => {
    if (saved === undefined) delete process.env.AWS_MAX_ATTEMPTS
    else process.env.AWS_MAX_ATTEMPTS = saved
  })

  it('the constant is 1 and the services\' option names it', () => {
    expect(MONITORING_CLOUDWATCH_MAX_ATTEMPTS).toBe(1)
    expect(MONITORING_CLIENT_OPTIONS).toEqual({ cloudWatchUse: 'monitoring' })
    expect(Object.isFrozen(MONITORING_CLIENT_OPTIONS)).toBe(true)
  })

  it('effective maxAttempts is 1 on the home and every regional CloudWatch client, even with AWS_MAX_ATTEMPTS set', async () => {
    process.env.AWS_MAX_ATTEMPTS = '7'
    const clients = AWSClientFactory.buildClients(HOME, CREDS, undefined, MONITORING_CLIENT_OPTIONS)
    expect(await effectiveMaxAttempts(clients.cloudWatch)).toBe(1)
    expect(await effectiveMaxAttempts(clients.getCloudWatchClientForRegion('eu-west-1'))).toBe(1)
    expect(await effectiveMaxAttempts(clients.getCloudWatchClientForRegion('ap-south-1'))).toBe(1)
  })

  it('every other client in the monitoring set is unchanged: it resolves exactly what the default set resolves', async () => {
    for (const env of [undefined, '7']) {
      if (env === undefined) delete process.env.AWS_MAX_ATTEMPTS
      else process.env.AWS_MAX_ATTEMPTS = env
      const monitoring = AWSClientFactory.buildClients(HOME, CREDS, undefined, MONITORING_CLIENT_OPTIONS) as any
      const plain = AWSClientFactory.buildClients(HOME, CREDS, undefined) as any
      const keys = Object.keys(plain).filter((k) => k !== 'cloudWatch' && plain[k] && typeof plain[k] === 'object' && plain[k].config && typeof plain[k].config.maxAttempts === 'function')
      expect(keys.length).toBeGreaterThan(15)
      for (const key of keys) {
        expect([key, await effectiveMaxAttempts(monitoring[key])]).toEqual([key, await effectiveMaxAttempts(plain[key])])
        expect([key, await effectiveMaxAttempts(monitoring[key])]).not.toEqual([key, 1])
      }
      for (const factory of ['getRDSClientForRegion', 'getECSClientForRegion', 'getEKSClientForRegion', 'getDynamoDBClientForRegion', 'getApplicationAutoScalingClientForRegion']) {
        expect([factory, await effectiveMaxAttempts(monitoring[factory]('eu-west-1'))]).toEqual([factory, await effectiveMaxAttempts(plain[factory]('eu-west-1'))])
      }
    }
  })

  it('without the option the CloudWatch clients are unchanged: the SDK default (3), and AWS_MAX_ATTEMPTS still applies', async () => {
    delete process.env.AWS_MAX_ATTEMPTS
    const plain = AWSClientFactory.buildClients(HOME, CREDS, undefined)
    expect(await effectiveMaxAttempts(plain.cloudWatch)).toBe(3)
    expect(await effectiveMaxAttempts(plain.getCloudWatchClientForRegion('eu-west-1'))).toBe(3)
    process.env.AWS_MAX_ATTEMPTS = '7'
    expect(await effectiveMaxAttempts(AWSClientFactory.buildClients(HOME, CREDS, undefined).cloudWatch)).toBe(7)
  })

  it('observed: one attempt with the option, the SDK default without it', async () => {
    delete process.env.AWS_MAX_ATTEMPTS
    const monitoring = AWSClientFactory.buildClients(HOME, CREDS, undefined, MONITORING_CLIENT_OPTIONS)
    expect(await attemptsFor(monitoring.cloudWatch)).toBe(1)
    expect(await attemptsFor(monitoring.getCloudWatchClientForRegion('eu-west-1'))).toBe(1)
    expect(await attemptsFor(AWSClientFactory.buildClients(HOME, CREDS, undefined).cloudWatch)).toBe(3)
  }, 30000)
})

describe('D14: only the sweep and the SLO check pass the option; no application retry wraps them', () => {
  const SRC = path.resolve(__dirname, '..', '..')
  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sourceFiles(full)
      return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full] : []
    })
  }
  const files = sourceFiles(SRC).map((f) => ({ rel: path.relative(SRC, f), text: fs.readFileSync(f, 'utf8') }))
  const CLOUDWATCH = files.find((f) => f.rel === path.join('services', 'cloudwatch.service.ts'))!.text

  it('the option is named only in the factory (definition) and cloudwatch.service.ts', () => {
    const naming = files.filter((f) => /cloudWatchUse|MONITORING_CLIENT_OPTIONS|MONITORING_CLOUDWATCH_MAX_ATTEMPTS/.test(f.text)).map((f) => f.rel).sort()
    expect(naming).toEqual([path.join('services', 'aws-client-factory.service.ts'), path.join('services', 'cloudwatch.service.ts')].sort())
  })

  it('cloudwatch.service.ts passes it at exactly two createClients() calls: the sweep and the SLO check', () => {
    const calls = CLOUDWATCH.match(/AWSClientFactory\.createClients\([^)]*\)/g) ?? []
    expect(calls).toEqual(['AWSClientFactory.createClients(organizationId, MONITORING_CLIENT_OPTIONS)', 'AWSClientFactory.createClients(organizationId, MONITORING_CLIENT_OPTIONS)'])
    const computeMetrics = CLOUDWATCH.slice(CLOUDWATCH.indexOf('private async computeMetrics('))
    const sloPath = CLOUDWATCH.slice(CLOUDWATCH.indexOf('async evaluateResourceForSlo('))
    expect(computeMetrics.indexOf('createClients(organizationId, MONITORING_CLIENT_OPTIONS)')).toBeGreaterThan(-1)
    expect(sloPath.indexOf('createClients(organizationId, MONITORING_CLIENT_OPTIONS)')).toBeGreaterThan(-1)
  })

  it('every other createClients() caller passes no option', () => {
    const others = files.filter((f) => f.rel !== path.join('services', 'cloudwatch.service.ts'))
      .flatMap((f) => (f.text.match(/\.createClients\([^)]*\)/g) ?? []).map((call) => `${f.rel}: ${call}`))
    expect(others.length).toBeGreaterThan(0)
    // C4b-on ON-1: the scan's two calls (the analyze route's scan, the discovery scan's context) pass
    // their own option, { computeOptimizer: true }, never the monitoring one; no other call does.
    const SCAN_OPTION = /\.createClients\(organizationId, \{ computeOptimizer: true \}\)$/
    expect(others.filter((call) => SCAN_OPTION.test(call)).sort()).toEqual([
      `${path.join('services', 'cost-optimization.service.ts')}: .createClients(organizationId, { computeOptimizer: true })`,
      `${path.join('services', 'scan-context.ts')}: .createClients(organizationId, { computeOptimizer: true })`,
    ].sort())
    // Auto-Remediation PR-2 (review M-1): its one call passes only a signal that cancels the AssumeRole at the read time limit.
    const CANCEL_OPTION = /\.createClients\(organizationId, \{ abortSignal \}\)$/
    expect(others.filter((call) => CANCEL_OPTION.test(call))).toEqual([`${path.join('services', 'remediation-approvals', 'service.ts')}: .createClients(organizationId, { abortSignal })`])
    // A comment may name createClients(); no call anywhere else has a second (options) argument.
    for (const call of others.filter((c) => !SCAN_OPTION.test(c) && !CANCEL_OPTION.test(c))) expect(call).not.toMatch(/\.createClients\([^)]*,[^)]*\)$/)
    expect(others.filter((call) => /\.createClients\(organizationId\)$/.test(call)).length).toBeGreaterThan(3)
  })

  it('no application-level retry wraps the sweep or SLO CloudWatch calls', () => {
    expect(CLOUDWATCH).not.toMatch(/\b(callWithPolicy|withCallPolicy|withCallPolicyOnClients)\b/)
    const util = files.find((f) => f.rel === path.join('services', 'cloudwatch-metric-batch.util.ts'))!.text
    expect(util).not.toMatch(/\b(callWithPolicy|withCallPolicy|withCallPolicyOnClients)\b/)
  })
})
