import { randomUUID } from 'crypto';
/**
 * founder-alerts.service.ts with EmailService.sendFounderAlert stubbed: the
 * recipient switch, the 5 s deadline over the whole operation (fake timers),
 * the one outcome line per alert, and what the alert carries. Rendering and
 * the Resend call are covered in founder-alert-email.test.ts, the real abort
 * in founder-alerts.abort.test.ts, the call sites in
 * auth-signup-founder-alert.test.ts and aws-connect-founder-alert.test.ts.
 */
import { pool } from '../../config/database';
import { emailService, type FounderAlertEmailParams } from '../email.service';
import {
  buildAwsConnectedAlert,
  notifyAwsConnectedAlert,
  buildSignupAlert,
  CONNECT_ALERT_SUBJECT,
  FOUNDER_ALERT_TIMEOUT_MS,
  notifySignupAlert,
  SIGNUP_ALERT_SUBJECT,
} from '../founder-alerts.service';

const ORG_ID = randomUUID();
const FOUNDER = 'founder@example.com';
const CUSTOMER = 'jane.doe+trial@example.com';

const signupInput = () => ({
  organizationId: ORG_ID,
  workspaceName: "Jane Doe's Workspace",
  email: CUSTOMER,
  plan: 'free',
  emailVerified: false,
  signedUpAt: new Date('2026-12-17T21:04:05.123Z'),
});

const savedRecipient = process.env.SIGNUP_ALERT_EMAIL_TO;
let logSpy: jest.SpyInstance;
let errorSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
let debugSpy: jest.SpyInstance;

const allLogged = () =>
  [logSpy, errorSpy, warnSpy, debugSpy].flatMap((spy) => spy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')));
const alertLines = () => allLogged().filter((line) => line.startsWith('[FounderAlert]'));

beforeEach(() => {
  process.env.SIGNUP_ALERT_EMAIL_TO = FOUNDER;
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
  debugSpy = jest.spyOn(console, 'debug').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (savedRecipient === undefined) delete process.env.SIGNUP_ALERT_EMAIL_TO;
  else process.env.SIGNUP_ALERT_EMAIL_TO = savedRecipient;
});

describe('recipient switch', () => {
  it.each([['unset', undefined], ['empty', ''], ['blank', '   ']])('%s SIGNUP_ALERT_EMAIL_TO: nothing is sent and nothing is logged', async (_label, value) => {
    if (value === undefined) delete process.env.SIGNUP_ALERT_EMAIL_TO;
    else process.env.SIGNUP_ALERT_EMAIL_TO = value;
    const send = jest.spyOn(emailService, 'sendFounderAlert');

    await expect(notifySignupAlert(signupInput())).resolves.toBe('skipped');

    expect(send).not.toHaveBeenCalled();
    expect(allLogged()).toEqual([]);
  });

  it('the recipient is read at call time and trimmed; delivery goes to it unmasked', async () => {
    process.env.SIGNUP_ALERT_EMAIL_TO = `  ${FOUNDER}  `;
    const send = jest.spyOn(emailService, 'sendFounderAlert').mockResolvedValue({ ok: true });

    await expect(notifySignupAlert(signupInput())).resolves.toBe('sent');

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].to).toBe(FOUNDER);
  });
});

describe('one outcome line per alert', () => {
  it('sent: exactly one line, org id only', async () => {
    jest.spyOn(emailService, 'sendFounderAlert').mockResolvedValue({ ok: true });

    await expect(notifySignupAlert(signupInput())).resolves.toBe('sent');

    expect(alertLines()).toEqual([`[FounderAlert] sent kind=signup org=${ORG_ID}`]);
    expect(allLogged()).toHaveLength(1);
  });

  it('a delivery failure: one failed line with the provider error name only', async () => {
    jest.spyOn(emailService, 'sendFounderAlert').mockResolvedValue({ ok: false, errorName: 'validation_error' });

    await expect(notifySignupAlert(signupInput())).resolves.toBe('failed');

    expect(alertLines()).toEqual([`[FounderAlert] failed kind=signup org=${ORG_ID} err=validation_error`]);
    expect(allLogged()).toHaveLength(1);
  });

  it('a rejected send: failed, never rejects, the error message is not logged', async () => {
    jest.spyOn(emailService, 'sendFounderAlert').mockRejectedValue(new TypeError(`could not reach ${FOUNDER}`));

    await expect(notifySignupAlert(signupInput())).resolves.toBe('failed');

    expect(alertLines()).toEqual([`[FounderAlert] failed kind=signup org=${ORG_ID} err=TypeError`]);
    expect(allLogged().join('\n')).not.toContain(FOUNDER);
  });

  it('a send that throws synchronously: failed, never rejects', async () => {
    jest.spyOn(emailService, 'sendFounderAlert').mockImplementation(() => {
      throw new RangeError('boom');
    });

    await expect(notifySignupAlert(signupInput())).resolves.toBe('failed');

    expect(alertLines()).toEqual([`[FounderAlert] failed kind=signup org=${ORG_ID} err=RangeError`]);
  });

  it('an error name that is not a plain identifier is logged as "Error"', async () => {
    jest.spyOn(emailService, 'sendFounderAlert').mockResolvedValue({ ok: false, errorName: `bad name ${CUSTOMER}` });

    await notifySignupAlert(signupInput());

    expect(alertLines()).toEqual([`[FounderAlert] failed kind=signup org=${ORG_ID} err=Error`]);
  });

  it('a malformed organization id is logged as "unknown", never echoed', async () => {
    jest.spyOn(emailService, 'sendFounderAlert').mockResolvedValue({ ok: true });

    await notifySignupAlert({ ...signupInput(), organizationId: `x ${CUSTOMER}` });

    expect(alertLines()).toEqual(['[FounderAlert] sent kind=signup org=unknown']);
  });
});

describe('the 5 s deadline (fake timers)', () => {
  it('is 5000 ms', () => {
    expect(FOUNDER_ALERT_TIMEOUT_MS).toBe(5000);
  });

  it('a send that never settles: still pending at 4999 ms, timeout at 5000 ms, signal aborted, one timeout line', async () => {
    jest.useFakeTimers();
    let params: FounderAlertEmailParams | undefined;
    jest.spyOn(emailService, 'sendFounderAlert').mockImplementation((p) => {
      params = p;
      return new Promise(() => {});
    });

    let outcome: string | undefined;
    const pending = notifySignupAlert(signupInput()).then((o) => (outcome = o));

    await jest.advanceTimersByTimeAsync(FOUNDER_ALERT_TIMEOUT_MS - 1);
    expect(outcome).toBeUndefined();
    expect(params!.signal.aborted).toBe(false);
    expect(alertLines()).toEqual([]);

    await jest.advanceTimersByTimeAsync(1);
    await pending;
    expect(outcome).toBe('timeout');
    expect(params!.signal.aborted).toBe(true);
    expect(alertLines()).toEqual([`[FounderAlert] timeout kind=signup org=${ORG_ID}`]);
    expect(allLogged()).toHaveLength(1);
  });

  it.each([
    ['succeeds', { ok: true } as const],
    ['fails', { ok: false, errorName: 'application_error' } as const],
  ])('a send that %s after its timeout writes no second line', async (_label, late) => {
    jest.useFakeTimers();
    let settle: (value: typeof late) => void = () => {};
    jest.spyOn(emailService, 'sendFounderAlert').mockImplementation(
      () => new Promise((resolve) => (settle = resolve as typeof settle))
    );

    const pending = notifySignupAlert(signupInput());
    await jest.advanceTimersByTimeAsync(FOUNDER_ALERT_TIMEOUT_MS);
    await expect(pending).resolves.toBe('timeout');

    settle(late);
    await jest.advanceTimersByTimeAsync(10_000);

    expect(alertLines()).toEqual([`[FounderAlert] timeout kind=signup org=${ORG_ID}`]);
    expect(allLogged()).toHaveLength(1);
  });

  it('a send that rejects after its timeout writes no second line and leaves no unhandled rejection', async () => {
    jest.useFakeTimers();
    let fail: (error: Error) => void = () => {};
    jest.spyOn(emailService, 'sendFounderAlert').mockImplementation(
      () => new Promise((_resolve, reject) => (fail = reject))
    );
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const pending = notifySignupAlert(signupInput());
      await jest.advanceTimersByTimeAsync(FOUNDER_ALERT_TIMEOUT_MS);
      await expect(pending).resolves.toBe('timeout');

      fail(new Error('late'));
      await jest.advanceTimersByTimeAsync(10_000);

      expect(alertLines()).toEqual([`[FounderAlert] timeout kind=signup org=${ORG_ID}`]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a send that settles before the deadline clears the timer: no timeout line later', async () => {
    jest.useFakeTimers();
    jest.spyOn(emailService, 'sendFounderAlert').mockResolvedValue({ ok: true });

    await expect(notifySignupAlert(signupInput())).resolves.toBe('sent');
    expect(jest.getTimerCount()).toBe(0);
    await jest.advanceTimersByTimeAsync(10_000);

    expect(alertLines()).toEqual([`[FounderAlert] sent kind=signup org=${ORG_ID}`]);
  });
});

describe('the deadline covers the connect alert\'s database lookup', () => {
  const connectInput = {
    organizationId: ORG_ID,
    userId: randomUUID(),
    connectedAt: new Date('2026-12-17T21:30:59Z'),
  };

  it('a lookup that never gets a connection: timeout at 5000 ms, nothing handed to Resend', async () => {
    jest.useFakeTimers();
    jest.spyOn(pool, 'connect').mockImplementation((() => new Promise(() => {})) as any);
    const send = jest.spyOn(emailService, 'sendFounderAlert');

    const pending = notifyAwsConnectedAlert(connectInput);
    await jest.advanceTimersByTimeAsync(FOUNDER_ALERT_TIMEOUT_MS);

    await expect(pending).resolves.toBe('timeout');
    expect(send).not.toHaveBeenCalled();
    expect(alertLines()).toEqual([`[FounderAlert] timeout kind=connect org=${ORG_ID}`]);
  });

  it('a lookup that finishes after the deadline: the send gets an already-aborted signal, so no request is made, and no second line', async () => {
    jest.useFakeTimers();
    const release = jest.fn();
    const row = {
      name: 'Late Workspace',
      subscription_tier: 'free',
      created_at: new Date('2026-12-17T21:00:00Z'),
      email: CUSTOMER,
      is_email_verified: false,
      prior_connections: 0,
    };
    const client = {
      query: jest.fn(async (sql: string) => (/SELECT o\.name/.test(sql) ? { rows: [row] } : { rows: [] })),
      release,
    };
    jest.spyOn(pool, 'connect').mockImplementation((() => new Promise((resolve) => setTimeout(() => resolve(client), 8000))) as any);
    // A configured Resend client that records requests, so the real
    // sendFounderAlert runs past its "configured" check.
    const resendRequest = jest.fn(async () => ({ data: { id: 'x' }, error: null }));
    const previousClient = (emailService as any).resend;
    (emailService as any).resend = { emails: { send: resendRequest } };
    const realSend = emailService.sendFounderAlert.bind(emailService);
    const seen: FounderAlertEmailParams[] = [];
    const send = jest.spyOn(emailService, 'sendFounderAlert').mockImplementation(async (params) => {
      seen.push(params);
      return realSend(params);
    });

    const pending = notifyAwsConnectedAlert(connectInput);
    await jest.advanceTimersByTimeAsync(FOUNDER_ALERT_TIMEOUT_MS);
    await expect(pending).resolves.toBe('timeout');

    await jest.advanceTimersByTimeAsync(5000);

    expect(send).toHaveBeenCalledTimes(1);
    expect(seen[0].signal.aborted).toBe(true);
    await expect(send.mock.results[0].value).resolves.toEqual({ ok: false, errorName: 'AbortError' });
    expect(resendRequest).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(alertLines()).toEqual([`[FounderAlert] timeout kind=connect org=${ORG_ID}`]);
    (emailService as any).resend = previousClient;
  });
});

describe('what an alert carries', () => {
  it('signup: fixed subject, the full address in the body fields only, domain, plan, verified, org id, UTC time', async () => {
    const send = jest.spyOn(emailService, 'sendFounderAlert').mockResolvedValue({ ok: true });

    await notifySignupAlert(signupInput());

    const { subject, templateData } = send.mock.calls[0][0];
    expect(subject).toBe(SIGNUP_ALERT_SUBJECT);
    expect(subject).toBe('New DevControl signup');
    expect(templateData).toEqual({
      heading: 'New signup',
      time: '2026-12-17T21:04:05Z',
      workspaceName: "Jane Doe's Workspace",
      email: CUSTOMER,
      emailDomain: 'example.com',
      plan: 'free',
      campaign: 'none recorded',
      verified: 'no',
      orgId: ORG_ID,
    });
  });

  const facts = (priorConnections: number) => ({
    workspaceName: 'Acme Workspace',
    plan: 'free',
    signedUpAt: new Date('2026-12-17T20:00:00Z'),
    email: CUSTOMER,
    emailVerified: true,
    priorConnections,
  });
  const connectInput = {
    organizationId: ORG_ID,
    userId: randomUUID(),
    connectedAt: new Date('2026-12-17T21:30:59Z'),
  };

  it('connect, no earlier connection: "first", the fixed subject, minutes since signup', () => {
    const alert = buildAwsConnectedAlert(connectInput, facts(0));
    expect(alert.subject).toBe(CONNECT_ALERT_SUBJECT);
    expect(alert.subject).toBe('DevControl: AWS connected');
    expect(alert.templateData).toMatchObject({
      heading: 'AWS connected',
      connection: 'first',
      minutesSinceSignup: '90',
      time: '2026-12-17T21:30:59Z',
      email: CUSTOMER,
      emailDomain: 'example.com',
      verified: 'yes',
      orgId: ORG_ID,
    });
  });

  it('connect with an earlier connection: "reconnect" in the subject and the body', () => {
    const alert = buildAwsConnectedAlert(connectInput, facts(2));
    expect(alert.subject).toBe('DevControl: AWS connected · reconnect');
    expect(alert.templateData).toMatchObject({ heading: 'AWS reconnected', connection: 'reconnect' });
  });

  it('no subject carries an address, a name or a workspace', () => {
    const subjects = [
      buildSignupAlert(signupInput()).subject,
      buildAwsConnectedAlert(connectInput, facts(0)).subject,
      buildAwsConnectedAlert(connectInput, facts(1)).subject,
    ];
    for (const subject of subjects) {
      expect(subject).not.toMatch(/@/);
      expect(subject).not.toContain('Jane');
      expect(subject).not.toContain('Workspace');
    }
  });

  it('carries no field beyond the listed ones (nothing AWS-shaped can ride along)', () => {
    expect(Object.keys(buildAwsConnectedAlert(connectInput, facts(0)).templateData).sort()).toEqual(
      ['campaign', 'connection', 'email', 'emailDomain', 'heading', 'minutesSinceSignup', 'orgId', 'plan', 'time', 'verified', 'workspaceName'].sort()
    );
    expect(Object.keys(buildSignupAlert(signupInput()).templateData).sort()).toEqual(
      ['campaign', 'email', 'emailDomain', 'heading', 'orgId', 'plan', 'time', 'verified', 'workspaceName'].sort()
    );
  });

  const attribution = {
    utm_source: 'example-news',
    utm_medium: 'email',
    utm_campaign: 'launch-week',
    referrer_host: 'news.example.com',
    landing_path: '/pricing',
  };

  it.each([
    ['signup', (a?: typeof attribution) => buildSignupAlert({ ...signupInput(), attribution: a })],
    ['connect', (a?: typeof attribution) => buildAwsConnectedAlert(connectInput, { ...facts(0), attribution: a })],
  ])('%s: the campaign fields are in the body only, the subject does not change', (_label, build) => {
    const without = build();
    const alert = build(attribution);
    expect(alert.subject).toBe(without.subject);
    const { campaign, ...base } = without.templateData;
    expect(campaign).toBe('none recorded');
    expect(alert.templateData).toEqual({
      ...base,
      campaignSource: 'example-news',
      campaignMedium: 'email',
      campaignName: 'launch-week',
      referringSite: 'news.example.com',
      landingPage: '/pricing',
    });
  });

  it('a partial attribution shows only the fields it has', () => {
    const { templateData } = buildSignupAlert({ ...signupInput(), attribution: { utm_campaign: 'launch-week' } });
    expect(templateData.campaignName).toBe('launch-week');
    for (const absent of ['campaign', 'campaignSource', 'campaignMedium', 'referringSite', 'landingPage']) {
      expect(templateData).not.toHaveProperty(absent);
    }
  });
});
