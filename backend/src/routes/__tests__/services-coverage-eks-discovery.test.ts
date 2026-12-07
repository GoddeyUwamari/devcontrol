/**
 * GET /api/services/coverage: the additive `eks_discovery` block (EKS health truth,
 * FD-5 / FD-6; eks-discovery-freshness.ts). Real route over an in-process HTTP server
 * against live Postgres, as services-coverage.pr3a.test.ts. Every identifier is synthetic.
 *
 * Policy under test:
 *   - present only with an AWS account connected AND the newest completed scan listing
 *     `eks`; absent otherwise (no account, no scan, Free-plan types), so those responses
 *     keep every byte;
 *   - last_successful_at = the newest completed EKS scan with no gap warning; stale after
 *     24 h on the database clock;
 *   - the extended-support flag compares the newest completed cost scan's listed count with
 *     the home region's discovered (not terminated) EKS rows; absent without such a check;
 *   - nothing crosses organizations: by the explicit predicates and by RLS alone.
 */
import { Client } from 'pg'
import servicesCoverageRoutes from '../services-coverage.routes'
import { ISSUE_EKS_EXTENDED_SUPPORT } from '../../config/optimization-rules'
import { createRoleGateHarness, RoleGateOrg } from './role-gate-harness'
import { ensureSharedFixtureTable } from './shared-fixture-tables'

const harness = createRoleGateHarness('services-coverage-eks')
const { pool } = harness
const ACCOUNT = '123456789012'
const HOME = 'us-east-1'

interface Recorded { text: string; values: unknown[] }
const recorded: Recorded[] = []
const originalClientQuery = Client.prototype.query

let seq = 0
async function orgWith({ account = true } = {}): Promise<RoleGateOrg> {
  const org = await harness.buildOrg()
  seq += 1
  if (account) {
    await pool.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, connected_at, status)
       VALUES ($1, $2, $3, 'external-id-1', $4, now() - interval '30 days', 'active')`,
      [org.orgId, `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, `eks-${seq}-${org.orgId}`.slice(0, 32), HOME]
    )
  }
  return org
}

/** A completed discovery job `hours` ago (database clock). */
async function job(orgId: string, hours: number, { types = ['ec2', 'eks'], warnings = [] as string[], status = 'completed' } = {}) {
  await pool.query(
    `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, completed_at, created_at, resource_types, regions, warnings)
     VALUES ($1, $5, now() - ($2::float8 * interval '1 hour') - interval '3 minutes', now() - ($2::float8 * interval '1 hour'),
             now() - ($2::float8 * interval '1 hour') - interval '3 minutes', $3, $4, $6::jsonb)`,
    [orgId, hours, types, [HOME], status, warnings.length > 0 ? JSON.stringify(warnings) : null]
  )
}

async function cluster(orgId: string, name: string, { region = HOME, status = 'unknown' } = {}) {
  await pool.query(
    `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, tags, metadata)
     VALUES ($1, $2, $3, $3, 'eks', $4, $5, '{}', '{}')`,
    [orgId, `arn:aws:eks:${region}:${ACCOUNT}:cluster/${name}-${orgId.slice(0, 8)}`, `${name}-${orgId.slice(0, 8)}`, region, status]
  )
}

async function costRun(orgId: string, hours: number, listed: number, { outcome = 'complete' } = {}) {
  const checks = [
    { rule_id: 'eks_extended_support', issue: ISSUE_EKS_EXTENDED_SUPPORT, outcome, detected: 0, unknown: 0, ...(outcome === 'complete' ? { eks_extended_support: { evaluated: listed, flagged: 0 } } : { failure_reason: 'error' }) },
  ]
  await pool.query(
    `INSERT INTO cost_analysis_runs (organization_id, status, source, started_at, completed_at, created_at, checks)
     VALUES ($1, 'completed', 'discovery', now() - ($2::float8 * interval '1 hour'), now() - ($2::float8 * interval '1 hour'), now() - ($2::float8 * interval '1 hour'), $3::jsonb)`,
    [orgId, hours, JSON.stringify(checks)]
  )
}

async function coverageOf(org: RoleGateOrg): Promise<any> {
  const res = await harness.sendAs(org.orgId, org.viewer, 'GET', '/services/coverage')
  expect(res.status).toBe(200)
  return (await res.json()).coverage
}

beforeAll(async () => {
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const arg = args[0] as string | { text?: string; values?: unknown[] } | null
    recorded.push({
      text: typeof arg === 'string' ? arg : arg?.text ?? '',
      values: (typeof arg === 'string' ? (Array.isArray(args[1]) ? args[1] : []) : arg?.values ?? []) as unknown[],
    })
    return (originalClientQuery as (...a: unknown[]) => unknown).apply(this, args)
  } as typeof Client.prototype.query
  await ensureSharedFixtureTable(pool, 'aws_accounts')
  await harness.listen((app) => {
    app.use('/api/services/coverage', servicesCoverageRoutes)
  })
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  Client.prototype.query = originalClientQuery
  await harness.close(async (orgIds) => {
    for (const table of ['aws_resources', 'resource_discovery_jobs', 'cost_analysis_runs']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds])
    }
    await pool.query('DELETE FROM aws_accounts WHERE org_id = ANY($1)', [orgIds])
  })
})

describe('absent where not applicable (those responses keep every byte)', () => {
  it('no AWS account', async () => {
    const org = await orgWith({ account: false })
    await job(org.orgId, 1)
    expect('eks_discovery' in (await coverageOf(org))).toBe(false)
  })

  it('no completed scan yet', async () => {
    const org = await orgWith()
    expect('eks_discovery' in (await coverageOf(org))).toBe(false)
  })

  it('the newest completed scan did not list EKS (the Free plan\'s types)', async () => {
    const org = await orgWith()
    await job(org.orgId, 30)
    await job(org.orgId, 1, { types: ['ec2', 'ebs', 'rds', 's3'] })
    expect('eks_discovery' in (await coverageOf(org))).toBe(false)
  })
})

describe('FD-5: last successful EKS discovery and the 24 h stale flag', () => {
  it('a clean scan 1 h ago: fresh, its time', async () => {
    const org = await orgWith()
    await job(org.orgId, 1)
    const eks = (await coverageOf(org)).eks_discovery
    expect(eks.stale).toBe(false)
    expect(Date.now() - Date.parse(eks.last_successful_at)).toBeGreaterThan(3_500_000)
    expect(Date.now() - Date.parse(eks.last_successful_at)).toBeLessThan(3_700_000 + 60_000)
    expect(Object.keys(eks)).toEqual(['last_successful_at', 'stale'])
  })

  it('the newest scan had no default view: the last successful one is older, and 30 h old is stale', async () => {
    const org = await orgWith()
    await job(org.orgId, 30)
    await job(org.orgId, 1, { warnings: ['resource_explorer_no_view'] })
    const eks = (await coverageOf(org)).eks_discovery
    expect(eks.stale).toBe(true)
    expect(Date.now() - Date.parse(eks.last_successful_at)).toBeGreaterThan(29 * 3_600_000)
  })

  it('no successful EKS discovery at all: null and stale', async () => {
    const org = await orgWith()
    await job(org.orgId, 1, { warnings: ['resource_explorer_denied'] })
    expect((await coverageOf(org)).eks_discovery).toEqual({ last_successful_at: null, stale: true })
  })

  it('a failed job never counts', async () => {
    const org = await orgWith()
    await job(org.orgId, 2)
    await job(org.orgId, 1, { status: 'failed' })
    expect((await coverageOf(org)).eks_discovery.stale).toBe(false)
  })
})

describe('FD-6: the extended-support listing is a consistency flag only', () => {
  it('listed 2, discovered 1 (home, not terminated; other regions and terminated rows not counted) → mismatch', async () => {
    const org = await orgWith()
    await job(org.orgId, 1)
    await cluster(org.orgId, 'a')
    await cluster(org.orgId, 'b', { status: 'terminated' })
    await cluster(org.orgId, 'c', { region: 'eu-west-1' })
    await costRun(org.orgId, 2, 2)
    const eks = (await coverageOf(org)).eks_discovery
    expect(eks.extended_support_mismatch).toBe(true)
    expect(eks.extended_support_check).toMatchObject({ listed: 2, discovered: 1 })
    expect(eks.stale).toBe(false)
  })

  it('equal counts: no mismatch; it never makes a stale discovery fresh', async () => {
    const org = await orgWith()
    await job(org.orgId, 40)
    await costRun(org.orgId, 1, 0)
    expect((await coverageOf(org)).eks_discovery).toMatchObject({ stale: true, extended_support_mismatch: false })
  })

  it('a failed extended-support check is ignored: the newest COMPLETED check is used, or none', async () => {
    const org = await orgWith()
    await job(org.orgId, 1)
    await costRun(org.orgId, 1, 0, { outcome: 'failed' })
    expect('extended_support_mismatch' in (await coverageOf(org)).eks_discovery).toBe(false)
    await costRun(org.orgId, 5, 3)
    expect((await coverageOf(org)).eks_discovery.extended_support_check.listed).toBe(3)
  })
})

describe('tenant isolation', () => {
  it('another organization\'s jobs, clusters and cost scans are never read (explicit predicates)', async () => {
    const a = await orgWith()
    const b = await orgWith()
    await job(a.orgId, 1)
    await job(b.orgId, 30)
    await job(b.orgId, 0.5)
    await cluster(b.orgId, 'b1')
    await costRun(b.orgId, 1, 9)
    const eks = (await coverageOf(a)).eks_discovery
    expect(eks).toEqual({ last_successful_at: expect.any(String), stale: false })
    expect(Date.now() - Date.parse(eks.last_successful_at)).toBeGreaterThan(3_500_000)
  })

  it('by row-level security alone: as devcontrol with the organization predicates removed', async () => {
    const a = await orgWith()
    const b = await orgWith()
    await job(a.orgId, 1)
    await cluster(b.orgId, 'b1')
    await costRun(b.orgId, 1, 9)
    const start = recorded.length
    await coverageOf(a)
    const [statement] = recorded.slice(start).filter((r) => /AS discovered/.test(r.text))
    expect(statement).toBeDefined()
    const stripped = statement.text
      .split('ej.organization_id = $1').join('$1::uuid IS NOT NULL')
      .split('r.organization_id = $1').join('$1::uuid IS NOT NULL')
    expect(stripped).not.toMatch(/organization_id = \$1/)
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('GRANT SELECT ON aws_resources, resource_discovery_jobs, cost_analysis_runs TO devcontrol')
      await client.query('SET LOCAL ROLE devcontrol')
      await client.query("SELECT set_config('app.current_organization_id', $1, true)", [a.orgId])
      const asA = (await client.query(stripped, statement.values)).rows[0]
      expect([asA.discovered, asA.listed, asA.jobs.length]).toEqual([0, null, 1])
      await client.query("SELECT set_config('app.current_organization_id', $1, true)", [b.orgId])
      const asB = (await client.query(stripped, statement.values)).rows[0]
      expect([asB.discovered, asB.listed, asB.jobs.length]).toEqual([1, 9, 0])
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })
})
