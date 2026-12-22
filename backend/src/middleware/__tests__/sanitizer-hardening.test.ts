/**
 * The input sanitizer, hardened (security/sanitizer-hardening; Stage A
 * saml-sanitizer-stage-a.md Option A with review R-1..R-8).
 *
 * Every HTTP test runs the production chain: applyBodyParsing, then
 * applyInputSanitizer (the one mount server.ts uses), then a route, then the
 * error handler. A few tests call sanitizerMiddleware directly, to count work
 * or to hand it input no parser produces.
 *
 *   - Cost is linear: long keys and wide bodies under the depth cap are cheap
 *     (the work counted, and a time bound).
 *   - Depth cap 64 (objects and arrays both count): 65 is a 400 in the error
 *     handler's usual shape, for JSON, form and query input. A body deep
 *     enough to overflow the stack is a 400 too, never passed on raw.
 *   - Keys named hasOwnProperty, __proto__, constructor and prototype change
 *     nothing: no bypass, no prototype change.
 *   - Raw webhook bodies stay Buffers on the exact path, with a trailing "/"
 *     and in another case.
 *   - SAML fields and alert credentials come through byte for byte.
 *   - Everything else is unchanged: ordinary text is still escaped, and every
 *     field the substring skip list exempts today is still exempt (review
 *     §5b), checked against a copy of the previous implementation.
 */
import express from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import { inspect } from 'util';
import { applyBodyParsing, applyInputSanitizer } from '../body-parsing';
import { sanitizerMiddleware } from '../sanitizer';
import { errorHandler, notFoundHandler } from '../error-handler';

const MAX_DEPTH = 64;
const RAW = `a/b'c"d<e>`;
const ENCODED = 'a&#x2F;b&#x27;c&quot;d&lt;e&gt;';
const TOO_DEEP = { success: false, error: 'Request input is nested too deeply', code: 'BAD_REQUEST' };

// ─── Servers ────────────────────────────────────────────────────────────────

interface Seen {
  body: any;
  query: any;
}

/** What the last request handed to a route (undefined: no route ran). */
let seen: Seen | undefined;
const servers: http.Server[] = [];
let errorLines: string[] = [];

function record(req: express.Request, res: express.Response): void {
  seen = { body: req.body, query: req.query };
  res.json({ ok: true });
}

/** Routes behind the chain under test: an echo route and the three raw-body webhook paths. */
function routes(app: express.Express): void {
  app.all('/api/echo', record);
  app.post('/api/stripe/webhook', record);
  app.post('/api/webhooks/github', record);
  app.post('/api/webhooks/github-app', record);
  app.use(notFoundHandler);
  app.use(errorHandler);
}

async function listen(app: express.Express): Promise<string> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** The production chain. */
function productionApp(): express.Express {
  const app = express();
  applyBodyParsing(app);
  applyInputSanitizer(app);
  routes(app);
  return app;
}

let prod: string;
/** A form parser that allows 100 bracket levels, so the sanitizer's own cap is reached. */
let deepForm: string;
/** A stand-in query parser that returns a value nested to the depth in ?depth=. */
let deepQuery: string;

function nestedObject(levels: number, leaf: unknown): any {
  let value: any = leaf;
  for (let i = 0; i < levels; i++) value = { a: value };
  return value;
}

function nestedArray(levels: number, leaf: unknown): any {
  let value: any = leaf;
  for (let i = 0; i < levels; i++) value = [value];
  return value;
}

/** The leaf of nestedObject / nestedArray. */
function leafOf(value: any): unknown {
  while (value !== null && typeof value === 'object') value = Array.isArray(value) ? value[0] : value.a;
  return value;
}

beforeAll(async () => {
  prod = await listen(productionApp());

  const form = express();
  // body-parser 1.20 takes `depth`; its type definitions predate the option.
  form.use(express.urlencoded({ extended: true, depth: 100 } as Parameters<typeof express.urlencoded>[0]));
  applyInputSanitizer(form);
  routes(form);
  deepForm = await listen(form);

  const query = express();
  query.use((req, _res, next) => {
    const depth = Number(req.query.depth);
    if (depth > 0) req.query = nestedObject(depth, '<b>');
    next();
  });
  applyInputSanitizer(query);
  routes(query);
  deepQuery = await listen(query);
});

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

beforeEach(() => {
  seen = undefined;
  errorLines = [];
  jest.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errorLines.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' '));
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function postJson(base: string, path: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

async function postForm(base: string, path: string, body: string): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  return { status: res.status, json: await res.json() };
}

async function get(base: string, path: string): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path);
  return { status: res.status, json: await res.json() };
}

/** Runs sanitizerMiddleware on a hand-made request. */
function runDirect(body: unknown, query: unknown = {}) {
  const req: any = { body, query };
  const calls: unknown[] = [];
  sanitizerMiddleware(req, {} as express.Response, (err?: unknown) => {
    calls.push(err);
  });
  return { req, calls };
}

/** Characters passed to String.prototype.toLowerCase while fn runs. */
function lowercaseWork(fn: () => void): { calls: number; chars: number } {
  const original = String.prototype.toLowerCase;
  let calls = 0;
  let chars = 0;
  String.prototype.toLowerCase = function (this: string) {
    calls++;
    chars += this.length;
    return original.call(this);
  };
  try {
    fn();
  } finally {
    String.prototype.toLowerCase = original;
  }
  return { calls, chars };
}

function timed(fn: () => void): number {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

// ─── Linear cost (R-2) ──────────────────────────────────────────────────────

describe('cost is linear in the input, however deep or long its keys', () => {
  // The two shapes from the review that stay under the depth cap, each under
  // the JSON parser's 100 kB limit. Before the fix each cost 0.4-0.75 s of
  // blocking CPU (the path string was rebuilt and lowercased per value).
  const longKey = () => ({ ['k'.repeat(50_000)]: new Array(16_000).fill('') });
  const deepLongKeys = () => {
    let value: any = new Array(16_000).fill('');
    for (let i = 0; i < 60; i++) value = { [`${'k'.repeat(799)}${i % 10}`]: value };
    return value;
  };
  const keyChars = (value: any): { keys: number; chars: number } => {
    let keys = 0;
    let chars = 0;
    const walk = (v: any) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') {
        for (const k of Object.keys(v)) {
          keys++;
          chars += k.length;
          walk(v[k]);
        }
      }
    };
    walk(value);
    return { keys, chars };
  };

  it.each([
    ['one 50,000-character key over 16,000 strings (depth 2)', longKey],
    ['60 levels of 800-character keys over 16,000 strings', deepLongKeys],
  ])('%s: each key is lowercased once, and it takes well under 150 ms', (_label, build) => {
    const body = build();
    expect(JSON.stringify(body).length).toBeLessThan(100 * 1024);
    const { keys, chars } = keyChars(body);

    let result!: ReturnType<typeof runDirect>;
    const work = lowercaseWork(() => {
      result = runDirect(body);
    });
    expect(result.calls).toEqual([undefined]);
    expect(work.calls).toBeLessThanOrEqual(keys);
    expect(work.chars).toBeLessThanOrEqual(chars);

    const fresh = build();
    const ms = timed(() => runDirect(fresh));
    expect(ms).toBeLessThan(150);
  });

  it('the same bodies over HTTP are answered, and the strings arrive', async () => {
    const res = await postJson(prod, '/api/echo', deepLongKeys());
    expect(res.status).toBe(200);
    let value = seen!.body;
    for (let i = 0; i < 60; i++) value = Object.values(value)[0];
    expect(value).toHaveLength(16_000);
  });

  it('the review\'s deep shape (arrays 2,000 deep around 24,000 strings) is a 400, and no route runs', async () => {
    const leaves = new Array(24_000).fill('x');
    const body = nestedArray(2_000, leaves);
    const started = Date.now();
    const res = await postJson(prod, '/api/echo', body);
    expect(res.status).toBe(400);
    expect(res.json).toEqual(TOO_DEEP);
    expect(seen).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

// ─── Depth cap (R-3, R-8) ───────────────────────────────────────────────────

describe(`depth cap: ${MAX_DEPTH} levels pass, ${MAX_DEPTH + 1} are a 400 in the usual error shape`, () => {
  it('JSON objects', async () => {
    const ok = await postJson(prod, '/api/echo', nestedObject(MAX_DEPTH, '<b>'));
    expect(ok.status).toBe(200);
    expect(leafOf(seen!.body)).toBe('&lt;b&gt;');

    seen = undefined;
    const over = await postJson(prod, '/api/echo', nestedObject(MAX_DEPTH + 1, '<b>'));
    expect(over.status).toBe(400);
    expect(over.json).toEqual(TOO_DEEP);
    expect(seen).toBeUndefined();
  });

  it('JSON arrays count as levels too', async () => {
    expect((await postJson(prod, '/api/echo', nestedArray(MAX_DEPTH, '<b>'))).status).toBe(200);
    expect(leafOf(seen!.body)).toBe('&lt;b&gt;');
    seen = undefined;
    const over = await postJson(prod, '/api/echo', nestedArray(MAX_DEPTH + 1, '<b>'));
    expect(over).toEqual({ status: 400, json: TOO_DEEP });
    expect(seen).toBeUndefined();
  });

  it('form bodies (a parser allowing 100 bracket levels)', async () => {
    const key = (levels: number) => 'a' + '[a]'.repeat(levels - 1);
    const ok = await postForm(deepForm, '/api/echo', `${key(MAX_DEPTH)}=%3Cb%3E`);
    expect(ok.status).toBe(200);
    expect(leafOf(seen!.body)).toBe('&lt;b&gt;');

    seen = undefined;
    const over = await postForm(deepForm, '/api/echo', `${key(MAX_DEPTH + 1)}=%3Cb%3E`);
    expect(over).toEqual({ status: 400, json: TOO_DEEP });
    expect(seen).toBeUndefined();
  });

  it('query strings (a parser returning the nested value)', async () => {
    const ok = await get(deepQuery, `/api/echo?depth=${MAX_DEPTH}`);
    expect(ok.status).toBe(200);
    expect(leafOf(seen!.query)).toBe('&lt;b&gt;');

    seen = undefined;
    const over = await get(deepQuery, `/api/echo?depth=${MAX_DEPTH + 1}`);
    expect(over).toEqual({ status: 400, json: TOO_DEEP });
    expect(seen).toBeUndefined();
  });

  it('the refusal logs one line, with no stack trace', async () => {
    await postJson(prod, '/api/echo', nestedObject(MAX_DEPTH + 1, 'x'));
    expect(errorLines).toHaveLength(1);
    expect(errorLines[0]).toContain('Request input is nested too deeply');
    // No stack frames: util.inspect prints a multi-line stack as quoted '    at …' segments.
    expect(errorLines[0]).not.toMatch(/\s{4}at /);
  });

  it('only JSON reaches the cap in production: the form parser refuses past 32 brackets itself', async () => {
    const key = (brackets: number) => 'a' + '[a]'.repeat(brackets);
    expect((await postForm(prod, '/api/echo', `${key(32)}=x`)).status).toBe(200);
    expect(await postForm(prod, '/api/echo', `${key(33)}=x`)).toEqual({
      status: 400,
      json: { success: false, error: 'Invalid request body', code: 'BAD_REQUEST' },
    });
  });

  it('a legitimate 40-level deployments.resources body passes, sanitized as before', async () => {
    const body = { name: '<api>', resources: nestedObject(39, { artifact_url: 'https://example.com/a', note: "it's" }) };
    const res = await postJson(prod, '/api/echo', body);
    expect(res.status).toBe(200);
    expect(seen!.body.name).toBe('&lt;api&gt;');
    let value = seen!.body.resources;
    for (let i = 0; i < 39; i++) value = value.a;
    expect(value).toEqual({ artifact_url: 'https://example.com/a', note: 'it&#x27;s' });
  });
});

// ─── Stack overflow and other errors fail closed (R-3) ──────────────────────

describe('errors fail closed: a 400, never the raw input', () => {
  it('a body deep enough to overflow the stack (40,000 levels) is a 400; its sibling text never reaches a route', async () => {
    const deep = '['.repeat(40_000) + ']'.repeat(40_000);
    const res = await postJson(prod, '/api/echo', `{"name":"<b>","deep":${deep}}`);
    expect(res).toEqual({ status: 400, json: TOO_DEEP });
    expect(seen).toBeUndefined();
  });

  it('50,000 levels handed to the middleware directly: one call to next, with the 400', () => {
    const { req, calls } = runDirect({ name: '<b>', deep: nestedObject(50_000, 'x') });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ statusCode: 400, code: 'BAD_REQUEST', message: 'Request input is nested too deeply' });
    expect(req.body.name).toBe('<b>'); // left on the request, which ends here
  });

  it('any other error while sanitizing is a 400 too (a getter that throws)', () => {
    const body = { name: '<b>' };
    Object.defineProperty(body, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter failed');
      },
    });
    const { calls } = runDirect(body);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ statusCode: 400, code: 'BAD_REQUEST', message: 'Invalid request input' });
  });
});

// ─── hasOwnProperty, __proto__, constructor, prototype (S-3, S-5) ───────────

describe('keys named hasOwnProperty, __proto__, constructor or prototype change nothing', () => {
  it('hasOwnProperty at the top of a JSON body: still sanitized, kept as data', async () => {
    await postJson(prod, '/api/echo', { name: '<script>x</script>', hasOwnProperty: 1 });
    expect(seen!.body).toEqual({ name: '&lt;script&gt;x&lt;&#x2F;script&gt;', hasOwnProperty: 1 });
  });

  it('hasOwnProperty nested in a JSON body', async () => {
    await postJson(prod, '/api/echo', { a: { hasOwnProperty: '<x>' }, name: '<b>' });
    expect(seen!.body).toEqual({ a: { hasOwnProperty: '&lt;x&gt;' }, name: '&lt;b&gt;' });
  });

  it('hasOwnProperty in a query string', async () => {
    await get(prod, '/api/echo?q=%3Ci%3E&hasOwnProperty=1');
    expect(seen!.query).toEqual({ q: '&lt;i&gt;', hasOwnProperty: '1' });
  });

  it('hasOwnProperty in a form body, at the top and nested', async () => {
    await postForm(prod, '/api/echo', 'name=%3Cb%3E&hasOwnProperty=1');
    expect(seen!.body).toEqual({ name: '&lt;b&gt;', hasOwnProperty: '1' });
    await postForm(prod, '/api/echo', 'a[hasOwnProperty]=%3Cx%3E&name=%3Cb%3E');
    expect(seen!.body).toEqual({ a: { hasOwnProperty: '&lt;x&gt;' }, name: '&lt;b&gt;' });
  });

  it('an object without a prototype is sanitized, not passed through', () => {
    const body = Object.create(null);
    body.a = '<b>';
    const { req, calls } = runDirect(body);
    expect(calls).toEqual([undefined]);
    expect(req.body.a).toBe('&lt;b&gt;');
  });

  it('a JSON __proto__ key is dropped: the body keeps its prototype and gains no fields', async () => {
    await postJson(prod, '/api/echo', '{"__proto__":{"role":"<admin>","isAdmin":true},"n":"<b>"}');
    const body = seen!.body;
    expect(Object.getPrototypeOf(body)).toBe(Object.prototype);
    expect(Object.keys(body)).toEqual(['n']);
    expect(body.n).toBe('&lt;b&gt;');
    expect(body.role).toBeUndefined();
    expect(body.isAdmin).toBeUndefined();
    expect('isAdmin' in body).toBe(false);
    expect(({} as any).role).toBeUndefined();
  });

  it('a nested or primitive __proto__ key is dropped too', async () => {
    await postJson(prod, '/api/echo', '{"a":{"__proto__":{"x":"<y>"}},"__proto__":"p","n":"z"}');
    expect(Object.keys(seen!.body)).toEqual(['a', 'n']);
    expect(Object.getPrototypeOf(seen!.body.a)).toBe(Object.prototype);
    expect(seen!.body.a.x).toBeUndefined();
  });

  it('constructor and prototype keys stay ordinary, sanitized data; nothing global changes', async () => {
    const before = Object.getOwnPropertyNames(Object.prototype).sort();
    await postJson(prod, '/api/echo', '{"constructor":{"prototype":{"polluted":"<p>"}},"prototype":{"x":"<y>"}}');
    expect(Object.keys(seen!.body)).toEqual(['constructor', 'prototype']);
    expect(seen!.body.constructor).toEqual({ prototype: { polluted: '&lt;p&gt;' } });
    expect(seen!.body.prototype).toEqual({ x: '&lt;y&gt;' });
    expect(Object.getPrototypeOf(seen!.body)).toBe(Object.prototype);
    expect(({} as any).polluted).toBeUndefined();
    expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(before);
  });

  it('the same keys in a query string and a form body change nothing global', async () => {
    await get(prod, '/api/echo?__proto__[role]=x&constructor[prototype][p]=1&q=%3Cq%3E');
    expect(seen!.query.q).toBe('&lt;q&gt;');
    expect(seen!.query.role).toBeUndefined();
    await postForm(prod, '/api/echo', '__proto__[role]=x&constructor[prototype][p]=1&n=%3Cn%3E');
    expect(seen!.body.n).toBe('&lt;n&gt;');
    expect(seen!.body.role).toBeUndefined();
    expect(({} as any).role).toBeUndefined();
    expect(({} as any).p).toBeUndefined();
  });
});

// ─── Raw webhook bodies (R-1) ───────────────────────────────────────────────

describe('raw webhook bodies stay Buffers: exact path, trailing "/", other case', () => {
  async function postRaw(path: string, raw: Buffer) {
    const res = await fetch(prod + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: new Uint8Array(raw),
    });
    return res.status;
  }

  it.each([
    ['/api/webhooks/github-app', 1_000_000],
    ['/api/webhooks/github-app/', 1_000_000],
    ['/API/WEBHOOKS/GITHUB-APP', 1_000_000],
    ['/api/stripe/webhook', 90_000],
    ['/api/stripe/webhook/', 90_000],
    ['/API/Stripe/Webhook', 90_000],
    ['/api/webhooks/github', 90_000],
    ['/api/webhooks/GitHub/', 90_000],
  ])('%s (%d bytes): the route gets the exact bytes as a Buffer', async (path, size) => {
    const raw = Buffer.alloc(size, '{"a":"<b/>"}');
    expect(await postRaw(path, raw)).toBe(200);
    expect(Buffer.isBuffer(seen!.body)).toBe(true);
    expect((seen!.body as Buffer).equals(raw)).toBe(true);
  });

  it('a 1 MiB Buffer handed to the middleware is returned as the same object, at once', () => {
    const raw = Buffer.alloc(1024 * 1024, 'x');
    let result!: ReturnType<typeof runDirect>;
    const ms = timed(() => {
      result = runDirect(raw);
    });
    expect(result.calls).toEqual([undefined]);
    // A boolean: on failure Jest would otherwise print a million-key object.
    expect(result.req.body === raw).toBe(true);
    expect(ms).toBeLessThan(50);
  });

  it.each(['/api/stripe/webhook', '/api/stripe/webhook/', '/API/STRIPE/WEBHOOK'])(
    '%s: the query string is still left as sent, as on the exact path before',
    async (path) => {
      expect(await postRaw(`${path}?q=%3Cq%3E`, Buffer.from('{}'))).toBe(200);
      expect(seen!.query).toEqual({ q: '<q>' });
    }
  );

  it('a form body sent to a variant of a raw path is sanitized', async () => {
    await postForm(prod, '/api/stripe/webhook/', 'n=%3Cn%3E');
    expect(seen!.body).toEqual({ n: '&lt;n&gt;' });
  });
});

// ─── SAML fields (S-1) ──────────────────────────────────────────────────────

// A PEM-shaped value with the base64 alphabet's "/" and "+". The sanitizer
// does not parse it; the DB-backed SAML suite signs in with a real certificate.
const PEM =
  '-----BEGIN CERTIFICATE-----\n' +
  'MIIDazCCAlOgAwIBAgIUe/Xq+abc/DEF+ghi/JKL+mno/PQR+stu/VWX+yzAB/CDE\n' +
  'MA0GCSqGSIb3DQEBCwUAMEUxCzAJBgNVBAYTAkFVMRMwEQYDVQQIDApTb21lLVN0\n' +
  '-----END CERTIFICATE-----';

describe('SAML fields come through byte for byte', () => {
  it('the configuration an owner saves: certificate, entity ID and claim URIs', async () => {
    const config = {
      providerName: "O'Brien IdP",
      idpEntityId: 'https://idp.example.com/app/abc',
      idpSsoUrl: 'https://idp.example.com/sso',
      idpCertificate: PEM,
      attributeMapping: {
        email: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
        name: 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
      },
      allowedDomains: ['example.com'],
      isActive: true,
    };
    await postJson(prod, '/api/echo', config);
    // providerName is ordinary text and is still escaped, as before.
    expect(seen!.body).toEqual({ ...config, providerName: 'O&#x27;Brien IdP' });
  });

  it('the IdP\'s form post: a SAMLResponse whose base64 has "/" and "+", RelayState, and a SAMLRequest', async () => {
    const samlResponse = Buffer.from('<samlp:Response Destination="https://app.example.com/cb?orgId=1"/>\u00ff\u00fe?>').toString('base64');
    expect(samlResponse).toMatch(/\//);
    expect(samlResponse).toMatch(/\+/);
    const relayState = 'https://app.example.com/x?y=1';
    const samlRequest = 'fZBNa8MwDIb/ir/eiu+FMTZ+2Q/+/IS+pQ==';
    await postForm(
      prod,
      '/api/echo',
      new URLSearchParams({ SAMLResponse: samlResponse, RelayState: relayState, SAMLRequest: samlRequest }).toString()
    );
    expect(seen!.body).toEqual({ SAMLResponse: samlResponse, RelayState: relayState, SAMLRequest: samlRequest });
    expect(Buffer.from(seen!.body.SAMLResponse, 'base64').equals(Buffer.from(samlResponse, 'base64'))).toBe(true);
  });

  it('the exact names are case-sensitive and do not reach other fields', async () => {
    await postJson(prod, '/api/echo', { samlresponse: 'a/b', IdpCertificate: 'a/b', idpEntityIdNote: 'a/b' });
    expect(seen!.body).toEqual({ samlresponse: 'a&#x2F;b', IdpCertificate: 'a&#x2F;b', idpEntityIdNote: 'a&#x2F;b' });
  });
});

// ─── Alert credentials (S-4) ────────────────────────────────────────────────

describe('alert credentials come through byte for byte', () => {
  it('smtpPass and every custom webhook header value', async () => {
    await postJson(prod, '/api/echo', {
      email: { enabled: true, smtpHost: 'smtp.example.com', smtpUser: "o'neil", smtpPass: `p/a"s<s>'` },
      webhook: { enabled: true, url: 'https://hooks.example.com/x', headers: { Authorization: 'Bearer ab/cd+ef==', 'X-Custom': RAW } },
    });
    expect(seen!.body.email).toEqual({ enabled: true, smtpHost: 'smtp.example.com', smtpUser: 'o&#x27;neil', smtpPass: `p/a"s<s>'` });
    expect(seen!.body.webhook).toEqual({
      enabled: true,
      url: 'https://hooks.example.com/x',
      headers: { Authorization: 'Bearer ab/cd+ef==', 'X-Custom': RAW },
    });
  });

  it('webhook.headers values are byte-identical, in JSON and form bodies', async () => {
    const headers = { Authorization: 'Bearer ab/cd+ef==', 'X-Custom': RAW, 'X-Quote': `"'<>/&;` };
    await postJson(prod, '/api/echo', { webhook: { headers } });
    expect(JSON.stringify(seen!.body.webhook.headers)).toBe(JSON.stringify(headers));

    const form = Object.entries(headers)
      .map(([name, value]) => `webhook[headers][${encodeURIComponent(name)}]=${encodeURIComponent(value)}`)
      .join('&');
    await postForm(prod, '/api/echo', form);
    expect(JSON.stringify(seen!.body.webhook.headers)).toBe(JSON.stringify(headers));
  });
});

describe('a key named headers anywhere but directly under webhook is sanitized, as before (review L-1)', () => {
  const ELSEWHERE = [
    'headers.X-Custom',
    'resources.headers.X-Custom',
    'metadata.headers.X-Custom',
    'tags.headers.X-Custom',
    'conditions.headers',
    'settings.alerts.headers.X-Custom',
    'webhook.config.headers.X-Custom',
    'Webhook.headers.X-Custom',
    'webhooks.headers.X-Custom',
    'slack.headers.X-Custom',
    'webhook.Headers.X-Custom',
    // Re-check N-2: all-caps variants.
    'webhook.HEADERS.X-Custom',
    'WEBHOOK.headers.X-Custom',
    // Re-check N-1: webhook.headers below the top level.
    'x.webhook.headers.X-Custom',
    'settings.webhook.headers.X-Custom',
  ];

  it.each(ELSEWHERE)('%s is sanitized', async (path) => {
    await postJson(prod, '/api/echo', at(path, RAW));
    expect(seen!.body).toEqual(at(path, ENCODED));
  });

  it('headers in an object inside an array under webhook is sanitized', async () => {
    await postJson(prod, '/api/echo', { webhook: [{ headers: { 'X-Custom': RAW } }] });
    expect(seen!.body).toEqual({ webhook: [{ headers: { 'X-Custom': ENCODED } }] });
  });

  it('headers in a form body under another parent is sanitized', async () => {
    await postForm(prod, '/api/echo', `resources[headers][X-Custom]=${encodeURIComponent(RAW)}`);
    expect(seen!.body).toEqual({ resources: { headers: { 'X-Custom': ENCODED } } });
  });

  it('headers in the query string is sanitized, at the top and under another parent', async () => {
    const value = encodeURIComponent(RAW);
    await get(prod, `/api/echo?headers[X-Custom]=${value}&tags[headers][X-Custom]=${value}`);
    expect(seen!.query).toEqual({ headers: { 'X-Custom': ENCODED }, tags: { headers: { 'X-Custom': ENCODED } } });
  });

  it('the other substring skip words still apply inside such a headers map', async () => {
    await postJson(prod, '/api/echo', { resources: { headers: { 'X-Auth-Token': RAW, 'X-Plain': RAW } } });
    expect(seen!.body).toEqual({ resources: { headers: { 'X-Auth-Token': RAW, 'X-Plain': ENCODED } } });
  });
});

describe('webhook.headers is exempt only in the body, at the top level, holding a plain object (re-check N-1, N-3)', () => {
  const HEADERS = { Authorization: 'Bearer ab/cd+ef==', 'X-Custom': RAW };
  const HEADERS_ENCODED = { Authorization: 'Bearer ab&#x2F;cd+ef==', 'X-Custom': ENCODED };
  const asForm = (prefix: string, values: Record<string, string>): string =>
    Object.entries(values)
      .map(([name, value]) => `${prefix}[${encodeURIComponent(name)}]=${encodeURIComponent(value)}`)
      .join('&');

  it('body vs query: the same payload is raw in a JSON body and a form body, sanitized in the query string', async () => {
    await postJson(prod, '/api/echo', { webhook: { headers: HEADERS, name: RAW } });
    expect(JSON.stringify(seen!.body.webhook.headers)).toBe(JSON.stringify(HEADERS));
    expect(seen!.body.webhook.name).toBe(ENCODED);

    await postForm(prod, '/api/echo', asForm('webhook[headers]', HEADERS));
    expect(JSON.stringify(seen!.body.webhook.headers)).toBe(JSON.stringify(HEADERS));

    await get(prod, `/api/echo?${asForm('webhook[headers]', HEADERS)}`);
    expect(seen!.query).toEqual({ webhook: { headers: HEADERS_ENCODED } });
  });

  it('body vs query handed to the middleware directly: one walk exempts, the other does not', () => {
    const payload = () => ({ webhook: { headers: { ...HEADERS } } });
    const { req, calls } = runDirect(payload(), payload());
    expect(calls).toEqual([undefined]);
    expect(req.body).toEqual({ webhook: { headers: HEADERS } });
    expect(req.query).toEqual({ webhook: { headers: HEADERS_ENCODED } });
  });

  it('nested webhook.headers is sanitized: under an object and inside an array', async () => {
    await postJson(prod, '/api/echo', { x: { webhook: { headers: HEADERS } }, items: [{ webhook: { headers: HEADERS } }] });
    expect(seen!.body).toEqual({ x: { webhook: { headers: HEADERS_ENCODED } }, items: [{ webhook: { headers: HEADERS_ENCODED } }] });

    await postForm(prod, '/api/echo', asForm('x[webhook][headers]', HEADERS));
    expect(seen!.body).toEqual({ x: { webhook: { headers: HEADERS_ENCODED } } });
  });

  it('webhook.headers holding a string is sanitized, in a JSON body and a form body', async () => {
    await postJson(prod, '/api/echo', { webhook: { headers: RAW } });
    expect(seen!.body).toEqual({ webhook: { headers: ENCODED } });

    await postForm(prod, '/api/echo', `webhook[headers]=${encodeURIComponent(RAW)}`);
    expect(seen!.body).toEqual({ webhook: { headers: ENCODED } });
  });

  it('webhook.headers holding an array is sanitized, items and objects inside it too', async () => {
    await postJson(prod, '/api/echo', { webhook: { headers: [RAW, { 'X-Custom': RAW }] } });
    expect(seen!.body).toEqual({ webhook: { headers: [ENCODED, { 'X-Custom': ENCODED }] } });
  });

  it('webhook as an array is sanitized, headers objects in it too', async () => {
    await postJson(prod, '/api/echo', { webhook: [{ headers: HEADERS }, RAW] });
    expect(seen!.body).toEqual({ webhook: [{ headers: HEADERS_ENCODED }, ENCODED] });
  });

  it('an exempt webhook.headers still drops __proto__ keys', async () => {
    await postJson(prod, '/api/echo', `{"webhook":{"headers":{"__proto__":{"polluted":"<p>"},"X-Custom":${JSON.stringify(RAW)}}}}`);
    const headers = seen!.body.webhook.headers;
    expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
    expect(Object.keys(headers)).toEqual(['X-Custom']);
    expect(headers['X-Custom']).toBe(RAW);
    expect(headers.polluted).toBeUndefined();
  });

  it(`an exempt webhook.headers still counts toward the depth cap: ${MAX_DEPTH} levels pass, ${MAX_DEPTH + 1} are a 400`, async () => {
    // Levels: the body, webhook, then headers and the objects under it.
    const ok = await postJson(prod, '/api/echo', { webhook: { headers: nestedObject(MAX_DEPTH - 2, RAW) } });
    expect(ok.status).toBe(200);
    expect(leafOf(seen!.body.webhook.headers)).toBe(RAW);

    seen = undefined;
    const over = await postJson(prod, '/api/echo', { webhook: { headers: nestedObject(MAX_DEPTH - 1, RAW) } });
    expect(over).toEqual({ status: 400, json: TOO_DEEP });
    expect(seen).toBeUndefined();
  });
});

// ─── Unchanged behaviour ────────────────────────────────────────────────────

describe('ordinary text is still escaped', () => {
  const SCRIPT = "<script>alert('x')</script>";
  const SCRIPT_ENCODED = '&lt;script&gt;alert(&#x27;x&#x27;)&lt;&#x2F;script&gt;';

  it('JSON, nested objects and arrays', async () => {
    await postJson(prod, '/api/echo', { name: SCRIPT, items: [{ title: SCRIPT }, SCRIPT], n: 1, b: true, z: null });
    expect(seen!.body).toEqual({ name: SCRIPT_ENCODED, items: [{ title: SCRIPT_ENCODED }, SCRIPT_ENCODED], n: 1, b: true, z: null });
  });

  it('query string', async () => {
    await get(prod, `/api/echo?name=${encodeURIComponent(SCRIPT)}`);
    expect(seen!.query).toEqual({ name: SCRIPT_ENCODED });
  });

  it('form body', async () => {
    await postForm(prod, '/api/echo', new URLSearchParams({ name: SCRIPT }).toString());
    expect(seen!.body).toEqual({ name: SCRIPT_ENCODED });
  });
});

/** Sets `value` at a dotted path. */
function at(path: string, value: unknown): any {
  return path.split('.').reduceRight<unknown>((inner, key) => ({ [key]: inner }), value);
}

describe('every field the substring skip list exempts today is still exempt (review §5b)', () => {
  // Named request fields (§5b table), each at its real path.
  const NAMED = [
    'password', 'refreshToken', 'oldPassword', 'newPassword', 'token', 'logoUrl',
    'settings.slack_webhook_url', 'invitationToken', 'returnUrl', 'url', 'idpSsoUrl',
    'github_url', 'remediation_url', 'slack.webhookUrl', 'webhook.url', 'jira.baseUrl', 'jira.apiToken',
  ];
  // Free-form maps whose user-chosen key contains a skip word, and whole subtrees under such a key.
  const FREE_FORM = [
    'tags.repo_url', 'resources.artifact_url', 'metadata.build_hash', 'conditions.callback_url',
    'wrapper_url.x', 'wrapper_url.deep.er', 'settings.custom_TOKEN_field',
  ];
  // Keys exempt only because a skip word happens to be inside them.
  const ACCIDENTAL = ['hourly', 'curl', 'hashtag', 'tokens', 'passwordless', 'urlencoded', 'Thumbnail_URL'];

  it.each([...NAMED, ...FREE_FORM, ...ACCIDENTAL])('%s is left as sent', async (path) => {
    await postJson(prod, '/api/echo', { ...at(path, RAW), plain: RAW });
    expect(seen!.body).toEqual({ ...at(path, RAW), plain: ENCODED });
  });

  it('the unsubscribe token in a query string is left as sent', async () => {
    await get(prod, `/api/echo?token=${encodeURIComponent(RAW)}&plain=${encodeURIComponent(RAW)}`);
    expect(seen!.query).toEqual({ token: RAW, plain: ENCODED });
  });

  it('a skip word in a header name exempts that header value, as before', async () => {
    await postJson(prod, '/api/echo', { other: { 'X-Auth-Token': RAW, 'X-Plain': RAW } });
    expect(seen!.body).toEqual({ other: { 'X-Auth-Token': RAW, 'X-Plain': ENCODED } });
  });
});

// The sanitizer before this change, kept verbatim as a reference.
function legacySanitizeString(str: string): string {
  return str.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/\//g, '&#x2F;');
}
const LEGACY_SKIP = [
  'password', 'passwordHash', 'password_hash', 'currentPassword', 'newPassword', 'confirmPassword',
  'token', 'refreshToken', 'accessToken', 'hash',
  'url', 'successUrl', 'cancelUrl', 'returnUrl', 'redirectUrl', 'callbackUrl', 'webhookUrl',
];
function legacyShouldSkipField(fieldPath: string): boolean {
  return LEGACY_SKIP.some((skipField) => fieldPath.toLowerCase().includes(skipField.toLowerCase()));
}
function legacySanitizeObjectSelective(obj: any, parentKey = ''): any {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') return legacyShouldSkipField(parentKey) ? obj : legacySanitizeString(obj);
  if (Array.isArray(obj)) return obj.map((item, index) => legacySanitizeObjectSelective(item, `${parentKey}[${index}]`));
  if (obj && typeof obj === 'object') {
    const sanitized: any = {};
    for (const key in obj) {
      if (obj.hasOwnProperty(key)) {
        sanitized[key] = legacySanitizeObjectSelective(obj[key], parentKey ? `${parentKey}.${key}` : key);
      }
    }
    return sanitized;
  }
  return obj;
}

describe('same output as the previous sanitizer for every input it handled correctly', () => {
  const CORPUS: unknown[] = [
    { name: RAW, nested: { password: RAW, deeper: { x: RAW } } },
    { items: [{ url: RAW, label: RAW }, { title: RAW }], tags: [RAW, 'plain', 3, null, false] },
    { wrapper_url: { x: RAW, y: [RAW, { z: RAW }] }, hashtag: RAW, curlyName: RAW, curl: RAW },
    { 'Ünïcödé': RAW, '日本': [RAW], emoji: '😀<b>', 'TO\u212AEN': RAW, 'İd': RAW, 'ΣΑΣ': RAW },
    { 'a.b': RAW, 'x[0]': RAW, '': RAW, ' url ': RAW, 'PassWord': RAW, '0': RAW, '1': [RAW] },
    [RAW, [RAW, { token: RAW, t: RAW }], { 'refresh-TOKEN': { inner: RAW } }],
    { resources: { a: { b: { c: { artifact_url: RAW, d: [RAW, { build_hash: RAW }] } } } } },
    { numbers: [1, 2.5, 0, 1e21], bools: [true, false], nil: null, empty: {}, emptyArr: [], emptyStr: '' },
    { mixed: [[[[RAW]]], { a: [{ b: [{ c: RAW }] }] }], url: { a: [RAW] } },
    { webhook: { url: RAW, enabled: true }, slack: { webhookUrl: RAW, channel: RAW }, jira: { apiToken: RAW, email: RAW } },
    // A key named headers is webhook.headers only directly under webhook (review L-1).
    { headers: { a: RAW }, resources: { headers: { b: RAW } }, metadata: [{ headers: RAW }], webhook: { config: { headers: RAW } } },
    // Shapes that are not req.body.webhook.headers holding a plain object (re-check N-1, N-2).
    {
      x: { webhook: { headers: { h: RAW } } },
      items: [{ webhook: { headers: { h: RAW } } }],
      WEBHOOK: { headers: { h: RAW } },
      webhook: { HEADERS: { h: RAW }, headers: RAW },
    },
    { webhook: { headers: [RAW, { h: RAW }] } },
  ];

  it.each(CORPUS.map((input, i) => [i, input]))('corpus entry %d, as body and as query', (_i, input) => {
    const expected = legacySanitizeObjectSelective(input);
    const clone = () => JSON.parse(JSON.stringify(input));
    const { req, calls } = runDirect(clone(), clone());
    expect(calls).toEqual([undefined]);
    expect(req.body).toEqual(expected);
    expect(req.query).toEqual(expected);
  });
});
