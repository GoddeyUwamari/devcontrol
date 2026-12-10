/**
 * EKS health truth, backend fix round 4, F2 (founder ruling Dec 8; review L-2): the 24 h
 * "None found" freshness (FD-5) counts only a successful discovery scan that covered the
 * CURRENT home region.
 *
 * Discovery jobs record the regions they scanned (resource_discovery_jobs.regions): a
 * home-region scan opens its job with the home region at the time (awsResourceDiscovery.ts
 * openDiscoveryJob), a multi-region scan lists the regions it started. So the reader requires
 * the current home region to be among them.
 *
 * Against live Postgres, as the test superuser. Placeholders only.
 *
 * Behaviour with an unchanged home region is also pinned by
 * eks-discovery-freshness.query-split.test.ts, whose oracle (the reader at 6ebe34cf, verbatim)
 * must still equal the new reader on every fixture there: all of them scan the home region.
 */
import { Pool } from 'pg'
import { readEksDiscoveryFreshness } from '../eks-discovery-freshness'

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
})

const OLD_HOME = 'eu-west-1'
const NEW_HOME = 'us-east-1'
const HOUR = 3_600_000
const created: string[] = []

let t0: Date
const at = (hoursAgo: number) => new Date(t0.getTime() - hoursAgo * HOUR)

async function insertOrg(): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'free', 'free') RETURNING id`,
    [`EKS Home Org ${suffix}`, `eks-home-org-${suffix}`, `EKS Home Org ${suffix}`]
  )
  created.push(rows[0].id)
  return rows[0].id
}

/** A completed EKS discovery job `hoursAgo`, recording the regions it scanned (null = none recorded). */
async function job(orgId: string, hoursAgo: number, regions: string[] | null, { warnings = [] as string[] } = {}) {
  await pool.query(
    `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, completed_at, created_at, resource_types, regions, warnings)
     VALUES ($1, 'completed', $2::timestamptz - interval '3 minutes', $2, $2::timestamptz - interval '3 minutes', $3, $4, $5::jsonb)`,
    [orgId, at(hoursAgo), ['ec2', 'eks'], regions, warnings.length > 0 ? JSON.stringify(warnings) : null]
  )
}

const read = (orgId: string, homeRegion: string) => readEksDiscoveryFreshness(pool, orgId, homeRegion, null, null)

beforeAll(async () => {
  t0 = (await pool.query('SELECT now() AS now')).rows[0].now
})

afterAll(async () => {
  if (created.length > 0) {
    await pool.query('DELETE FROM resource_discovery_jobs WHERE organization_id = ANY($1)', [created])
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [created])
  }
  await pool.end()
})

describe('F2: freshness counts only a scan that covered the current home region', () => {
  it('home region changed: a clean scan of the old home region is not fresh, so "None found" is not claimed', async () => {
    const org = await insertOrg()
    await job(org, 1, [OLD_HOME])
    // Before the change, the same scan is the old home region's fresh discovery.
    expect(await read(org, OLD_HOME)).toEqual({ last_successful_at: at(1), stale: false })
    // After it, it says nothing about the new home region.
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: null, stale: true })
  })

  it('a newer old-region scan never hides that the new home region\'s last scan is older than 24 h', async () => {
    const org = await insertOrg()
    await job(org, 30, [NEW_HOME])
    await job(org, 1, [OLD_HOME])
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: at(30), stale: true })
  })

  it('a scan of the new home region is fresh, whatever older old-region scans exist', async () => {
    const org = await insertOrg()
    await job(org, 3, [OLD_HOME])
    await job(org, 2, [NEW_HOME])
    await job(org, 1, [OLD_HOME])
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: at(2), stale: false })
  })

  it('a multi-region scan that covered the new home region is fresh; one that did not is not', async () => {
    const org = await insertOrg()
    await job(org, 1, [OLD_HOME, 'ap-southeast-2'])
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: null, stale: true })
    await job(org, 2, [NEW_HOME, OLD_HOME])
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: at(2), stale: false })
  })

  it('N-3: a scan that lists the OLD home region first still covers the new one (any recorded region, not the first)', async () => {
    const org = await insertOrg()
    await job(org, 1, [OLD_HOME, NEW_HOME])
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: at(1), stale: false })
    // The same job is also the old home region's fresh discovery.
    expect(await read(org, OLD_HOME)).toEqual({ last_successful_at: at(1), stale: false })
  })

  it('the gap-warning rule still applies to the new home region\'s scans', async () => {
    const org = await insertOrg()
    await job(org, 2, [NEW_HOME])
    await job(org, 1, [NEW_HOME], { warnings: ['resource_explorer_no_view'] })
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: at(2), stale: false })
  })

  it('a job that recorded no regions never counts (fail safe: too old, never too new)', async () => {
    const org = await insertOrg()
    await job(org, 1, null)
    await job(org, 2, [])
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: null, stale: true })
  })

  it('home region unchanged: behaves as before (the newest clean scan of it, 24 h bound)', async () => {
    const org = await insertOrg()
    await job(org, 25, [NEW_HOME])
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: at(25), stale: true })
    await job(org, 23, [NEW_HOME])
    expect(await read(org, NEW_HOME)).toEqual({ last_successful_at: at(23), stale: false })
  })

  it('another organization\'s scan of the new home region never makes this one fresh', async () => {
    const [a, b] = [await insertOrg(), await insertOrg()]
    await job(a, 1, [OLD_HOME])
    await job(b, 0.5, [NEW_HOME])
    expect(await read(a, NEW_HOME)).toEqual({ last_successful_at: null, stale: true })
    expect(await read(b, NEW_HOME)).toEqual({ last_successful_at: at(0.5), stale: false })
  })
})
