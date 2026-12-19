import { randomUUID } from 'crypto';
/**
 * EmailService.sendFounderAlert with the resend SDK mocked: the real template
 * (templates/founder-alert-email.html) rendered with escaping, the signal
 * handed to Resend, the result shape, and that it logs nothing itself (the
 * caller writes the one outcome line).
 */
import fs from 'fs';
import path from 'path';
import { buildAwsConnectedAlert, buildSignupAlert } from '../founder-alerts.service';

const mockSend = jest.fn();

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: mockSend },
  })),
}));

const ORIGINAL_ENV = { ...process.env };
const TEMPLATE_PATH = path.join(__dirname, '../../templates/founder-alert-email.html');
const ORG_ID = randomUUID();
const FOUNDER = 'founder@example.com';

function loadService(env: Record<string, string | undefined>) {
  jest.resetModules();
  process.env = { ...ORIGINAL_ENV, ...env };
  // requireActual loads a fresh copy after resetModules; 'resend' inside it is still the mock above.
  const { EmailService } = jest.requireActual<typeof import('../email.service')>('../email.service');
  return new EmailService();
}

const configured = () => loadService({ RESEND_API_KEY: 'test-api-key', EMAIL_FROM: 'DevControl <noreply@example.com>' });

const hostileSignup = () =>
  buildSignupAlert({
    organizationId: ORG_ID,
    workspaceName: `<script>alert("x")</script><img src=x onerror=alert(1)>'s Workspace`,
    email: 'jane"><b>doe@example.com',
    plan: 'free',
    emailVerified: false,
    signedUpAt: new Date('2026-12-17T21:04:05Z'),
  });

let logged: jest.SpyInstance[];

beforeEach(() => {
  mockSend.mockReset();
  logged = (['log', 'error', 'warn', 'debug', 'info'] as const).map((level) => jest.spyOn(console, level).mockImplementation(() => {}));
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  process.env = ORIGINAL_ENV;
});

describe('the template file', () => {
  const source = fs.readFileSync(TEMPLATE_PATH, 'utf8');

  it('only ever uses escaped {{value}} output: no triple-stash and no {{& }} raw output', () => {
    expect(source).not.toContain('{{{');
    expect(source).not.toMatch(/\{\{\s*&/);
  });
});

describe('EmailService.sendFounderAlert', () => {
  it('renders the alert, sends it to the unmasked recipient with the fixed subject, and hands the signal to Resend', async () => {
    mockSend.mockResolvedValueOnce({ data: { id: 'email_1' }, error: null });
    const service = configured();
    const controller = new AbortController();
    const alert = buildSignupAlert({
      organizationId: ORG_ID,
      workspaceName: "Jane Doe's Workspace",
      email: 'jane.doe@example.com',
      plan: 'free',
      emailVerified: false,
      signedUpAt: new Date('2026-12-17T21:04:05Z'),
    });

    await expect(service.sendFounderAlert({ to: FOUNDER, ...alert, signal: controller.signal })).resolves.toEqual({ ok: true });

    expect(mockSend).toHaveBeenCalledTimes(1);
    const [payload, options] = mockSend.mock.calls[0];
    expect(Object.keys(payload).sort()).toEqual(['from', 'html', 'subject', 'to']);
    expect(payload.to).toBe(FOUNDER);
    expect(payload.from).toBe('DevControl <noreply@example.com>');
    expect(payload.subject).toBe('New DevControl signup');
    expect(options).toEqual({ signal: controller.signal });
    for (const shown of ['2026-12-17T21:04:05Z', 'Jane Doe&#x27;s Workspace', 'jane.doe@example.com', 'example.com', 'free', ORG_ID]) {
      expect(payload.html).toContain(shown);
    }
    expect(payload.html).toMatch(/<th>Email verified<\/th><td>no<\/td>/);
    expect(payload.html).not.toMatch(/\{\{|\}\}/);
    expect(payload.html).not.toContain('Connection');
  });

  it('escapes every user-supplied string: a <script> workspace name renders as text', async () => {
    mockSend.mockResolvedValueOnce({ data: { id: 'email_2' }, error: null });
    const service = configured();

    await service.sendFounderAlert({ to: FOUNDER, ...hostileSignup(), signal: new AbortController().signal });

    const { html } = mockSend.mock.calls[0][0];
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('"><b>');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&lt;img src&#x3D;x onerror&#x3D;alert(1)&gt;');
    expect(html).toContain('jane&quot;&gt;&lt;b&gt;doe@example.com');
  });

  it('escapes campaign values even if one that was never checked reached the template', async () => {
    mockSend.mockResolvedValueOnce({ data: { id: 'email_c' }, error: null });
    const service = configured();
    const alert = buildSignupAlert({
      organizationId: ORG_ID,
      workspaceName: 'Acme',
      email: 'ops@example.com',
      plan: 'free',
      emailVerified: false,
      signedUpAt: new Date('2026-12-17T21:04:05Z'),
      attribution: {
        utm_source: '<script>1</script>',
        utm_medium: '<img src=x onerror=alert(1)>',
        utm_campaign: '"><b>x</b>',
        referrer_host: '<a href="https://evil.example">x</a>',
        landing_path: '/<i>x</i>',
      },
    });

    await service.sendFounderAlert({ to: FOUNDER, ...alert, signal: new AbortController().signal });

    const { subject, html } = mockSend.mock.calls[0][0];
    expect(subject).toBe('New DevControl signup');
    for (const raw of ['<script>', '<img', '"><b>', '<a href', '<i>']) expect(html).not.toContain(raw);
    expect(html).toContain('<th>Campaign source</th><td>&lt;script&gt;1&lt;/script&gt;</td>');
    expect(html).toContain("Campaign details come from the visitor's browser and are not verified.");
  });

  it('the connect alert shows first/reconnect and minutes since signup, and carries no AWS identifier', async () => {
    mockSend.mockResolvedValueOnce({ data: { id: 'email_3' }, error: null });
    const service = configured();
    const alert = buildAwsConnectedAlert(
      { organizationId: ORG_ID, userId: randomUUID(), connectedAt: new Date('2026-12-17T21:30:00Z') },
      { workspaceName: 'Acme', plan: 'free', signedUpAt: new Date('2026-12-17T21:00:00Z'), email: 'ops@example.com', emailVerified: true, priorConnections: 1 }
    );

    await service.sendFounderAlert({ to: FOUNDER, ...alert, signal: new AbortController().signal });

    const { subject, html } = mockSend.mock.calls[0][0];
    expect(subject).toBe('DevControl: AWS connected · reconnect');
    expect(html).toMatch(/<th>Connection<\/th><td>reconnect<\/td>/);
    expect(html).toMatch(/<th>Minutes since signup<\/th><td>30<\/td>/);
    expect(html).not.toMatch(/\d{12}/);
    expect(html).not.toMatch(/arn:aws/i);
    expect(html).not.toMatch(/external/i);
  });

  it('logs nothing itself, on success or failure', async () => {
    mockSend.mockResolvedValueOnce({ data: { id: 'email_4' }, error: null });
    mockSend.mockResolvedValueOnce({ data: null, error: { name: 'validation_error', message: `bad to: ${FOUNDER}` } });
    mockSend.mockRejectedValueOnce(new Error('network down'));
    const service = configured();
    const send = () => service.sendFounderAlert({ to: FOUNDER, ...hostileSignup(), signal: new AbortController().signal });

    await expect(send()).resolves.toEqual({ ok: true });
    await expect(send()).resolves.toEqual({ ok: false, errorName: 'validation_error' });
    await expect(send()).resolves.toEqual({ ok: false, errorName: 'Error' });

    for (const spy of logged) expect(spy).not.toHaveBeenCalled();
  });

  it('an already-aborted signal: no request is made', async () => {
    const service = configured();
    const controller = new AbortController();
    controller.abort();

    await expect(service.sendFounderAlert({ to: FOUNDER, ...hostileSignup(), signal: controller.signal })).resolves.toEqual({
      ok: false,
      errorName: 'AbortError',
    });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('Resend not configured: no request, a named failure, no log', async () => {
    const service = loadService({ RESEND_API_KEY: undefined });
    for (const spy of logged) spy.mockClear();

    await expect(service.sendFounderAlert({ to: FOUNDER, ...hostileSignup(), signal: new AbortController().signal })).resolves.toEqual({
      ok: false,
      errorName: 'ResendNotConfigured',
    });
    expect(mockSend).not.toHaveBeenCalled();
    for (const spy of logged) expect(spy).not.toHaveBeenCalled();
  });
});
