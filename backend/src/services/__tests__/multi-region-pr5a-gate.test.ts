/**
 * Multi-region PR-5a: the regional gate and truth, through the real resolver, real Postgres, the
 * real routes and fake AWS clients that record every call (no AWS call is made). Placeholders
 * only: the second account is AWS's documentation example; resource IDs use at most 2 distinct
 * hex characters.
 *
 * Three workspaces with the same fleet (home region us-east-1):
 *   off     no workspace row (never on);
 *   killed  workspace row ON, the platform switch read OFF for it at the driver (the global kill
 *           overriding a stored flag; the switch row itself is never written);
 *   on      workspace row ON, the switch as seeded.
 *
 *   FD-1 (c1)  no CloudWatch metric read, describe or client for another region for any type but
 *              EKS, ON or OFF (asserted at the client boundary); EKS DescribeCluster in its own
 *              region only while ON;
 *   FD-2/FD-H  the Dashboard's counted set (countedOnDashboard !== false, /api/cloudwatch/metrics)
 *              is exactly Operational Health's in-region set (unknown_reason !== 'outside_region'),
 *              every type, both states: CloudFront ('global') counted, an empty region not;
 *   FD-6/FD-D  multi_region_effective on every answer, from the same cached sweep as the rows;
 *              /api/cloudwatch/metrics carries multiRegionEffective (board 0 row 13);
 *   FD-E/RC-1  type_breakdown.<type>.outside_region counts only region rows; outside_scope also
 *              counts the other AWS account's row;
 *   FD-F       from_earlier_scan only on OFF rows outside the region;
 *   FD-5/FD-9/FD-I  the 45 s slot, the in-flight join, the AI peek and Services Intelligence
 *              never serve an answer gated on the other setting, ON→OFF and OFF→ON;
 *              tenants never see each other's entries;
 *   FD-8       the sweep line's gate.
 */
import express from 'express'
import http from 'http'
import { Client, Pool } from 'pg'
import observabilityResourcesRoutes from '../../routes/observability-resources.routes'
import cloudwatchRoutes from '../../routes/cloudwatch.routes'
import { authService } from '../auth.service'
import { AWSClientFactory } from '../aws-client-factory.service'
import awsCostService from '../aws-cost.service'
import { cloudWatchService, CloudWatchService, isCheckedBySweep, sweepGateOf, type CloudWatchMetrics } from '../cloudwatch.service'
import { isCountedInHomeScope } from '../observability-states'
import { operationsSources } from '../ai/evidence/providers/operations'
import { ServicesIntelligenceService } from '../services-intelligence.service'
import { withReadRegion } from '../slo-evaluation'
import { MULTI_REGION_SWITCH_STATEMENT } from '../../repositories/multi-region-switch.repository'
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables'
import { deleteFleetOrgs, fakeClients, insertFleetOrg, OTHER_ACCOUNT_ID, type FleetResource } from '../../routes/__tests__/observability-fleet-fixture'

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
})
const HOME = 'us-east-1'
const EU = 'eu-west-1'
const createdOrgIds: string[] = []
const createdUserIds: string[] = []

// ─── The driver-level kill: the resolver's statement answered global_enabled=false, per org ───
const originalQuery = Client.prototype.query
const killedOrgs = new Set<string>()

// ─── The fleet ────────────────────────────────────────────────────────────────
const EU_IDS = ['i-0dddddddddddddddd', 'eu-db', 'eu-fn', 'eu-k8s']
function fleet(accountId: string): FleetResource[] {
  const arn = (service: string, rest: string, region = HOME, inAccount = accountId) => `arn:aws:${service}:${region}:${inAccount}:${rest}`
  return [
    { name: 'home-ec2', type: 'ec2', resourceId: 'i-0aaaaaaaaaaaaaaaa', arn: arn('ec2', 'instance/i-0aaaaaaaaaaaaaaaa'), status: 'running' },
    { name: 'eu-ec2', type: 'ec2', resourceId: 'i-0dddddddddddddddd', arn: arn('ec2', 'instance/i-0dddddddddddddddd', EU), region: EU, status: 'running' },
    { name: 'blank-ec2', type: 'ec2', resourceId: 'i-0bbbbbbbbbbbbbbbb', arn: arn('ec2', 'instance/i-0bbbbbbbbbbbbbbbb'), region: '', status: 'running' },
    { name: 'other-account-ec2', type: 'ec2', resourceId: 'i-0eeeeeeeeeeeeeeee', arn: arn('ec2', 'instance/i-0eeeeeeeeeeeeeeee', HOME, OTHER_ACCOUNT_ID), status: 'running' },
    { name: 'eu-db', type: 'rds', resourceId: 'eu-db', arn: arn('rds', 'db:eu-db', EU), region: EU, status: 'available', metadata: { engine: 'postgres' } },
    { name: 'eu-fn', type: 'lambda', resourceId: 'eu-fn', arn: arn('lambda', 'function:eu-fn', EU), region: EU, status: 'Active', metadata: { runtime: 'nodejs20.x' } },
    { name: 'home-k8s', type: 'eks', resourceId: 'home-k8s', arn: arn('eks', 'cluster/home-k8s'), status: 'ACTIVE' },
    { name: 'eu-k8s', type: 'eks', resourceId: 'eu-k8s', arn: arn('eks', 'cluster/eu-k8s', EU), region: EU, status: 'ACTIVE' },
    { name: 'cdn', type: 'cloudfront', resourceId: 'E2EXAMPLE1', arn: `arn:aws:cloudfront::${accountId}:distribution/E2EXAMPLE1`, region: 'global', status: 'active', metadata: { is_enabled: true } },
  ]
}
const METRICS = {
  'i-0aaaaaaaaaaaaaaaa': { kind: 'values', byMetric: { StatusCheckFailed: 0, CPUUtilization: 12 } },
  'i-0dddddddddddddddd': { kind: 'values', byMetric: { StatusCheckFailed: 0, CPUUtilization: 5 } },
  'i-0bbbbbbbbbbbbbbbb': { kind: 'values', byMetric: { StatusCheckFailed: 0, CPUUtilization: 5 } },
  'i-0eeeeeeeeeeeeeeee': { kind: 'values', byMetric: { StatusCheckFailed: 0, CPUUtilization: 5 } },
  E2EXAMPLE1: { kind: 'values', byMetric: { TotalErrorRate: 0.01, '4xxErrorRate': 0.01, '5xxErrorRate': 0 } },
} as const

interface Recorder {
  /** Every dimension value any CloudWatch client was asked about, with that client's region. */
  dims: Array<{ region: string; value: string }>
  /** Every regional client built, as kind:region. */
  built: string[]
  /** Every EKS DescribeCluster, with the region of the client that sent it. */
  describes: Array<{ region: string; name: string }>
}

/** fakeClients(), with every call recorded per region (the clients' own boundary). */
function recordingClients(accountId: string): { clients: any; rec: Recorder } {
  const clients = fakeClients({ metrics: METRICS as any, accountId })
  const rec: Recorder = { dims: [], built: [], describes: [] }
  const cloudWatchIn = (region: string) => {
    const send = clients.cloudWatch.send
    return {
      send: async (command: any) => {
        for (const q of command.input?.MetricDataQueries ?? []) rec.dims.push({ region, value: q.MetricStat?.Metric?.Dimensions?.[0]?.Value })
        return send(command)
      },
    }
  }
  const eksIn = (region: string) => ({
    send: async (command: any) => {
      rec.describes.push({ region, name: command.input?.name })
      return { cluster: { status: 'ACTIVE', version: '1.30', health: { issues: [] } } }
    },
  })
  const homeCloudWatch = cloudWatchIn(HOME)
  clients.cloudWatch = homeCloudWatch
  clients.eks = eksIn(HOME)
  const factory = (kind: string, make: (region: string) => unknown) => (region: string) => {
    rec.built.push(`${kind}:${region}`)
    return make(region)
  }
  clients.getCloudWatchClientForRegion = factory('cloudwatch', cloudWatchIn)
  clients.getEKSClientForRegion = factory('eks', eksIn)
  clients.getEC2ClientForRegion = factory('ec2', () => clients.ec2)
  clients.getRDSClientForRegion = factory('rds', () => clients.rds)
  clients.getECSClientForRegion = factory('ecs', () => clients.ecs)
  return { clients, rec }
}

// ─── Workspaces, sign-in, routes ─────────────────────────────────────────────
type State = 'off' | 'killed' | 'on'
interface Ws { orgId: string; accountId: string; userId: string; rec: Recorder; clients: any }

async function workspace(state: State, label: string): Promise<Ws> {
  const { orgId, accountId } = await insertFleetOrg(pool, `pr5a-${label}`, fleet)
  createdOrgIds.push(orgId)
  if (state !== 'off') {
    await pool.query(
      `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by, note) VALUES ($1, 'multi_region_discovery', true, 'test', 'test')`,
      [orgId]
    )
  }
  if (state === 'killed') killedOrgs.add(orgId)
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'PR-5a Gate User') RETURNING id`,
    [`pr5a-gate-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`]
  )
  createdUserIds.push(rows[0].id)
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'viewer', NOW(), true)`,
    [orgId, rows[0].id]
  )
  const { clients, rec } = recordingClients(accountId)
  return { orgId, accountId, userId: rows[0].id, rec, clients }
}

let server: http.Server
let baseUrl: string
let current: Ws | null = null

async function get(ws: Ws, route: string): Promise<any> {
  current = ws
  const res = await fetch(`${baseUrl}${route}`, { headers: { Authorization: 'Bearer test-token' } })
  expect(res.status).toBe(200)
  return (await res.json()).data
}

async function killWorkspace(ws: Ws) { killedOrgs.add(ws.orgId) }
async function reviveWorkspace(ws: Ws) { killedOrgs.delete(ws.orgId) }
async function workspaceRowOn(ws: Ws) {
  await pool.query(
    `INSERT INTO organization_feature_flags (organization_id, flag, enabled, set_by, note) VALUES ($1, 'multi_region_discovery', true, 'test', 'test')`,
    [ws.orgId]
  )
}

beforeAll(async () => {
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const arg = args[0] as string | { text?: string; values?: unknown[] }
    const text = typeof arg === 'string' ? arg : arg?.text ?? ''
    const values = (typeof arg === 'string' ? args[1] : arg?.values) as unknown[] | undefined
    const run = originalQuery as (...a: unknown[]) => any
    if (text !== MULTI_REGION_SWITCH_STATEMENT || !killedOrgs.has(values?.[0] as string)) return run.apply(this, args)
    const killed = (r: { rows: Array<Record<string, unknown>> }) => ({ ...r, rows: r.rows.map((row) => ({ ...row, global_enabled: false })) })
    const last = args[args.length - 1]
    if (typeof last === 'function') {
      const callback = last as (err: Error | null, r?: { rows: Array<Record<string, unknown>> }) => void
      return run.apply(this, [...args.slice(0, -1), (err: Error | null, r?: { rows: Array<Record<string, unknown>> }) => callback(err, r && killed(r))])
    }
    return run.apply(this, args).then(killed)
  } as typeof Client.prototype.query
  await ensureSharedFixtureTable(pool, 'aws_accounts')
  const app = express()
  app.use(express.json())
  app.use('/api/observability', observabilityResourcesRoutes)
  app.use('/api/cloudwatch', cloudwatchRoutes)
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const address = server.address()
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api`
})

beforeEach(() => {
  jest.spyOn(authService, 'verifyToken').mockImplementation(() => ({
    userId: current!.userId,
    email: 'pr5a-gate@example.com',
    organizationId: current!.orgId,
    role: 'viewer',
    type: 'access',
  }) as any)
  jest.spyOn(AWSClientFactory, 'createClients').mockImplementation(async (organizationId: string) => {
    const ws = [...wsByOrg.values()].find((w) => w.orgId === organizationId)
    if (!ws) throw new Error('AWS_NOT_CONNECTED: placeholder')
    return ws.clients
  })
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 0 } as any)
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  Client.prototype.query = originalQuery
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await pool.query(`DELETE FROM organization_feature_flags WHERE organization_id = ANY($1)`, [createdOrgIds])
  await deleteFleetOrgs(pool, createdOrgIds)
  if (createdUserIds.length > 0) await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds])
  await pool.end()
})

const wsByOrg = new Map<string, Ws>()
async function make(state: State, label: string): Promise<Ws> {
  const ws = await workspace(state, label)
  wsByOrg.set(ws.orgId, ws)
  return ws
}

/** getMetrics(), which answers null only when not connected: every workspace here is. */
async function sweepOf(orgId: string, service: CloudWatchService = cloudWatchService): Promise<CloudWatchMetrics> {
  const result = await service.getMetrics(orgId, '1h')
  if (!result) throw new Error('not connected')
  return result
}

const byName = (rows: any[]) => Object.fromEntries(rows.map((r) => [r.name, r]))

// ─── FD-1 (c1): the gate at the client boundary ──────────────────────────────
describe('FD-1 (c1): what the sweep reads, per effective state', () => {
  it.each<[State, boolean]>([['off', false], ['killed', false], ['on', true]])(
    '%s: nothing but EKS ever reaches eu-west-1; EKS DescribeCluster there only while ON (effective %p)',
    async (state, effective) => {
      const ws = await make(state, `gate-${state}`)
      const log = jest.spyOn(console, 'log')
      const oh = await get(ws, '/observability/resources?range=1h&pageSize=100')

      expect(oh.status).toBe('ok')
      expect(oh.multi_region_effective).toBe(effective)
      // No CloudWatch read of any eu-west-1 (or empty-region-only) row's dimension is made for a non-EKS row.
      expect(ws.rec.dims.filter((d) => EU_IDS.includes(d.value))).toEqual([])
      expect(ws.rec.dims.every((d) => d.region === HOME)).toBe(true)
      // Only the home region's own clients (CloudFront's metrics are always read in us-east-1, the home region here).
      expect(ws.rec.built.filter((b) => !b.endsWith(`:${HOME}`))).toEqual(effective ? [`eks:${EU}`] : [])
      expect(ws.rec.describes).toEqual(
        effective ? expect.arrayContaining([{ region: HOME, name: 'home-k8s' }, { region: EU, name: 'eu-k8s' }]) : [{ region: HOME, name: 'home-k8s' }]
      )
      expect(ws.rec.describes).toHaveLength(effective ? 2 : 1)

      // FD-8: the sweep line names the gate.
      const sweepLines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('cloudwatch_sweep_calls'))
      expect(sweepLines).toHaveLength(1)
      expect(JSON.parse(sweepLines[0].slice(sweepLines[0].indexOf('{')))).toMatchObject({ gate: effective ? 'eks_only' : 'home_only' })
    }
  )
})

// ─── FD-F, FD-E/RC-1: the rows and the per-type counts ───────────────────────
describe('rows and counts (FD-F, FD-E, RC-1)', () => {
  it.each<[State, boolean]>([['off', true], ['killed', true], ['on', false]])(
    '%s: rows outside the region are listed as outside_region; from_earlier_scan is %p for them, never on another row',
    async (state, earlier) => {
      const ws = await make(state, `rows-${state}`)
      const oh = await get(ws, '/observability/resources?range=1h&pageSize=100')
      const rows = byName(oh.resources)
      for (const name of ['eu-ec2', 'blank-ec2', 'eu-db', 'eu-fn', 'eu-k8s']) {
        expect(rows[name]).toMatchObject({ check_status: 'unknown', unknown_reason: 'outside_region' })
        if (earlier) expect(rows[name].from_earlier_scan).toBe(true)
        else expect(rows[name]).not.toHaveProperty('from_earlier_scan')
      }
      for (const name of ['home-ec2', 'other-account-ec2', 'home-k8s', 'cdn']) expect(rows[name]).not.toHaveProperty('from_earlier_scan')
      expect(rows['other-account-ec2']).toMatchObject({ unknown_reason: 'outside_account' })
      // The checked other-region EKS cluster carries its own region's result only while ON.
      if (earlier) expect(rows['eu-k8s']).not.toHaveProperty('own_region_result')
      else expect(rows['eu-k8s'].own_region_result).toBeDefined()

      // RC-1: outside_scope also counts the other AWS account's row; outside_region does not.
      expect(oh.type_breakdown.ec2).toMatchObject({ outside_scope: 3, outside_region: 2 })
      expect(oh.type_breakdown.rds).toMatchObject({ outside_scope: 1, outside_region: 1 })
      expect(oh.type_breakdown.lambda).toMatchObject({ outside_scope: 1, outside_region: 1 })
      expect(oh.type_breakdown.eks).toMatchObject({ outside_scope: 1, outside_region: 1, outside_region_checked: earlier ? 0 : 1 })
      expect(oh.type_breakdown.cloudfront).not.toHaveProperty('outside_region')
      expect(oh.fleet_summary).not.toHaveProperty('outside_region')
    }
  )
})

// ─── FD-2/FD-H: Dashboard counts = Operational Health counts ─────────────────
describe('FD-H: the Dashboard counts exactly what Operational Health counts in the region, both states', () => {
  it.each<State>(['off', 'killed', 'on'])('%s', async (state) => {
    const ws = await make(state, `counts-${state}`)
    const dash = await get(ws, '/cloudwatch/metrics?range=1h&pageSize=100')
    const oh = await get(ws, '/observability/resources?range=1h&pageSize=100')

    const counted = dash.services.filter((s: any) => s.countedOnDashboard !== false).map((s: any) => s.name).sort()
    const inRegion = oh.resources.filter((r: any) => r.unknown_reason !== 'outside_region').map((r: any) => r.name).sort()
    expect(counted).toEqual(inRegion)
    expect(counted).toEqual(['cdn', 'home-ec2', 'home-k8s', 'other-account-ec2'])
    expect(dash.healthSummary.total).toBe(counted.length)
    // Every row stays listed on both (FD-2), and both answers carry the same effective scope.
    expect(dash.services.map((s: any) => s.name).sort()).toEqual(oh.resources.map((r: any) => r.name).sort())
    expect(dash.multiRegionEffective).toBe(state === 'on')
    expect(dash.multiRegionEffective).toBe(oh.multi_region_effective)
    // Board 0 row 13: other-region EKS clusters still named for the Dashboard's EKS part.
    expect(dash.healthSummary.eks).toMatchObject({ outsideHomeRegion: 1, outsideHomeRegionExisting: 1 })
  })
})

// ─── FD-5, FD-9, FD-I: no answer from the other setting is ever served ──────
describe('FD-5: the 45 s slot, the in-flight join, the AI peek and Services Intelligence follow the effective scope', () => {
  const peek = (ws: Ws) => operationsSources.peekEvaluation(ws.orgId)
  const intelligence = (ws: Ws) => new ServicesIntelligenceService().get(ws.orgId)

  it('OFF→ON (the workspace row added): the OFF answer is never served again; the next sweep is ON', async () => {
    const ws = await make('off', 'cache-off-on')
    const off = await sweepOf(ws.orgId)
    expect(off.multiRegionEffective).toBe(false)
    expect((await peek(ws))?.data).toBe(off)
    expect((await intelligence(ws)).health.cache).toBe('hit')

    await workspaceRowOn(ws)
    expect(await peek(ws)).toBeNull()
    expect((await intelligence(ws)).health.cache).toBe('miss')
    const on = await sweepOf(ws.orgId)
    expect(on).not.toBe(off)
    expect(on.multiRegionEffective).toBe(true)
    expect(ws.rec.built.filter((b) => !b.endsWith(`:${HOME}`))).toEqual([`eks:${EU}`])
    expect((await peek(ws))?.data).toBe(on)
  })

  it('ON→OFF (the global kill over a stored row): the ON answer is never served again; the next sweep is OFF', async () => {
    const ws = await make('on', 'cache-on-off')
    const on = await sweepOf(ws.orgId)
    expect(on.multiRegionEffective).toBe(true)
    expect((await intelligence(ws)).health.cache).toBe('hit')

    await killWorkspace(ws)
    expect(await peek(ws)).toBeNull()
    expect((await intelligence(ws)).health.cache).toBe('miss')
    const describesBefore = ws.rec.describes.length
    const off = await sweepOf(ws.orgId)
    expect(off).not.toBe(on)
    expect(off.multiRegionEffective).toBe(false)
    expect(ws.rec.describes.slice(describesBefore)).toEqual([{ region: HOME, name: 'home-k8s' }])
    expect((await peek(ws))?.data).toBe(off)

    // Back ON: the OFF answer is not served either.
    await reviveWorkspace(ws)
    expect(await peek(ws)).toBeNull()
    const again = await sweepOf(ws.orgId)
    expect(again).not.toBe(off)
    expect(again.multiRegionEffective).toBe(true)
  })

  it.each<[string, State, (ws: Ws) => Promise<void>]>([
    ['OFF→ON', 'off', workspaceRowOn],
    ['ON→OFF', 'on', killWorkspace],
  ])('%s while a sweep is in flight: the new request never joins it, and the late one never serves the new scope', async (_name, state, flip) => {
    const ws = await make(state, `inflight-${state}`)
    const service = new CloudWatchService()
    const finish: Array<(value: CloudWatchMetrics) => void> = []
    const settings: boolean[] = []
    jest.spyOn(CloudWatchService.prototype as any, 'computeMetrics').mockImplementation((...args: unknown[]) => {
      settings.push((args[2] as { effective: boolean }).effective)
      return new Promise((resolve) => finish.push(resolve))
    })
    const first = service.getMetrics(ws.orgId, '1h')
    await new Promise((r) => setTimeout(r, 50))
    await flip(ws)
    const second = service.getMetrics(ws.orgId, '1h')
    await new Promise((r) => setTimeout(r, 50))
    expect(settings).toEqual([state === 'on', state !== 'on'])

    const [a, b] = [{ tag: 'first', multiRegionEffective: state === 'on' }, { tag: 'second', multiRegionEffective: state !== 'on' }] as unknown as CloudWatchMetrics[]
    finish[1](b)
    finish[0](a)
    expect(await second).toBe(b)
    expect(await first).toBe(a)
    // The late first answer is stamped with its own (old) scope: whatever the slot holds now, a
    // request or a peek under the new scope is never served it (a miss sweeps again instead).
    expect(service.peekCachedMetrics(ws.orgId, 60_000, state !== 'on')?.data).not.toBe(a)
    const third = { tag: 'third', multiRegionEffective: state !== 'on' } as unknown as CloudWatchMetrics
    ;(CloudWatchService.prototype as any).computeMetrics.mockImplementation(async () => third)
    const next = await service.getMetrics(ws.orgId, '1h')
    expect(next).not.toBe(a)
    expect([b, third]).toContain(next)
  })

  it('tenant isolation: one workspace ON and one OFF each get only their own entry, on every reader', async () => {
    const a = await make('on', 'tenant-a')
    const b = await make('off', 'tenant-b')
    const forA = await sweepOf(a.orgId)
    const forB = await sweepOf(b.orgId)
    expect([forA.multiRegionEffective, forB.multiRegionEffective]).toEqual([true, false])
    expect(forA.accountId).toBe(a.accountId)
    expect(forB.accountId).toBe(b.accountId)
    expect((await peek(a))?.data).toBe(forA)
    expect((await peek(b))?.data).toBe(forB)
    expect(cloudWatchService.peekCachedMetrics(b.orgId, 60_000, true)).toBeNull()
    expect(cloudWatchService.peekCachedMetrics(a.orgId, 60_000, false)).toBeNull()
    expect(b.rec.built.filter((x) => !x.endsWith(`:${HOME}`))).toEqual([])
    expect(a.rec.built.filter((x) => !x.endsWith(`:${HOME}`))).toEqual([`eks:${EU}`])
  })

  it('account isolation: a reconnect to another account with the same setting is a miss', async () => {
    const ws = await make('on', 'account-switch')
    const first = await sweepOf(ws.orgId)
    await pool.query(`UPDATE aws_accounts SET role_arn = $2 WHERE org_id = $1`, [ws.orgId, `arn:aws:iam::${ws.accountId}:role/DevControlTest-Other`])
    const second = await sweepOf(ws.orgId)
    expect(second).not.toBe(first)
    expect(second.multiRegionEffective).toBe(true)
  })
})

// ─── Unit: the predicates ─────────────────────────────────────────────────────
describe('the predicates', () => {
  it.each<[string, string | null | undefined, boolean]>([
    ['cloudfront', 'global', true],
    ['cloudfront', null, true],
    ['s3', 'us-west-2', true],
    ['ec2', HOME, true],
    ['eks', HOME, true],
    ['ec2', EU, false],
    ['eks', EU, false],
    ['ec2', null, false],
    ['ec2', undefined, false],
    ['ec2', '', false],
    ['rds', 'global', false],
  ])('isCountedInHomeScope(%s, %p) = %p', (type, region, expected) => {
    expect(isCountedInHomeScope(type, region, HOME)).toBe(expected)
  })

  it('sweepGateOf: only a clean effective ON is eks_only', () => {
    expect(sweepGateOf({ effective: true })).toBe('eks_only')
    expect(sweepGateOf({ effective: false })).toBe('home_only')
    expect(sweepGateOf(undefined)).toBe('home_only')
    expect(sweepGateOf({ effective: 'true' as unknown as boolean })).toBe('home_only')
  })

  it.each<[string, string | null, 'home_only' | 'eks_only' | 'all_regions', boolean]>([
    ['ec2', HOME, 'home_only', true],
    ['ec2', null, 'home_only', true],
    ['ec2', EU, 'home_only', false],
    ['ec2', EU, 'eks_only', false],
    ['eks', EU, 'home_only', false],
    ['eks', EU, 'eks_only', true],
    ['cloudfront', 'global', 'home_only', true],
    ['ec2', EU, 'all_regions', true],
  ])('isCheckedBySweep(%s in %p, %s) = %p', (type, region, gate, expected) => {
    expect(isCheckedBySweep({ resource_type: type, region } as any, HOME, gate)).toBe(expected)
  })

  it('FD-C: withReadRegion names the region a read was made in, only when a read was made', () => {
    const evaluation = { status: 'healthy' } as any
    expect(withReadRegion(evaluation, { resourceExists: true, monitored: true, region: EU, homeRegion: HOME } as any)).toMatchObject({ resourceRegion: EU, homeRegion: HOME })
    expect(withReadRegion(evaluation, { resourceExists: false, monitored: false } as any)).not.toHaveProperty('resourceRegion')
  })
})
