/**
 * C4b-on ON-5 on stored rows (live database; AWS is faked, no client is constructed and no
 * network call is made): the real scan and the real reconciliation, through the plan's tests
 * F1-R1..R4 (a scan is the restore of a $50-default figure AWS's estimate replaced), and the
 * founder-run restore SQL, F1-S1..S5 (c4b-on-f1-restore-runbook.md steps 2-4, verbatim here
 * apart from the two placeholders).
 */
import { Pool, type PoolClient } from 'pg';
import { CostRecommendationsRepository } from '../cost-recommendations.repository';
import costOptimizationService from '../../services/cost-optimization.service';
import * as rightsizingRule from '../../config/ec2-rightsizing-rule';
import { AWSClientFactory } from '../../services/aws-client-factory.service';
import { OptimizationRuleConfigService } from '../../services/optimization-rule-config.service';
import { judgeStopEligibility } from '../../services/stop-instance-eligibility';
import { ISSUE_EC2_AWS_IDLE, ISSUE_EC2_IDLE_INSTANCE, ISSUE_EC2_RIGHTSIZING } from '../../config/optimization-rules';
import { TestLeases } from '../../services/__tests__/helpers/scan-source';
import { fakeAutoScaling, fakeClassicElb, fakeCloudWatch, fakeEc2, fakeElb } from '../../services/__tests__/helpers/low-activity-aws';

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost', port: parseInt(process.env.DB_PORT || '5432'), database: process.env.DB_NAME || 'platform_portal',
  user: process.env.DB_USER || 'postgres', password: process.env.DB_PASSWORD || 'postgres',
});
const repository = new CostRecommendationsRepository();
const leases = new TestLeases(pool);
const created: string[] = [];
const service = costOptimizationService as any;
const ACCOUNT = '111122223333';
/** One launch time for every scan of the file, so two scans' evidence can be compared. */
const LAUNCHED = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
/** Quiet, of a type DevControl has no price for ($50 default); quiet, list-priced ($140); busy. */
const DEFAULT = 'i-0aaaaaaaaaaaaaaaa';
const LISTED = 'i-0bbbbbbbbbbbbbbbb';
const BUSY = 'i-0cccccccccccccccc';
const TYPES: Record<string, string> = { [DEFAULT]: 'm7i.large', [LISTED]: 'm5.xlarge', [BUSY]: 'm5.xlarge' };
const OTHER_DETECTORS = [
  'detectUnusedElasticIPs', 'detectUnattachedEBSVolumes', 'detectGp2ToGp3Migrations', 'detectS3LifecycleOptimization',
  'detectLowUsageLambdaFunctions', 'detectDynamoDBCapacityOptimization', 'detectDynamoDBOnDemandVsProvisionedOptimization',
  'detectReservedInstanceOpportunities', 'detectIdleRDSInstances', 'detectOldEBSSnapshots', 'detectIdleNatGateways', 'detectUnusedLogGroups', 'detectEksExtendedSupport',
];
const V2_COMPARE = {
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false,
  otherAwsManaged: [], otherCount: 0, contractVersion: 1, computeOptimizerRead: 'matches', denyExtras: 'matches',
};

async function insertOrg(plan: 'starter' | 'pro' = 'pro'): Promise<string> {
  const slug = `c4b-on-5-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status, billing_lifecycle_state) VALUES ($1, $1, $1, $2, 'active', 'healthy') RETURNING id`,
    [slug, plan]
  );
  created.push(rows[0].id);
  await leases.hold(rows[0].id);
  return rows[0].id;
}

type Aws = { idle?: string[]; over?: string[]; enrollment?: string; idleErrors?: string[]; idleReadError?: Error };
const arn = (id: string) => `arn:aws:ec2:us-east-1:${ACCOUNT}:instance/${id}`;
const saving = (value: number) => ({ estimatedMonthlySavings: { currency: 'USD', value } });

/** One scan against a fake account: what EC2 lists (or its error) and what Compute Optimizer answers. Returns the calls made to it. */
async function scan(org: string, gate: 'on' | 'off', aws: Aws = {}, opts: { ec2Error?: Error; busy?: string[]; cloudWatchError?: boolean } = {}): Promise<string[]> {
  const calls: string[] = [];
  const instance = (id: string) => ({ InstanceId: id, InstanceType: TYPES[id], LaunchTime: LAUNCHED, State: { Name: 'running' }, Placement: { Tenancy: 'default' }, PlatformDetails: 'Linux/UNIX' });
  const computeOptimizer = {
    send: async (command: any) => {
      const name = command.constructor.name as string;
      calls.push(name);
      if (name === 'GetEnrollmentStatusCommand') return { status: aws.enrollment ?? 'Active' };
      if (name === 'GetIdleRecommendationsCommand') {
        if (aws.idleReadError) throw aws.idleReadError;
        return {
          idleRecommendations: (aws.idle ?? []).map((id) => ({ resourceArn: arn(id), finding: 'Idle', savingsOpportunity: saving(61), savingsOpportunityAfterDiscounts: saving(28) })),
          errors: (aws.idleErrors ?? []).map((id) => ({ identifier: arn(id), code: 'placeholder', message: 'placeholder' })),
        };
      }
      return {
        instanceRecommendations: (aws.over ?? []).map((id) => ({
          instanceArn: arn(id), accountId: ACCOUNT, currentInstanceType: TYPES[id], instanceState: 'running', finding: 'OVER_PROVISIONED', findingReasonCodes: ['CPUOverprovisioned'],
          lookBackPeriodInDays: 14, recommendationSources: [{ recommendationSourceType: 'Ec2Instance' }],
          recommendationOptions: [{ rank: 1, instanceType: 'm5.large', performanceRisk: 1, savingsOpportunity: saving(70.08) }],
        })),
      };
    },
  };
  jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(gate === 'on');
  jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({
    enabled: true, region: 'us-east-1', accountId: ACCOUNT,
    ec2: fakeEc2((opts.ec2Error ?? [DEFAULT, LISTED, BUSY].map(instance)) as any),
    cloudWatch: opts.cloudWatchError ? { send: async () => { throw new Error('placeholder'); } } : fakeCloudWatch(new Date(), Object.fromEntries((opts.busy ?? [BUSY]).map((id) => [id, { cpu: () => 55 }]))),
    elb: fakeElb({}), elbClassic: fakeClassicElb({}), autoScaling: fakeAutoScaling({}), computeOptimizer,
  } as any);
  jest.spyOn(OptimizationRuleConfigService.prototype, 'resolveEffectiveConfig').mockResolvedValue({ ruleId: 'lambda_low_usage', parameterId: 'max_invocations', value: 10, source: 'default' } as any);
  for (const detector of OTHER_DETECTORS) {
    jest.spyOn(service, detector).mockResolvedValue({ success: true, issues: [], ...(detector === 'detectUnusedLogGroups' ? { logGroupRetention: { success: true, issues: [] } } : {}) });
  }
  const { observations } = await costOptimizationService.analyzeAllResources(org);
  await repository.reconcileActiveRecommendations(org, observations, { homeRegion: 'us-east-1' }, leases.of(org));
  return calls;
}

type Row = { id: string; resource_id: string; issue: string; status: string; potential_savings: string; description: string; severity: string; metadata: any };
const rowsOf = async (org: string): Promise<Row[]> =>
  (await pool.query('SELECT * FROM cost_recommendations WHERE organization_id = $1 ORDER BY resource_id, issue, id', [org])).rows;
const activeOf = async (org: string) => (await rowsOf(org)).filter((row) => row.status === 'ACTIVE');
const rowOf = async (org: string, id: string) => (await activeOf(org)).find((row) => row.resource_id === id)!;
const brief = (rows: Row[]) => rows.map((row) => `${row.resource_id}:${row.issue}:${row.potential_savings}`);
/** Everything a scan writes on a finding, without the row's identity and the moment it was evaluated. */
const written = ({ description, severity, potential_savings, status, metadata }: Row) =>
  ({ description, severity, potential_savings, status, metadata: { ...metadata, low_activity: { ...metadata.low_activity, evaluated_at: null } } });
const AWS_KEYS = ['aws_idle_estimate', 'aws_rightsizing_signal', 'c4b_server_identity', 'devcontrol_low_activity', 'f1_default'];

const originals = { store: service.rightsizingStore, connectionFor: service.rightsizingConnectionFor };
beforeEach(() => {
  service.rightsizingStore = {
    readChecks: async () => ({ policy_result: V2_COMPARE, policy_checked_at: new Date() }), scanCompareDue: () => false,
    savePolicy: async () => true, readReadiness: async () => null, saveReadiness: async () => true,
  };
  service.rightsizingConnectionFor = () => ({ awsAccountRowId: '00000000-0000-4000-8000-0000000000a1', identity: 'connection-a1', roleArn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, awsAccountId: ACCOUNT });
  for (const method of ['warn', 'error', 'log'] as const) jest.spyOn(console, method).mockImplementation(() => {});
});
afterEach(() => {
  service.rightsizingStore = originals.store;
  service.rightsizingConnectionFor = originals.connectionFor;
  jest.restoreAllMocks();
});
afterAll(async () => {
  await leases.cleanup();
  if (created.length > 0) await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [created]);
  await pool.end();
});

describe('one finding per instance, stored', () => {
  it('low activity keeps the instance with AWS\'s signal beside it; AWS idle is its own finding on a busy one; nothing of AWS\'s is summed', async () => {
    const org = await insertOrg();
    await scan(org, 'on', { idle: [DEFAULT, BUSY], over: [LISTED, BUSY] });
    expect(brief(await activeOf(org))).toEqual([
      `${DEFAULT}:${ISSUE_EC2_IDLE_INSTANCE}:0.00`, `${LISTED}:${ISSUE_EC2_IDLE_INSTANCE}:140.00`, `${BUSY}:${ISSUE_EC2_AWS_IDLE}:0.00`,
    ]);
    expect((await repository.getActiveSavingsBreakdown(org)).estimatedMonthlySavings).toBe(140);

    // The busy instance is no longer idle for AWS: its idle finding goes, the resize one comes.
    await scan(org, 'on', { over: [BUSY] });
    expect(brief(await activeOf(org))).toEqual([
      `${DEFAULT}:${ISSUE_EC2_IDLE_INSTANCE}:50.00`, `${LISTED}:${ISSUE_EC2_IDLE_INSTANCE}:140.00`, `${BUSY}:${ISSUE_EC2_RIGHTSIZING}:0.00`,
    ]);
    // Its idle read errors (FD-D): the resize finding goes too, and no other is made.
    await scan(org, 'on', { over: [BUSY], idleErrors: [BUSY] });
    expect((await activeOf(org)).map((row) => row.resource_id)).toEqual([DEFAULT, LISTED]);
  });

  it('a stop is still permitted from the enriched low-activity finding, and from neither of AWS\'s', async () => {
    const org = await insertOrg();
    await scan(org, 'on', { idle: [DEFAULT, BUSY] });
    const judge = (row: Row) => judgeStopEligibility({ resourceId: row.resource_id, recommendationId: row.id, finding: row as any });
    expect(judge(await rowOf(org, DEFAULT))).toEqual({ eligible: true });
    expect(judge(await rowOf(org, BUSY))).toMatchObject({ eligible: false });
    await scan(org, 'on', { over: [BUSY] });
    expect(judge(await rowOf(org, BUSY))).toMatchObject({ eligible: false });
  });

  it.each([ISSUE_EC2_AWS_IDLE, ISSUE_EC2_RIGHTSIZING])('a dismissed "%s" survives scans that can\'t see it (P-1 leaves reconciliation as it was)', async (issue) => {
    const org = await insertOrg();
    const aws = issue === ISSUE_EC2_AWS_IDLE ? { idle: [BUSY] } : { over: [BUSY] };
    await scan(org, 'on', aws);
    const { id } = await rowOf(org, BUSY);
    await pool.query(`UPDATE cost_recommendations SET status = 'DISMISSED' WHERE id = $1`, [id]);
    await scan(org, 'on', { enrollment: 'Inactive' });
    await scan(org, 'on', { idleErrors: [BUSY] });
    await scan(org, 'on', aws);
    const rows = (await rowsOf(org)).filter((row) => row.resource_id === BUSY) as Array<Row & { occurrence_ended_at: Date | null }>;
    expect(rows.map((row) => [row.id, row.status, row.occurrence_ended_at])).toEqual([[id, 'DISMISSED', null]]);
  });

  it('a failed rightsizing check is not "checked, nothing found": a dismissed AWS-only idle finding survives it and does not come back', async () => {
    const org = await insertOrg();
    await scan(org, 'on', { idle: [BUSY] });
    const { id, issue } = await rowOf(org, BUSY);
    expect(issue).toBe(ISSUE_EC2_AWS_IDLE);
    await pool.query(`UPDATE cost_recommendations SET status = 'DISMISSED' WHERE id = $1`, [id]);
    const stored = async () => ((await rowsOf(org)) as Array<Row & { occurrence_ended_at: Date | null }>)
      .filter((row) => row.resource_id === BUSY).map((row) => [row.id, row.status, row.occurrence_ended_at]);

    expect(await scan(org, 'on', { idleReadError: new Error('placeholder') })).toContain('GetIdleRecommendationsCommand');
    expect(await stored()).toEqual([[id, 'DISMISSED', null]]);
    await scan(org, 'on', { idle: [BUSY] });
    expect(await stored()).toEqual([[id, 'DISMISSED', null]]);
  });
});

describe('F-1: a scan is the restore', () => {
  /** What a scan writes for an organization the gate was never on for. */
  async function neverOn() {
    const org = await insertOrg();
    expect(await scan(org, 'off')).toEqual([]);
    return { default: written(await rowOf(org, DEFAULT)), listed: written(await rowOf(org, LISTED)) };
  }

  it('F1-R1: gate off again, the next scan writes the $50 row exactly as if the gate had never been on', async () => {
    const today = await neverOn();
    expect(today.default).toMatchObject({ potential_savings: '50.00', metadata: { price_source: 'default_unlisted_type' } });
    const org = await insertOrg();
    await scan(org, 'on', { idle: [DEFAULT, LISTED] });
    const on = await rowOf(org, DEFAULT);
    expect(on).toMatchObject({
      potential_savings: '0.00',
      metadata: { savings_basis: 'aws_estimate', price_source: 'default_unlisted_type', aws_idle_estimate: { monthly: { currency: 'USD', value: 28 } }, f1_default: { potential_savings: 50, savings_basis: today.default.metadata.savings_basis } },
    });
    expect((await repository.getActiveSavingsBreakdown(org)).estimatedMonthlySavings).toBe(140);

    expect(await scan(org, 'off', { idle: [DEFAULT, LISTED] })).toEqual([]);
    const off = await rowOf(org, DEFAULT);
    // A scan replaces its ACTIVE rows: one row for the instance, not the F-1 row beside a new one.
    expect((await rowsOf(org)).filter((row) => row.resource_id === DEFAULT)).toHaveLength(1);
    expect(written(off)).toEqual(today.default);
    expect((await repository.getActiveSavingsBreakdown(org)).estimatedMonthlySavings).toBe(190);
  });

  it('F1-R2: gate on, downgraded to Starter: the same rows as today, and no Compute Optimizer call', async () => {
    const today = await neverOn();
    const org = await insertOrg('pro');
    await scan(org, 'on', { idle: [DEFAULT, LISTED] });
    await pool.query(`UPDATE organizations SET subscription_tier = 'starter' WHERE id = $1`, [org]);
    expect(await scan(org, 'on', { idle: [DEFAULT, LISTED] })).toEqual([]);
    expect(written(await rowOf(org, DEFAULT))).toEqual(today.default);
    expect(written(await rowOf(org, LISTED))).toEqual(today.listed);
  });

  it('F1-R3: a list-price row keeps its figure and basis throughout, and loses only the AWS keys', async () => {
    const today = await neverOn();
    const org = await insertOrg();
    await scan(org, 'on', { idle: [LISTED] });
    const on = written(await rowOf(org, LISTED));
    expect(on).toMatchObject({ potential_savings: '140.00', metadata: { savings_basis: today.listed.metadata.savings_basis, aws_idle_estimate: { monthly: { value: 28 } } } });
    expect(on.metadata).not.toHaveProperty('f1_default');
    const without = Object.fromEntries(Object.entries(on.metadata).filter(([key]) => !AWS_KEYS.includes(key)));
    expect({ ...on, metadata: without }).toEqual(today.listed);
    await scan(org, 'off');
    expect(written(await rowOf(org, LISTED))).toEqual(today.listed);
  });

  it.each(['on', 'off'] as const)('F1-R4: a failed scan (gate %s) leaves the rows byte for byte, still outside every total', async (gate) => {
    const org = await insertOrg();
    await scan(org, 'on', { idle: [DEFAULT] });
    const before = JSON.stringify(await rowsOf(org));
    await scan(org, gate, {}, { ec2Error: new Error('placeholder') });
    expect(JSON.stringify(await rowsOf(org))).toBe(before);
    expect((await repository.getActiveSavingsBreakdown(org)).estimatedMonthlySavings).toBe(140);
    jest.spyOn(rightsizingRule, 'isEc2RightsizingEnabled').mockReturnValue(gate === 'on');
    expect(Number((await repository.getStats(org)).total_potential_savings)).toBe(140);
  });
});

describe('the founder-run restore SQL (F1-S1..S5)', () => {
  const PRECONDITION = `SELECT status, count(*) AS n
FROM cost_recommendations
WHERE organization_id = '<ORG_ID>'
  AND issue = 'Idle Instance'
  AND metadata->>'price_source' = 'default_unlisted_type'
  AND metadata->>'savings_basis' = 'aws_estimate'
  AND metadata ? 'f1_default'
  AND (metadata->'f1_default'->>'potential_savings') IS NOT NULL
  AND (metadata->'f1_default'->>'savings_basis') LIKE 'estimated:%'
GROUP BY status ORDER BY status;`;
  const SET_TENANT = `SELECT set_config('app.current_organization_id', '<ORG_ID>', true);`;
  const RESTORE = `DO $$
DECLARE n integer;
BEGIN
  UPDATE cost_recommendations
  SET potential_savings = (metadata->'f1_default'->>'potential_savings')::numeric,
      metadata = (metadata
                   - 'aws_idle_estimate'
                   - 'aws_rightsizing_signal'
                   - 'c4b_server_identity'
                   - 'f1_default')
                 || jsonb_build_object('savings_basis', metadata->'f1_default'->>'savings_basis')
  WHERE organization_id = '<ORG_ID>'
    AND issue = 'Idle Instance'
    AND metadata->>'price_source' = 'default_unlisted_type'
    AND metadata->>'savings_basis' = 'aws_estimate'
    AND metadata ? 'f1_default'
    AND (metadata->'f1_default'->>'potential_savings') IS NOT NULL
    AND (metadata->'f1_default'->>'savings_basis') LIKE 'estimated:%';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> <EXPECTED_N> THEN
    RAISE EXCEPTION 'F-1 restore: % rows matched, expected %; nothing changed', n, <EXPECTED_N>;
  END IF;
  RAISE NOTICE 'F-1 restore: % rows restored', n;
END $$;`;
  const REMAINING = `SELECT count(*) AS remaining
FROM cost_recommendations
WHERE organization_id = '<ORG_ID>'
  AND issue = 'Idle Instance'
  AND metadata->>'savings_basis' = 'aws_estimate';`;
  const fill = (sql: string, org: string, expected = 0) => sql.replace(/<ORG_ID>/g, org).replace(/<EXPECTED_N>/g, String(expected));

  const count = async (org: string) => (await pool.query(fill(PRECONDITION, org))).rows.reduce((sum, row) => sum + Number(row.n), 0);
  const remaining = async (org: string) => Number((await pool.query(fill(REMAINING, org))).rows[0].remaining);
  /** Step 3 as `psql -1 -v ON_ERROR_STOP=1` runs it: one transaction, rolled back on any error. */
  async function restore(org: string, expected: number): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(fill(SET_TENANT, org));
      await client.query(fill(RESTORE, org, expected));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  /** A copy of a stored row under another resource, and in another state. */
  async function copy(row: Row, resource: string, changes: { status?: string; metadata?: unknown } = {}) {
    await pool.query(
      `INSERT INTO cost_recommendations (organization_id, resource_id, resource_name, resource_type, issue, description, potential_savings, severity, aws_region, metadata, status)
       SELECT organization_id, $2, resource_name, resource_type, issue, description, potential_savings, severity, aws_region, $3, $4 FROM cost_recommendations WHERE id = $1`,
      [row.id, resource, JSON.stringify(changes.metadata ?? row.metadata), changes.status ?? 'ACTIVE']
    );
  }
  /** Rows as the real scan writes them: F-1 in three states, and every control the runbook names. */
  async function seeded() {
    const org = await insertOrg();
    await scan(org, 'off');
    const basis: string = (await rowOf(org, DEFAULT)).metadata.savings_basis;
    await scan(org, 'on', { idle: [DEFAULT, LISTED], over: [BUSY] });
    const f1 = await rowOf(org, DEFAULT);
    await copy(f1, 'i-f1-dismissed', { status: 'DISMISSED' });
    await copy(f1, 'i-f1-resolved', { status: 'RESOLVED' });
    const { f1_default, aws_idle_estimate, c4b_server_identity, ...plain } = f1.metadata;
    await copy(f1, 'i-control-default-50', { metadata: { ...plain, savings_basis: basis } });
    await pool.query(`UPDATE cost_recommendations SET potential_savings = 50 WHERE organization_id = $1 AND resource_id = 'i-control-default-50'`, [org]);
    return { org, basis };
  }
  const F1_ROWS = [DEFAULT, 'i-f1-dismissed', 'i-f1-resolved'];
  const text = (rows: Row[]) => rows.map((row) => JSON.stringify(row));

  it('F1-S1: only the F-1 rows of that organization change, in every state; each control is byte for byte', async () => {
    const { org, basis } = await seeded();
    const other = await seeded();
    const before = await rowsOf(org);
    const otherBefore = text(await rowsOf(other.org));
    expect(before.map((row) => row.issue)).toContain(ISSUE_EC2_RIGHTSIZING);
    expect(await count(org)).toBe(3);
    await restore(org, 3);

    const after = await rowsOf(org);
    const isF1 = (row: Row) => F1_ROWS.includes(row.resource_id);
    expect(text(after.filter((row) => !isF1(row)))).toEqual(text(before.filter((row) => !isF1(row))));
    expect(before.filter((row) => !isF1(row))).toHaveLength(3);
    for (const was of before.filter(isF1)) {
      const { aws_idle_estimate, c4b_server_identity, f1_default, ...kept } = was.metadata;
      expect(after.find((row) => row.id === was.id)).toEqual({ ...was, potential_savings: '50.00', metadata: { ...kept, savings_basis: basis } });
    }
    expect(text(await rowsOf(other.org))).toEqual(otherBefore);
    expect(await remaining(org)).toBe(0);
  });

  it('F1-S2: a row that appeared after the count: refused, nothing changed', async () => {
    const { org } = await seeded();
    const expected = await count(org);
    await copy(await rowOf(org, DEFAULT), 'i-f1-extra');
    const before = text(await rowsOf(org));
    await expect(restore(org, expected)).rejects.toThrow('F-1 restore: 4 rows matched, expected 3; nothing changed');
    expect(text(await rowsOf(org))).toEqual(before);
  });

  it('F1-S3: a second run changes nothing; with the old count it is refused', async () => {
    const { org } = await seeded();
    await restore(org, 3);
    const restored = text(await rowsOf(org));
    await restore(org, 0);
    expect(text(await rowsOf(org))).toEqual(restored);
    await expect(restore(org, 3)).rejects.toThrow('0 rows matched, expected 3');
    expect(text(await rowsOf(org))).toEqual(restored);
  });

  it('F1-S4: a row without its saved default is not matched, and step 4a reports it', async () => {
    const { org } = await seeded();
    const { f1_default, ...lost } = (await rowOf(org, DEFAULT)).metadata;
    await copy(await rowOf(org, DEFAULT), 'i-f1-lost', { metadata: lost });
    const before = JSON.stringify(await rowOf(org, 'i-f1-lost'));
    expect(await count(org)).toBe(3);
    await restore(org, 3);
    expect(JSON.stringify(await rowOf(org, 'i-f1-lost'))).toBe(before);
    expect(await remaining(org)).toBe(1);
  });

  it('F1-S5: works as the restricted role under row-level security, and reaches no other organization', async () => {
    const [mine, other] = [await seeded(), await seeded()];
    const client: PoolClient = await pool.connect();
    try {
      await client.query('BEGIN');
      // This database's role may have no grant on the table; given here, and rolled back with the rest.
      await client.query('GRANT SELECT, UPDATE ON cost_recommendations TO devcontrol');
      await client.query('SET LOCAL ROLE devcontrol');
      const visible = async () => (await client.query('SELECT DISTINCT organization_id FROM cost_recommendations')).rows.map((row) => row.organization_id);
      expect(await visible()).toEqual([]);
      await client.query(fill(SET_TENANT, mine.org));
      expect(await visible()).toEqual([mine.org]);
      // Tagged for one organization, the statement for another matches nothing and is refused.
      await client.query('SAVEPOINT cross_org');
      await expect(client.query(fill(RESTORE, other.org, 3))).rejects.toThrow('0 rows matched, expected 3');
      await client.query('ROLLBACK TO SAVEPOINT cross_org');
      await client.query(fill(RESTORE, mine.org, 3));
      expect(Number((await client.query(fill(REMAINING, mine.org))).rows[0].remaining)).toBe(0);
      await client.query('RESET ROLE');
      expect(Number((await client.query(fill(REMAINING, other.org))).rows[0].remaining)).toBe(3);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
