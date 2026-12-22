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
import * as sanitizer from '../../middleware/sanitizer';
import { inspect } from 'util';
import { AlertConfigController, alertConfigs } from '../alert-config.controller';
import * as headerIndexModule from '../../utils/webhook-header-index';
import { headerNameIndex, takeHeaderNames } from '../../utils/webhook-header-index';
import { NetworkGuard, PUBLIC_V4, fakeHttpsRequest, guardNetwork, stubDns } from '../../__tests__/helpers/fake-outbound';

const ORG = 'org-f1-clear-secrets';
const HOOK_URL = 'https://hooks.example.com/f1';
const S_QUOTE = 'f1-secret-quote';
const S_OTHER = 'f1-secret-other';
const S_PLAIN = 'f1-secret-plain';
const SENTINELS = [S_QUOTE, S_OTHER, S_PLAIN];
/** Encoded positions in the review 2 M-1 names: 2^16 stored names under one key. */
const K_COLLIDING = 16;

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

async function send(method: string, route: string, contentType: string, body?: string) {
  const response = await fetch(`${baseUrl}${route}`, { method, headers: { 'Content-Type': contentType }, body });
  const text = await response.text();
  for (const secret of SENTINELS) expect(text).not.toContain(secret);
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

const call = (method: string, route: string, body?: unknown) =>
  send(method, route, 'application/json', body === undefined ? undefined : JSON.stringify(body));
const save = (body: unknown) => call('PUT', '/config', body);
/** A save sent as an application/x-www-form-urlencoded body, already encoded. */
const saveForm = (form: string) => send('PUT', '/config', 'application/x-www-form-urlencoded', form);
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

  it('header clears before and after a webhook.url clear in one save all apply', async () => {
    expect((await saveHeaders({ 'X-Auth': S_PLAIN, "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER })).status).toBe(200);

    const res = await save({ clearSecrets: ['webhook.headers.X-Auth', 'webhook.url', "webhook.headers.X-O'Neil"] });

    expect(res.status).toBe(200);
    expect(alertConfigs.get(ORG).webhook.url).toBe('');
    expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER });
  });

  it('a clear removes only the exact name: stored names that start with it are kept (review N-1)', async () => {
    expect((await saveHeaders({ "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER })).status).toBe(200);
    const before = JSON.stringify(alertConfigs.get(ORG));

    // No stored name is X-O or X-O' exactly: nothing is removed.
    expect((await save({ clearSecrets: ['webhook.headers.X-O', "webhook.headers.X-O'", 'webhook.headers.X'] })).status).toBe(200);
    expect(JSON.stringify(alertConfigs.get(ORG))).toBe(before);

    // With X-O stored as well, clearing it removes X-O and nothing else.
    expect((await saveHeaders({ 'X-O': S_PLAIN })).status).toBe(200);
    expect((await save({ clearSecrets: ['webhook.headers.X-O'] })).status).toBe(200);
    expect(storedHeaders()).toEqual({ "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER });
  });

  it('a clear never removes a stored name that is a prefix of the cleared name (review 2 L-2)', async () => {
    expect((await saveHeaders({ 'X-O': S_PLAIN, "X-O'": S_QUOTE, 'X-Other': S_OTHER })).status).toBe(200);
    const before = JSON.stringify(alertConfigs.get(ORG));

    const res = await save({ clearSecrets: ['webhook.headers.X-Other-2', "webhook.headers.X-O'Neil", 'webhook.headers.X-Other2'] });

    expect(res.status).toBe(200);
    expect(JSON.stringify(alertConfigs.get(ORG))).toBe(before);
  });

  it('a clear never matches the end of a stored name, and never ignores spaces around a name (review 3 N-2)', async () => {
    expect((await saveHeaders({ 'X-Other': S_OTHER, 'X-Auth': S_PLAIN, 'X-Pad ': S_QUOTE })).status).toBe(200);
    const before = JSON.stringify(alertConfigs.get(ORG));

    const res = await save({
      clearSecrets: [
        'webhook.headers.Other', 'webhook.headers.-Other', 'webhook.headers.Auth', 'webhook.headers.th',
        'webhook.headers.X-Other ', 'webhook.headers. X-Other', 'webhook.headers.X-Auth\t', 'webhook.headers.X-Pad',
      ],
    });

    expect(res.status).toBe(200);
    expect(JSON.stringify(alertConfigs.get(ORG))).toBe(before);

    // The stored name with its trailing space is cleared only by that exact name.
    expect((await save({ clearSecrets: ['webhook.headers.X-Pad '] })).status).toBe(200);
    expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER, 'X-Auth': S_PLAIN });
  });

  it('clearing headers logs no secret value, whether the save succeeds or is refused (review 3 N-1)', async () => {
    // Every console method and both output streams are watched while the saves run.
    const logged: unknown[][] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const) {
      jest.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args));
    }
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      jest.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
        logged.push([chunk]);
        return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof stream.write);
    }
    alertConfigs.set(ORG, {
      webhook: { enabled: true, url: HOOK_URL, headers: { "X-O'Neil": S_QUOTE, 'X-Other': S_OTHER, 'X-Auth': S_PLAIN } },
    });

    const refused = await save({
      clearSecrets: ["webhook.headers.X-O'Neil", 'webhook.headers.X-Auth'],
      jira: { enabled: true, baseUrl: 'http://example.atlassian.net' },
    });
    const unknown = await save({ clearSecrets: ['webhook.headers.X-Other', 'webhook.nope'] });
    const cleared = await save({ clearSecrets: ["webhook.headers.X-O'Neil", 'webhook.headers.X-Auth', 'webhook.headers.X-Missing', 'webhook.url'] });

    expect([refused.status, unknown.status, cleared.status]).toEqual([400, 400, 200]);
    expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER });
    const text = logged.map((args) => args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg, { depth: 8 }))).join(' ')).join('\n');
    for (const secret of SENTINELS) expect(text).not.toContain(secret);
  });

  it('a save that clears headers and is then refused removes no header (review 2 L-1)', async () => {
    expect((await saveHeaders({ "X-O'Neil": S_QUOTE, 'X-Auth': S_PLAIN, 'X-Other': S_OTHER })).status).toBe(200);
    const before = JSON.stringify(alertConfigs.get(ORG));

    // The clears run before validation; the http:// Jira URL then refuses the whole save.
    const res = await save({
      clearSecrets: ["webhook.headers.X-O'Neil", 'webhook.headers.X-Auth', 'webhook.url'],
      jira: { enabled: true, baseUrl: 'http://example.atlassian.net' },
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, error: 'Jira URL must be a public https:// address.' });
    expect(JSON.stringify(alertConfigs.get(ORG))).toBe(before);
  });

  it("clearSecrets in a form-encoded body removes a header named with ' (review N-2)", async () => {
    expect((await saveHeaders({ "X-O'Neil": S_QUOTE, 'X-A/B': S_PLAIN, 'X-Other': S_OTHER })).status).toBe(200);

    const form = [`webhook.headers.X-O'Neil`, 'webhook.headers.X-A/B']
      .map((path, i) => `clearSecrets%5B${i}%5D=${encodeURIComponent(path)}`)
      .join('&');
    const res = await saveForm(form);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Alert configuration updated' });
    expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER });
  });

  it(
    'one save clearing 4,000 paths against 6,500 stored headers is linear: one encoding per stored name, well under 1 s (review L-1, P-1)',
    async () => {
      // Stored names alternate plain and with ', in base 36 so the clear body fits the 100 kB JSON limit.
      const storedName = (i: number) => (i % 2 === 0 ? `H${i.toString(36)}` : `O'${i.toString(36)}`);
      const stored: Record<string, string> = {};
      for (let i = 0; i < 6500; i++) stored[storedName(i)] = S_OTHER;
      alertConfigs.set(ORG, { webhook: { enabled: true, url: HOOK_URL, headers: stored } });

      // Half the paths name the first 2,000 stored headers (plain and with '), half name nothing.
      const paths: string[] = [];
      for (let j = 0; j < 4000; j++) paths.push(`webhook.headers.${j % 2 === 0 ? storedName(j / 2) : `M${j.toString(36)}`}`);
      const body = JSON.stringify({ clearSecrets: paths });
      expect(body.length).toBeLessThan(100 * 1024);

      // A plain counter, not a jest spy: a quadratic regression would make millions of calls.
      // Only the controller's calls are counted; the middleware calls its own local binding.
      const sanitizerExports = sanitizer as { sanitizeString: (value: string) => string };
      const original = sanitizerExports.sanitizeString;
      let encodings = 0;
      sanitizerExports.sanitizeString = (value: string) => {
        encodings++;
        return original(value);
      };
      let res: Awaited<ReturnType<typeof send>>;
      let elapsedMs: number;
      try {
        const started = performance.now();
        res = await send('PUT', '/config', 'application/json', body);
        elapsedMs = performance.now() - started;
      } finally {
        sanitizerExports.sanitizeString = original;
      }

      expect(res.status).toBe(200);
      // Generous: about 70 ms locally; about 20 s with the per-path copy this replaced.
      expect(elapsedMs).toBeLessThan(1000);
      // Each stored name is encoded once per save.
      expect(encodings).toBe(6500);
      const remaining = storedHeaders();
      expect(Object.keys(remaining)).toHaveLength(6500 - 2000);
      for (let i = 0; i < 2000; i++) expect(Object.prototype.hasOwnProperty.call(remaining, storedName(i))).toBe(false);
      for (let i = 2000; i < 6500; i++) expect(Object.prototype.hasOwnProperty.call(remaining, storedName(i))).toBe(true);
    },
    60_000
  );

  it(
    'one save repeating one clear path against 2^16 stored names that all encode the same stays linear (review 2 M-1)',
    async () => {
      // Every mix of ' and a literal &#x27; in K positions encodes to the same key; the review's shape.
      const stored: Record<string, string> = Object.fromEntries(collidingNames(K_COLLIDING).map((name) => [name, S_QUOTE]));
      stored['X-Other'] = S_OTHER;
      alertConfigs.set(ORG, { webhook: { enabled: true, url: HOOK_URL, headers: stored } });

      // One path, repeated as often as a body under the 100 kB JSON limit allows.
      const path = `webhook.headers.X${"'".repeat(K_COLLIDING)}`;
      const repeats = Math.floor((100 * 1024 - 32) / (JSON.stringify(path).length + 1));
      const body = JSON.stringify({ clearSecrets: Array(repeats).fill(path) });
      expect(repeats).toBeGreaterThan(2500);
      expect(body.length).toBeLessThan(100 * 1024);

      // Count, exactly, what the controller asks of the index: one index per save, one take per
      // path, and the names walked. Repeats must find nothing left to walk.
      const indexExports = headerIndexModule as {
        headerNameIndex: typeof headerNameIndex;
        takeHeaderNames: typeof takeHeaderNames;
      };
      const original = { index: indexExports.headerNameIndex, take: indexExports.takeHeaderNames };
      let indexes = 0;
      let takes = 0;
      let walked = 0;
      indexExports.headerNameIndex = (headers) => {
        indexes += 1;
        return original.index(headers);
      };
      indexExports.takeHeaderNames = (index, name) => {
        takes += 1;
        const names = original.take(index, name);
        walked += names.length;
        return names;
      };
      let res: Awaited<ReturnType<typeof send>>;
      let elapsedMs: number;
      try {
        const started = performance.now();
        res = await send('PUT', '/config', 'application/json', body);
        elapsedMs = performance.now() - started;
      } finally {
        indexExports.headerNameIndex = original.index;
        indexExports.takeHeaderNames = original.take;
      }

      expect(res.status).toBe(200);
      expect({ indexes, takes, walked }).toEqual({ indexes: 1, takes: repeats, walked: 2 ** K_COLLIDING });
      expect(storedHeaders()).toEqual({ 'X-Other': S_OTHER });
      // Runaway guard only; the counts above are the check. About 0.2 s here, more on a busy runner.
      expect(elapsedMs).toBeLessThan(5000);
    },
    120_000
  );
});

/** X followed by every mix of ' and a literal &#x27; in k positions: 2^k names that encode to one key. */
function collidingNames(k: number): string[] {
  const names: string[] = [];
  for (let bits = 0; bits < 1 << k; bits++) {
    let name = 'X';
    for (let i = 0; i < k; i++) name += (bits >> i) & 1 ? '&#x27;' : "'";
    names.push(name);
  }
  return names;
}

describe('header name index: each stored name is walked at most twice per save (review 2 M-1)', () => {
  const k = 12;
  const names = collidingNames(k);
  const key = `X${'&#x27;'.repeat(k)}`;

  it('repeating the same key walks its 2^k names once, then nothing', () => {
    const index = headerNameIndex(Object.fromEntries(names.map((name) => [name, 'v'])));
    expect(index.get(key)).toHaveLength(1 << k);

    let walked = 0;
    for (let repeat = 0; repeat < 3000; repeat++) walked += takeHeaderNames(index, key).length;

    expect(walked).toBe(1 << k);
    expect(index.has(key)).toBe(false);
  });

  it('taking every key, each as often as asked, walks exactly 2^(k+1) - 1 names: at most twice per stored name', () => {
    // Each name is under itself and under the shared key; the all-literal name is the key itself, so once.
    const index = headerNameIndex(Object.fromEntries(names.map((name) => [name, 'v'])));
    const keys = [...index.keys()];

    let walked = 0;
    for (let round = 0; round < 3; round++) for (const name of keys) walked += takeHeaderNames(index, name).length;

    expect(walked).toBe(2 * (1 << k) - 1);
    expect(index.size).toBe(0);
  });

  it('a name with no entry walks nothing and changes nothing', () => {
    const index = headerNameIndex({ "X-O'Neil": 'v', 'X-Other': 'w' });

    expect(takeHeaderNames(index, 'X-Missing')).toEqual([]);
    expect(takeHeaderNames(index, 'constructor')).toEqual([]);
    expect([...index.keys()]).toEqual(["X-O'Neil", 'X-O&#x27;Neil', 'X-Other']);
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
