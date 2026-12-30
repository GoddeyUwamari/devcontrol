/**
 * What depends on the mode: raw error text only in explicit development or
 * test, no environment in /health, and no development request log elsewhere.
 */
import express from 'express';
import fs from 'fs';
import { AddressInfo } from 'net';
import path from 'path';
import { errorHandler } from '../error-handler';
import { developmentRequestLogger } from '../development-request-logger';
import { healthHandler } from '../../routes/health';

const RAW = 'relation "sentinel_table" does not exist';
const env = process.env as Record<string, string | undefined>;
const originalEnv = env.NODE_ENV;

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  env.NODE_ENV = originalEnv;
  jest.restoreAllMocks();
});

async function get(app: express.Express, url: string) {
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${url}`);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('errorHandler, an unexpected error', () => {
  const answer = (mode: string | undefined) => {
    if (mode === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = mode;
    const app = express();
    app.get('/x', () => {
      throw new Error(RAW);
    });
    app.use(errorHandler);
    return get(app, '/x');
  };

  it.each([[undefined], ['production'], [''], ['staging'], ['Development']])('NODE_ENV %p: the approved text, code and reference, never the raw text', async (mode) => {
    const { status, body } = await answer(mode);
    expect(status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('sentinel_table');
    expect(body).toEqual({
      success: false,
      code: 'internal',
      reference: expect.stringMatching(/^DC-[A-Z]{12}$/),
      error: `Something went wrong while DevControl was handling this. Try again. If it keeps happening, contact support with the reference. Reference: ${body.reference}.`,
    });
    const logged = (console.error as unknown as jest.SpyInstance).mock.calls.map((call) => String(call[0]));
    expect(logged.some((line) => line.includes(`reference=${body.reference} `))).toBe(true);
  });

  it.each(['development', 'test'])('NODE_ENV %s: the raw text', async (mode) => {
    expect(await answer(mode)).toEqual({ status: 500, body: { success: false, error: RAW, code: 'INTERNAL_SERVER_ERROR' } });
  });
});

describe('GET /health', () => {
  it.each([
    ['up', () => Promise.resolve(), 200, { status: 'ok', database: 'connected' }],
    ['down', () => Promise.reject(new Error(RAW)), 500, { status: 'error', database: 'disconnected' }],
  ] as const)('database %s: status, time and database only', async (_label, query, status, fields) => {
    const app = express();
    app.get('/health', healthHandler({ query }));
    expect(await get(app, '/health')).toEqual({ status, body: { ...fields, timestamp: expect.any(String) } });
  });

  it('is what server.ts serves', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../server.ts'), 'utf8');
    expect(source.match(/app\.get\('\/health'.*/g)).toEqual(["app.get('/health', healthHandler(pool));"]);
  });
});

describe('the development request log', () => {
  it.each([[undefined], ['production'], ['test'], ['']])('is off when NODE_ENV is %p', (mode) => {
    expect(developmentRequestLogger(mode)).toBeNull();
  });

  it('in development logs the path without its query string', async () => {
    const lines: string[] = [];
    const app = express();
    app.use(developmentRequestLogger('development', { write: (line) => void lines.push(line) })!);
    app.get('/api/unsubscribe', (_req, res) => res.json({}));
    await get(app, '/api/unsubscribe?token=sentinel-token');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^GET \/api\/unsubscribe 200 [\d.]+ ms\n$/);
  });

  it('server.ts gives it the raw NODE_ENV, not the defaulted one', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../server.ts'), 'utf8');
    expect(source).toContain('developmentRequestLogger(process.env.NODE_ENV)');
    expect(source).not.toMatch(/morgan/);
  });
});
