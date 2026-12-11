/**
 * EKS health truth, backend fix round 5 (G1-G3), through both APIs as the pages read them:
 * GET /api/observability/resources (Operational Health; the real snapshot, stored observations
 * in Postgres) and GET /api/cloudwatch/metrics (the Dashboard's healthSummary), each at its
 * default 25-row page. Real organizations, accounts and aws_resources rows in Postgres; fake AWS
 * clients (DescribeCluster answers by cluster name, one client per region). Placeholders only.
 *
 * - the UI mock's fleet (eks-fix-round-5-fleet.ts) + 2 EC2: every new field's value;
 * - more than 25 clusters: every count is the whole fleet's, while the page holds 25 rows.
 */
import express from 'express'
import http from 'http'
import { Pool } from 'pg'
import cloudwatchRoutes from '../cloudwatch.routes'
import observabilityResourcesRoutes from '../observability-resources.routes'
import { authService } from '../../services/auth.service'
import { AWSClientFactory } from '../../services/aws-client-factory.service'
import awsCostService from '../../services/aws-cost.service'
import { ensureSharedFixtureTable } from './shared-fixture-tables'
import { deleteFleetOrgs, fakeClients, insertFleetOrg, type FleetResource } from './observability-fleet-fixture'
import { EU, HOME, MOCK_FLEET, WEST, answerFor, bigFleet, type FleetCluster } from '../../services/__tests__/eks-fix-round-5-fleet'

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
  app.use('/api/cloudwatch', cloudwatchRoutes)
  app.use('/api/observability', observabilityResourcesRoutes)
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
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

const EC2: (accountId: string) => FleetResource[] = (accountId) => [
  { name: 'web-a', type: 'ec2', resourceId: 'i-1234567890abcdef0', arn: `arn:aws:ec2:${HOME}:${accountId}:instance/i-1234567890abcdef0`, status: 'running' },
  { name: 'web-b', type: 'ec2', resourceId: 'i-0bbbbbbbbbbbbbbbb', arn: `arn:aws:ec2:${HOME}:${accountId}:instance/i-0bbbbbbbbbbbbbbbb`, status: 'running' },
]
const PASSING_EC2 = { kind: 'values' as const, byMetric: { StatusCheckFailed: 0, CPUUtilization: 12 } }

/** An organization with the EKS fleet (+ 2 passing EC2), signed in, with fake clients; returns who DescribeCluster was asked about, per region. */
async function setUp(label: string, fleet: FleetCluster[]): Promise<Array<{ region: string; name: string }>> {
  const inserted = await insertFleetOrg(pool, `eks-r5-${label}`, (accountId) => [
    ...EC2(accountId),
    ...fleet.map((c) => ({ name: c.name, type: 'eks', resourceId: c.name, arn: `arn:aws:eks:${c.region}:${accountId}:cluster/${c.name}`, region: c.region, status: 'ACTIVE' })),
  ])
  createdOrgIds.push(inserted.orgId)
  // Multi-region PR-5a: other-region clusters are described (G1) only while multi-region is
  // effectively ON, so these workspaces have it on; the OFF gate is in multi-region-pr5a-gate.test.ts.
  await pool.query(
    `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by, note) VALUES ($1, 'multi_region_discovery', true, 'test', 'test')`,
    [inserted.orgId]
  )
  const { rows } = await pool.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'EKS R5 User') RETURNING id`, [
    `eks-r5-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
  ])
  createdUserIds.push(rows[0].id)
  await pool.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'owner', NOW(), true)`, [inserted.orgId, rows[0].id])
  jest.spyOn(authService, 'verifyToken').mockReturnValue({ userId: rows[0].id, email: 'eks-r5@example.com', organizationId: inserted.orgId, role: 'owner', type: 'access' } as any)

  const calls: Array<{ region: string; name: string }> = []
  const eksIn = (region: string) => ({
    send: async (command: any) => {
      calls.push({ region, name: command.input.name })
      return answerFor(fleet, command.input.name)()
    },
  })
  const clients = fakeClients({ metrics: { 'i-1234567890abcdef0': PASSING_EC2, 'i-0bbbbbbbbbbbbbbbb': PASSING_EC2 }, accountId: inserted.accountId })
  // The same object (fakeClients recorded it as the connection's source), with EKS clients per region.
  Object.assign(clients, { eks: eksIn(HOME), getEKSClientForRegion: (region: string) => eksIn(region) })
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(clients)
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 0 } as any)
  return calls
}

async function get(p: string): Promise<any> {
  const res = await fetch(`${baseUrl}${p}`, { headers: { Authorization: 'Bearer test-token' } })
  expect(res.status).toBe(200)
  return res.json()
}

describe('the UI mock fleet through both APIs', () => {
  it('Operational Health: other-region rows carry their real result; type_breakdown.eks split; home totals unchanged', async () => {
    const calls = await setUp('mock-oh', MOCK_FLEET)
    const body = await get('/observability/resources?range=1h&pageSize=100')
    const data = body.data
    expect(data.status).toBe('ok')
    // Each cluster described once, in its own region.
    expect(calls.filter((c) => c.name === 'prod')).toEqual([{ region: WEST, name: 'prod' }])
    expect(calls.filter((c) => c.name === 'dr-cluster')).toEqual([{ region: EU, name: 'dr-cluster' }])

    const row = (name: string) => data.resources.find((r: any) => r.name === name)
    // G1: prod passing with AWS's issue count and Last seen; dr-cluster access denied.
    expect(row('prod')).toMatchObject({ check_status: 'unknown', unknown_reason: 'outside_region', last_seen: null, metrics: [], counted_on_dashboard: false })
    expect(row('prod').own_region_result).toMatchObject({
      region: WEST,
      check_status: 'passing',
      unknown_reason: null,
      last_seen_source: 'observation',
      metrics: [{ label: 'Health issues', value: 0, statistic: null, window: 'current' }],
    })
    expect(typeof row('prod').own_region_result.last_seen).toBe('string')
    expect(row('prod').eks).toMatchObject({ lifecycle: 'active', health: 'passing' })
    expect(row('dr-cluster')).toMatchObject({ check_status: 'unknown', unknown_reason: 'outside_region', counted_on_dashboard: false })
    expect(row('dr-cluster').own_region_result).toEqual({
      region: EU,
      check_status: 'unknown',
      unknown_reason: 'access_denied',
      telemetry: 'unknown',
      activity: null,
      status_detail: null,
      last_seen: null,
      last_seen_source: null,
      metrics: [],
    })
    expect(row('dr-cluster').eks).toMatchObject({ health: 'couldnt_check', couldnt_check_reason: 'describe_refused' })
    for (const name of ['payments', 'batch-v2', 'reporting', 'analytics', 'staging-new', 'legacy-old', 'temp-test', 'prod-api', 'web-a', 'web-b']) {
      expect(row(name)).not.toHaveProperty('own_region_result')
    }

    // G2.
    expect(data.type_breakdown.eks).toMatchObject({
      count: 10,
      measured: 5,
      passing: 1,
      needs_attention: 1,
      failing: 2,
      check_unknown: 1,
      stopped: 3,
      outside_scope: 2,
      creating_no_health_data: 1,
      being_deleted: 1,
      deleted: 1,
      outside_region_checked: 2,
    })
    expect(data.type_breakdown.ec2).not.toHaveProperty('outside_region_checked')
    // Home totals: prod (passing) and dr-cluster (access denied) are in none of them; an access
    // denied in another region does not make the home collection partial.
    expect(data.fleet_summary).toEqual({
      count: 12,
      measured: 7,
      passing: 3,
      needs_attention: 1,
      failing: 2,
      check_unknown: 1,
      check_failed: 0,
      neutral: 3,
      stopped: 3,
      no_activity: 0,
      not_enough_traffic: 0,
      not_measured: 0,
      outside_scope: 2,
      reporting: 6,
      no_telemetry: 0,
      unknown: 1,
    })
    expect(data.type_summary.eks).toEqual({ count: 10, passing: 1, needs_attention: 1, failing: 2, other: 6 })
    expect(data.collection).toBe('complete')
  })

  it('Dashboard: healthSummary.eks (a) = 1, (b) = 2, (c) = 2; existing fields keep their values', async () => {
    await setUp('mock-dash', MOCK_FLEET)
    const body = await get('/cloudwatch/metrics?range=1h')
    expect(body.data.healthSummary).toEqual({
      total: 10,
      healthy: 3,
      degraded: 1,
      critical: 2,
      down: 0,
      monitored: 7,
      ecs: { scaledToZero: 0, deleting: 0, inactive: 0 },
      eks: { creating: 2, updating: 0, deleting: 1, notFound: 1, outsideHomeRegion: 2, creatingWithoutHealthData: 1, deletingOrDeleted: 2, outsideHomeRegionExisting: 2 },
    })
    expect(body.data.systemStatus).toBe('critical')
  })
})

describe('more than 25 clusters: counts come from the whole fleet, never the 25-row page', () => {
  // bigFleet: 42 EKS (36 home, 6 other-region) + 2 EC2 = 44 resources.
  it('Operational Health: type_breakdown.eks over all 42 clusters while the page holds 25 rows', async () => {
    await setUp('big-oh', bigFleet())
    const data = (await get('/observability/resources?range=1h')).data
    expect(data.pagination).toMatchObject({ shown: 25, total: 44, has_more: true })
    expect(data.resources).toHaveLength(25)
    expect(data.type_breakdown.eks).toMatchObject({
      count: 42,
      stopped: 13,
      creating_no_health_data: 6,
      being_deleted: 4,
      deleted: 3,
      outside_scope: 6,
      outside_region_checked: 6,
    })
    // What the page alone would say. The list is ordered by type, then name (the "zz-" clusters
    // after the 20 "aa-pass" ones): 2 EC2, aa-pass-01..20, zz-creating-01..03.
    const page = data.resources.filter((r: any) => r.resource_type === 'eks')
    const onPage = {
      stopped: page.filter((r: any) => r.check_status === 'stopped').length,
      outside: page.filter((r: any) => r.own_region_result).length,
    }
    expect(onPage).toEqual({ stopped: 3, outside: 0 })
  })

  it('Dashboard: healthSummary.eks over all 42 clusters while services holds 25 rows', async () => {
    await setUp('big-dash', bigFleet())
    const data = (await get('/cloudwatch/metrics?range=1h')).data
    expect(data.pagination).toMatchObject({ shown: 25, total: 44, hasMore: true })
    expect(data.services).toHaveLength(25)
    expect(data.healthSummary.eks).toEqual({
      creating: 9,
      updating: 0,
      deleting: 4,
      notFound: 3,
      outsideHomeRegion: 6,
      creatingWithoutHealthData: 6,
      deletingOrDeleted: 7,
      outsideHomeRegionExisting: 4,
    })
    expect(data.healthSummary).toMatchObject({ total: 38, monitored: 25, healthy: 25 })
    // The page (2 EC2, aa-pass-01..20, zz-creating-01..03) alone would say 3, 0 and 0.
    const page = data.services.filter((s: any) => s.resourceType === 'eks')
    expect(page.filter((s: any) => s.eks?.lifecycle === 'creating' && s.eks?.health === 'neutral').length).toBe(3)
    expect(page.filter((s: any) => s.eks?.lifecycle === 'deleting' || s.eks?.lifecycle === 'not_found').length).toBe(0)
    expect(page.filter((s: any) => s.countedOnDashboard === false).length).toBe(0)
  })
})
