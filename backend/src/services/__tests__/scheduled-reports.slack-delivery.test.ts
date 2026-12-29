/**
 * Scheduled-report Slack delivery goes only to the organization's own
 * webhook (organizations.settings.slack_webhook_url). Without one nothing is
 * posted anywhere, one line naming the organization is logged, and the run
 * records the delivery as not made: failed, or partial when email went out.
 * Every line a skipped run writes is checked: none carries the organization's
 * settings, a webhook URL, the channel or the report name. The one exception
 * is the run's existing "Executing report: <name> (<id>)" line, pinned exactly.
 *
 * Real DB; DNS and https.request (fake-outbound), email and report
 * generation are stubbed, and the network guard fails any connect that would
 * leave the machine. Posts go through the real safeHttpsPost.
 */
import http from 'http';
import { inspect } from 'util';
import express from 'express';
import { Pool } from 'pg';
import { ScheduledReportsService } from '../scheduled-reports.service';
import { ScheduledReport } from '../../repositories/scheduled-reports.repository';
import scheduledReportsRoutes from '../../routes/scheduled-reports.routes';
import { authService } from '../auth.service';
import { pool as appPool } from '../../config/database';
import * as safeOutbound from '../../utils/safe-outbound';
import { NetworkGuard, PUBLIC_V4, fakeHttpsRequest, guardNetwork, stubDns } from '../../__tests__/helpers/fake-outbound';

// Listeners issue their own fire-and-forget queries; irrelevant here.
jest.mock('../onboardingEvents', () => ({ emitOnboardingEvent: jest.fn() }));

function dbConfig() {
  return {
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME || 'platform_portal',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  };
}

const pool = new Pool(dbConfig());
const service = new ScheduledReportsService(pool);
const createdOrgIds: string[] = [];

const PLATFORM_WEBHOOK = 'https://hooks.example.test/platform-sentinel';
/** What a failed delivery stores, and what everyone reads for it (PR-P2): the reason is in the server log, under the reference. */
const STORED = expect.stringMatching(/^delivery_failed_slack DC-[A-Z]{12}$/);
const READ = expect.stringMatching(/^The report was created, but it couldn't be delivered to Slack\. .* Reference: DC-[A-Z]{12}\.$/);
const referenceLine = (report: { id: string; organization_id: string }, reason: string) => expect.stringMatching(new RegExp(
  `^\\[ErrorReference\\] reference=DC-[A-Z]{12} surface=scheduled_report\\.delivery code=delivery_failed_slack time=\\S+ route=\\S.* org=${report.organization_id} report=${report.id} slack=.*${reason}`));
const NO_WEBHOOK = 'no Slack webhook configured';
const savedEnv = process.env.SLACK_WEBHOOK_URL;
const savedOtherEnv = process.env.REPORTS_SLACK_WEBHOOK;

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function insertOrg(settings: Record<string, unknown> | null): Promise<string> {
  const suffix = uniqueSuffix();
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status, settings)
     VALUES ($1, $2, $1, 'enterprise', 'active', COALESCE($3::jsonb, '{}'::jsonb))
     RETURNING id`,
    [`Slack Org ${suffix}`, `slack-org-${suffix}`, settings === null ? null : JSON.stringify(settings)]
  );
  createdOrgIds.push(rows[0].id);
  return rows[0].id as string;
}

async function insertSchedule(orgId: string, opts: { email: boolean }): Promise<ScheduledReport> {
  const suffix = uniqueSuffix();
  return service.create({
    organization_id: orgId,
    name: `Slack schedule ${suffix}`,
    report_type: 'cost_summary',
    schedule_type: 'daily',
    schedule_time: '09:00:00',
    timezone: 'UTC',
    delivery_email: opts.email,
    delivery_slack: true,
    email_recipients: opts.email ? ['ops@example.com'] : [],
    slack_channels: [`#reports-${suffix}`],
    format: 'pdf',
  });
}

/** nodemailer's error when the server refuses every recipient (smtp-connection _processRecipients): the last answer, and one error each. */
function refusedAtRcpt(refusals: ReadonlyArray<readonly [number, string]>): Error {
  const refused = ([responseCode, response]: readonly [number, string], text: string) =>
    Object.assign(new Error(`${text}: ${response}`), { code: 'EENVELOPE', command: 'RCPT TO', responseCode, response });
  return Object.assign(refused(refusals[refusals.length - 1], "Can't send mail - all recipients were rejected"), {
    rejectedErrors: refusals.map((one) => refused(one, 'Recipient command failed')),
  });
}

let postSpy: jest.SpyInstance;
let outbound: ReturnType<typeof fakeHttpsRequest>;
let guard: NetworkGuard;
let logSpies: jest.SpyInstance[];
let otherEnvWebhook: string;

/**
 * Every console method (own and anywhere up the prototype chain) plus both
 * output streams. Under workers console is buffered and never reaches the
 * streams, so each method has to be caught itself.
 */
function captureLogs(): jest.SpyInstance[] {
  const names = new Set<string>();
  for (let level: object | null = console; level && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
    for (const name of Object.getOwnPropertyNames(level)) names.add(name);
  }
  const spies: jest.SpyInstance[] = [];
  for (const name of names) {
    if (name === 'constructor' || typeof (console as any)[name] !== 'function') continue;
    spies.push(jest.spyOn(console as any, name).mockImplementation(() => {}));
  }
  for (const stream of [process.stdout, process.stderr]) {
    spies.push(jest.spyOn(stream, 'write').mockImplementation(() => true));
  }
  return spies;
}

beforeEach(() => {
  process.env.SLACK_WEBHOOK_URL = PLATFORM_WEBHOOK;
  otherEnvWebhook = `https://hooks.example.test/env-sentinel-${uniqueSuffix()}`;
  process.env.REPORTS_SLACK_WEBHOOK = otherEnvWebhook;
  guard = guardNetwork();
  stubDns({ 'hooks.slack.com': [PUBLIC_V4] });
  outbound = fakeHttpsRequest({ status: 200, body: 'ok' });
  postSpy = jest.spyOn(safeOutbound, 'safeHttpsPost');
  logSpies = captureLogs();
  jest.spyOn(service as any, 'generateReport').mockResolvedValue({
    pdf: Buffer.from('pdf'),
    recordsProcessed: 0,
    fileSizeBytes: 3,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  guard.restore();
  expect(guard.attempts).toEqual([]);
  if (savedEnv === undefined) delete process.env.SLACK_WEBHOOK_URL;
  else process.env.SLACK_WEBHOOK_URL = savedEnv;
  if (savedOtherEnv === undefined) delete process.env.REPORTS_SLACK_WEBHOOK;
  else process.env.REPORTS_SLACK_WEBHOOK = savedOtherEnv;
});

const createdUserIds: string[] = [];

afterAll(async () => {
  if (createdOrgIds.length > 0) {
    await pool.query('DELETE FROM scheduled_reports WHERE organization_id = ANY($1)', [createdOrgIds]);
    await pool.query(
      'DELETE FROM organization_memberships WHERE organization_id = ANY($1) OR user_id = ANY($2)',
      [createdOrgIds, createdUserIds]
    );
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  }
  if (createdUserIds.length > 0) await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds]);
  await pool.end();
  await appPool.end();
});

function deliver(report: ScheduledReport) {
  return (service as any).deliverReport(report, { pdf: Buffer.from('pdf') }) as Promise<{
    emailSuccess: boolean;
    slackSuccess: boolean;
    error?: string;
  }>;
}

/** One entry per console call or stream write, every argument rendered in full. */
function allLines(): string[] {
  return logSpies
    .flatMap((spy) => spy.mock.calls)
    .map((args: unknown[]) =>
      args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 8, showHidden: true }))).join(' ')
    );
}

function slackSkipLines(): string[] {
  return allLines().filter((line) => line.includes('Slack delivery skipped'));
}

/** Forget what setup logged; only the run under test is checked. */
function clearLogs(): void {
  for (const spy of logSpies) spy.mockClear();
}

/**
 * Settings that hold a URL under a key delivery doesn't read, so the run
 * still skips; none of it may reach a log line.
 */
function decoySettings() {
  const marker = `settings-sentinel-${uniqueSuffix()}`;
  return { marker, settings: { slack_webhook: `https://hooks.example.test/${marker}`, notes: marker } };
}

function skipLine(orgId: string): string {
  return `[ScheduledReports] Slack delivery skipped: no Slack webhook configured for organization ${orgId}`;
}

/** Nothing about the schedule, the settings or any webhook appears in `lines`. */
function expectNothingSensitive(lines: string[], report: ScheduledReport, marker: string): void {
  const output = lines.join('\n');
  for (const value of [report.name, marker, PLATFORM_WEBHOOK, otherEnvWebhook, ...report.slack_channels]) {
    expect(output).not.toContain(value);
  }
}

/**
 * A full run's lines with its existing "Executing report" line removed. That
 * line is pinned exactly, so it carries nothing beyond the name and id.
 */
function runLinesWithoutStartLine(report: ScheduledReport): string[] {
  const start = `[ScheduledReports] Executing report: ${report.name} (${report.id})`;
  const lines = allLines();
  expect(lines.filter((line) => line.includes(report.name))).toEqual([start]);
  return lines.filter((line) => line !== start);
}

describe('scheduled reports -- Slack delivery uses only the organization webhook', () => {
  it('no organization webhook: nothing is posted, one line names the org, the delivery is recorded as not made', async () => {
    const { marker, settings } = decoySettings();
    const orgId = await insertOrg(settings);
    const report = await insertSchedule(orgId, { email: false });
    clearLogs();

    const result = await deliver(report);

    expect(postSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ emailSuccess: false, slackSuccess: false, error: STORED });
    // The skip line, which names only the org, and the reference's line.
    expect(allLines()).toHaveLength(2);
    expect(allLines()).toEqual(expect.arrayContaining([skipLine(orgId), referenceLine(report, NO_WEBHOOK)]));
    expectNothingSensitive(allLines(), report, marker);
  });

  it('the organization webhook is the only URL posted to', async () => {
    const own = 'https://hooks.slack.com/services/org-own';
    const orgId = await insertOrg({ slack_webhook_url: own });
    const report = await insertSchedule(orgId, { email: false });

    const result = await deliver(report);

    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy.mock.calls[0][0]).toBe(own);
    expect(outbound.calls.map((call) => call.url())).toEqual([own]);
    expect(result).toEqual({ emailSuccess: false, slackSuccess: true, error: undefined });
    expect(slackSkipLines()).toHaveLength(0);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['not a string', 42],
  ])('a %s organization value counts as not configured', async (_label, value) => {
    const { marker, settings } = decoySettings();
    const orgId = await insertOrg({ ...settings, slack_webhook_url: value });
    const report = await insertSchedule(orgId, { email: false });
    clearLogs();

    const result = await deliver(report);

    expect(postSpy).not.toHaveBeenCalled();
    expect(result.slackSuccess).toBe(false);
    expect(result.error).toEqual(STORED);
    expect(allLines()).toHaveLength(2);
    expect(allLines()).toEqual(expect.arrayContaining([skipLine(orgId), referenceLine(report, NO_WEBHOOK)]));
    expectNothingSensitive(allLines(), report, marker);
  });

  it("another organization's webhook is never used", async () => {
    const otherOwn = 'https://hooks.slack.com/services/other-org';
    await insertOrg({ slack_webhook_url: otherOwn });
    const orgId = await insertOrg(null);
    const report = await insertSchedule(orgId, { email: false });

    await deliver(report);

    expect(postSpy).not.toHaveBeenCalled();
  });

  it('email still goes out and the delivery result is partial', async () => {
    const orgId = await insertOrg(null);
    const report = await insertSchedule(orgId, { email: true });
    const emailSpy = jest.spyOn(service as any, 'deliverViaEmail').mockResolvedValue(undefined);

    const result = await deliver(report);

    expect(emailSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ emailSuccess: true, slackSuccess: false, error: STORED });
    expect((service as any).determineExecutionStatus(result)).toBe('partial');
  });

  it.each([
    ['email only', true, 'delivery_failed_email'],
    ['email and Slack', false, 'delivery_failed'],
  ])('a run that fails by %s stores which method failed', async (_label, slackWorks, code) => {
    const orgId = await insertOrg(slackWorks ? { slack_webhook_url: 'https://hooks.slack.com/services/org-own' } : null);
    const report = await insertSchedule(orgId, { email: true });
    // As nodemailer reports it when the mail server refuses the addresses.
    jest.spyOn(service as any, 'deliverViaEmail').mockRejectedValue(Object.assign(new Error('all recipients were rejected'), { code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 }));

    const result = await deliver(report);

    expect(result).toEqual({ emailSuccess: false, slackSuccess: slackWorks, error: expect.stringMatching(new RegExp(`^${code} DC-[A-Z]{12}$`)) });
  });

  it.each([
    ['not set up', new Error('SMTP credentials not configured. Set SMTP_USER and SMTP_PASS environment variables.')],
    ['down', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ESOCKET', command: 'CONN' })],
    ['refusing our login', Object.assign(new Error('Invalid login'), { code: 'EAUTH', command: 'AUTH PLAIN', responseCode: 535 })],
    ['refusing our sender', Object.assign(new Error('Mail command failed'), { code: 'EENVELOPE', command: 'MAIL FROM', responseCode: 550 })],
    ['putting the recipient off for now', Object.assign(new Error('try later'), { code: 'EENVELOPE', command: 'RCPT TO', responseCode: 451 })],
    // Re-check R3: as nodemailer 7 reports a server that won't relay for DevControl.
    ...([
      [554, '554 5.7.1 <ops@example.com>: Relay access denied'],
      [550, '550 5.7.1 Relaying denied'],
      [550, '550 5.7.54 SMTP; Unable to relay recipient in non-accepted domain'],
      [553, "553 sorry, that domain isn't in my list of allowed rcpthosts (#5.7.1)"],
      [530, '530 5.7.0 Must issue a STARTTLS command first'],
      [550, '550 5.7.1 Authentication required'],
      // PR-P2b B13: the recipient's server refusing DevControl's server or mail.
      [550, '550 5.7.1 Service unavailable, Client host [192.0.2.1] blocked using a blocklist'],
      [554, '554 5.7.1 Client host rejected: Access denied'],
      [550, '550 5.7.26 Unauthenticated email is not accepted due to domain DMARC policy'],
      [550, '550 5.7.23 The message was rejected because of Sender Policy Framework (SPF) violation'],
      [550, '550 5.7.1 Our system has detected that this message is likely unsolicited mail'],
    ] as const).map(([responseCode, response]): [string, Error] => [`refusing to relay (${response})`, refusedAtRcpt([[responseCode, response]])]),
  ])('L7: a mail service that is %s never blames the recipients, with or without a Slack failure', async (_label, cause) => {
    for (const slackWorks of [true, false]) {
      const orgId = await insertOrg(slackWorks ? { slack_webhook_url: 'https://hooks.slack.com/services/org-own' } : null);
      const report = await insertSchedule(orgId, { email: true });
      jest.spyOn(service as any, 'deliverViaEmail').mockRejectedValue(cause);
      await service.test(report.id, orgId);
      const [execution] = await service.getExecutions(report.id, 1);
      expect(execution.error_message).not.toMatch(/check the email recipients/i);
      expect(execution).toMatchObject({ error_code: slackWorks ? 'mail_service_failed' : 'mail_service_and_slack_failed' });
    }
  });

  it.each([
    ['no such user', [[550, '550 5.1.1 <ops@example.com>: Recipient address rejected: User unknown']]],
    ['an address that holds the word relay', [[550, '550 <relay@example.com>: no such user here']]],
    ['a host whose name holds the word relay', [[550, '550 relay.example.com says: mailbox unavailable']]],
    ['one address refused, one relay refused', [[550, '550 5.1.1 <a@example.com>: User unknown'], [554, '554 5.7.1 <b@example.com>: Relay access denied']]],
  ] as Array<[string, Array<[number, string]>]>)('re-check R3, control: %s is still the recipients', async (_label, refusals) => {
    const orgId = await insertOrg({ slack_webhook_url: 'https://hooks.slack.com/services/org-own' });
    const report = await insertSchedule(orgId, { email: true });
    jest.spyOn(service as any, 'deliverViaEmail').mockRejectedValue(refusedAtRcpt(refusals));
    expect((await deliver(report)).error).toMatch(/^delivery_failed_email DC-/);
  });

  it('running a report again sends it by every method, including the one that worked', async () => {
    const orgId = await insertOrg({ slack_webhook_url: 'https://hooks.slack.com/services/org-own' });
    const report = await insertSchedule(orgId, { email: true });
    const email = jest.spyOn(service as any, 'deliverViaEmail').mockRejectedValue(new Error('mail refused'));

    await service.test(report.id, orgId);
    await service.test(report.id, orgId);

    expect(email).toHaveBeenCalledTimes(2);
    expect(postSpy).toHaveBeenCalledTimes(2);
  });

  it('a manual test run records the run as failed with the reason, and posts nothing', async () => {
    const { marker, settings } = decoySettings();
    const orgId = await insertOrg(settings);
    const report = await insertSchedule(orgId, { email: false });
    clearLogs();

    await service.test(report.id, orgId);

    expect(postSpy).not.toHaveBeenCalled();
    expect(slackSkipLines()).toEqual([skipLine(orgId)]);
    const lines = runLinesWithoutStartLine(report);
    // Grouped by console method, not in time order.
    expect(lines).toHaveLength(3);
    expect(lines).toEqual(
      expect.arrayContaining([
        skipLine(orgId),
        referenceLine(report, NO_WEBHOOK),
        expect.stringMatching(new RegExp(`^\\[ScheduledReports\\] Report ${report.id} completed with status: failed \\(`)),
      ])
    );
    expectNothingSensitive(lines, report, marker);
    const [execution] = await service.getExecutions(report.id, 1);
    expect(execution).toMatchObject({ status: 'failed', slack_sent: false, error_message: READ, error_code: 'delivery_failed_slack' });
  });

  it('a manual test run with email delivered records the run as partial', async () => {
    const { marker, settings } = decoySettings();
    const orgId = await insertOrg(settings);
    const report = await insertSchedule(orgId, { email: true });
    jest.spyOn(service as any, 'deliverViaEmail').mockResolvedValue(undefined);
    clearLogs();

    await service.test(report.id, orgId);

    const lines = runLinesWithoutStartLine(report);
    // Grouped by console method, not in time order.
    expect(lines).toHaveLength(3);
    expect(lines).toEqual(
      expect.arrayContaining([
        skipLine(orgId),
        referenceLine(report, NO_WEBHOOK),
        expect.stringMatching(new RegExp(`^\\[ScheduledReports\\] Report ${report.id} completed with status: partial \\(`)),
      ])
    );
    expectNothingSensitive(lines, report, marker);

    const [execution] = await service.getExecutions(report.id, 1);
    expect(execution).toMatchObject({ status: 'partial', email_sent: true, slack_sent: false, error_message: READ, error_code: 'delivery_failed_slack' });
    expect(postSpy).not.toHaveBeenCalled();
  });
});

describe('scheduled reports -- a failed Slack delivery records only the status', () => {
  async function viewerOf(orgId: string): Promise<string> {
    const { rows } = await pool.query(
      `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Slack Viewer') RETURNING id`,
      [`slack-viewer-${uniqueSuffix()}@example.com`]
    );
    createdUserIds.push(rows[0].id);
    await pool.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active)
       VALUES ($1, $2, 'viewer', NOW(), true)`,
      [orgId, rows[0].id]
    );
    return rows[0].id as string;
  }

  /** GET /api/scheduled-reports/<path> as `userId`, over a real HTTP server. */
  async function getAs(orgId: string, userId: string, path: string): Promise<{ status: number; text: string }> {
    const app = express();
    app.use(express.json());
    app.use('/api/scheduled-reports', scheduledReportsRoutes);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      jest.spyOn(authService, 'verifyToken').mockReturnValue({
        userId,
        email: 'slack-viewer@example.com',
        organizationId: orgId,
        role: 'owner',
        type: 'access',
      } as unknown as ReturnType<typeof authService.verifyToken>);
      const response = await fetch(`http://127.0.0.1:${port}/api/scheduled-reports/${path}`, {
        headers: { Authorization: 'Bearer test-token' },
      });
      return { status: response.status, text: await response.text() };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('the response body is never read: not stored, returned to members, nor logged', async () => {
    const body = `BODY-SENT-${uniqueSuffix()}`;
    const orgId = await insertOrg({ slack_webhook_url: 'https://hooks.slack.com/services/org-own' });
    const report = await insertSchedule(orgId, { email: false });
    outbound.answer({ status: 500, body });
    clearLogs();

    await service.test(report.id, orgId);

    expect(postSpy).toHaveBeenCalledTimes(1);
    // The answer's body was never pulled, and the response was closed.
    const answered = outbound.calls[0].res!;
    expect({ pulled: answered.pulled, data: answered.dataListened, destroyed: answered.destroyed }).toEqual({
      pulled: false,
      data: false,
      destroyed: true,
    });
    const [execution] = await service.getExecutions(report.id, 1);
    expect(execution).toMatchObject({ status: 'failed', slack_sent: false, error_message: READ });
    const { rows } = await pool.query('SELECT last_run_error FROM scheduled_reports WHERE id = $1', [report.id]);
    expect(rows[0].last_run_error).toEqual(STORED);
    expect(allLines()).toEqual(expect.arrayContaining([referenceLine(report, 'Slack webhook returned 500')]));
    expect(allLines().join('\n')).not.toContain(body);

    const viewer = await viewerOf(orgId);
    const executions = await getAs(orgId, viewer, `${report.id}/executions`);
    expect(executions.status).toBe(200);
    expect(executions.text).toContain('"error_code":"delivery_failed_slack"');
    expect(executions.text).not.toContain(body);
    const schedule = await getAs(orgId, viewer, report.id);
    expect(schedule.status).toBe(200);
    expect(schedule.text).not.toContain(body);
  });

  it.each([
    ['a redirect', () => outbound.answer({ status: 302, headers: { location: 'http://127.0.0.1/' } }), 'Slack webhook returned 302'],
    ['a connection failure', () => outbound.answer({ error: new Error(`connect ECONNREFUSED ${PUBLIC_V4}:443`) }), 'Slack webhook request failed'],
  ])('%s is recorded as a code, with its fixed reason in the log', async (_label, answer, expected) => {
    const orgId = await insertOrg({ slack_webhook_url: 'https://hooks.slack.com/services/org-own' });
    const report = await insertSchedule(orgId, { email: false });
    answer();
    clearLogs();

    const result = await deliver(report);

    expect(outbound.calls).toHaveLength(1);
    expect(result).toEqual({ emailSuccess: false, slackSuccess: false, error: STORED });
    expect(allLines()).toEqual(expect.arrayContaining([referenceLine(report, expected)]));
    expect(allLines().join('\n')).not.toContain(PUBLIC_V4);
    expect(allLines().join('\n')).not.toContain('hooks.slack.com');
  });
});
