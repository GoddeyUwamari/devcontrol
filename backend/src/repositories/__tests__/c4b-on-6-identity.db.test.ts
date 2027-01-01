/**
 * C4b-on ON-6 on stored rows (live database; AWS is faked, no client is constructed and no
 * network call is made): the plan's §6a criteria ON6-1, 2, 3, 5 and 6, each with account B
 * connected in A's home region and in another one; one active finding per instance across scans
 * and forms (ON-5 review M-2); a dismissal across the three forms. ON6-4 is in
 * routes/__tests__/c4b-on-6-boundary.test.ts.
 *
 * Which rows a scan sees is the database's rule (M8 V1-A), so the application runs as a role that
 * row level security applies to, with 12-digit accounts. ON-6 ends the other account's findings
 * among the rows it sees, which are the unattributed ones; attributed rows of another account are
 * hidden from it and never ended, because that account may still be connected. Three cases:
 *   1. a switch that clears aws_account_ref, as V1-A requires of a switch by hand;
 *   2. a switch that doesn't: what happens then is V1-A's rule and today's keys, not ON-6's;
 *   3. A and B connected side by side (as after V1-D).
 *
 * Serial (jest.serial-files.js): the accounts are UNIQUE in aws_accounts, and 3 takes keys off.
 */
import { Pool } from 'pg';
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING, ISSUE_EBS_UNATTACHED_VOLUME } from '../../config/optimization-rules';
import { ACCOUNT_A, ACCOUNT_B, Ec2ScanWorld, recordStatements, type Ec2Seen, type StoredRow } from '../../services/__tests__/helpers/c4b-on-6-scan';
import { allowTwoConnections, runAppAsRestrictedRole } from '../../services/__tests__/helpers/restricted-app-role';

jest.setTimeout(30_000);

/** The superuser's: seeds, and reads what is stored whoever may see it. */
const pool = new Pool({
  host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
});
const world = new Ec2ScanWorld(pool);
const created: string[] = [];

const HOME_A = 'us-east-1';
const RS = 'i-0aaaaaaaaaaaaaaaa';
const AWS_IDLE = 'i-0bbbbbbbbbbbbbbbb';
const ENRICHED = 'i-0cccccccccccccccc';
const PLAIN = 'i-0dddddddddddddddd';
const FORMS = [RS, AWS_IDLE, ENRICHED];
/** One finding of each form, and an "Idle Instance" with no signal of AWS's. */
const FLEET: Record<string, Ec2Seen> = {
  [RS]: { aws: { recommends: 'm5.large' } }, [AWS_IDLE]: { aws: 'idle' }, [ENRICHED]: { devcontrol: 'low', aws: 'idle' }, [PLAIN]: { devcontrol: 'low' },
};
const FAMILY = [ISSUE_EC2_RIGHTSIZING, ISSUE_EC2_AWS_IDLE];

async function insertOrg(plan: 'starter' | 'pro' = 'pro'): Promise<string> {
  const slug = `c4b-on-6-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status, billing_lifecycle_state) VALUES ($1, $1, $1, $2, 'active', 'healthy') RETURNING id`,
    [slug, plan]
  );
  created.push(rows[0].id);
  return rows[0].id;
}
async function connected(account = ACCOUNT_A, region = HOME_A): Promise<string> {
  const org = await insertOrg();
  await world.connect(org, account, region);
  return org;
}
const accountOf = (row: StoredRow) => row.metadata?.c4b_server_identity?.aws_account_id ?? null;
const forms = (rows: StoredRow[]) => rows.map((row) => `${row.resource_id}:${row.issue}`);
const of = (rows: StoredRow[], id: string) => rows.filter((row) => row.resource_id === id);
const activeOf = async (org: string, id: string) => of(await world.active(org), id);
const reopenedOf = (row: StoredRow) => row.metadata.ec2_rightsizing.reopened;
/** A stored row as another one: another resource, region or status, or as stored before V1-A. */
async function copy(row: StoredRow, changes: { resource?: string; region?: string; status?: string; unattributed?: true }): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO cost_recommendations (organization_id, resource_id, resource_name, resource_type, issue, description, potential_savings, severity, aws_region, metadata, status, aws_account_ref)
     SELECT organization_id, $2, resource_name, resource_type, issue, description, potential_savings, severity, $3, metadata, $4, $5 FROM cost_recommendations WHERE id = $1 RETURNING id`,
    [row.id, changes.resource ?? row.resource_id, changes.region ?? row.aws_region, changes.status ?? row.status, changes.unattributed ? null : row.aws_account_ref]
  );
  return rows[0].id;
}
const byId = async (org: string, id: string) => (await world.rows(org)).find((row) => row.id === id);
const detectionsOf = async (org: string) => (await pool.query('SELECT * FROM cost_finding_detections WHERE organization_id = $1 ORDER BY resource_id, issue', [org])).rows;

/** A row, or a last detection, for each account, by V1-A's reference. */
const attributedTo = <T extends { aws_account_ref: string | null }>(rows: T[], reference: string) => rows.filter((row) => row.aws_account_ref === reference);
/** Everything stored of the organization that carries this reference, byte for byte. */
const storedOf = async (org: string, reference: string) => JSON.stringify([attributedTo(await world.rows(org), reference), attributedTo(await detectionsOf(org), reference)]);

let refA: string;
let refB: string;
let dropRole: () => Promise<void>;
beforeAll(async () => {
  dropRole = await runAppAsRestrictedRole(pool, 'on6_identity');
  [refA, refB] = [await world.referenceTo(ACCOUNT_A), await world.referenceTo(ACCOUNT_B)];
});

let logged: string[];
beforeEach(() => {
  logged = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); });
  }
});
afterEach(() => {
  jest.restoreAllMocks();
  // ON6-4's console rule, on every scan of this file.
  for (const secret of [ACCOUNT_A, ACCOUNT_B, refA, refB, 'c4b_server_identity', 'f1_default']) expect(logged.join('\n')).not.toContain(secret);
});
afterAll(async () => {
  if (created.length > 0) {
    await world.cleanup(created);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [created]);
  }
  await dropRole();
  await pool.end();
});

describe.each([['A\'s home region', HOME_A], ['another home region', 'eu-west-1']])('the account switches from A to B, B in %s', (_name, homeB) => {
  const switchToB = (org: string, { cleared } = { cleared: true }) => world.switchAccount(org, ACCOUNT_B, homeB, { cleared });

  it.each([['aws_account_ref cleared', true], ['aws_account_ref not cleared', false]])('ON6-1, %s: no dismissal made under A suppresses a finding of B, for the same resource ids or others', async (_case, cleared) => {
    const org = await connected();
    await world.scan(org, FLEET);
    expect(forms(await world.active(org))).toEqual([
      `${RS}:${ISSUE_EC2_RIGHTSIZING}`, `${AWS_IDLE}:${ISSUE_EC2_AWS_IDLE}`, `${ENRICHED}:${ISSUE_EC2_IDLE_INSTANCE}`, `${PLAIN}:${ISSUE_EC2_IDLE_INSTANCE}`,
    ]);
    await world.decide(org, 'DISMISSED', ...FORMS);
    // Under A they hold.
    await world.scan(org, FLEET);
    expect(forms(await world.active(org))).toEqual([`${PLAIN}:${ISSUE_EC2_IDLE_INSTANCE}`]);

    await switchToB(org, { cleared });
    const statements = recordStatements();
    const other = { 'i-0eeeeeeeeeeeeeeee': FLEET[RS], 'i-0ffffffffffffffff': FLEET[AWS_IDLE], 'i-01111111111111111': FLEET[ENRICHED] };
    const { [PLAIN]: _plain, ...same } = FLEET;
    await world.scan(org, { ...same, ...other });
    // (A's plain "Idle Instance" stays in a region B doesn't scan, as today (ON6-2), or is hidden from B.)
    const active = (await world.active(org)).filter((row) => row.resource_id !== PLAIN);
    expect(active.map((row) => row.resource_id).sort()).toEqual([...FORMS, ...Object.keys(other)].sort());
    expect(new Set(active.map(accountOf))).toEqual(new Set([ACCOUNT_B]));

    // Every statement that looks for a decision to hide an EC2 finding asks for B's account, and none for A's.
    const lookups = statements.filter(({ sql, values }) => sql.includes('SELECT id, resource_id, issue, aws_region, status, created_at, metadata')
      || (sql.includes('SELECT 1 FROM cost_recommendations') && [ISSUE_EC2_IDLE_INSTANCE, ...FAMILY].includes(values[4] as string)));
    expect(lookups).toHaveLength(1 + 6);
    for (const { sql, values } of lookups) {
      expect(sql).toMatch(/metadata->'c4b_server_identity'->>'aws_account_id' = \$\d+/);
      expect(values).toContain(ACCOUNT_B);
    }
    expect(JSON.stringify(statements.map(({ values }) => values))).not.toContain(ACCOUNT_A);
  });

  it('ON6-2: A\'s unattributed active findings are gone and A\'s unattributed decisions ended after B\'s first successful scan, in every region', async () => {
    const org = await connected();
    await world.scan(org, FLEET, { volumes: ['vol-placeholder'] });
    const [rs, awsIdle, enriched] = await Promise.all(FORMS.map(async (id) => (await activeOf(org, id))[0]));
    // A region neither home region is: nothing of today's ends a row there.
    const elsewhere = await Promise.all([rs, awsIdle, enriched].map((row, i) => copy(row, { resource: `i-elsewhere-${i}`, region: 'ap-southeast-2' })));
    const decided = await Promise.all([
      copy(rs, { resource: 'i-dismissed', status: 'DISMISSED' }), copy(awsIdle, { resource: 'i-resolved', status: 'RESOLVED' }),
      copy(rs, { resource: 'i-dismissed-elsewhere', status: 'DISMISSED', region: 'ap-southeast-2' }),
    ]);

    await switchToB(org);
    expect((await world.rows(org)).map((row) => row.aws_account_ref)).toEqual(expect.not.arrayContaining([refA]));
    // A scan that found out nothing ends nothing.
    const before = JSON.stringify((await world.rows(org)).filter((row) => row.issue !== ISSUE_EBS_UNATTACHED_VOLUME));
    await world.repository.reconcileActiveRecommendations(org, [{ issue: ISSUE_EC2_RIGHTSIZING, success: false, recommendations: [] }], { homeRegion: homeB, awsAccountId: ACCOUNT_B }, undefined as any);
    expect(JSON.stringify((await world.rows(org)).filter((row) => row.issue !== ISSUE_EBS_UNATTACHED_VOLUME))).toBe(before);

    await world.scan(org, {});
    const rows = await world.rows(org);
    expect(rows.filter((row) => row.status === 'ACTIVE' && accountOf(row) === ACCOUNT_A)).toEqual([]);
    for (const id of elsewhere) expect(rows.some((row) => row.id === id)).toBe(false);
    for (const id of decided) expect(rows.find((row) => row.id === id)).toMatchObject({ occurrence_ended_at: expect.any(Date) });

    // Issues that are not C4b-on's keep today's rule: they end in the region B scans, and stay elsewhere.
    const plain = rows.filter((row) => row.status === 'ACTIVE').map((row) => row.resource_id);
    expect(plain).toEqual(homeB === HOME_A ? [] : [PLAIN, 'vol-placeholder']);
  });

  it.each([
    ['the rightsizing read fails', { readFails: true }, 'pro'], ['the plan no longer includes rightsizing', {}, 'starter'], ['the gate is off again', { gate: 'off' as const }, 'pro'],
  ])('ON6-2: A\'s unattributed rows end also when %s on B\'s scan', async (_case, options, plan) => {
    const org = await connected();
    await world.scan(org, FLEET);
    await world.decide(org, 'DISMISSED', RS);
    await pool.query('UPDATE organizations SET subscription_tier = $2 WHERE id = $1', [org, plan]);
    await switchToB(org);
    await world.scan(org, { [ENRICHED]: { devcontrol: 'low' } }, options);
    const rows = await world.rows(org);
    expect(rows.filter((row) => accountOf(row) === ACCOUNT_A).map((row) => [row.resource_id, row.status, row.occurrence_ended_at !== null])).toEqual([[RS, 'DISMISSED', true]]);
    // B's own finding for the same id is in, whatever A had there.
    expect(forms(of(rows, ENRICHED))).toEqual([`${ENRICHED}:${ISSUE_EC2_IDLE_INSTANCE}`]);
  });

  it('ON6-3: nothing of A\'s unattributed rows is reused: identity, first found date, reopened line, last detection', async () => {
    const org = await connected();
    await world.scan(org, FLEET);
    await world.decide(org, 'DISMISSED', RS, AWS_IDLE);
    // A reopened line and an old first found date under A, and detections of A's hidden findings.
    await world.scan(org, { ...FLEET, [RS]: { aws: { recommends: 'm5.2xlarge' } } });
    expect(reopenedOf((await activeOf(org, RS))[0])).toMatchObject({ kind: 'recommended_type', from: 'm5.large' });
    expect((await detectionsOf(org)).find((row) => row.resource_id === AWS_IDLE)).toMatchObject({ outcome: 'detected', metadata: { c4b_server_identity: { aws_account_id: ACCOUNT_A } } });

    await switchToB(org);
    const switched = Date.now();
    await world.scan(org, FLEET);
    for (const row of (await world.active(org)).filter((r) => r.resource_id !== PLAIN)) {
      expect(row.metadata.c4b_server_identity).toMatchObject({ aws_account_id: ACCOUNT_B, identity: `EC2|${ACCOUNT_B}|${homeB}|${row.resource_id}` });
      expect(JSON.stringify(row)).not.toContain(ACCOUNT_A);
      if (!FAMILY.includes(row.issue)) continue;
      expect(row.metadata.ec2_rightsizing.first_found_at).toBe(row.metadata.ec2_rightsizing.evaluated_at);
      expect(Date.parse(row.metadata.ec2_rightsizing.first_found_at)).toBeGreaterThanOrEqual(switched);
      expect(row.metadata.ec2_rightsizing).not.toHaveProperty('reopened');
    }
    // B hides the same finding: what the hidden list says of it isn't A's.
    expect(JSON.stringify(await detectionsOf(org))).not.toContain(ACCOUNT_A);
    await world.decide(org, 'DISMISSED', AWS_IDLE);
    expect((await world.repository.getHiddenFindings(org)).items).toMatchObject([
      { resourceId: AWS_IDLE, detection: { state: 'not_confirmed', reason: 'not_checked_since', lastDetectedAt: null, potentialSavings: null, description: null } },
    ]);
  });

  it('ON6-3: A\'s readiness and hold are not B\'s: they are read and saved by connection, and B is asked', async () => {
    const org = await connected();
    const a = world.connectionOf(org);
    expect(await world.scan(org, FLEET, { enrollment: 'Inactive' })).toEqual(['GetEnrollmentStatusCommand']);
    // A is held for 24 hours.
    expect(await world.scan(org, FLEET)).toEqual([]);

    await switchToB(org);
    const b = world.connectionOf(org);
    expect([b.awsAccountRowId === a.awsAccountRowId, b.identity === a.identity]).toEqual([false, false]);
    const statements = recordStatements();
    expect(await world.scan(org, FLEET)).toEqual(['GetEnrollmentStatusCommand', 'GetEC2InstanceRecommendationsCommand', 'GetIdleRecommendationsCommand']);
    // Every statement of the scan on the stored compare, readiness and hold is keyed by B's connection row.
    const keyed = statements.filter(({ sql }) => /aws_connection_checks/.test(sql));
    expect(keyed.length).toBeGreaterThanOrEqual(3);
    for (const { values } of keyed) expect(values).toEqual(expect.arrayContaining([org, b.awsAccountRowId]));
    const stored = await pool.query(`SELECT aws_account_id, compute_optimizer_readiness->>'readiness' AS readiness FROM aws_connection_checks WHERE organization_id = $1`, [org]);
    expect(Object.fromEntries(stored.rows.map((row) => [row.aws_account_id, row.readiness]))).toMatchObject({ [b.awsAccountRowId]: 'available' });
  });

  describe('a switch that does not clear aws_account_ref: V1-A hides A\'s attributed rows from B, and ON-6 ends none of them', () => {
    it.each<[string, object, string]>([
      ['the scan is complete', {}, 'pro'], ['the rightsizing read fails', { readFails: true }, 'pro'],
      ['the plan no longer includes rightsizing', {}, 'starter'], ['the gate is off again', { gate: 'off' as const }, 'pro'],
    ])('ON6-2: A\'s attributed rows stay as they were, unseen; A\'s rows from before V1-A end; %s', async (_case, options, plan) => {
      const org = await connected();
      await world.scan(org, FLEET);
      await world.decide(org, 'DISMISSED', RS, AWS_IDLE);
      await world.scan(org, FLEET);
      expect((await world.rows(org)).map((row) => row.aws_account_ref)).toEqual(FORMS.concat(PLAIN).map(() => refA));
      expect(attributedTo(await detectionsOf(org), refA)).toHaveLength(2);
      const [rs] = of(await world.rows(org), RS);
      const old = await copy(rs, { resource: 'i-before-v1a', region: 'ap-southeast-2', status: 'ACTIVE', unattributed: true });
      const oldDecision = await copy(rs, { resource: 'i-before-v1a-dismissed', region: 'ap-southeast-2', unattributed: true });
      const ofA = await storedOf(org, refA);

      await pool.query('UPDATE organizations SET subscription_tier = $2 WHERE id = $1', [org, plan]);
      await switchToB(org, { cleared: false });
      await world.scan(org, { 'i-0eeeeeeeeeeeeeeee': { devcontrol: 'low' } }, options);
      await world.scan(org, {}, options);
      expect(await storedOf(org, refA)).toBe(ofA);
      expect(attributedTo(await world.seen(org), refA)).toEqual([]);
      expect(await byId(org, old)).toBeUndefined();
      expect(await byId(org, oldDecision)).toMatchObject({ occurrence_ended_at: expect.any(Date) });
    });

    it('ON6-3: B reuses nothing of A\'s, neither dates, reopened line, decision nor last detection', async () => {
      const org = await connected();
      await world.scan(org, FLEET);
      await world.decide(org, 'DISMISSED', ...FORMS);
      await world.scan(org, FLEET);
      const ofA = await storedOf(org, refA);

      await switchToB(org, { cleared: false });
      const switched = Date.now();
      // Another recommended type than the one dismissed under A: within one account it would reopen.
      await world.scan(org, { ...FLEET, [RS]: { aws: { recommends: 'm5.2xlarge' } } });
      const ofB = await world.seen(org);
      expect(ofB.map((row) => [row.resource_id, row.status, accountOf(row), row.aws_account_ref])).toEqual(FORMS.map((id) => [id, 'ACTIVE', ACCOUNT_B, refB]));
      for (const row of ofB.filter((r) => FAMILY.includes(r.issue))) {
        expect(row.metadata.ec2_rightsizing.first_found_at).toBe(row.metadata.ec2_rightsizing.evaluated_at);
        expect(Date.parse(row.metadata.ec2_rightsizing.first_found_at)).toBeGreaterThanOrEqual(switched);
        expect(row.metadata.ec2_rightsizing).not.toHaveProperty('reopened');
      }
      expect((await world.repository.getHiddenFindings(org)).items).toEqual([]);
      await world.decide(org, 'DISMISSED', AWS_IDLE);
      expect((await world.repository.getHiddenFindings(org)).items).toMatchObject([{ resourceId: AWS_IDLE, detection: { reason: 'not_checked_since', lastDetectedAt: null } }]);
      expect(await storedOf(org, refA)).toBe(ofA);
    });

    // Not wanted: why V1-A requires the clearing step of a switch by hand. Gone when V1-D drops today's keys.
    it('V1-A\'s known gap: A\'s hidden active row still holds today\'s key, so B\'s finding of the same instance and issue is not stored, without an error', async () => {
      const org = await connected();
      await world.scan(org, FLEET);
      const ofA = await storedOf(org, refA);
      await switchToB(org, { cleared: false });
      await world.scan(org, { [RS]: FLEET[RS], 'i-0eeeeeeeeeeeeeeee': FLEET[RS] });
      expect((await world.seen(org)).map((row) => row.resource_id)).toEqual(['i-0eeeeeeeeeeeeeeee']);
      expect(await storedOf(org, refA)).toBe(ofA);
    });
  });

  describe('ON6-5: within B\'s account', () => {
    it.each<[string, Ec2Seen, Ec2Seen, string, object]>([
      ['the recommended type', { aws: { recommends: 'm5.large' } }, { aws: { recommends: 'm6i.large' } }, ISSUE_EC2_RIGHTSIZING, { kind: 'recommended_type', from: 'm5.large' }],
      ['the instance type (and with it the recommendation)', { aws: { recommends: 'm5.large' } }, { type: 'm5.4xlarge', aws: { recommends: 'm5.2xlarge' } }, ISSUE_EC2_RIGHTSIZING, { kind: 'instance_type', from: 'm5.xlarge' }],
      ['the instance type of an idle one', { aws: 'idle' }, { type: 'm5.4xlarge', aws: 'idle' }, ISSUE_EC2_AWS_IDLE, { kind: 'instance_type', from: 'm5.xlarge' }],
      ['the category, to idle', { aws: { recommends: 'm5.large' } }, { aws: 'idle' }, ISSUE_EC2_AWS_IDLE, { kind: 'category', from: 'over_provisioned' }],
      ['the category, to over-provisioned', { aws: 'idle' }, { aws: { recommends: 'm5.large' } }, ISSUE_EC2_RIGHTSIZING, { kind: 'category', from: 'idle' }],
    ])('a change of %s reopens a dismissed finding, with its line', async (_what, was, now, issue, line) => {
      const org = await connected();
      await switchToB(org);
      await world.scan(org, { [RS]: was });
      const first = (await activeOf(org, RS))[0];
      await world.decide(org, 'DISMISSED', RS);
      await world.scan(org, { [RS]: was });
      expect(await activeOf(org, RS)).toEqual([]);

      await world.scan(org, { [RS]: now });
      const [row, ...more] = await activeOf(org, RS);
      expect(more).toEqual([]);
      expect(row.issue).toBe(issue);
      expect(reopenedOf(row)).toEqual({ ...line, at: row.metadata.ec2_rightsizing.evaluated_at });
      expect(row.metadata.ec2_rightsizing.first_found_at).toBe(first.metadata.ec2_rightsizing.first_found_at);
      expect(await byId(org, first.id)).toMatchObject({ status: 'DISMISSED', occurrence_ended_at: expect.any(Date) });

      // The line and the date stay on the open finding, scan after scan.
      await world.scan(org, { [RS]: { ...now, saving: 5 } });
      const [later] = await activeOf(org, RS);
      expect(reopenedOf(later)).toEqual(reopenedOf(row));
      expect(later.metadata.ec2_rightsizing.first_found_at).toBe(first.metadata.ec2_rightsizing.first_found_at);
      // Changed back to what was dismissed: the line would no longer be true.
      if (_what === 'the recommended type') {
        await world.scan(org, { [RS]: was });
        expect(reopenedOf((await activeOf(org, RS))[0])).toBeUndefined();
      }
    });

    it.each<[string, Ec2Seen]>([['rightsizing', FLEET[RS]], ['AWS-only idle', FLEET[AWS_IDLE]], ['enriched low-activity', FLEET[ENRICHED]]])(
      '%s: a different saving reopens nothing; the evidence is the new one', async (_form, seen) => {
        const org = await connected();
        await switchToB(org);
        await world.scan(org, { [RS]: { ...seen, saving: 40 } });
        const [row] = await activeOf(org, RS);
        await world.decide(org, 'DISMISSED', RS);
        await world.scan(org, { [RS]: { ...seen, saving: 90 } });
        expect((await world.rows(org)).map((r) => [r.id, r.status, r.occurrence_ended_at])).toEqual([[row.id, 'DISMISSED', null]]);
        const [detection] = await detectionsOf(org);
        expect(detection).toMatchObject({ resource_id: RS, issue: row.issue, outcome: 'detected' });
        expect(JSON.stringify(detection.metadata)).toContain('"value":90');
        expect(detection.metadata.c4b_server_identity.fingerprint.evidence_hash).not.toBe(row.metadata.c4b_server_identity.fingerprint.evidence_hash);
      });

    it('a resolved finding comes back on a trigger too, without a line that says it was dismissed', async () => {
      const org = await connected();
      await switchToB(org);
      await world.scan(org, { [RS]: FLEET[RS] });
      await world.decide(org, 'RESOLVED', RS);
      await world.scan(org, { [RS]: { aws: { recommends: 'm6i.large' } } });
      expect(reopenedOf((await activeOf(org, RS))[0])).toBeUndefined();
    });
  });

  it('ON6-6: rows that store no identity are matched to nothing and ended by the next scan of the family, in any region', async () => {
    const org = await connected();
    await switchToB(org);
    await world.scan(org, FLEET);
    const [rs] = await activeOf(org, RS);
    const [awsIdle] = await activeOf(org, AWS_IDLE);
    await pool.query('DELETE FROM cost_recommendations WHERE id = ANY($1)', [[rs.id, awsIdle.id]]);
    const stripped = ({ metadata: { c4b_server_identity: _identity, ...rest } }: StoredRow) => ({ ...rest, ec2_rightsizing: { ...rest.ec2_rightsizing, first_found_at: '2020-01-01T00:00:00.000Z' } });
    // Recreated without the key: a decision on the same instance, and an active row in a third region.
    const seed = async (row: StoredRow, resource: string, status: string, region: string, metadata: unknown) => (await pool.query(
      `INSERT INTO cost_recommendations (organization_id, resource_id, resource_type, issue, description, potential_savings, severity, aws_region, metadata, status)
       VALUES ($1, $2, 'EC2', $3, 'placeholder', 0, 'LOW', $4, $5, $6) RETURNING id`, [org, resource, row.issue, region, JSON.stringify(metadata), status])).rows[0].id as string;
    const decision = await seed(rs, RS, 'DISMISSED', homeB, stripped(rs));
    const halfWritten = await seed(awsIdle, AWS_IDLE, 'DISMISSED', homeB, { ...stripped(awsIdle), c4b_server_identity: { aws_account_id: ACCOUNT_B } });
    const elsewhere = await seed(rs, 'i-elsewhere', 'ACTIVE', 'ap-southeast-2', stripped(rs));

    // A scan whose rightsizing check failed is not a scan of the family.
    await world.scan(org, FLEET, { readFails: true });
    expect(await byId(org, decision)).toMatchObject({ occurrence_ended_at: null });
    expect(await byId(org, elsewhere)).toBeDefined();

    await world.scan(org, FLEET);
    for (const id of [decision, halfWritten]) expect(await byId(org, id)).toMatchObject({ occurrence_ended_at: expect.any(Date) });
    expect(await byId(org, elsewhere)).toBeUndefined();
    for (const id of [RS, AWS_IDLE]) {
      const [row] = await activeOf(org, id);
      expect(row.metadata.ec2_rightsizing.first_found_at).toBe(row.metadata.ec2_rightsizing.evaluated_at);
      expect(reopenedOf(row)).toBeUndefined();
    }
  });
});

describe('one active finding per instance, across scans and forms (M-2)', () => {
  it.each<[string, Ec2Seen]>([['rightsizing', FLEET[RS]], ['AWS-only idle', FLEET[AWS_IDLE]]])(
    'an open %s finding goes when the instance turns low-activity: read done, read failed, plan or gate gone', async (_form, seen) => {
      for (const [options, plan] of [[{}, 'pro'], [{ readFails: true }, 'pro'], [{}, 'starter'], [{ gate: 'off' as const }, 'pro']] as const) {
        const org = await connected();
        await world.scan(org, { [RS]: seen });
        expect(FAMILY).toContain((await activeOf(org, RS))[0].issue);
        await pool.query('UPDATE organizations SET subscription_tier = $2 WHERE id = $1', [org, plan]);
        await world.scan(org, { [RS]: { ...seen, devcontrol: 'low' } }, options);
        expect(forms(await world.active(org))).toEqual([`${RS}:${ISSUE_EC2_IDLE_INSTANCE}`]);
      }
    });

  it('whatever order the forms come in, there is never more than one', async () => {
    const org = await connected();
    const states: Array<[Ec2Seen, object?]> = [
      [FLEET[RS]], [FLEET[AWS_IDLE]], [FLEET[ENRICHED]], [FLEET[RS]], [FLEET[PLAIN], { readFails: true }], [FLEET[AWS_IDLE]], [FLEET[PLAIN]], [FLEET[AWS_IDLE], { readFails: true }], [FLEET[RS]],
      [{ devcontrol: 'unreadable', aws: 'idle' }], [FLEET[PLAIN], { gate: 'off' }], [FLEET[RS]],
    ];
    for (const [seen, options] of states) {
      await world.scan(org, { [RS]: seen }, options);
      expect((await world.active(org)).length).toBeLessThanOrEqual(1);
    }
    expect(forms(await world.active(org))).toEqual([`${RS}:${ISSUE_EC2_RIGHTSIZING}`]);
  });

  it('a failed scan of an instance that is still not low-activity keeps its finding', async () => {
    const org = await connected();
    await world.scan(org, FLEET);
    const before = await activeOf(org, RS);
    await world.scan(org, FLEET, { readFails: true });
    await world.scan(org, FLEET, { listingFails: true });
    expect(await activeOf(org, RS)).toEqual(before);
  });
});

describe('a dismissal across forms', () => {
  const idleForms: Array<[string, Ec2Seen]> = [
    ['enriched low-activity', { devcontrol: 'low', aws: 'idle' }], ['AWS-only idle', { aws: 'idle' }], ['AWS-only idle, DevControl can\'t check', { devcontrol: 'unreadable', aws: 'idle' }],
  ];
  it.each(idleForms.flatMap(([a, was]) => idleForms.filter(([b]) => b !== a).map(([b, now]) => [a, b, was, now] as const)))(
    'dismissed as %s, then %s: still idle, still dismissed', async (_was, _now, was, now) => {
      const org = await connected();
      await world.scan(org, { [RS]: was });
      const [{ id }] = await activeOf(org, RS);
      await world.decide(org, 'DISMISSED', RS);
      const rows = async () => (await world.rows(org)).map((r) => [r.id, r.status, r.occurrence_ended_at]);
      for (const [seen, options] of [[now], [now], [now, { readFails: true }], [was], [now]] as Array<[Ec2Seen, object?]>) {
        await world.scan(org, { [RS]: seen }, options);
        expect(await rows()).toEqual([[id, 'DISMISSED', null]]);
      }
    });

  it('an AWS-only idle dismissal holds when DevControl finds the instance low-activity and the AWS read fails', async () => {
    const org = await connected();
    await world.scan(org, { [RS]: FLEET[AWS_IDLE] });
    await world.decide(org, 'DISMISSED', RS);
    await world.scan(org, { [RS]: FLEET[PLAIN] }, { readFails: true });
    expect(await world.active(org)).toEqual([]);
  });

  it('the hidden finding is listed once, never as still detected in a form it no longer has, and reopening puts back what the next scan finds', async () => {
    const org = await connected();
    await world.scan(org, { [RS]: FLEET[AWS_IDLE] });
    await world.decide(org, 'DISMISSED', RS);
    await world.scan(org, { [RS]: FLEET[ENRICHED] });
    const { items } = await world.repository.getHiddenFindings(org);
    expect(items).toMatchObject([{ resourceId: RS, issue: ISSUE_EC2_AWS_IDLE, detection: { state: 'not_confirmed' } }]);
    const { rows: [user] } = await pool.query(`INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Placeholder') RETURNING id`, [`on6-${Date.now()}@example.com`]);
    expect(await world.repository.reopen(items[0].id, org, { userId: user.id, request: null, source: 'button' })).toMatchObject({ outcome: 'reopened', activeNow: false });
    await world.scan(org, { [RS]: FLEET[ENRICHED] });
    expect(forms(await world.active(org))).toEqual([`${RS}:${ISSUE_EC2_IDLE_INSTANCE}`]);
    await pool.query('DELETE FROM audit_logs WHERE organization_id = $1', [org]);
    await pool.query('DELETE FROM users WHERE id = $1', [user.id]);
  });

  it.each<[string, Ec2Seen]>([['AWS-only idle', FLEET[AWS_IDLE]], ['enriched low-activity', FLEET[ENRICHED]]])(
    'dismissed as rightsizing, then %s: the category changed, so it shows', async (_form, now) => {
      const org = await connected();
      await world.scan(org, { [RS]: FLEET[RS] });
      await world.decide(org, 'DISMISSED', RS);
      await world.scan(org, { [RS]: now });
      expect(await activeOf(org, RS)).toHaveLength(1);
      expect((await world.rows(org)).filter((row) => row.status === 'DISMISSED' && row.occurrence_ended_at === null)).toEqual([]);
    });

  it('dismissed as low-activity with an over-provisioned signal, then rightsizing: it shows, and the line does not claim AWS had said idle', async () => {
    const org = await connected();
    await world.scan(org, { [RS]: { devcontrol: 'low', aws: { recommends: 'm5.large' } } });
    await world.decide(org, 'DISMISSED', RS);
    await world.scan(org, { [RS]: FLEET[RS] });
    const [row] = await activeOf(org, RS);
    expect(row.issue).toBe(ISSUE_EC2_RIGHTSIZING);
    expect(reopenedOf(row)).toBeUndefined();
  });
});

describe('what stays as it was', () => {
  it('"Idle Instance" without AWS\'s signal: a dismissal holds through a type change and any saving, and ends when the instance is active', async () => {
    const org = await connected();
    await world.scan(org, { [PLAIN]: FLEET[PLAIN] });
    const [row] = await activeOf(org, PLAIN);
    expect(row.metadata).not.toHaveProperty('c4b_server_identity');
    await world.decide(org, 'DISMISSED', PLAIN);
    for (const gate of ['on', 'off'] as const) await world.scan(org, { [PLAIN]: { type: 'm7i.large', devcontrol: 'low' } }, { gate });
    expect((await world.rows(org)).map((r) => [r.id, r.status, r.occurrence_ended_at])).toEqual([[row.id, 'DISMISSED', null]]);
    await world.scan(org, { [PLAIN]: {} });
    expect(await byId(org, row.id)).toMatchObject({ occurrence_ended_at: expect.any(Date) });
  });

  it('a plan without rightsizing: a dismissal of a finding it cannot see hides no "Idle Instance", and its rows of this account stay', async () => {
    const org = await connected();
    await world.scan(org, { [RS]: FLEET[RS], [AWS_IDLE]: FLEET[AWS_IDLE] });
    await world.decide(org, 'DISMISSED', AWS_IDLE);
    await pool.query(`UPDATE organizations SET subscription_tier = 'starter' WHERE id = $1`, [org]);
    await world.scan(org, { [RS]: {}, [AWS_IDLE]: FLEET[PLAIN] });
    expect(forms(await world.active(org))).toEqual([`${RS}:${ISSUE_EC2_RIGHTSIZING}`, `${AWS_IDLE}:${ISSUE_EC2_IDLE_INSTANCE}`]);
  });

  // An issue ON-6 has no rule for: what decides is which rows the database shows the scan.
  it('other issues, aws_account_ref cleared: a volume\'s dismissal and rows are untouched by an EC2 scan of either account', async () => {
    const org = await connected();
    await world.scan(org, FLEET, { volumes: ['vol-1', 'vol-2'] });
    await world.decide(org, 'DISMISSED', 'vol-1');
    await world.switchAccount(org, ACCOUNT_B, HOME_A, { cleared: true });
    const dismissed = JSON.stringify(of(await world.rows(org), 'vol-1'));
    await world.scan(org, FLEET, { volumes: ['vol-1', 'vol-2'] });
    // Today's rule for unattributed rows, which knows no account: the decision holds, the open one is refreshed.
    expect(JSON.stringify(of(await world.rows(org), 'vol-1'))).toBe(dismissed);
    expect((await world.active(org)).filter((row) => row.issue === ISSUE_EBS_UNATTACHED_VOLUME).map((row) => row.resource_id)).toEqual(['vol-2']);
  });

  it('other issues, aws_account_ref not cleared: A\'s dismissal of a volume is A\'s, so B\'s own finding shows', async () => {
    const org = await connected();
    await world.scan(org, {}, { volumes: ['vol-1'] });
    await world.decide(org, 'DISMISSED', 'vol-1');
    const ofA = await storedOf(org, refA);
    await world.switchAccount(org, ACCOUNT_B, HOME_A, { cleared: false });
    await world.scan(org, {}, { volumes: ['vol-1'] });
    expect((await world.seen(org)).map((row) => [row.resource_id, row.status, row.aws_account_ref])).toEqual([['vol-1', 'ACTIVE', refB]]);
    expect(await storedOf(org, refA)).toBe(ofA);
  });

  it('another organization with the same instances and account: never touched', async () => {
    // One after the other: an account is connected to one organization at a time.
    const scanned = async () => {
      const org = await connected();
      await world.scan(org, FLEET);
      await world.decide(org, 'DISMISSED', RS);
      return org;
    };
    const [other, mine] = [await scanned(), await scanned()];
    const before = JSON.stringify([await world.rows(other), await detectionsOf(other)]);
    await world.scan(mine, { [RS]: FLEET[AWS_IDLE], [AWS_IDLE]: FLEET[ENRICHED] });
    await world.switchAccount(mine, ACCOUNT_B, 'eu-west-1', { cleared: true });
    await world.scan(mine, FLEET);
    expect(JSON.stringify([await world.rows(other), await detectionsOf(other)])).toBe(before);
  });
});

// The application's DELETE grant on the table is a later admin migration's (202611051200): a scan must not depend on it.
it('the last detection of another account\'s finding, unattributed, is cleared in place', async () => {
  const org = await connected();
  await world.scan(org, FLEET);
  await world.decide(org, 'DISMISSED', RS);
  await world.scan(org, FLEET);
  await world.switchAccount(org, ACCOUNT_B, HOME_A, { cleared: true });
  const statements = recordStatements();
  await world.scan(org, {});
  expect(statements.some(({ sql }) => sql.includes('UPDATE cost_finding_detections'))).toBe(true);
  expect(statements.filter(({ sql }) => /DELETE FROM cost_finding_detections/.test(sql))).toEqual([]);
  expect(await detectionsOf(org)).toMatchObject([{ resource_id: RS, outcome: 'unknown', metadata: null, detected_at: null, description: null }]);
});

// Last: it takes today's keys off, and puts them back once its organizations are gone.
describe.each([['A\'s home region', HOME_A], ['another home region', 'eu-west-1']])('A and B connected side by side (as after V1-D), B in %s', (_name, homeB) => {
  let restoreKeys: () => Promise<void>;
  beforeAll(async () => { restoreKeys = await allowTwoConnections(pool); });
  afterAll(async () => {
    const gone = created.splice(0);
    await world.cleanup(gone);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [gone]);
    await restoreKeys();
  });
  const VOLUMES = { volumes: ['vol-1'] };

  it('a scan of one account changes, ends, hides and reuses nothing of the other\'s, for the same resource ids', async () => {
    const org = await connected();
    await world.scan(org, FLEET, VOLUMES);
    await world.decide(org, 'DISMISSED', RS, AWS_IDLE, 'vol-1');
    await world.scan(org, FLEET, VOLUMES);
    const ofA = await storedOf(org, refA);
    expect(attributedTo(await detectionsOf(org), refA)).toHaveLength(3);

    await world.connectBeside(org, ACCOUNT_B, homeB);
    await world.scan(org, FLEET, VOLUMES);
    // B's own finding of each, though A had dismissed three; dates and evidence are B's.
    const ofB = await world.seen(org);
    expect(ofB.map((row) => [row.resource_id, row.status, row.aws_account_ref])).toEqual([...FORMS, PLAIN, 'vol-1'].map((id) => [id, 'ACTIVE', refB]));
    expect(new Set(ofB.map(accountOf))).toEqual(new Set([ACCOUNT_B, null]));
    expect(JSON.stringify(ofB)).not.toContain(ACCOUNT_A);
    for (const row of ofB.filter((r) => FAMILY.includes(r.issue))) {
      expect(row.metadata.ec2_rightsizing.first_found_at).toBe(row.metadata.ec2_rightsizing.evaluated_at);
      expect(row.metadata.ec2_rightsizing).not.toHaveProperty('reopened');
    }
    expect(await storedOf(org, refA)).toBe(ofA);

    // B's decision, its reopening and a B with nothing left: all B's own.
    await world.decide(org, 'DISMISSED', RS, ENRICHED);
    await world.scan(org, { ...FLEET, [RS]: { aws: { recommends: 'm5.2xlarge' } } });
    expect(reopenedOf(of((await world.seen(org)).filter((row) => row.status === 'ACTIVE'), RS)[0])).toMatchObject({ kind: 'recommended_type', from: 'm5.large' });
    await world.scan(org, {});
    expect((await world.seen(org)).filter((row) => row.status === 'ACTIVE' || row.occurrence_ended_at === null)).toEqual([]);
    expect(await storedOf(org, refA)).toBe(ofA);

    // And the other way round.
    const leftOfB = await storedOf(org, refB);
    world.use(org, ACCOUNT_A);
    await world.scan(org, { [RS]: { aws: { recommends: 'm5.2xlarge' } } });
    const [reopened] = (await world.seen(org)).filter((row) => row.status === 'ACTIVE');
    expect(reopened).toMatchObject({ resource_id: RS, aws_account_ref: refA });
    expect(reopenedOf(reopened)).toMatchObject({ kind: 'recommended_type', from: 'm5.large' });
    expect(await storedOf(org, refB)).toBe(leftOfB);
  });

  it('an unattributed finding of A\'s is seen by neither account and ended by neither: A is still connected', async () => {
    const org = await connected();
    await world.scan(org, FLEET);
    const [rs] = await activeOf(org, RS);
    const old = [await copy(rs, { resource: 'i-before-v1a', unattributed: true }), await copy(rs, { resource: 'i-before-v1a-dismissed', status: 'DISMISSED', unattributed: true })];
    const before = JSON.stringify(await Promise.all(old.map((id) => byId(org, id))));
    await world.connectBeside(org, ACCOUNT_B, homeB);
    for (const account of [ACCOUNT_B, ACCOUNT_A]) {
      world.use(org, account);
      await world.scan(org, FLEET);
      expect((await world.seen(org)).filter((row) => row.aws_account_ref === null)).toEqual([]);
    }
    expect(JSON.stringify(await Promise.all(old.map((id) => byId(org, id))))).toBe(before);
  });
});
