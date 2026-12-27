/**
 * GET /api/cloudwatch/metrics (F1): `checkResults`, the whole fleet's results by type, is sent only when a
 * counted resource couldn't be checked and the page holds part of the fleet. Every other success body is
 * exactly the legacy one, compared here as raw JSON text.
 *
 * No database: authentication and the pool are mocked, and the sweep's result is given. Placeholders only.
 */
jest.mock('../../middleware/auth.middleware', () => ({
  authenticateToken: (req: any, _res: any, next: () => void) => { req.user = { organizationId: 'org-1', role: 'owner' }; next() },
}))
jest.mock('../../config/database', () => ({ pool: { query: jest.fn(async () => { throw new Error('no database in this test') }) } }))

import express from 'express'
import http from 'http'
import cloudwatchRoutes from '../cloudwatch.routes'
import { cloudWatchService, fleetHealthOf, type CloudWatchServiceHealth } from '../../services/cloudwatch.service'
import { paginateServices } from '../../services/cloudwatch-pagination.util'
import * as accountsRepository from '../../repositories/aws-accounts.repository'

let server: http.Server
let baseUrl: string
beforeAll(async () => {
  const app = express()
  app.use('/api/cloudwatch', cloudwatchRoutes)
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/cloudwatch/metrics`
})
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))
beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => jest.restoreAllMocks())

let n = 0
const row = (resourceType: CloudWatchServiceHealth['resourceType'], extra: Partial<CloudWatchServiceHealth> = {}): CloudWatchServiceHealth => {
  n += 1
  const id = String(n).padStart(4, '0')
  return {
    resourceId: `${resourceType}-${id}`, resourceDbId: id, resourceSortName: `${resourceType}-${id}`, name: `${resourceType}-${id}`, description: '', resourceType,
    status: 'healthy', uptime: resourceType === 'ec2' ? 100 : null, responseTimeMs: null, errorRate: null, critical: false, monitored: true, ...extra,
  }
}
const many = (count: number, ...args: Parameters<typeof row>) => Array.from({ length: count }, () => row(...args))
const FAILED: Partial<CloudWatchServiceHealth> = { status: 'unknown', uptime: null, checkOutcome: 'check_failed', checkFailure: 'query_failed' }

/** The sweep's result for a fleet; the route reads nothing else. */
function sweepOf(services: CloudWatchServiceHealth[]) {
  const metrics = { accountId: '111122223333', region: 'us-east-1', ...fleetHealthOf(services, 'us-east-1'), services, capturedAt: '2026-12-22T00:00:00.000Z', multiRegionEffective: false }
  jest.spyOn(cloudWatchService, 'getMetrics').mockResolvedValue({ ...metrics, observability: { internal: true } } as any)
  return metrics
}
/** The body the route sent before this field existed. */
const legacyText = (metrics: ReturnType<typeof sweepOf>, pageSize = 25) =>
  JSON.stringify({ success: true, data: { ...metrics, ...paginateServices(metrics.services, null, pageSize) }, connected: true })
const getText = async (query = '') => (await fetch(`${baseUrl}${query}`)).text()

describe('checkResults is sent', () => {
  it('every check failing, 40 resources: the whole fleet, not the page', async () => {
    const metrics = sweepOf([...many(30, 'ec2', FAILED), ...many(10, 'lambda', FAILED)])
    const { data } = JSON.parse(await getText())
    expect(data.pagination).toMatchObject({ shown: 25, total: 40, hasMore: true })
    expect(data.healthSummary).toMatchObject({ total: 40, monitored: 40, healthy: 0 })
    expect(data.checkResults).toEqual([
      { resourceType: 'ec2', status: 'unknown', monitored: true, hasUptime: false, couldntCheck: true, count: 30 },
      { resourceType: 'lambda', status: 'unknown', monitored: true, hasUptime: false, couldntCheck: true, count: 10 },
    ])
    // Additive: without the field the body is the legacy one, byte for byte.
    const { checkResults: _checkResults, ...rest } = data
    expect(JSON.stringify({ success: true, data: rest, connected: true })).toBe(legacyText(metrics))
  })

  it('failures only beyond the first page, and the same tally on every page', async () => {
    sweepOf([...many(30, 'ec2'), ...many(5, 'lambda', FAILED)])
    const first = JSON.parse(await getText()).data
    expect(first.services.some((s: any) => s.checkOutcome)).toBe(false)
    expect(first.checkResults.map((t: any) => [t.resourceType, t.couldntCheck, t.count])).toEqual([['ec2', false, 30], ['lambda', true, 5]])
    const second = JSON.parse(await getText(`?cursor=${encodeURIComponent(first.pagination.cursor)}`)).data
    expect(second.checkResults).toEqual(first.checkResults)
  })

  it('tallies add up to the counted fleet; rows in another region or account are left out', async () => {
    const metrics = sweepOf([
      ...many(20, 'ec2'), ...many(3, 'ec2', FAILED), row('ec2', { ...FAILED, countedOnDashboard: false }),
      ...many(4, 'lambda', { status: 'degraded' }), ...many(6, 'lambda', { status: 'unknown', monitored: false }),
      row('ecs', { status: 'unknown', monitored: false, ecs: { state: 'couldnt_check', stateReason: 'api_error' } as any }),
      row('eks', { status: 'unknown', monitored: false, eks: { lifecycle: null, health: 'couldnt_check', severity: null } as any }),
    ])
    const { checkResults } = JSON.parse(await getText()).data
    expect(checkResults.reduce((sum: number, t: any) => sum + t.count, 0)).toBe(metrics.healthSummary.total)
    expect(checkResults.filter((t: any) => t.couldntCheck).map((t: any) => [t.resourceType, t.count])).toEqual([['ec2', 3], ['ecs', 1], ['eks', 1]])
  })
})

describe('the body is the legacy one, byte for byte', () => {
  it.each<[string, () => CloudWatchServiceHealth[]]>([
    ['60 resources, every check successful', () => [...many(40, 'ec2'), ...many(20, 'lambda', { status: 'degraded' })]],
    ['60 resources, some with no telemetry or no result', () => [...many(40, 'ec2'), ...many(10, 'lambda', { status: 'unknown', monitored: false }), ...many(10, 'ebs', { status: 'unknown' })]],
    ['60 resources, the only failed one not counted here', () => [...many(59, 'ec2'), row('lambda', { ...FAILED, countedOnDashboard: false })]],
    ['25 resources with failures: every row is on the page', () => [...many(20, 'ec2'), ...many(5, 'lambda', FAILED)]],
    ['nothing found', () => []],
  ])('%s', async (_label, services) => {
    const metrics = sweepOf(services())
    expect(await getText()).toBe(legacyText(metrics))
  })
})

it('no metrics: a failing account lookup is the only 500; the two answers it can give are 200', async () => {
  jest.spyOn(cloudWatchService, 'getMetrics').mockResolvedValue(null)
  const count = jest.spyOn(accountsRepository, 'countEligibleAwsAccounts')
  const answer = async () => { const res = await fetch(baseUrl); return [res.status, await res.text()] }
  count.mockResolvedValueOnce(0)
  expect(await answer()).toEqual([200, '{"success":true,"data":null,"connected":false}'])
  count.mockResolvedValueOnce(1)
  expect(await answer()).toEqual([200, '{"success":true,"data":null,"connected":false,"reason":"connection_failed"}'])
  count.mockRejectedValueOnce(new Error('synthetic'))
  expect(await answer()).toEqual([500, '{"success":false,"error":"Failed to fetch CloudWatch metrics"}'])
})
