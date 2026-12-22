/**
 * Clearing a webhook header through clearSecrets, behind the production body
 * parser and input sanitizer (security follow-up F-1).
 *
 * The sanitizer encodes every string in req.body.clearSecrets (`'` becomes
 * `&#x27;`, and `<`, `>`, `"`, `/` are encoded too) but never object keys, so
 * the header names stored under webhook.headers keep those characters. A
 * clear path for such a name must still remove the stored value.
 *
 * The app mounts applyBodyParsing + applyInputSanitizer, exactly as server.ts
 * does, in front of the controller. The routes' auth, role and tier checks
 * (which need the database) are replaced by a fixed caller; they are covered
 * by routes/__tests__/alert-config-secrets.test.ts. DNS and https.request are
 * faked and any connect that would leave the machine fails.
 */
import http from 'http';
import express, { Request, Response } from 'express';
import { applyBodyParsing, applyInputSanitizer } from '../../middleware/body-parsing';
import { errorHandler } from '../../middleware/error-handler';
import { AlertConfigController, alertConfigs } from '../alert-config.controller';
import { NetworkGuard, PUBLIC_V4, fakeHttpsRequest, guardNetwork, stubDns } from '../../__tests__/helpers/fake-outbound';

const ORG = 'org-f1-clear-secrets';
const HOOK_URL = 'https://hooks.example.com/f1';
const S_QUOTE = 'f1-secret-quote';
const S_OTHER = 'f1-secret-other';
const S_PLAIN = 'f1-secret-plain';
const SENTINELS = [S_QUOTE, S_OTHER, S_PLAIN];

let server: http.Server;
let baseUrl: string;
let guard: NetworkGuard;
let outbound: Array<Record<string, string>>;

beforeAll(async () => {
  const controller = new AlertConfigController();
  const app = express();
  applyBodyParsing(app);
  applyInputSanitizer(app);
  app.use((req: Request, _res: Response, next) => {
    (req as any).user = { organizationId: ORG, userId: 'user-f1' };
    next();
  });
  app.get('/api/alert-config/config', controller.getConfig.bind(controller));
  app.put('/api/alert-config/config', controller.updateConfig.bind(controller));
  app.post('/api/alert-config/test', controller.testAlert.bind(controller));
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}/api/alert-config`;
});

afterAll(async () => {
  alertConfigs.delete(ORG);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  alertConfigs.delete(ORG);
  guard = guardNetwork();
  stubDns({ 'hooks.example.com': [PUBLIC_V4] });
  outbound = [];
  fakeHttpsRequest((options: any) => {
    outbound.push({ ...(options.headers ?? {}) });
    return { status: 200, body: 'ok' };
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  guard.restore();
  expect(guard.attempts).toEqual([]);
});

async function call(method: string, route: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  for (const secret of SENTINELS) expect(text).not.toContain(secret);
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

const save = (body: unknown) => call('PUT', '/config', body);
const read = async () => (await call('GET', '/config')).body.data;
const saveHeaders = (headers: Record<string, string>) =>
  save({ webhook: { enabled: true, url: HOOK_URL, headers } });

/** The header map as stored, values included: what a delivery would send. */
const storedHeaders = (): Record<string, string> => alertConfigs.get(ORG).webhook.headers;

describe('clearSecrets for webhook headers, behind the production sanitizer (F-1)', () => {
  it("clearing a webhook header whose name contains ' removes it", async () => {
    expect((await saveHeaders({ "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER })).status).toBe(200);
    expect((await read()).webhook.headersSet).toEqual(["X-O'Neil", 'X-Other']);

    expect((await save({ clearSecrets: ["webhook.headers.X-O'Neil"] })).status).toBe(200);

    expect((await read()).webhook.headersSet).toEqual(['X-Other']);
    // Removed from storage, not just hidden.
    expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER });
    expect(JSON.stringify(alertConfigs.get(ORG))).not.toContain(S_QUOTE);
    expect((await call('POST', '/test', { type: 'webhook' })).status).toBe(200);
    expect(outbound).toHaveLength(1);
    expect(outbound[0]['X-Other']).toBe(S_OTHER);
    expect(outbound[0]).not.toHaveProperty("X-O'Neil");
  });

  it('clearing a plain header name removes it and keeps the others', async () => {
    expect((await saveHeaders({ 'X-Auth': S_PLAIN, "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER })).status).toBe(200);

    expect((await save({ clearSecrets: ['webhook.headers.X-Auth'] })).status).toBe(200);

    expect(storedHeaders()).toEqual({ "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER });
    expect((await read()).webhook.headersSet).toEqual(["X-O'Neil", 'X-Other']);
  });

  // Not legal in an HTTP header name, but the API stores them; a clear must still work.
  it.each(['X-A/B', 'X-"q"', 'X-<t>', `X-</'">`])('clearing a stored header named %s removes it', async (name) => {
    expect((await saveHeaders({ [name]: S_QUOTE, 'X-Other': S_OTHER })).status).toBe(200);
    expect(Object.keys(storedHeaders())).toEqual([name, 'X-Other']);

    expect((await save({ clearSecrets: [`webhook.headers.${name}`] })).status).toBe(200);

    expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER });
  });

  it('several header clears in one save each remove their header', async () => {
    expect((await saveHeaders({ 'X-Auth': S_PLAIN, "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER })).status).toBe(200);

    expect((await save({ clearSecrets: ['webhook.headers.X-Auth', "webhook.headers.X-O'Neil"] })).status).toBe(200);

    expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER });
  });

  it('a clear matches the stored name case-sensitively, as before', async () => {
    expect((await saveHeaders({ "X-O'Neil": S_QUOTE, "x-o'neil": S_OTHER })).status).toBe(200);

    expect((await save({ clearSecrets: ["webhook.headers.x-o'neil"] })).status).toBe(200);

    expect(storedHeaders()).toEqual({ "X-O'Neil": S_QUOTE });
  });

  it.each(['X-Missing', "X-O'Missing", 'constructor', '__proto__', 'toString'])(
    'a clear naming a header that is not stored (%s) answers 200 and changes nothing',
    async (name) => {
      expect((await saveHeaders({ "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER })).status).toBe(200);
      const before = JSON.stringify(alertConfigs.get(ORG));

      const res = await save({ clearSecrets: [`webhook.headers.${name}`] });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, message: 'Alert configuration updated' });
      expect(JSON.stringify(alertConfigs.get(ORG))).toBe(before);
    }
  );

  it('a new value sent with the clear of a header named with \' is the one kept', async () => {
    expect((await saveHeaders({ "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER })).status).toBe(200);

    const res = await save({
      clearSecrets: ["webhook.headers.X-O'Neil"],
      webhook: { headers: { "X-O'Neil": `${S_QUOTE}-new` } },
    });

    expect(res.status).toBe(200);
    expect(storedHeaders()).toEqual({ "X-O'Neil": `${S_QUOTE}-new`, 'X-Other': S_OTHER });
  });

  it('two stored names that are the same once sanitized are both cleared (never one left behind)', async () => {
    expect((await saveHeaders({ "X-O'Neil": S_QUOTE, 'X-O&#x27;Neil': S_PLAIN, 'X-Other': S_OTHER })).status).toBe(200);

    expect((await save({ clearSecrets: ["webhook.headers.X-O'Neil"] })).status).toBe(200);

    expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER });
  });
});

describe('clearSecrets for webhook headers, controller called directly (no sanitizer)', () => {
  it("an unsanitized path naming a header with ' still removes it", async () => {
    alertConfigs.set(ORG, {
      webhook: { enabled: true, url: HOOK_URL, headers: { "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER } },
    });
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const req = { user: { organizationId: ORG }, body: { clearSecrets: ["webhook.headers.X-O'Neil"] } } as unknown as Request;

    await new AlertConfigController().updateConfig(req, { json, status } as unknown as Response);

    expect(status).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledWith({ success: true, message: 'Alert configuration updated' });
    expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER });
  });
});
