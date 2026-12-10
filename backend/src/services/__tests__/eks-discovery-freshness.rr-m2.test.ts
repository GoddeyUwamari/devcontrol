/**
 * EKS freshness, home-region attribution of Resource Explorer codes (founder ruling RR-M2).
 *
 * A discovery job's warnings are one list shared by every region it scanned. A Resource
 * Explorer code disqualifies a job only when it may be the home region's:
 *   1. any other gap warning still disqualifies;
 *   2. a home-region-only job: any Resource Explorer code disqualifies (the region row is
 *      not consulted);
 *   3. a job that scanned other regions too: a Resource Explorer code is ignored only when the
 *      home region's aws_account_regions row (this organization, the current AWS account) was
 *      written by this job (last_scan_started_at = its started_at) with a code that is not a
 *      Resource Explorer code.
 *
 * Against live Postgres through readEksDiscoveryFreshness, as the test superuser (row-level
 * security never limits it), so only the explicit predicates keep organizations and accounts
 * apart here. Synthetic placeholders only.
 */
import { Pool } from 'pg'
import { hasOrganizationPredicate } from '../../repositories/__tests__/helpers/tenant-predicate'
import { DISCOVERY_WARNING_REGION_INCOMPLETE, DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW } from '../discovery-warnings'
import { RESOURCE_EXPLORER_CODES, lastSuccessfulEksDiscovery, readEksDiscoveryFreshness } from '../eks-discovery-freshness'

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
})

const ACCOUNT = '123456789012'
const OTHER_ACCOUNT = '111122223333'
const HOME = 'us-east-1'
const OTHERS = ['eu-west-1', 'ap-southeast-2']
const HOUR = 3_600_000
const created: string[] = []

let t0: Date
const at = (hoursAgo: number) => new Date(t0.getTime() - hoursAgo * HOUR)

async function insertOrg(): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'free', 'free') RETURNING id`,
    [`EKS RR-M2 Org ${suffix}`, `eks-rrm2-org-${suffix}`, `EKS RR-M2 Org ${suffix}`]
  )
  created.push(rows[0].id)
  return rows[0].id
}

/** A discovery job completed `hoursAgo` (started 3 minutes before, to the microsecond); returns its id. */
async function job(
  orgId: string,
  hoursAgo: number,
  { regions = [HOME, ...OTHERS], warnings = [] as string[], status = 'completed' } = {}
): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, completed_at, created_at, resource_types, regions, warnings)
     VALUES ($1, $6::varchar, $2::timestamptz - interval '3 minutes 0.123456 seconds', CASE WHEN $6::varchar = 'completed' THEN $2::timestamptz END,
             $2::timestamptz - interval '3 minutes 0.123456 seconds', $3, $4, $5::jsonb)
     RETURNING id`,
    [orgId, at(hoursAgo), ['ec2', 'eks'], regions, warnings.length > 0 ? JSON.stringify(warnings) : null, status]
  )
  return rows[0].id
}

/**
 * A region's row as recordRegionScanStatus leaves it: last_scan_started_at = the writing job's
 * started_at (plus `offset`, a Postgres interval, to model a row a different scan wrote).
 */
async function regionRow(
  orgId: string,
  writtenBy: string,
  { region = HOME, account = ACCOUNT, code = null as string | null, status = 'ok', offset = '0' } = {}
) {
  await pool.query(
    `INSERT INTO aws_account_regions (organization_id, aws_account_id, region, opt_in_status, enabled, scan_enabled, last_listed_at,
                                      last_scan_status, last_error_code, last_scan_started_at, last_scan_finished_at, last_success_at)
     SELECT $1, $2, $3, 'opt-in-not-required', true, true, now(), $5::varchar, $6::varchar,
            j.started_at + $7::interval, j.started_at + $7::interval + interval '1 minute',
            CASE WHEN $5::varchar = 'ok' THEN j.started_at + $7::interval + interval '1 minute' END
       FROM resource_discovery_jobs j WHERE j.id = $4`,
    [orgId, account, region, writtenBy, status, code, offset]
  )
}

const read = (orgId: string, account: string | null = ACCOUNT) => readEksDiscoveryFreshness(pool, orgId, HOME, null, account)

beforeAll(async () => {
  t0 = (await pool.query('SELECT now() AS now')).rows[0].now
})

afterAll(async () => {
  if (created.length > 0) {
    await pool.query('DELETE FROM aws_account_regions WHERE organization_id = ANY($1)', [created])
    await pool.query('DELETE FROM resource_discovery_jobs WHERE organization_id = ANY($1)', [created])
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [created])
  }
  await pool.end()
})

describe('RR-M2: a Resource Explorer code counts only when it is the home region\'s', () => {
  it('T1 (the founder\'s shape): multi-region job, home row written by it with no code, no_view from other regions → successful', async () => {
    const org = await insertOrg()
    const j = await job(org, 1, { warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    await regionRow(org, j)
    for (const region of OTHERS) await regionRow(org, j, { region, code: DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW })
    expect(await read(org)).toEqual({ last_successful_at: at(1), stale: false })
  })

  it('T1b: every Resource Explorer code from other regions is ignored the same way', async () => {
    for (const code of RESOURCE_EXPLORER_CODES) {
      const org = await insertOrg()
      const j = await job(org, 2, { warnings: [code] })
      await regionRow(org, j)
      await regionRow(org, j, { region: OTHERS[0], code, status: 'partial' })
      expect(await read(org)).toEqual({ last_successful_at: at(2), stale: false })
    }
  })

  it('T2: home row written by the job carries resource_explorer_no_view → disqualified (an older clean job is the last success)', async () => {
    const org = await insertOrg()
    await job(org, 30, { regions: [HOME] })
    const j = await job(org, 1, { warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    await regionRow(org, j, { code: DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW })
    expect(await read(org)).toEqual({ last_successful_at: at(30), stale: true })
  })

  it('T2b: every Resource Explorer code on the home row disqualifies', async () => {
    for (const code of RESOURCE_EXPLORER_CODES) {
      const org = await insertOrg()
      const j = await job(org, 1, { warnings: [code] })
      await regionRow(org, j, { code, status: code.startsWith('resource_explorer_no_') ? 'ok' : 'partial' })
      expect(await read(org)).toEqual({ last_successful_at: null, stale: true })
    }
  })

  it('T3: single-region job (regions = [home]) with no_view and a home row reading ok with no code → disqualified', async () => {
    const org = await insertOrg()
    const j = await job(org, 1, { regions: [HOME], warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    await regionRow(org, j)
    expect(await read(org)).toEqual({ last_successful_at: null, stale: true })
  })

  it('T4: multi-region job whose home row a LATER job has written since → disqualified', async () => {
    const org = await insertOrg()
    const j = await job(org, 2, { warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    // A later scan (still running, so not a candidate itself) wrote the home row.
    const later = await job(org, 0.5, { status: 'running' })
    await regionRow(org, later)
    expect(await read(org)).toEqual({ last_successful_at: null, stale: true })
  })

  it('T4b: a row started one microsecond off the job\'s started_at is not the job\'s (exact comparison, not milliseconds)', async () => {
    const org = await insertOrg()
    const j = await job(org, 1, { warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    await regionRow(org, j, { offset: '1 microsecond' })
    expect(await read(org)).toEqual({ last_successful_at: null, stale: true })
  })

  it('T4c: no home row at all → disqualified', async () => {
    const org = await insertOrg()
    const j = await job(org, 1, { warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    await regionRow(org, j, { region: OTHERS[0], code: DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW })
    expect(await read(org)).toEqual({ last_successful_at: null, stale: true })
  })

  it('T4d (review N-1): no home row, only ANOTHER region\'s row, clean and written by the job → disqualified (never read as the home row)', async () => {
    const org = await insertOrg()
    const j = await job(org, 1, { regions: [HOME, OTHERS[0]], warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    await regionRow(org, j, { region: OTHERS[0] })
    const { rows } = await pool.query(
      `SELECT r.region, r.last_error_code, r.last_scan_started_at = j.started_at AS written_by_job
         FROM aws_account_regions r JOIN resource_discovery_jobs j ON j.id = $2
        WHERE r.organization_id = $1 AND r.aws_account_id = $3`,
      [org, j, ACCOUNT]
    )
    expect(rows).toEqual([{ region: OTHERS[0], last_error_code: null, written_by_job: true }])
    expect(await read(org)).toEqual({ last_successful_at: null, stale: true })
  })

  it('T5: multi-region job with a non-Resource-Explorer gap warning (region_incomplete) and a clean home row → disqualified', async () => {
    const org = await insertOrg()
    const j = await job(org, 1, { warnings: [DISCOVERY_WARNING_REGION_INCOMPLETE] })
    await regionRow(org, j)
    expect(await read(org)).toEqual({ last_successful_at: null, stale: true })
    const k = await job(org, 0.5, { warnings: [DISCOVERY_WARNING_REGION_INCOMPLETE, DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    await pool.query('DELETE FROM aws_account_regions WHERE organization_id = $1', [org])
    await regionRow(org, k)
    expect(await read(org)).toEqual({ last_successful_at: null, stale: true })
  })

  it('T6: a home row of another AWS account, or of another organization, is never used', async () => {
    const [a, b] = [await insertOrg(), await insertOrg()]
    const j = await job(a, 1, { warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    // Same organization, another AWS account (e.g. a former connection): written by the job, no code.
    await regionRow(a, j, { account: OTHER_ACCOUNT })
    // Another organization, the current account, the same started_at, no code.
    await regionRow(b, j)
    expect(await read(a)).toEqual({ last_successful_at: null, stale: true })
    // Control: the current account's own row makes the same job count.
    await regionRow(a, j)
    expect(await read(a)).toEqual({ last_successful_at: at(1), stale: false })
    // And with no AWS account to read for, nothing is read: every Resource Explorer code counts.
    expect(await read(a, null)).toEqual({ last_successful_at: null, stale: true })
  })

  it('the region read is one top-level-scoped statement: this organization, this AWS account, the home region', async () => {
    const org = await insertOrg()
    const j = await job(org, 1, { warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW] })
    await regionRow(org, j)
    const sent: { text: string; values: unknown[] }[] = []
    const recording = {
      query: (text: string, values?: unknown[]) => {
        sent.push({ text, values: values ?? [] })
        return pool.query(text, values)
      },
    }
    expect(await readEksDiscoveryFreshness(recording, org, HOME, null, ACCOUNT)).toEqual({ last_successful_at: at(1), stale: false })
    const onRegions = sent.filter(({ text }) => /\b(FROM|JOIN)\s+aws_account_regions\b/i.test(text))
    expect(onRegions).toHaveLength(1)
    const [{ text, values }] = onRegions
    expect(hasOrganizationPredicate(text, 'aws_account_regions', ['ar'])).toBe(true)
    const param = (column: string) => Number(new RegExp(`(?<![\\w.])(?:ar\\.)?${column}\\s*=\\s*\\$(\\d+)`, 'i').exec(text)![1])
    expect([values[param('organization_id') - 1], values[param('aws_account_id') - 1], values[param('region') - 1]]).toEqual([org, ACCOUNT, HOME])
    expect(text).not.toMatch(/\bOR\b/i)
  })
})

describe('the pure rule (no home evidence: strict)', () => {
  const DONE = new Date('2026-12-09T12:00:00Z')
  const job1 = { completed_at: DONE, warnings: [DISCOVERY_WARNING_RESOURCE_EXPLORER_NO_VIEW], error_message: null, regions: [HOME, ...OTHERS], started_key: 'k' }

  it('without home evidence every Resource Explorer code disqualifies, as before', () => {
    expect(lastSuccessfulEksDiscovery([job1])).toBeNull()
  })

  it('with a matching clean home row it counts; with no started key on either side it does not', () => {
    expect(lastSuccessfulEksDiscovery([job1], { region: HOME, row: { started_key: 'k', last_error_code: null } })).toEqual(DONE)
    expect(lastSuccessfulEksDiscovery([{ ...job1, started_key: null }], { region: HOME, row: { started_key: null, last_error_code: null } })).toBeNull()
    expect(lastSuccessfulEksDiscovery([{ ...job1, regions: null }], { region: HOME, row: { started_key: 'k', last_error_code: null } })).toBeNull()
  })
})
