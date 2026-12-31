/**
 * FD-18: what DELETE /api/organizations/:id reaches in the real app, followed
 * layer by layer with Express's own matching, and how the routes file is
 * allowed to get at closure. That the refusal itself has no switch, and what it
 * answers, is routes/__tests__/workspace-closure-block.test.ts.
 *
 * The same hermetic setup as route-chains.test.ts: no server, no environment
 * file, no SQL.
 */
import './helpers/route-test-setup';
import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { walkApp } from './helpers/route-walker';
import app from '../server';
import { authenticate } from '../middleware/auth.middleware';
import { requireOwner } from '../middleware/rbac.middleware';
import { refuseWorkspaceClosure } from '../middleware/workspace-closure.middleware';

jest.mock('../config/load-env', () => ({ loadEnv: jest.fn(), LOCAL_STACK_ENV_FILE: '/nonexistent' }));
jest.mock('../config/validateEnv', () => ({ validateEnv: jest.fn() }));
// Constructed at route import; it would create its table on the app pool.
jest.mock('../services/nl-query-analytics.service', () => ({
  NLQueryAnalyticsService: jest.fn().mockImplementation(() => ({ initializeTable: jest.fn(async () => undefined) })),
}));

type Handler = (...args: unknown[]) => unknown;
interface Layer {
  handle: Handler & { stack?: Layer[] };
  method?: string;
  path: string;
  match(url: string): boolean;
  route?: { path: unknown; stack: Layer[]; _handles_method(method: string): boolean };
}
interface Reached {
  fn: Handler;
  /** The route it belongs to; undefined for middleware. */
  route?: Layer['route'];
  /** How many routers deep it sits: 0 is the app itself. */
  depth: number;
}

/** Everything `method url` runs through, in order, if every layer passes it on. */
function reach(stack: Layer[], method: string, url: string, depth = 0): Reached[] {
  return stack.filter((layer) => layer.match(url)).flatMap((layer): Reached[] => {
    const { route, handle } = layer;
    if (route) {
      if (!route._handles_method(method)) return [];
      return route.stack
        .filter((step) => step.method === undefined || step.method === method.toLowerCase())
        .map((step) => ({ fn: step.handle, route, depth }));
    }
    if (handle.stack) return reach(handle.stack, method, url.slice(layer.path.length) || '/', depth + 1);
    return [{ fn: handle, depth }];
  });
}

const appStack = (app as unknown as { _router: { stack: Layer[] } })._router.stack;
const id = randomUUID();

describe('DELETE /api/organizations/:id in the real app', () => {
  it('has no param callback, sub-app or other registration that the stack does not show', () => {
    expect(walkApp(app).unsupported).toEqual([]);
  });

  it.each([
    ['plain', `/api/organizations/${id}`],
    ['trailing slash', `/api/organizations/${id}/`],
    ['upper case', `/API/Organizations/${id.toUpperCase()}`],
  ])('%s: one route answers, and the real refusal comes right after the access checks', (_label, url) => {
    const reached = reach(appStack, 'DELETE', url);
    const routes = [...new Set(reached.filter((step) => step.route).map((step) => step.route))];
    expect(routes.map((route) => route!.path)).toEqual(['/:id']);

    // The workspace check is private to the routes file; reading a workspace starts with the same one.
    const requireOwnOrg = reach(appStack, 'GET', url).find((step) => step.route)!.fn;
    expect(requireOwnOrg.name).toBe('requireOwnOrg');

    // By reference, not by name: these functions and no others, up to the refusal.
    const inRouters = reached.filter((step) => step.depth > 0).map((step) => step.fn);
    const expected = [authenticate, requireOwnOrg, requireOwner, refuseWorkspaceClosure] as unknown as Handler[];
    expect(inRouters.slice(0, 4).map((fn, i) => fn === expected[i])).toEqual([true, true, true, true]);
    expect(reached.filter((step) => step.fn === expected[3])).toHaveLength(1);

    // What the app itself runs first is what it runs for any other API path: nothing is mounted for this one.
    const before = reached.slice(0, reached.findIndex((step) => step.fn === expected[0]));
    const elsewhere = reach(appStack, 'DELETE', '/api/fd18-unrelated').filter((step) => step.depth === 0).map((step) => step.fn);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((step, i) => step.fn === elsewhere[i])).toBe(true);
  });

  it('is the only way the organizations router deletes at that level', () => {
    const deletes = walkApp(app).routes
      .filter((route) => ['DELETE', 'ALL'].includes(route.method) && route.path.startsWith('/api/organizations'))
      .map((route) => `${route.method} ${route.path}`);
    expect(deletes.sort()).toEqual([
      'DELETE /api/organizations/:id',
      'DELETE /api/organizations/:id/aws-credentials',
      'DELETE /api/organizations/:id/members/:userId',
    ]);
  });
});

describe('organizations.routes.ts', () => {
  const src = path.join(__dirname, '..');
  const read = (file: string) =>
    fs.readFileSync(path.join(src, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  const code = read('routes/organizations.routes.ts');
  const count = (pattern: RegExp) => (code.match(pattern) ?? []).length;

  // The stack above is the one built without any flag set. A conditional
  // `refuseWorkspaceClosure` would be the real one here and a pass-through
  // elsewhere, so the name may only be imported and mounted, never defined.
  it('imports the refusal under its own name, mounts it, and has no flag to decide by', () => {
    expect(count(/^import \{ refuseWorkspaceClosure \} from '\.\.\/middleware\/workspace-closure\.middleware';$/gm)).toBe(1);
    expect(count(/workspace-closure\.middleware/g)).toBe(1);
    expect(count(/\brefuseWorkspaceClosure\b/g)).toBe(2);
    expect(code).not.toMatch(/\bprocess\b|\bglobalThis\b|\brequire\b|\beval\b/);
  });

  it('neither imports nor calls the closure service, or anything that sets deleted_at', () => {
    const setsDeletedAt = (fs.readdirSync(src, { recursive: true }) as string[]).filter(
      (file) => file.endsWith('.ts') && !file.includes('__tests__') && /\bdeleted_at\s*=(?!=)/.test(read(file))
    );
    expect(setsDeletedAt).toContain('services/organization.service.ts');

    const imported = [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)]
      .map((match) => match[1])
      .filter((name) => name.startsWith('.'))
      .map((name) => `${path.join('routes', name)}.ts`);
    expect(imported).toContain('config/database.ts');
    expect(imported.filter((file) => setsDeletedAt.includes(file))).toEqual([]);

    expect(code).not.toMatch(/\borganizationService\b|\bOrganizationService\b|\bdeleted_at\b/);
    // The kept controller method, mounted once, behind the refusal.
    expect(count(/deleteOrganization/g)).toBe(1);
  });
});
