/**
 * EKS health truth, backend fix round 3 (founder ruling, Dec 7): the extended-support read of
 * cost_analysis_runs moved out of a LATERAL subquery into a top-level statement of its own, so
 * its organization predicate is one the cost_analysis_runs tenant-scope guard accepts. The guard
 * itself is unchanged.
 *
 * Against live Postgres, connected as the test superuser (row-level security never limits it),
 * so only the explicit organization predicates keep organizations apart here.
 *
 *  1. Behaviour preservation: `legacyRead` is the reader as it stood at 6ebe34cf, the single
 *     statement with the LATERAL cost-scan read, kept verbatim as an oracle. Every fixture is read
 *     by both and the results must be equal, and each is also pinned to an explicit expected value.
 *  2. Cross-organization: organization A's freshness / mismatch result never reads, counts or is
 *     affected by organization B's cost scans, including when B's are newer.
 *  3. R5 kept: only scans created after connected_at; unknown comparability never a mismatch;
 *     the mismatch never changes last_successful_at or stale.
 */
import { Pool } from 'pg'
import { ISSUE_EKS_EXTENDED_SUPPORT } from '../../config/optimization-rules'
import { hasOrganizationPredicate } from '../../repositories/__tests__/helpers/tenant-predicate'
import {
  EKS_DISCOVERY_JOBS_READ,
  eksDiscoveryFreshnessOf,
  readEksDiscoveryFreshness,
  type EksDiscoveryFreshness,
  type EksJobRow,
} from '../eks-discovery-freshness'

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || 'postgres',
})

const ACCOUNT = '123456789012'
const HOME = 'us-east-1'
const HOUR = 3_600_000
const created: string[] = []

/** The reader at 6ebe34cf, verbatim (SQL and row mapping): the behaviour the split must keep. */
async function legacyRead(orgId: string, homeRegion: string, connectedAt: Date | null): Promise<EksDiscoveryFreshness> {
  const since = connectedAt instanceof Date && !Number.isNaN(connectedAt.getTime()) ? connectedAt : null
  const { rows } = await pool.query(
    `SELECT now() AS db_now,
            COALESCE((
              SELECT json_agg(json_build_object('completed_at', j.completed_at, 'warnings', j.warnings, 'error_message', j.error_message)
                              ORDER BY j.completed_at DESC NULLS LAST, j.created_at DESC, j.id DESC)
                FROM (SELECT ej.completed_at, ej.created_at, ej.id, ej.error_message, to_jsonb(ej) -> 'warnings' AS warnings
                        FROM resource_discovery_jobs ej
                       WHERE ej.organization_id = $1 AND ej.status = 'completed' AND 'eks' = ANY(ej.resource_types)
                       ORDER BY ej.completed_at DESC NULLS LAST, ej.created_at DESC, ej.id DESC
                       LIMIT $3) j
            ), '[]'::json) AS jobs,
            (SELECT COUNT(*) FROM aws_resources r
              WHERE r.organization_id = $1 AND r.resource_type = 'eks' AND r.status <> 'terminated' AND r.region = $2)::int AS discovered,
            es.counts, es.checked_at
       FROM (SELECT 1) one
       LEFT JOIN LATERAL (
         SELECT c.value -> 'eks_extended_support' AS counts, r.completed_at AS checked_at
           FROM cost_analysis_runs r
           CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.checks) = 'array' THEN r.checks ELSE '[]'::jsonb END) c
          WHERE r.organization_id = $1 AND r.completed_at IS NOT NULL
            AND $5::timestamptz IS NOT NULL AND r.created_at > $5::timestamptz
            AND c.value ->> 'issue' = $4 AND c.value ->> 'outcome' = 'complete'
            AND c.value ? 'eks_extended_support'
          ORDER BY r.completed_at DESC, r.created_at DESC
          LIMIT 1
       ) es ON true`,
    [orgId, homeRegion, EKS_DISCOVERY_JOBS_READ, ISSUE_EKS_EXTENDED_SUPPORT, since]
  )
  const row = rows[0]
  const toDate = (value: unknown): Date | null => (value === null || value === undefined ? null : new Date(value as string))
  const jobs: EksJobRow[] = (Array.isArray(row.jobs) ? row.jobs : []).map((job: any) => ({
    completed_at: toDate(job.completed_at),
    warnings: job.warnings,
    error_message: typeof job.error_message === 'string' ? job.error_message : null,
  }))
  return eksDiscoveryFreshnessOf({
    jobs,
    dbNow: row.db_now instanceof Date ? row.db_now : new Date(row.db_now),
    discovered: row.discovered,
    extendedSupport: row.checked_at === null || row.checked_at === undefined ? null : { counts: row.counts, checked_at: toDate(row.checked_at) },
  })
}

let t0: Date
const at = (hoursAgo: number) => new Date(t0.getTime() - hoursAgo * HOUR)

async function insertOrg(): Promise<string> {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'free', 'free') RETURNING id`,
    [`EKS Split Org ${suffix}`, `eks-split-org-${suffix}`, `EKS Split Org ${suffix}`]
  )
  created.push(rows[0].id)
  return rows[0].id
}

async function job(orgId: string, hoursAgo: number, { warnings = [] as string[] } = {}) {
  await pool.query(
    `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, completed_at, created_at, resource_types, regions, warnings)
     VALUES ($1, 'completed', $2::timestamptz - interval '3 minutes', $2, $2::timestamptz - interval '3 minutes', $3, $4, $5::jsonb)`,
    [orgId, at(hoursAgo), ['ec2', 'eks'], [HOME], warnings.length > 0 ? JSON.stringify(warnings) : null]
  )
}

async function cluster(orgId: string, name: string, { region = HOME, status = 'unknown' } = {}) {
  const id = `${name}-${orgId.slice(0, 8)}`
  await pool.query(
    `INSERT INTO aws_resources (organization_id, resource_arn, resource_id, resource_name, resource_type, region, status, tags, metadata)
     VALUES ($1, $2, $3, $3, 'eks', $4, $5, '{}', '{}')`,
    [orgId, `arn:aws:eks:${region}:${ACCOUNT}:cluster/${id}`, id, region, status]
  )
}

/** The stored counts as the detector writes them. */
function storedCounts(listed: number, { connected = 0, describeFailed = 0 } = {}) {
  return {
    evaluated: listed,
    flagged: 0,
    not_flagged: { standard_support: listed - connected - describeFailed, upgrade_policy_standard: 0 },
    couldnt_check: {
      describe_failed: describeFailed, identity_mismatch: 0, cluster_status: 0, version_missing: 0, version_not_listed: 0,
      version_conflict: 0, version_status_unrecognised: 0, dates_contradict_status: 0, unsupported_version: 0, upgrade_policy_unknown: 0,
    },
    excluded: { outposts_local: 0, connected, deleting: 0, not_found: 0 },
  }
}

const eksCheck = (listed: number, opts: { connected?: number; describeFailed?: number } = {}) =>
  ({ rule_id: 'eks_extended_support', issue: ISSUE_EKS_EXTENDED_SUPPORT, outcome: 'complete', detected: 0, unknown: 0, eks_extended_support: storedCounts(listed, opts) })

/** A cost scan. `completedHoursAgo: null` = still running; `checks` is stored as given. */
async function costRun(orgId: string, { createdHoursAgo, completedHoursAgo = createdHoursAgo as number | null, checks }: { createdHoursAgo: number; completedHoursAgo?: number | null; checks: unknown }) {
  await pool.query(
    `INSERT INTO cost_analysis_runs (organization_id, status, source, started_at, completed_at, created_at, checks)
     VALUES ($1, $2, 'discovery', $3, $4, $3, $5::jsonb)`,
    [orgId, completedHoursAgo === null ? 'running' : 'completed', at(createdHoursAgo), completedHoursAgo === null ? null : at(completedHoursAgo), JSON.stringify(checks)]
  )
}

beforeAll(async () => {
  t0 = (await pool.query('SELECT now() AS now')).rows[0].now
})

afterAll(async () => {
  if (created.length > 0) {
    for (const table of ['aws_resources', 'resource_discovery_jobs', 'cost_analysis_runs']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [created])
    }
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [created])
  }
  await pool.end()
})

type Expected = Pick<EksDiscoveryFreshness, 'stale' | 'extended_support_mismatch'> & {
  lastHoursAgo: number | null
  check?: { listed: number; excluded_identified: number; comparable: number; unknown_comparability: number; discovered: number; checkedHoursAgo: number }
}

/** Reads the organization both ways, requires them equal, and pins the result. */
async function expectBothRead(orgId: string, connectedAt: Date | null, expected: Expected) {
  const before = await legacyRead(orgId, HOME, connectedAt)
  const after = await readEksDiscoveryFreshness(pool, orgId, HOME, connectedAt, null)
  expect(after).toEqual(before)
  const { check, lastHoursAgo, ...flags } = expected
  expect(after).toEqual({
    last_successful_at: lastHoursAgo === null ? null : at(lastHoursAgo),
    ...flags,
    ...(check === undefined
      ? {}
      : {
          extended_support_check: {
            listed: check.listed, excluded_identified: check.excluded_identified, comparable: check.comparable,
            unknown_comparability: check.unknown_comparability, discovered: check.discovered, checked_at: at(check.checkedHoursAgo),
          },
        }),
  })
  // Absent, not undefined: the key is left out of the object.
  if (expected.extended_support_mismatch === undefined) expect(Object.keys(after)).toEqual(['last_successful_at', 'stale'])
  return after
}

describe('behaviour preservation: the split read equals the 6ebe34cf statement on the same fixtures', () => {
  it('no cost scan at all: freshness only', async () => {
    const org = await insertOrg()
    await job(org, 1)
    await cluster(org, 'a')
    await expectBothRead(org, at(240), { lastHoursAgo: 1, stale: false })
  })

  it('no discovery job: null and stale, the mismatch still read', async () => {
    const org = await insertOrg()
    await costRun(org, { createdHoursAgo: 2, checks: [eksCheck(1)] })
    await expectBothRead(org, at(240), {
      lastHoursAgo: null, stale: true, extended_support_mismatch: true,
      check: { listed: 1, excluded_identified: 0, comparable: 1, unknown_comparability: 0, discovered: 0, checkedHoursAgo: 2 },
    })
  })

  it('listed 2, discovered 1 (other region and terminated rows not counted): mismatch', async () => {
    const org = await insertOrg()
    await job(org, 1)
    await cluster(org, 'a')
    await cluster(org, 'b', { status: 'terminated' })
    await cluster(org, 'c', { region: 'eu-west-1' })
    await costRun(org, { createdHoursAgo: 2, checks: [eksCheck(2)] })
    await expectBothRead(org, at(240), {
      lastHoursAgo: 1, stale: false, extended_support_mismatch: true,
      check: { listed: 2, excluded_identified: 0, comparable: 2, unknown_comparability: 0, discovered: 1, checkedHoursAgo: 2 },
    })
  })

  it('equal counts: no mismatch, and a stale discovery stays stale', async () => {
    const org = await insertOrg()
    await job(org, 40)
    await cluster(org, 'a')
    await costRun(org, { createdHoursAgo: 1, checks: [eksCheck(1)] })
    await expectBothRead(org, at(240), {
      lastHoursAgo: 40, stale: true, extended_support_mismatch: false,
      check: { listed: 1, excluded_identified: 0, comparable: 1, unknown_comparability: 0, discovered: 1, checkedHoursAgo: 1 },
    })
  })

  it('a gap warning on the newest job: the older clean job is the last success', async () => {
    const org = await insertOrg()
    await job(org, 30)
    await job(org, 1, { warnings: ['resource_explorer_no_view'] })
    await expectBothRead(org, at(240), { lastHoursAgo: 30, stale: true })
  })

  it('the newest completed scan wins (by completed_at); a newer running scan is ignored', async () => {
    const org = await insertOrg()
    await job(org, 1)
    await costRun(org, { createdHoursAgo: 9, checks: [eksCheck(5)] })
    await costRun(org, { createdHoursAgo: 8, completedHoursAgo: 3, checks: [eksCheck(0)] })
    await costRun(org, { createdHoursAgo: 4, completedHoursAgo: 4, checks: [eksCheck(7)] })
    await costRun(org, { createdHoursAgo: 0.5, completedHoursAgo: null, checks: [eksCheck(9)] })
    await expectBothRead(org, at(240), {
      lastHoursAgo: 1, stale: false, extended_support_mismatch: false,
      check: { listed: 0, excluded_identified: 0, comparable: 0, unknown_comparability: 0, discovered: 0, checkedHoursAgo: 3 },
    })
  })

  it('completed at the same time: the later-created scan wins', async () => {
    const org = await insertOrg()
    await job(org, 1)
    await costRun(org, { createdHoursAgo: 6, completedHoursAgo: 2, checks: [eksCheck(4)] })
    await costRun(org, { createdHoursAgo: 5, completedHoursAgo: 2, checks: [eksCheck(0)] })
    await expectBothRead(org, at(240), {
      lastHoursAgo: 1, stale: false, extended_support_mismatch: false,
      check: { listed: 0, excluded_identified: 0, comparable: 0, unknown_comparability: 0, discovered: 0, checkedHoursAgo: 2 },
    })
  })

  it('a newer failed or keyless check, another rule, or non-array checks are skipped for the newest complete one', async () => {
    const org = await insertOrg()
    await job(org, 1)
    await costRun(org, { createdHoursAgo: 6, checks: [{ rule_id: 'other', issue: 'other_issue', outcome: 'complete' }, eksCheck(3)] })
    await costRun(org, { createdHoursAgo: 5, checks: [{ rule_id: 'eks_extended_support', issue: ISSUE_EKS_EXTENDED_SUPPORT, outcome: 'failed', failure_reason: 'error' }] })
    await costRun(org, { createdHoursAgo: 4, checks: [{ rule_id: 'eks_extended_support', issue: ISSUE_EKS_EXTENDED_SUPPORT, outcome: 'complete', detected: 0, unknown: 0 }] })
    await costRun(org, { createdHoursAgo: 3, checks: { eks_extended_support: storedCounts(8) } })
    await costRun(org, { createdHoursAgo: 2, checks: null })
    await expectBothRead(org, at(240), {
      lastHoursAgo: 1, stale: false, extended_support_mismatch: true,
      check: { listed: 3, excluded_identified: 0, comparable: 3, unknown_comparability: 0, discovered: 0, checkedHoursAgo: 6 },
    })
  })

  it('counts that do not account for every listed cluster are read but never compared', async () => {
    const org = await insertOrg()
    await job(org, 1)
    await costRun(org, { createdHoursAgo: 1, checks: [{ ...eksCheck(4), eks_extended_support: { evaluated: 4, flagged: 0 } }] })
    await expectBothRead(org, at(240), { lastHoursAgo: 1, stale: false })
  })

  it('R5: identified connected clusters left out; unknown comparability never makes a mismatch', async () => {
    const org = await insertOrg()
    await job(org, 1)
    await cluster(org, 'a')
    await costRun(org, { createdHoursAgo: 2, checks: [eksCheck(3, { connected: 1, describeFailed: 1 })] })
    await expectBothRead(org, at(240), {
      lastHoursAgo: 1, stale: false, extended_support_mismatch: false,
      check: { listed: 3, excluded_identified: 1, comparable: 1, unknown_comparability: 1, discovered: 1, checkedHoursAgo: 2 },
    })
    await cluster(org, 'b')
    await expectBothRead(org, at(240), {
      lastHoursAgo: 1, stale: false, extended_support_mismatch: false,
      check: { listed: 3, excluded_identified: 1, comparable: 1, unknown_comparability: 1, discovered: 2, checkedHoursAgo: 2 },
    })
    await cluster(org, 'c')
    // Fix round 4 (F1, Option 5): a verified connected exclusion makes comparability unknown, so
    // even a third discovered cluster is no mismatch (it was one before). Both readers share the
    // pure eksDiscoveryFreshnessOf, so old = new still pins the SQL; the upper bound without an
    // exclusion is pinned in eks-extended-support-mismatch.option5.test.ts.
    await expectBothRead(org, at(240), {
      lastHoursAgo: 1, stale: false, extended_support_mismatch: false,
      check: { listed: 3, excluded_identified: 1, comparable: 1, unknown_comparability: 1, discovered: 3, checkedHoursAgo: 2 },
    })
  })

  it('R5: only scans created strictly after connected_at; none at all with no connection time', async () => {
    const org = await insertOrg()
    await job(org, 1)
    await costRun(org, { createdHoursAgo: 20, completedHoursAgo: 0.25, checks: [eksCheck(5)] }) // created before: never compared
    await costRun(org, { createdHoursAgo: 10, completedHoursAgo: 0.5, checks: [eksCheck(6)] }) // created AT connected_at: not after
    await expectBothRead(org, at(10), { lastHoursAgo: 1, stale: false })
    await expectBothRead(org, null, { lastHoursAgo: 1, stale: false })
    await expectBothRead(org, new Date(Number.NaN), { lastHoursAgo: 1, stale: false })
    await costRun(org, { createdHoursAgo: 9, completedHoursAgo: 8, checks: [eksCheck(0)] })
    await expectBothRead(org, at(10), {
      lastHoursAgo: 1, stale: false, extended_support_mismatch: false,
      check: { listed: 0, excluded_identified: 0, comparable: 0, unknown_comparability: 0, discovered: 0, checkedHoursAgo: 8 },
    })
    // With the cutoff earlier, the newer-completed pre-connection scans are read again.
    await expectBothRead(org, at(30), {
      lastHoursAgo: 1, stale: false, extended_support_mismatch: true,
      check: { listed: 5, excluded_identified: 0, comparable: 5, unknown_comparability: 0, discovered: 0, checkedHoursAgo: 0.25 },
    })
    await expectBothRead(org, null, { lastHoursAgo: 1, stale: false })
  })
})

describe('cross-organization: A never reads, counts or is affected by B\'s cost scans', () => {
  it('B\'s newer cost scans, jobs and clusters leave A\'s result unchanged, read both ways', async () => {
    const [a, b] = [await insertOrg(), await insertOrg()]
    await job(a, 2)
    await cluster(a, 'a1')
    await costRun(a, { createdHoursAgo: 6, completedHoursAgo: 5, checks: [eksCheck(1)] })
    const expectedA: Expected = {
      lastHoursAgo: 2, stale: false, extended_support_mismatch: false,
      check: { listed: 1, excluded_identified: 0, comparable: 1, unknown_comparability: 0, discovered: 1, checkedHoursAgo: 5 },
    }
    const alone = await expectBothRead(a, at(240), expectedA)

    // B: newer on every axis, after A's connection time, with counts that would flip A's flag.
    await job(b, 0.5)
    await cluster(b, 'b1')
    await cluster(b, 'b2')
    await costRun(b, { createdHoursAgo: 1, completedHoursAgo: 0.5, checks: [eksCheck(9)] })
    await costRun(b, { createdHoursAgo: 0.5, completedHoursAgo: 0.25, checks: [eksCheck(2, { describeFailed: 2 })] })
    // Same completed_at as A's scan, created later: would win A's tie-break if it were read.
    await costRun(b, { createdHoursAgo: 5.5, completedHoursAgo: 5, checks: [eksCheck(4)] })

    expect(await expectBothRead(a, at(240), expectedA)).toEqual(alone)
    // B's own rows are there to be read: B sees them.
    await expectBothRead(b, at(240), {
      lastHoursAgo: 0.5, stale: false, extended_support_mismatch: false,
      check: { listed: 2, excluded_identified: 0, comparable: 0, unknown_comparability: 2, discovered: 2, checkedHoursAgo: 0.25 },
    })
  })

  it('A with no qualifying scan of its own: B\'s newer scans never supply one', async () => {
    const [a, b] = [await insertOrg(), await insertOrg()]
    await job(a, 1)
    await costRun(a, { createdHoursAgo: 50, checks: [eksCheck(3)] }) // before A's connection
    await costRun(b, { createdHoursAgo: 1, checks: [eksCheck(9)] })
    await costRun(b, { createdHoursAgo: 0.25, checks: [eksCheck(0)] })
    await expectBothRead(a, at(24), { lastHoursAgo: 1, stale: false })
  })

  it('every statement the reader sends naming cost_analysis_runs is scoped to A at its top level', async () => {
    const [a, b] = [await insertOrg(), await insertOrg()]
    await job(a, 1)
    await costRun(a, { createdHoursAgo: 3, checks: [eksCheck(0)] })
    await costRun(b, { createdHoursAgo: 1, checks: [eksCheck(9)] })
    const sent: { text: string; values: unknown[] }[] = []
    const recording = {
      query: (text: string, values?: unknown[]) => {
        sent.push({ text, values: values ?? [] })
        return pool.query(text, values)
      },
    }
    const result = await readEksDiscoveryFreshness(recording, a, HOME, at(240), null)
    expect(result.extended_support_check?.listed).toBe(0)
    const onRuns = sent.filter(({ text }) => /\b(FROM|JOIN)\s+cost_analysis_runs\b/i.test(text))
    expect(onRuns).toHaveLength(1)
    for (const { text, values } of onRuns) {
      expect(hasOrganizationPredicate(text, 'cost_analysis_runs', ['r'])).toBe(true)
      const param = Number(/(?<![\w.])(?:r\.)?organization_id\s*=\s*\$(\d+)/i.exec(text)![1])
      expect(values[param - 1]).toBe(a)
    }
  })
})
