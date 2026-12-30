/**
 * No answer carries AWS's own error text or the account ID in it, for any role,
 * owners included (PR-P2; inventory items 1-6, 10, 11 and the SLO evaluation; founder
 * decisions D1, D3, D5). Each failure is answered with a code and a reference, and
 * the reference is in the server log. Real routes, real authenticate, live
 * Postgres; only AWS is faked. Stored rows are never rewritten.
 */
import { createRoleGateHarness, ROLES, type Role, type RoleGateOrg } from './role-gate-harness';
import { ensureSharedFixtureTable } from './shared-fixture-tables';
import securityHubRoutes from '../security-hub.routes';
import servicesRoutes from '../services.routes';
import infrastructureRoutes from '../infrastructure.routes';
import scheduledReportsRoutes from '../scheduled-reports.routes';
import awsResourcesRoutes from '../awsResources.routes';
import { createRemediationRoutes } from '../remediation.routes';
import { createSloRoutes } from '../slo.routes';
import * as accountsRepository from '../../repositories/aws-accounts.repository';
import * as platformSts from '../../services/platform-sts';
import { AWSClientFactory } from '../../services/aws-client-factory.service';
import { AWSResourceDiscoveryService } from '../../services/awsResourceDiscovery';
import { AWSResourcesRepository } from '../../repositories/awsResources.repository';
import { RemediationService, stampWorkflowGeneration } from '../../services/remediation.service';
import { SloService } from '../../services/slo.service';
import awsCostService from '../../services/aws-cost.service';
import { OLD_DISCOVERY_FAILED_MESSAGES } from '../../services/discovery-job-messages';
import { publicErrorMessage } from '../../config/public-error-messages';
import * as fence from '../../services/aws-connection-fence';

const ACCOUNT = '111122223333';
/** As awsConnectionIdentity writes it: a sync reads its account from it (M8 V1-B). */
const CONNECTION = JSON.stringify(['conn', ACCOUNT, `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, 'us-east-1']);
const SECRET = 'planted-detail';
const DENIED = `User: arn:aws:sts::${ACCOUNT}:assumed-role/DevControlRole/s is not authorized to perform: x:${SECRET}`;
const denied = () => Object.assign(new Error(DENIED), { name: 'AccessDeniedException', $fault: 'client', $metadata: { httpStatusCode: 403 } });
const REFERENCE = /DC-[BCDFGHJKLMNPQRSTVWXZ]{12}/g;
const CIS = 'arn:aws:securityhub:us-east-1::standards/cis-aws-foundations-benchmark/v/5.0.0';

const harness = createRoleGateHarness('raw-aws-errors');
const { pool } = harness;
let org: RoleGateOrg;
let logged: string[];

beforeAll(async () => {
  for (const table of ['aws_accounts', 'remediation_workflows', 'remediation_audit_log'] as const) await ensureSharedFixtureTable(pool, table);
  org = await harness.buildOrg();
  await harness.listen((app) => {
    app.use('/api/security-hub', securityHubRoutes);
    app.use('/api/services', servicesRoutes);
    app.use('/api/infrastructure', infrastructureRoutes);
    app.use('/api/scheduled-reports', scheduledReportsRoutes);
    app.use('/api/aws-resources', awsResourcesRoutes);
    app.use('/api/remediation', createRemediationRoutes(pool));
    app.use('/api/slos', createSloRoutes(pool));
  });
});

const savedRegion = process.env.AWS_REGION;
beforeEach(() => {
  process.env.AWS_REGION = 'us-east-1';
  logged = [];
  const text = (value: unknown) => (value instanceof Error ? `${value.message} ${value.stack}` : typeof value === 'object' ? JSON.stringify(value) : String(value));
  for (const level of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map(text).join(' ')); });
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  if (savedRegion === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = savedRegion;
  await harness.close(async (orgIds) => {
    for (const table of ['organization_security_hub_state', 'resource_discovery_jobs', 'remediation_workflows', 'scheduled_reports']) {
      await pool.query(`DELETE FROM ${table} WHERE organization_id = ANY($1)`, [orgIds]);
    }
  });
});

async function call(role: Role, method: string, route: string, body?: unknown) {
  const res = await harness.sendAs(org.orgId, org[role], method, route, body);
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, any> };
}

/**
 * The answer has none of AWS's text. The log has it redacted, and only on the reference
 * lines, which never hold the account ID or the role; every reference in the answer is in the log.
 */
function expectClean(text: string, references: 'some' | 'none' = 'some') {
  const others = logged.filter((line) => !line.startsWith('[ErrorReference] '));
  for (const where of [text, others.join('\n')]) expect(where).not.toMatch(new RegExp(`${ACCOUNT}|${SECRET}|not authorized|assumed-role`));
  expect(logged.join('\n')).not.toMatch(new RegExp(`${ACCOUNT}|DevControlRole`));
  const found = [...new Set(text.match(REFERENCE) ?? [])];
  if (references === 'some') expect(found.length).toBeGreaterThan(0);
  for (const reference of found) expect(logged.filter((line) => line.startsWith(`[ErrorReference] reference=${reference} `)).length).toBeGreaterThan(0);
}

/** For each role: `check` when the route lets it in, the route's normal refusal otherwise. */
const allowed = (min: Role) => ROLES.map((role) => [role, ROLES.indexOf(role) >= ROLES.indexOf(min)] as const);

describe('Security Hub, rows stored before PR-P2 (items 2, 3 and 11)', () => {
  const standards = [{ standardsArn: CIS, standardsSubscriptionArn: `arn:aws:securityhub:us-east-1:${ACCOUNT}:subscription/cis-aws-foundations-benchmark/v/5.0.0`, name: 'CIS v5', enabled: true },
    { standardsArn: 'arn:aws:securityhub:us-east-1::standards/pci-dss/v/4.0.1', standardsSubscriptionArn: `arn:aws:securityhub:us-east-1:${ACCOUNT}:subscription/pci-dss/v/4.0.1`, name: 'arn:aws:securityhub:us-east-1::standards/pci-dss/v/4.0.1', enabled: true }];
  const stored = async () => (await pool.query('SELECT * FROM organization_security_hub_state WHERE organization_id = $1', [org.orgId])).rows;
  beforeAll(() => pool.query(
    `INSERT INTO organization_security_hub_state (organization_id, capability_status, capability_error, enabled_standards, last_sync_status, last_sync_error)
     VALUES ($1, 'ERROR', $2, $3, 'FAILED', $2)`, [org.orgId, DENIED, JSON.stringify(standards)]));

  it.each(ROLES)('%s: capability gives a code, a reference and each standard by key and name', async (role) => {
    const before = await stored();
    const { status, text, body } = await call(role, 'GET', '/security-hub/capability');
    expect(status).toBe(200);
    expect(body).toMatchObject({ errorCode: 'unspecified', errorReference: expect.stringMatching(REFERENCE), error: expect.stringContaining(body.errorReference) });
    expect(body.enabledStandards).toEqual([
      { key: 'cis-aws-foundations-benchmark/v/5.0.0', name: 'CIS v5', enabled: true },
      { key: 'pci-dss/v/4.0.1', name: 'pci-dss/v/4.0.1', enabled: true },
    ]);
    expect(text).not.toContain('arn:');
    expectClean(text);
    expect(await stored()).toEqual(before);
  });

  it.each(ROLES)('%s: every framework gives the same code and reference on its controls', async (role) => {
    for (const framework of ['cis', 'pci', 'nist']) {
      const { status, text, body } = await call(role, 'GET', `/security-hub/frameworks/${framework}`);
      expect(status).toBe(200);
      expect(body.result.errorCode).toBe('unspecified');
      for (const control of body.result.controls) expect(control).toMatchObject({ status: 'ERROR', reason: expect.stringContaining(body.result.errorReference) });
      expectClean(text);
    }
  });
});

describe('POST /security-hub/sync (item 4), then what it stored', () => {
  const SEND = {
    'client creation': () => jest.spyOn(AWSClientFactory, 'createClients').mockRejectedValue(denied()),
    'the capability check': () => clientsThat(async () => { throw denied(); }),
    'standards discovery': () => { let calls = 0; clientsThat(async () => { calls += 1; if (calls > 1) throw denied(); return {}; }); },
    'findings pagination': () => clientsThat(async (command) => {
      if (command.constructor.name === 'GetFindingsCommand') throw denied();
      return { StandardsSubscriptions: [{ StandardsArn: CIS, StandardsSubscriptionArn: `arn:aws:securityhub:us-east-1:${ACCOUNT}:subscription/cis` }], Standards: [{ StandardsArn: CIS, Name: 'CIS v5' }] };
    }),
  };
  function clientsThat(send: (command: object) => Promise<unknown>) {
    jest.spyOn(AWSClientFactory, 'createClients').mockResolvedValue({ securityHub: { send } } as never);
  }
  const connect = () => {
    jest.spyOn(fence, 'currentConnectionIdentity').mockResolvedValue(CONNECTION);
    jest.spyOn(fence, 'connectionIdentityOfClients').mockReturnValue(CONNECTION);
    jest.spyOn(fence, 'withConnectionFence').mockImplementation(async (_pool: any, _org: any, _connection: any, fn: any) => {
      const client = await pool.connect();
      try { return await fn(client); } finally { client.release(); }
    });
  };

  describe.each(Object.keys(SEND) as Array<keyof typeof SEND>)('%s fails', (step) => {
    it.each(allowed('admin'))('%s', async (role, mayCall) => {
      connect();
      SEND[step]();
      const { status, text, body } = await call(role, 'POST', '/security-hub/sync');
      if (!mayCall) { expect(status).toBe(403); expectClean(text, 'none'); return; }
      expect(status).toBe(200);
      expect(body.outcome).toMatchObject({ errorCode: 'access_denied', errorReference: expect.stringMatching(REFERENCE) });
      expectClean(text);
      const { rows } = await pool.query('SELECT capability_error, last_sync_error, enabled_standards::text AS standards FROM organization_security_hub_state WHERE organization_id = $1', [org.orgId]);
      expect(rows[0].last_sync_error).toBe(`access_denied ${body.outcome.errorReference}`);
      expect(JSON.stringify(rows)).not.toMatch(new RegExp(`${ACCOUNT}|${SECRET}`));
    });
  });

  // M1: the error the real factory throws, made by it from what STS answered.
  it.each([
    ['throttled', { name: 'Throttling', $fault: 'client', $metadata: { httpStatusCode: 400 } }],
    ['aws_unavailable', { name: 'ServiceUnavailable', $fault: 'server', $metadata: { httpStatusCode: 503 } }],
    ['aws_unavailable', { code: 'ECONNRESET', $metadata: { attempts: 3 } }],
    ['connection_failed', { name: 'AccessDenied', $fault: 'client', $metadata: { httpStatusCode: 403 } }],
  ])('AssumeRole fails: %s', async (code, fields) => {
    connect();
    jest.spyOn(accountsRepository, 'requireEligibleAwsAccount').mockResolvedValue({ id: 'row', org_id: org.orgId, role_arn: `arn:aws:iam::${ACCOUNT}:role/DevControlRole`, external_id: 'placeholder', region: 'us-east-1' } as never);
    jest.spyOn(platformSts, 'assumeRoleAsPlatform').mockRejectedValue(Object.assign(new Error(DENIED), fields));
    const { text, body } = await call('owner', 'POST', '/security-hub/sync');
    expect(body.outcome.errorCode).toBe(code);
    expect(/couldn't use its role/.test(text)).toBe(code === 'connection_failed');
    expect(text).not.toMatch(/reconnect/i);
    expectClean(text);
  });

  it.each(allowed('admin'))('%s: a connection that can not be read', async (role, mayCall) => {
    jest.spyOn(fence, 'currentConnectionIdentity').mockRejectedValue(new Error(DENIED));
    const { status, text, body } = await call(role, 'POST', '/security-hub/sync');
    expect(status).toBe(mayCall ? 200 : 403);
    if (mayCall) expect(body.outcome.errorCode).toBe('internal');
    expectClean(text, mayCall ? 'some' : 'none');
  });
});

describe('POST /services/discover (item 1)', () => {
  const answer = (role: Role) => call(role, 'POST', '/services/discover');
  const jobRow = async (message: string) => (await pool.query(
    `INSERT INTO resource_discovery_jobs (organization_id, status, started_at, completed_at, error_message) VALUES ($1, 'failed', NOW(), NOW(), $2) RETURNING id`, [org.orgId, message])).rows[0].id as string;
  /** The join path's own reader, on a stored job. */
  const joined = (jobId: string) => (new AWSResourceDiscoveryService(pool) as any).finishedJobResult(org.orgId, jobId);

  it.each(allowed('member'))('%s: a live scan', async (role, mayCall) => {
    const jobId = await jobRow('EC2: access_denied');
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverOrJoin').mockResolvedValue({ job_id: jobId, resources_discovered: 0, resources_updated: 0, resources_deleted: 0, errors: ['EC2: access_denied', 'S3: throttled'], warnings: [] });
    const { status, text, body } = await answer(role);
    expect(status).toBe(mayCall ? 200 : 403);
    if (!mayCall) return;
    expect(body).toMatchObject({ errorCode: 'discovery_incomplete', errors: [`Some discovery steps didn't complete, so these results may be incomplete. Run discovery again. If it keeps happening, contact support with the reference. Reference: ${body.errorReference}.`] });
    expect(logged.join('\n')).toContain('detail=EC2: access_denied; S3: throttled');
    expectClean(text);
  });

  it.each(allowed('member'))('%s: joining a scan whose stored job holds raw text; the row is unchanged', async (role, mayCall) => {
    const message = `EC2: ${DENIED}; and more; S3: ${DENIED}`;
    const jobId = await jobRow(message);
    const result = await joined(jobId);
    expect(JSON.stringify(result)).toContain(SECRET);
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverOrJoin').mockResolvedValue(result);
    const { status, text, body } = await answer(role);
    // Only steps failed (PR-P2b M1): the scan finished and saved the rest, as its starter was told.
    expect(status).toBe(mayCall ? 200 : 403);
    if (mayCall) expect(body).toMatchObject({ success: true, errorCode: 'discovery_incomplete', errors: [expect.stringMatching(/^Some discovery steps didn't complete, so these results may be incomplete\./)] });
    expectClean(text, mayCall ? 'some' : 'none');
    expect((await pool.query('SELECT error_message FROM resource_discovery_jobs WHERE id = $1', [jobId])).rows).toEqual([{ error_message: message }]);
  });

  it.each(allowed('member'))('%s: a scan that fails', async (role, mayCall) => {
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverOrJoin').mockRejectedValue(denied());
    const { status, text, body } = await answer(role);
    expect(status).toBe(mayCall ? 500 : 403);
    if (mayCall) expect(body).toMatchObject({ code: 'access_denied', reference: expect.stringMatching(REFERENCE) });
    if (mayCall) expect(body.error).toBe(`${publicErrorMessage('access_denied')} Reference: ${body.reference}.`); // L8, L10
    expectClean(text, mayCall ? 'some' : 'none');
  });

  it('D5: joining a scan an earlier release stored as failed: not a success, and the text says its details are not shown', async () => {
    // Every old text is in discovery-job-messages.legacy.test.ts; one here (the route allows 10 scans an hour).
    const jobId = await jobRow(OLD_DISCOVERY_FAILED_MESSAGES[0]);
    jest.spyOn(AWSResourceDiscoveryService.prototype, 'discoverOrJoin').mockResolvedValue(await joined(jobId));
    const { status, body } = await answer('owner');
    expect(status).toBe(500);
    expect(body).toEqual({ success: false, error: `${publicErrorMessage('unspecified')} Reference: ${body.reference}.`, reference: expect.stringMatching(REFERENCE), jobId });
  });

  it('the jobs list and the latest job stay mapped (test 7, item 17)', async () => {
    await jobRow(`EC2: ${DENIED}`);
    for (const role of ROLES) {
      const { status, text } = await call(role, 'GET', '/aws-resources/discovery/jobs');
      expect(status).toBe(200);
      expect(text).toContain("Some discovery steps didn't complete, so these results may be incomplete. Run discovery again.\"");
      expectClean(text, 'none');
    }
    const latest = await new AWSResourcesRepository(pool).getLatestDiscoveryJob(org.orgId);
    expect(latest).toMatchObject({ status: 'failed', error_message: "Some discovery steps didn't complete, so these results may be incomplete. Run discovery again." });
  });
});

describe('POST /infrastructure/sync-aws (item 5)', () => {
  it.each(allowed('member'))('%s', async (role, mayCall) => {
    jest.spyOn(awsCostService, 'fetchMonthlyCostsWithConnection').mockRejectedValue(denied());
    const { status, text, body } = await call(role, 'POST', '/infrastructure/sync-aws');
    expect(status).toBe(mayCall ? 502 : 403);
    if (mayCall) expect(body).toMatchObject({ success: false, code: 'access_denied', reference: expect.stringMatching(REFERENCE) });
    expectClean(text, mayCall ? 'some' : 'none');
  });

  it('Cost Explorer that is not enabled has its own text, with a code and a reference', async () => {
    jest.spyOn(awsCostService, 'fetchMonthlyCostsWithConnection').mockRejectedValue(Object.assign(denied(), { message: `User not enabled for cost explorer access (${ACCOUNT})` }));
    const { status, text, body } = await call('owner', 'POST', '/infrastructure/sync-aws');
    expect(status).toBe(503);
    expect(body).toMatchObject({ code: 'cost_explorer_not_enabled', error: `AWS Cost Explorer isn't turned on for this account. Turn it on in the AWS Billing console. AWS can take up to 24 hours to show cost data after that. Reference: ${body.reference}.` });
    expectClean(text);
  });
});

describe('POST /infrastructure/sync-aws, other causes (M2, L5)', () => {
  it.each([
    ['a refusal that only mentions "not enabled"', 'access_denied', Object.assign(denied(), { message: 'The Region is not enabled' })],
    ["DevControl's own database being down", 'internal', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })],
  ])('%s is %s', async (_label, code, error) => {
    jest.spyOn(awsCostService, 'fetchMonthlyCostsWithConnection').mockRejectedValue(error);
    const { status, text, body } = await call('owner', 'POST', '/infrastructure/sync-aws');
    expect([status, body.code]).toEqual([502, code]);
    expectClean(text);
  });

  it("the redacted AWS message is in the server log and in no answer", async () => {
    jest.spyOn(awsCostService, 'fetchMonthlyCostsWithConnection').mockRejectedValue(denied());
    const { text, body } = await call('owner', 'POST', '/infrastructure/sync-aws');
    const line = logged.find((entry) => entry.startsWith(`[ErrorReference] reference=${body.reference} `));
    expect(line).toContain(`message="User: [arn:sts:assumed-role] is not authorized to perform: x:${SECRET}"`);
    expect(line).toContain(` org=${org.orgId} `);
    expect(text).not.toMatch(new RegExp(`${SECRET}|not authorized|\\[arn|AccessDenied`));
  });
});

describe('remediation (item 6)', () => {
  const at = (text: string) => `[2026-11-02T10:00:00.000Z] ${text}`;
  const OLD_LOG = [at('AWS credentials obtained via STS AssumeRole'), at(`ERROR: ${DENIED}`), `on resource arn:aws:ec2:us-east-1:${ACCOUNT}:instance/i-1`, SECRET].join('\n');
  const HIDDEN = /Some details were hidden for security\. Reference: DC-[B-Z]{12}\.$/;
  const insert = async (status: string, extra: { log?: string | null; rollback?: boolean } = {}) => (await pool.query(
    `INSERT INTO remediation_workflows (organization_id, resource_id, resource_type, action_type, action_params, risk_level, status, execution_log, rollback_available)
     VALUES ($1, 'i-0123456789abcdef0', 'ec2', 'stop_instance', $2, 'low', $3, $4, $5) RETURNING id`,
    [org.orgId, stampWorkflowGeneration({ resource_id: 'i-0123456789abcdef0', region: 'us-east-1' }), status, extra.log === undefined ? OLD_LOG : extra.log, extra.rollback ?? false])).rows[0].id as string;
  const storedLog = async (id: string) => (await pool.query('SELECT execution_log FROM remediation_workflows WHERE id = $1', [id])).rows[0].execution_log as string;

  it.each(ROLES)('%s: the list and one workflow keep the known line, hide the error with its continuation lines, and change no row', async (role) => {
    const id = await insert('failed');
    for (const route of ['/remediation', `/remediation/${id}`]) {
      const { status, text, body } = await call(role, 'GET', route);
      expect(status).toBe(200);
      const row = Array.isArray(body.data) ? body.data.find((workflow: { id: string }) => workflow.id === id) : body.data;
      expect(row.execution_log.split('\n')).toEqual([at('AWS credentials obtained via STS AssumeRole'), expect.stringMatching(HIDDEN)]);
      expectClean(text);
    }
    expect(await storedLog(id)).toBe(OLD_LOG);
  });

  it.each(allowed('admin'))('%s: the workflow in approve, reject, execute and rollback answers', async (role, mayCall) => {
    jest.spyOn(RemediationService.prototype as any, 'assertStopEligible').mockResolvedValue(undefined);
    for (const action of ['approve', 'reject'] as const) {
      const { status, text, body } = await call(role, 'POST', `/remediation/${await insert('pending_approval')}/${action}`, { reason: 'no' });
      expect(status).toBe(mayCall ? 200 : 403);
      if (mayCall) expect(body.data.execution_log).toMatch(HIDDEN);
      expectClean(text, mayCall ? 'some' : 'none');
    }
    for (const action of ['execute', 'rollback'] as const) {
      jest.spyOn(RemediationService.prototype, action).mockResolvedValue({ id: 'wf', execution_log: OLD_LOG } as never);
      const { status, text } = await call(role, 'POST', `/remediation/wf/${action}`);
      expect(status).toBe(mayCall ? 200 : 403);
      expectClean(text, mayCall ? 'some' : 'none');
    }
  });

  it('a new failure stores a code and the reference its log line has, and reads as the fixed text', async () => {
    const service = new RemediationService(pool);
    // Past the closed gate, as it will be once execution opens: the AWS calls refuse.
    for (const method of ['assertStopEligible', 'assertExecutionGate', 'assertNotDevControlInfrastructureByIdentifiers', 'assertNotDevControlInfrastructureByTag']) {
      jest.spyOn(RemediationService.prototype as any, method).mockImplementation(() => undefined);
    }
    jest.spyOn(RemediationService.prototype as any, 'resolveTargetRegion').mockResolvedValue('us-east-1');
    jest.spyOn(RemediationService.prototype as any, 'resolveAccount').mockResolvedValue({});
    jest.spyOn(RemediationService.prototype as any, 'getAWSCredentials').mockResolvedValue({});
    jest.spyOn(RemediationService.prototype as any, 'makeEC2Client').mockReturnValue({ send: async () => { throw denied(); } });

    const executed = await insert('approved', { log: null });
    await expect(service.execute(executed, org.orgId, org.owner)).rejects.toThrow(DENIED);
    const rolledBack = await insert('completed', { log: null, rollback: true });
    await expect(service.rollback(rolledBack, org.orgId, org.owner)).rejects.toThrow(DENIED);

    for (const [id, what] of [[executed, 'ERROR'], [rolledBack, 'Rollback ERROR']]) {
      const log = await storedLog(id);
      expect(log).toMatch(new RegExp(`\\] ${what} \\[access_denied DC-[B-Z]{12}\\]$`));
      expect(log).not.toMatch(new RegExp(`${ACCOUNT}|${SECRET}`));
      for (const role of ROLES) {
        const { text, body } = await call(role, 'GET', `/remediation/${id}`);
        expect(body.data.execution_log).toContain(`${what}: AWS refused this request`);
        expect(body.data.execution_log).not.toMatch(HIDDEN);
        expectClean(text);
      }
    }
  });
});

describe('scheduled reports (item 10)', () => {
  it.each(ROLES)('%s: the run history and the schedule give a code and a reference, never the text or a stack trace; the rows are unchanged', async (role) => {
    const { rows: [{ id }] } = await pool.query(
      `INSERT INTO scheduled_reports (organization_id, name, report_type, schedule_type, schedule_time, delivery_email, email_recipients, last_run_status, last_run_error) VALUES ($1, $3, 'cost_summary', 'daily', '09:00', true, '{ops@example.com}', 'failed', $2) RETURNING id`, [org.orgId, DENIED, `run by ${role}`]);
    await pool.query(`INSERT INTO scheduled_report_executions (scheduled_report_id, status, error_message, error_stack) VALUES ($1, 'failed', $2, $3)`, [id, DENIED, `Error: ${DENIED}\n    at secretFrame (/srv/app.js:1:1)`]);
    const rows = async () => [(await pool.query('SELECT * FROM scheduled_reports WHERE id = $1', [id])).rows, (await pool.query('SELECT * FROM scheduled_report_executions WHERE scheduled_report_id = $1', [id])).rows];
    const before = await rows();
    for (const route of ['/scheduled-reports', `/scheduled-reports/${id}`, `/scheduled-reports/${id}/executions`]) {
      const { status, text } = await call(role, 'GET', route);
      expect(status).toBe(200);
      expect(text).toContain('"unspecified"');
      expect(text).not.toMatch(/error_stack|secretFrame/);
      expectClean(text);
    }
    expect(await rows()).toEqual(before);
  });
});

describe('GET /slos/:id/evaluate (found by the static guard)', () => {
  it.each(ROLES)('%s', async (role) => {
    jest.spyOn(SloService.prototype, 'evaluateSloById').mockRejectedValue(denied());
    const { status, text, body } = await call(role, 'GET', '/slos/00000000-0000-4000-8000-000000000000/evaluate');
    expect(status).toBe(500);
    expect(body).toMatchObject({ success: false, code: 'access_denied', reference: expect.stringMatching(REFERENCE) });
    expectClean(text);
  });
});
