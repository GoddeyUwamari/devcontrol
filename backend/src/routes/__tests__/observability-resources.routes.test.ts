/**
 * GET /api/observability/resources (OB2): every state the contract defines,
 * for a real mixed fleet in Postgres with fake AWS clients; the per-type
 * summary reconciling over the whole fleet on every page; the page-level
 * states (not connected, more than one account, a connection that can't be
 * used); and that the organization is always the caller's.
 *
 * Auth is real (authService.verifyToken stubbed to a fixed payload), as in
 * cloudwatch-metrics-pagination.test.ts. Placeholders only.
 */
import express from 'express'
import fs from 'fs'
import path from 'path'
import http from 'http'
import { Pool } from 'pg'
import observabilityResourcesRoutes from '../observability-resources.routes'
import cloudwatchRoutes from '../cloudwatch.routes'
import observabilityRoutes from '../observability.routes'
import { authService } from '../../services/auth.service'
import { AWSClientFactory } from '../../services/aws-client-factory.service'
import awsCostService from '../../services/aws-cost.service'
import { PlatformAwsCredentialsUnavailableError, PLATFORM_AWS_UNAVAILABLE_MESSAGE } from '../../services/platform-sts'
import { ensureSharedFixtureTable } from './shared-fixture-tables'
import * as accountsRepository from '../../repositories/aws-accounts.repository'
import { AwsAccountAmbiguousError } from '../../repositories/aws-accounts.repository'
import {
  DATAPOINT_AT,
  deleteFleetOrgs,
  fakeClients,
  insertFleetOrg,
  mixedFleet,
  mixedMetrics,
  randomAccountId,
  REGION,
} from './observability-fleet-fixture'
import { NOT_BROKEN, assumeRoleFailure, brokenConnectionError, codedText } from '../../__tests__/helpers/aws-connection-errors'

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  }
}

const pool = new Pool(dbConfig())
const createdOrgIds: string[] = []
const createdUserIds: string[] = []
let server: http.Server
let baseUrl: string

beforeAll(async () => {
  const app = express()
  app.use(express.json())
  // As server.ts mounts them (/api/system serves the shared observability router only).
  app.use('/api/observability', observabilityRoutes)
  app.use('/api/observability', observabilityResourcesRoutes)
  app.use('/api/system', observabilityRoutes)
  app.use('/api/cloudwatch', cloudwatchRoutes)
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const address = server.address()
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api`
  await ensureSharedFixtureTable(pool, 'aws_accounts')
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deleteFleetOrgs(pool, createdOrgIds)
  if (createdUserIds.length > 0) await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds])
  await pool.end()
})

beforeEach(() => {
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 42 } as any)
})
afterEach(() => jest.restoreAllMocks())

async function signInAs(orgId: string): Promise<void> {
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Observability Route User') RETURNING id`,
    [`obs-route-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`]
  )
  createdUserIds.push(rows[0].id)
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'viewer', NOW(), true)`,
    [orgId, rows[0].id]
  )
  jest.spyOn(authService, 'verifyToken').mockReturnValue({
    userId: rows[0].id,
    email: 'obs-route@example.com',
    organizationId: orgId,
    role: 'viewer',
    type: 'access',
  } as any)
}

async function mixedOrg(label: string) {
  const fleet = await insertFleetOrg(pool, label, mixedFleet)
  createdOrgIds.push(fleet.orgId)
  await signInAs(fleet.orgId)
  return fleet
}

async function get(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${baseUrl}${path}`, { headers: { Authorization: 'Bearer test-token' } })
  return { status: res.status, body: await res.json() }
}

const byName = (resources: any[]) => Object.fromEntries(resources.map((r) => [r.name, r]))

describe('GET /api/observability/resources', () => {
  it('(R1) 401 without a token', async () => {
    const res = await fetch(`${baseUrl}/observability/resources`)
    expect(res.status).toBe(401)
  })

  it('(R2) one row per state for the mixed fleet', async () => {
    const { accountId } = await mixedOrg('states')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId }))

    const { status, body } = await get('/observability/resources?range=1h&pageSize=100')
    expect(status).toBe(200)
    const data = body.data
    expect(data).toMatchObject({ status: 'ok', region: 'us-east-1', account_count: 1, multiple_accounts: false, range: '1h', collection: 'partial' })
    // The only fully successful collection would be this one, and it was partial.
    expect(data.checked_at).toBeNull()
    expect(data.inventory_capped).toBeNull()

    const r = byName(data.resources)
    const state = (name: string) => [r[name].check_status, r[name].unknown_reason, r[name].telemetry, r[name].activity]
    expect(state('web-running')).toEqual(['passing', null, 'reporting', null])
    expect(r['web-running'].last_seen).toBe(DATAPOINT_AT.toISOString())
    expect(state('web-stopped')).toEqual(['stopped', null, 'no_telemetry', null])
    expect(state('web-denied')).toEqual(['unknown', 'access_denied', 'unknown', null])
    expect(state('web-other-region')).toEqual(['unknown', 'outside_region', 'unknown', null])
    expect(state('web-other-account')).toEqual(['unknown', 'outside_account', 'unknown', null])
    expect(state('app-alb')).toEqual(['needs_attention', null, 'reporting', 'active'])
    expect(state('net-lb')).toEqual(['not_measured', null, 'unknown', null])
    expect(state('idle-fn')).toEqual(['unknown', 'no_activity', 'no_telemetry', 'no_activity'])
    // OB3: RDS is measured; the fixture's fake returns no AWS/RDS datapoints, so this
    // available instance is unknown/no_telemetry (R3), never passing.
    expect(state('example-db')).toEqual(['unknown', 'no_telemetry', 'no_telemetry', null])
    expect(state('orders')).toEqual(['unknown', 'no_telemetry', 'no_telemetry', null])
    expect(state('api-svc')).toEqual(['passing', null, 'reporting', null])
    expect(state('k8s')).toEqual(['passing', null, 'reporting', null])
    expect(state('data-vol')).toEqual(['passing', null, 'reporting', null])
    expect(r['data-vol'].last_seen_source).toBe('observation')
    expect(state('cdn')).toEqual(['passing', null, 'reporting', null])
    expect(state('aurora-main')).toEqual(['passing', null, 'reporting', null])
    expect(state('logs-bucket')).toEqual(['not_measured', null, 'unknown', null])
    expect(state('rest-api')).toEqual(['not_measured', null, 'unknown', null])

    expect(r['app-alb'].metrics).toEqual(
      expect.arrayContaining([{ label: 'Avg latency', value: 740, unit: 'ms', statistic: 'Average', window: '1h' }])
    )
    expect(r['api-svc'].metrics).toEqual(expect.arrayContaining([{ label: 'Running', value: 2, statistic: null, window: 'current' }]))

    // Summary: every type reconciles; unknown and stopped are never passing.
    expect(data.type_summary.ec2).toEqual({ count: 5, passing: 1, needs_attention: 0, failing: 0, other: 4 })
    expect(data.type_summary['load-balancer']).toEqual({ count: 2, passing: 0, needs_attention: 1, failing: 0, other: 1 })
    expect(data.type_summary.lambda).toEqual({ count: 1, passing: 0, needs_attention: 0, failing: 0, other: 1 })
    expect(data.type_summary.rds).toEqual({ count: 1, passing: 0, needs_attention: 0, failing: 0, other: 1 })
    for (const s of Object.values<any>(data.type_summary)) expect(s.passing + s.needs_attention + s.failing + s.other).toBe(s.count)
    const counted = Object.values<any>(data.type_summary).reduce((n, s) => n + s.count, 0)
    expect(counted).toBe(data.pagination.total)
    expect(data.pagination.total).toBe(17)
  })

  it('(R3) pages walk the whole fleet once, and the summary is the whole fleet on every page', async () => {
    const { accountId } = await mixedOrg('paging')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId }))

    const seen: string[] = []
    const summaries: string[] = []
    let cursor: string | null = null
    for (let i = 0; i < 10; i++) {
      const { body } = await get(`/observability/resources?pageSize=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      seen.push(...body.data.resources.map((r: any) => r.name))
      summaries.push(JSON.stringify(body.data.type_summary))
      cursor = body.data.pagination.cursor
      if (!body.data.pagination.has_more) break
    }
    expect(seen).toHaveLength(17)
    expect(new Set(seen).size).toBe(17)
    expect(new Set(summaries).size).toBe(1)
  })

  it('(R3b, OB2.1) fleet_summary and type_breakdown split "other" for the mixed fleet, identically on every page', async () => {
    const { accountId } = await mixedOrg('breakdown')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId }))

    const { body } = await get('/observability/resources?range=1h&pageSize=100')
    const data = body.data
    expect(data.fleet_summary).toEqual({
      count: 17,
      measured: 10,
      passing: 6,
      needs_attention: 1,
      failing: 0,
      check_unknown: 3,
      check_failed: 1,
      neutral: 2,
      stopped: 1,
      no_activity: 1,
      not_enough_traffic: 0,
      not_measured: 3,
      outside_scope: 2,
      reporting: 7,
      no_telemetry: 2,
      unknown: 1,
    })
    expect(data.type_breakdown.ec2).toMatchObject({ count: 5, measured: 2, passing: 1, check_unknown: 1, check_failed: 1, neutral: 1, stopped: 1, outside_scope: 2, reporting: 1, unknown: 1 })
    expect(data.type_breakdown['load-balancer']).toMatchObject({ count: 2, measured: 1, needs_attention: 1, not_measured: 1, reporting: 1 })
    expect(data.type_breakdown.lambda).toMatchObject({ count: 1, measured: 0, neutral: 1, no_activity: 1 })
    expect(data.type_breakdown.rds).toMatchObject({ count: 1, measured: 1, check_unknown: 1, check_failed: 0, no_telemetry: 1 })

    // The breakdown and type_summary describe the same rows.
    expect(Object.keys(data.type_breakdown).sort()).toEqual(Object.keys(data.type_summary).sort())
    for (const [type, s] of Object.entries<any>(data.type_summary)) {
      const b = data.type_breakdown[type]
      expect([b.count, b.passing, b.needs_attention, b.failing]).toEqual([s.count, s.passing, s.needs_attention, s.failing])
      expect(b.check_unknown + b.neutral + b.not_measured + b.outside_scope).toBe(s.other)
    }

    const small = await get('/observability/resources?range=1h&pageSize=5')
    expect(small.body.data.fleet_summary).toEqual(data.fleet_summary)
    expect(small.body.data.type_breakdown).toEqual(data.type_breakdown)
  })

  it('(R3c, OB2.1) no breakdown on a failed sweep', async () => {
    await mixedOrg('breakdown-failed')
    jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(brokenConnectionError())
    const { body } = await get('/observability/resources')
    expect(body.data.status).toBe('failed')
    expect(body.data).not.toHaveProperty('fleet_summary')
    expect(body.data).not.toHaveProperty('type_breakdown')
  })

  it('(R4) the query string selects no organization', async () => {
    const other = await insertFleetOrg(pool, 'other', (a) => mixedFleet(a).slice(0, 1))
    createdOrgIds.push(other.orgId)
    const { accountId } = await mixedOrg('own')
    jest.spyOn(AWSClientFactory, 'createClients').mockImplementation(async (orgId: string) => {
      expect(orgId).not.toBe(other.orgId)
      return fakeClients({ metrics: mixedMetrics(), accountId })
    })
    const { body } = await get(`/observability/resources?org=${other.orgId}&organizationId=${other.orgId}&account_id=${other.accountId}&region=eu-west-1`)
    expect(body.data.region).toBe('us-east-1')
    expect(body.data.pagination.total).toBe(17)
  })

  it('(R5) a whole-request throttle: CloudWatch rows unknown/throttled, describe-based rows unaffected', async () => {
    const { accountId } = await mixedOrg('throttled')
    const throttle = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException', $metadata: {} })
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId, getMetricDataError: throttle }))

    const { body } = await get('/observability/resources?pageSize=100')
    const r = byName(body.data.resources)
    expect([r['web-running'].check_status, r['web-running'].unknown_reason]).toEqual(['unknown', 'throttled'])
    expect([r['idle-fn'].check_status, r['idle-fn'].unknown_reason, r['idle-fn'].activity]).toEqual(['unknown', 'throttled', null])
    expect(r['web-stopped'].check_status).toBe('unknown')
    expect(r['api-svc'].check_status).toBe('passing')
    expect(body.data.collection).toBe('partial')
    expect(body.data.type_summary.ec2.passing).toBe(0)
  })

  it('(R6) InternalError from CloudWatch is unknown/query_failed', async () => {
    const { accountId } = await mixedOrg('internal')
    const metrics = { ...mixedMetrics(), 'i-1234567890abcdef0': { kind: 'internal_error' as const } }
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics, accountId }))
    const { body } = await get('/observability/resources?pageSize=100')
    const r = byName(body.data.resources)
    expect([r['web-running'].check_status, r['web-running'].unknown_reason, r['web-running'].telemetry]).toEqual(['unknown', 'query_failed', 'unknown'])
  })

  it('(R7) no eligible account: not_connected with no counts', async () => {
    const { rows } = await pool.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [
      `obs-fixture-none-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ])
    createdOrgIds.push(rows[0].id)
    await signInAs(rows[0].id)
    const { body } = await get('/observability/resources')
    expect(body.data).toEqual({
      status: 'not_connected',
      account_count: 0,
      multiple_accounts: false,
      region: null,
      checked_at: null,
      type_summary: null,
      resources: null,
      pagination: null,
      // PR-5a (FD-6): always sent; no flag row for this workspace, so not effective.
      multi_region_effective: false,
    })
  })

  it('(R8, B11) two eligible accounts: multiple_accounts, never not_connected; the old route is unchanged (500)', async () => {
    // The aws_accounts fixture allows one row per organization (UNIQUE org_id), so the
    // second eligible account is stubbed at the repository, as aws-account-ambiguous-routes.test.ts does.
    const { orgId } = await mixedOrg('two-accounts')
    jest.spyOn(accountsRepository, 'countEligibleAwsAccounts').mockResolvedValue(2)
    jest.spyOn(accountsRepository, 'findEligibleAwsAccount').mockRejectedValue(new AwsAccountAmbiguousError(orgId, 2))
    const createClients = jest.spyOn(AWSClientFactory, 'createClients')
    const { body } = await get('/observability/resources')
    expect(body.data).toMatchObject({ status: 'multiple_accounts', account_count: 2, multiple_accounts: true, resources: null, type_summary: null })
    expect(createClients).not.toHaveBeenCalled()
    const legacy = await get('/cloudwatch/metrics')
    expect(legacy.status).toBe(500)
  })

  it('(R8b) an ambiguous account found during the sweep (a race with the count) is multiple_accounts too', async () => {
    const { orgId } = await mixedOrg('two-accounts-race')
    jest.spyOn(accountsRepository, 'findEligibleAwsAccount').mockRejectedValue(new AwsAccountAmbiguousError(orgId, 2))
    const { body } = await get('/observability/resources')
    expect(body.data).toMatchObject({ status: 'multiple_accounts', multiple_accounts: true, resources: null })
  })

  it('(R9) an account whose connection cannot be used is failed/connection_failed, not not_connected', async () => {
    await mixedOrg('assume-fails')
    jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(brokenConnectionError())
    const { body } = await get('/observability/resources')
    expect(body.data).toMatchObject({ status: 'failed', reason: 'connection_failed', account_count: 1, resources: null, type_summary: null })
    // The old route: data null as before, with the same reason.
    const legacy = await get('/cloudwatch/metrics?refresh=true')
    expect(legacy.body).toEqual({ success: true, data: null, connected: false, reason: 'connection_failed' })
  })

  it.each(NOT_BROKEN)('(R9b, PR-P2b) %s: 503 with its own text on both routes, never connection_failed or not_connected, and not cached', async (_label, code, fields) => {
    await mixedOrg('role-not-used')
    const createClients = jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(assumeRoleFailure(fields))
    for (const route of ['/observability/resources', '/cloudwatch/metrics']) {
      const { status, body } = await get(route)
      expect(status).toBe(503)
      expect(body).toEqual({ success: false, code, error: expect.stringMatching(codedText(code as never)), reference: expect.any(String) })
    }
    expect(createClients).toHaveBeenCalledTimes(2)
  })

  it('is not served under /api/system', async () => {
    await mixedOrg('system-path')
    const res = await fetch(`${baseUrl}/system/resources`, { headers: { Authorization: 'Bearer test-token' } })
    expect(res.status).toBe(404)
  })

  it('server.ts mounts it at /api/observability only', () => {
    const server = fs.readFileSync(path.join(__dirname, '..', '..', 'server.ts'), 'utf-8')
    const mounts = server.match(/app\.use\([^)]*observabilityResourcesRoutes\)/g)
    expect(mounts).toEqual(["app.use('/api/observability', observabilityResourcesRoutes)"])
  })

  it('(R10) the platform identity being unavailable is a 503; a malformed cursor is a 400', async () => {
    await mixedOrg('platform')
    jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(new PlatformAwsCredentialsUnavailableError(new Error('no creds')))
    const unavailable = await get('/observability/resources')
    expect(unavailable.status).toBe(503)
    expect(unavailable.body).toEqual({ success: false, error: PLATFORM_AWS_UNAVAILABLE_MESSAGE })
    const bad = await get('/observability/resources?cursor=not-base64-json')
    expect(bad.status).toBe(400)
  })
})

describe('GET /api/observability/resources: the cached sweep belongs to one connection', () => {
  const ALL_OK = (accountId: string) => fakeClients({ metrics: mixedMetrics(), accountId })

  /** The org's account row replaced by another account's, with that account's resources: what a reconnect leaves. */
  async function replaceAccount(orgId: string) {
    const accountId = randomAccountId()
    await pool.query('DELETE FROM aws_accounts WHERE org_id = $1', [orgId])
    await pool.query('DELETE FROM aws_resources WHERE organization_id = $1', [orgId])
    await pool.query(
      `INSERT INTO aws_accounts (account_id, role_arn, status, external_id, region, org_id) VALUES ($1, $2, 'active', 'ext-id-test', $3, $4)`,
      [accountId, `arn:aws:iam::${accountId}:role/DevControlTest`, REGION, orgId]
    )
    await pool.query(
      `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, metadata)
       VALUES ($1, $2, 'next-alb', 'next-alb', 'load-balancer', $3, 'active', $4)`,
      [orgId, `arn:aws:elasticloadbalancing:${REGION}:${accountId}:loadbalancer/app/next-alb/0123456789abcdef`, REGION, JSON.stringify({ type: 'application' })]
    )
    return accountId
  }

  it('(C-R1) the account replaced within 45 s: every view answers for the new account, none from the earlier sweep', async () => {
    const { orgId, accountId } = await mixedOrg('switch')
    const createClients = jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(ALL_OK(accountId) as any)
    const view = '/observability/resources?range=1h&pageSize=100&table=1&lb_response_time=1'
    const before = await get(view)
    expect(byName(before.body.data.resources)['web-running']).toBeDefined()
    expect(createClients).toHaveBeenCalledTimes(1)

    const nextAccount = await replaceAccount(orgId)
    createClients.mockResolvedValue(ALL_OK(nextAccount) as any)
    const after = await get(view)

    expect(createClients).toHaveBeenCalledTimes(2)
    expect(after.body.data.status).toBe('ok')
    expect(after.body.data.resources.map((r: any) => r.name)).toEqual(['next-alb'])
    expect(after.body.data.table.rows.map((r: any) => r.name)).toEqual(['next-alb'])
    expect(after.body.data.lb_response_time.eligible_count).toBe(1)
  })

  it('(C-R2) first connect within 45 s of a no-account answer: status ok, never connection_failed', async () => {
    const { orgId, accountId } = await mixedOrg('first-connect')
    const { rows } = await pool.query('DELETE FROM aws_accounts WHERE org_id = $1 RETURNING role_arn', [orgId])
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(ALL_OK(accountId) as any)

    // The Dashboard's route has no pre-check of its own, so it reaches the cache.
    const legacy = await get('/cloudwatch/metrics')
    expect(legacy.body).toEqual({ success: true, data: null, connected: false })

    await pool.query(
      `INSERT INTO aws_accounts (account_id, role_arn, status, external_id, region, org_id) VALUES ($1, $2, 'active', 'ext-id-test', $3, $4)`,
      [accountId, rows[0].role_arn, REGION, orgId]
    )
    const { body } = await get('/observability/resources?range=1h')
    expect(body.data.status).toBe('ok')
  })

  it('(C-R3) table, chart and page parameters read one sweep and never split the cache', async () => {
    const { accountId } = await mixedOrg('one-sweep')
    const createClients = jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(ALL_OK(accountId) as any)
    for (const query of ['', '&table=1', '&lb_response_time=1', '&table=1&lb_response_time=1&page=2', '&pageSize=1']) {
      const { body } = await get(`/observability/resources?range=1h${query}`)
      expect(body.data.status).toBe('ok')
    }
    expect(createClients).toHaveBeenCalledTimes(1)
  })

  it('(C-R4) the account read fails after a good answer: /resources is failed with nothing to show, the legacy route is a 500; nothing cached is served', async () => {
    const { accountId } = await mixedOrg('account-read-fails')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(ALL_OK(accountId) as any)
    const good = await get('/observability/resources?range=1h&table=1&lb_response_time=1')
    expect(good.body.data.status).toBe('ok')

    const read = jest.spyOn(accountsRepository, 'findEligibleAwsAccount').mockRejectedValue(new Error('connection lost'))
    const { status, body } = await get('/observability/resources?range=1h&table=1&lb_response_time=1')
    expect(status).toBe(200)
    expect(body.data).toEqual({
      status: 'failed',
      reason: 'query_failed',
      account_count: 1,
      multiple_accounts: false,
      region: null,
      checked_at: null,
      type_summary: null,
      resources: null,
      pagination: null,
      multi_region_effective: false,
    })

    const legacy = await get('/cloudwatch/metrics?range=1h')
    expect(legacy.status).toBe(500)
    expect(legacy.body.success).toBe(false)

    read.mockRestore()
    const recovered = await get('/observability/resources?range=1h')
    expect(recovered.body.data.status).toBe('ok')
  })
})

describe('GET /api/observability/resources?table=1 (O2)', () => {
  const TABLE_ORDER = [
    'app-alb',
    'example-db',
    'orders',
    'web-denied',
    'api-svc',
    'aurora-main',
    'cdn',
    'data-vol',
    'k8s',
    'web-running',
    'idle-fn',
    'web-stopped',
    'web-other-account',
    'web-other-region',
    'logs-bucket',
    'net-lb',
    'rest-api',
  ]

  it('(R11) the mixed fleet in table order: needs attention, no telemetry, unknown, passing, no activity, stopped, outside scope, not measured', async () => {
    const { accountId } = await mixedOrg('table-order')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId }))
    const { status, body } = await get('/observability/resources?range=1h&table=1')
    expect(status).toBe(200)
    const t = body.data.table
    expect(t.rows.map((r: any) => r.name)).toEqual(TABLE_ORDER)
    expect(t.query).toEqual({ q: '', filter: 'all', page: 1, page_size: 25, order: 'status' })
    expect([t.total, t.pages]).toEqual([17, 1])
    // Rows are the same objects resources[] carries, unchanged, except that a load
    // balancer's table row also carries its request total (O3b, decision 5b).
    const r = byName(body.data.resources)
    const withoutRequests = (row: any) => ({ ...row, metrics: row.metrics.filter((m: any) => m.label !== 'Requests') })
    for (const row of t.rows) expect(withoutRequests(row)).toEqual(r[row.name])
    expect(t.rows.filter((row: any) => row.metrics.some((m: any) => m.label === 'Requests')).map((row: any) => row.name)).toEqual(['app-alb'])
    expect(t.rows.find((row: any) => row.name === 'app-alb').metrics.at(-1)).toEqual({ label: 'Requests', value: 120, statistic: 'Sum', window: '1h' })
    // Everything else in the body is what it is without table=1.
    expect(Object.keys(body.data)).toEqual([
      'status',
      'region',
      'account_count',
      'multiple_accounts',
      'range',
      'collection',
      'checked_at',
      'captured_at',
      'inventory_capped',
      'inventory_capped_reasons',
      'type_summary',
      'type_breakdown',
      'fleet_summary',
      'multi_region_effective',
      'resources',
      'pagination',
      'table',
    ])
  })

  it('(R12) facets and totals come from the same snapshot as fleet_summary and type_breakdown', async () => {
    const { accountId } = await mixedOrg('table-facets')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId }))
    const { body } = await get('/observability/resources?range=1h&table=1')
    const { fleet_summary: fleet, type_breakdown: byType, table } = body.data
    expect(table.facets.all).toBe(fleet.count)
    expect(table.facets.attention).toBe(fleet.failing + fleet.needs_attention)
    expect(table.facets.types).toEqual(Object.fromEntries(Object.entries<any>(byType).map(([type, b]) => [type, b.count])))

    const attention = await get('/observability/resources?range=1h&table=1&filter=attention')
    expect(attention.body.data.table.rows.map((r: any) => r.name)).toEqual(['app-alb'])
    expect(attention.body.data.table.facets).toEqual(table.facets)

    const ec2 = await get('/observability/resources?range=1h&table=1&filter=ec2&q=WEB-')
    expect(ec2.body.data.table.rows.map((r: any) => r.name)).toEqual(['web-denied', 'web-running', 'web-stopped', 'web-other-account', 'web-other-region'])
    expect(ec2.body.data.table.facets).toEqual({ all: 5, attention: 0, types: { ec2: 5 } })

    const byId = await get('/observability/resources?range=1h&table=1&q=vol-0123456789abcdef0')
    expect(byId.body.data.table.rows.map((r: any) => r.name)).toEqual(['data-vol'])
  })

  it('(R13) page 2 of 1 is clamped to page 1; nothing matching is page 1 of 0', async () => {
    const { accountId } = await mixedOrg('table-clamp')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId }))
    const clamped = await get('/observability/resources?range=1h&table=1&page=2')
    expect([clamped.body.data.table.query.page, clamped.body.data.table.rows.length]).toEqual([1, 17])
    const none = await get('/observability/resources?range=1h&table=1&q=no-such-resource&page=3')
    expect(none.body.data.table).toMatchObject({ query: { page: 1 }, total: 0, pages: 0, rows: [], facets: { all: 0, attention: 0, types: {} } })
  })

  it('(R14) invalid table parameters are a 400; without table=1 they are ignored', async () => {
    await mixedOrg('table-invalid')
    for (const qs of ['filter=bogus', 'page=0', 'page=1.5', `q=${'x'.repeat(101)}`, 'q=a&q=b']) {
      const res = await get(`/observability/resources?table=1&${qs}`)
      expect([qs, res.status, res.body]).toEqual([qs, 400, { success: false, error: 'Invalid table query' }])
    }
  })

  it('(R15) no table block on not_connected, multiple_accounts or failed', async () => {
    const { rows } = await pool.query(`INSERT INTO organizations (name, slug, display_name) VALUES ($1, $1, $1) RETURNING id`, [
      `obs-fixture-table-none-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    ])
    createdOrgIds.push(rows[0].id)
    await signInAs(rows[0].id)
    const none = await get('/observability/resources?table=1')
    expect(none.body.data.status).toBe('not_connected')
    expect(none.body.data).not.toHaveProperty('table')

    await mixedOrg('table-two')
    jest.spyOn(accountsRepository, 'countEligibleAwsAccounts').mockResolvedValue(2)
    const two = await get('/observability/resources?table=1')
    expect(two.body.data.status).toBe('multiple_accounts')
    expect(two.body.data).not.toHaveProperty('table')
    jest.restoreAllMocks()

    await mixedOrg('table-failed')
    jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(brokenConnectionError())
    const failed = await get('/observability/resources?table=1')
    expect(failed.body.data.status).toBe('failed')
    expect(failed.body.data).not.toHaveProperty('table')
  })

  it('(R16) search never reaches another organization, even with that organization\'s table cached', async () => {
    // Org A is loaded first, so its snapshot is in the 45 s cache when org B asks.
    const a = await insertFleetOrg(pool, 'table-other', (acct) => [{ ...mixedFleet(acct)[0], name: 'only-in-other-org' }])
    createdOrgIds.push(a.orgId)
    await signInAs(a.orgId)
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId: a.accountId }))
    const seenByA = await get('/observability/resources?range=1h&table=1&q=only-in-other-org')
    expect(seenByA.body.data.table.rows.map((r: any) => r.name)).toEqual(['only-in-other-org'])
    jest.restoreAllMocks()
    jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 42 } as any)

    const { accountId } = await mixedOrg('table-own')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId }))
    const { body } = await get(`/observability/resources?range=1h&table=1&q=only-in-other-org&org=${a.orgId}&organizationId=${a.orgId}`)
    expect(body.data.table).toMatchObject({ total: 0, rows: [], facets: { all: 0 } })
    const all = await get('/observability/resources?range=1h&table=1')
    expect(all.body.data.table.rows.map((r: any) => r.name)).not.toContain('only-in-other-org')
    expect(all.body.data.table.total).toBe(17)
  })
})
