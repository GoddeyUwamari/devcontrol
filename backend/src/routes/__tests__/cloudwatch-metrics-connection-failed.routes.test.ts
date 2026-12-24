/**
 * GET /api/cloudwatch/metrics (P1, PB-2): `reason: 'connection_failed'` is added to the one existing
 * no-metrics body, only when the organization has an account whose connection couldn't be used. Every
 * other body, compared here as raw JSON text, is what it was: no account, the two error answers, 401, a
 * bad cursor and success (the full success body is also pinned by cloudwatch-metrics-legacy-payload.test.ts).
 * Placeholders only.
 */
import express from 'express'
import http from 'http'
import { Pool } from 'pg'
import cloudwatchRoutes from '../cloudwatch.routes'
import { authService } from '../../services/auth.service'
import { AwsAssumeRoleFailedError, AWSClientFactory } from '../../services/aws-client-factory.service'
import awsCostService from '../../services/aws-cost.service'
import { classifyAssumeRoleError } from '../../services/connect-role-check'
import { PlatformAwsCredentialsUnavailableError, PLATFORM_AWS_UNAVAILABLE_MESSAGE } from '../../services/platform-sts'
import * as accountsRepository from '../../repositories/aws-accounts.repository'
import { deleteFleetOrgs, fakeClients, insertFleetOrg, mixedFleet, mixedMetrics } from './observability-fleet-fixture'

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
})
const createdOrgIds: string[] = []
const createdUserIds: string[] = []
let server: http.Server
let baseUrl: string

beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use('/api/cloudwatch', cloudwatchRoutes)
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const address = server.address()
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/api/cloudwatch`
})
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deleteFleetOrgs(pool, createdOrgIds)
  if (createdUserIds.length > 0) await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds])
  await pool.end()
})
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(awsCostService, 'fetchMonthlyCosts').mockResolvedValue({ total: 42 } as any)
})
afterEach(() => jest.restoreAllMocks())

/** A signed-in organization with one connected account and the mixed fleet. */
async function connectedOrg(label: string) {
  const fleet = await insertFleetOrg(pool, label, mixedFleet)
  createdOrgIds.push(fleet.orgId)
  const { rows } = await pool.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Connection Failed User') RETURNING id`, [
    `cw-connection-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
  ])
  createdUserIds.push(rows[0].id)
  await pool.query(`INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active) VALUES ($1, $2, 'viewer', NOW(), true)`, [fleet.orgId, rows[0].id])
  jest.spyOn(authService, 'verifyToken').mockReturnValue({ userId: rows[0].id, email: 'cw-connection@example.com', organizationId: fleet.orgId, role: 'viewer', type: 'access' } as any)
  return fleet
}

async function getText(query = ''): Promise<{ status: number; text: string }> {
  const res = await fetch(`${baseUrl}/metrics${query}`, { headers: { Authorization: 'Bearer test-token' } })
  return { status: res.status, text: await res.text() }
}

const named = (name: string, extra: Record<string, unknown> = {}) => Object.assign(new Error('synthetic'), { name, ...extra })
/** What createClients throws for each AssumeRole failure, by the existing classification. */
const FAILURES: Array<[string, Error, string]> = [
  ['access denied', named('AccessDenied'), 'trust_denied'],
  ['throttled', named('ThrottlingException'), 'transient'],
  ['timed out', named('TimeoutError'), 'transient'],
  ['anything else', named('ValidationError'), 'permanent'],
]

describe('a connected account whose connection cannot be used', () => {
  it.each(FAILURES)('AssumeRole %s: 200, the same body plus reason, never a more specific cause', async (_label, awsError, kind) => {
    const { orgId } = await connectedOrg('assume')
    expect(classifyAssumeRoleError(awsError)).toBe(kind)
    jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(new AwsAssumeRoleFailedError(orgId, classifyAssumeRoleError(awsError), new Date(), {}))
    expect(await getText()).toEqual({ status: 200, text: '{"success":true,"data":null,"connected":false,"reason":"connection_failed"}' })
  })

  it('served from the 45 s cache: the same answer, with one connection attempt', async () => {
    await connectedOrg('cached')
    const createClients = jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(new Error('AWS_NOT_CONNECTED: synthetic'))
    const first = await getText()
    expect(first.text).toContain('"reason":"connection_failed"')
    expect(await getText()).toEqual(first)
    expect(createClients).toHaveBeenCalledTimes(1)
  })
})

describe('every other answer is unchanged, byte for byte', () => {
  it('no connected account', async () => {
    const { orgId } = await connectedOrg('none')
    await pool.query('DELETE FROM aws_accounts WHERE org_id = $1', [orgId])
    expect(await getText()).toEqual({ status: 200, text: '{"success":true,"data":null,"connected":false}' })
  })

  it('DevControl\'s own AWS identity unavailable: 503', async () => {
    await connectedOrg('platform')
    jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(new PlatformAwsCredentialsUnavailableError(new Error('synthetic')))
    expect(await getText()).toEqual({ status: 503, text: JSON.stringify({ success: false, error: PLATFORM_AWS_UNAVAILABLE_MESSAGE }) })
  })

  it('more than one account, or any unexpected error: 500', async () => {
    const { orgId } = await connectedOrg('error')
    const body = { status: 500, text: '{"success":false,"error":"Failed to fetch CloudWatch metrics"}' }
    const find = jest.spyOn(accountsRepository, 'findEligibleAwsAccount').mockRejectedValueOnce(new accountsRepository.AwsAccountAmbiguousError(orgId, 2))
    expect(await getText()).toEqual(body)
    find.mockRejectedValueOnce(new Error('synthetic'))
    expect(await getText()).toEqual(body)
  })

  it('a bad cursor: 400; no token: 401; neither carries a reason', async () => {
    const { accountId } = await connectedOrg('cursor')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId }))
    expect(await getText('?cursor=not-a-cursor')).toEqual({ status: 400, text: '{"success":false,"error":"Invalid pagination cursor"}' })
    const res = await fetch(`${baseUrl}/metrics`)
    expect(res.status).toBe(401)
    expect(await res.text()).not.toContain('reason')
  })

  it('success: the same envelope and keys, no top-level reason, and no account count is read', async () => {
    const { accountId } = await connectedOrg('ok')
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue(fakeClients({ metrics: mixedMetrics(), accountId }))
    const count = jest.spyOn(accountsRepository, 'countEligibleAwsAccounts')
    const { status, text } = await getText('?pageSize=100')
    const body = JSON.parse(text)
    expect(status).toBe(200)
    expect(Object.keys(body)).toEqual(['success', 'data', 'connected'])
    expect(body.connected).toBe(true)
    expect(count).not.toHaveBeenCalled()
  })
})

it('no metrics and the account count unreadable: the existing 500, never "not connected"', async () => {
  await connectedOrg('count')
  jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(new Error('AWS_NOT_CONNECTED: synthetic'))
  jest.spyOn(accountsRepository, 'countEligibleAwsAccounts').mockRejectedValue(new Error('synthetic'))
  expect(await getText()).toEqual({ status: 500, text: '{"success":false,"error":"Failed to fetch CloudWatch metrics"}' })
})
