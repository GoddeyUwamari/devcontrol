import { randomUUID } from 'crypto';
/**
 * The founder-alert deadline against the real resend SDK and a local HTTP
 * server that accepts the request and never answers: at the deadline the
 * request is really aborted (the server sees the connection close), not just
 * abandoned, and exactly one outcome line is written.
 *
 * No email is ever sent: the server listens on 127.0.0.1, the key is one the
 * real API refuses, and the fetch guard refuses any request to another host.
 */
import http from 'http';
import { AddressInfo } from 'net';
import { FAKE_RESEND_KEY, FetchGuard, guardFetch } from '../../__tests__/helpers/fake-resend-api';

const ORG_ID = randomUUID();
const savedEnv = { ...process.env };

let server: http.Server;
let baseUrl: string;
let received: Array<{ path: string; closedAt: number | null }>;
let guard: FetchGuard;

beforeAll(async () => {
  server = http.createServer((req) => {
    const entry = { path: req.url ?? '', closedAt: null as number | null };
    received.push(entry);
    req.resume();
    // Never answers. 'close' fires when the client side drops the connection.
    req.socket.on('close', () => {
      entry.closedAt = Date.now();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  process.env = savedEnv;
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  received = [];
  guard = guardFetch();
});

afterEach(() => {
  guard.restore();
  jest.restoreAllMocks();
  expect(guard.refused).toEqual([]);
});

function loadAlertsAgainstHangingServer() {
  process.env.RESEND_API_KEY = FAKE_RESEND_KEY;
  process.env.RESEND_BASE_URL = baseUrl;
  process.env.EMAIL_FROM = 'DevControl Test <noreply@example.com>';
  process.env.SIGNUP_ALERT_EMAIL_TO = 'founder@example.com';
  let alerts: typeof import('../founder-alerts.service') | undefined;
  jest.isolateModules(() => {
    alerts = jest.requireActual<typeof import('../founder-alerts.service')>('../founder-alerts.service');
  });
  return alerts!;
}

it('a Resend request that never answers is aborted at the deadline, and one timeout line is the only outcome', async () => {
  const lines: string[] = [];
  for (const level of ['log', 'error', 'warn', 'debug'] as const) {
    jest.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
  }
  const alerts = loadAlertsAgainstHangingServer();
  alerts.founderAlertTestHooks.timeoutMs = 300;

  const startedAt = Date.now();
  const outcome = await alerts.notifySignupAlert({
    organizationId: ORG_ID,
    workspaceName: 'Abort Test Workspace',
    email: 'abort.test@example.com',
    plan: 'free',
    emailVerified: false,
    signedUpAt: new Date(),
  });
  const settledAt = Date.now();

  expect(outcome).toBe('timeout');
  expect(settledAt - startedAt).toBeGreaterThanOrEqual(290);
  expect(settledAt - startedAt).toBeLessThan(3000);

  // The request reached the server and the client then closed it: an abort,
  // not a request left running in the background.
  const deadline = Date.now() + 3000;
  while (received[0]?.closedAt == null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(received).toHaveLength(1);
  expect(received[0].path).toBe('/emails');
  expect(received[0].closedAt).not.toBeNull();

  // Whatever the SDK does with the aborted request afterwards adds no outcome line.
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(lines.filter((line) => line.startsWith('[FounderAlert]'))).toEqual([`[FounderAlert] timeout kind=signup org=${ORG_ID}`]);
  expect(lines.join('\n')).not.toContain('abort.test@example.com');
  expect(lines.join('\n')).not.toContain('founder@example.com');
});
