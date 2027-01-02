/**
 * /api/dependencies: cycle detection, direct impact, duplicates and stored
 * descriptions.
 *
 *   - Cycles: the same dependencies give the same cycles whatever order the
 *     rows were written in, each is a valid closed walk over recorded
 *     dependencies, and the answer states no total.
 *   - Direct impact: totals count services, not dependency rows; which rows
 *     are listed is unchanged, and nothing indirect is counted.
 *   - Duplicates: POST and PUT answer 409 with a fixed message for the (source,
 *     target, type) uniqueness rule only. Every other error is the generic 500.
 *   - Descriptions: what the input sanitizer stores, and that the API returns
 *     the stored value. lib/utils/sanitized-text.ts decodes exactly this; its
 *     test runs the same cases from the other side.
 *
 * Real routes, body parser, input sanitizer and error handler over an
 * in-process HTTP server against live Postgres. Only authService.verifyToken
 * (to choose the caller) is stubbed, plus the repository for the errors this
 * schema cannot produce.
 */
import { randomUUID } from 'crypto';
import express from 'express';
import http from 'http';
import dependenciesRoutes from '../dependencies.routes';
import { applyBodyParsing, applyInputSanitizer } from '../../middleware/body-parsing';
import { errorHandler } from '../../middleware/error-handler';
import { authService } from '../../services/auth.service';
import { DependenciesRepository } from '../../repositories/dependencies.repository';
import { pool, requestContext } from '../../config/database';

const DUPLICATE_MESSAGE = 'This dependency already exists.';

interface Caller { orgId: string; userId: string }

const callers: Caller[] = [];
let caller: Caller;
let server: http.Server;
let baseUrl: string;
let errorSpy: jest.SpyInstance;

async function createCaller(): Promise<Caller> {
  const suffix = randomUUID();
  const org = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $1, $1, 'enterprise', 'active') RETURNING id`,
    [`dep-correctness-${suffix}`]
  );
  const user = await pool.query(
    `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Dependencies User') RETURNING id`,
    [`dep-correctness-${suffix}@example.test`]
  );
  const created = { orgId: org.rows[0].id, userId: user.rows[0].id };
  callers.push(created);
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, joined_at, is_active)
     VALUES ($1, $2, 'owner', NOW(), true)`,
    [created.orgId, created.userId]
  );
  return created;
}

/** Services named by `names`, with ids that sort in the same order. */
async function createServices<N extends string>(names: readonly N[], orgId = caller.orgId): Promise<Record<N, string>> {
  const ids = names.map(() => randomUUID()).sort();
  for (const [i, name] of names.entries()) {
    await pool.query(
      `INSERT INTO services (id, name, template, owner, status, organization_id)
       VALUES ($1, $2, 'api', 'owner@example.test', 'active', $3)`,
      [ids[i], name, orgId]
    );
  }
  return Object.fromEntries(names.map((name, i) => [name, ids[i]])) as Record<N, string>;
}

async function insertRow(source: string, target: string, type = 'runtime', options: { id?: string; critical?: boolean } = {}) {
  await pool.query(
    `INSERT INTO service_dependencies (id, organization_id, source_service_id, target_service_id, dependency_type, is_critical, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'seed@example.test')`,
    [options.id ?? randomUUID(), caller.orgId, source, target, type, options.critical ?? false]
  );
}

function actAs({ userId, orgId }: Caller) {
  jest.spyOn(authService, 'verifyToken').mockReturnValue({
    userId, organizationId: orgId, email: 'caller@example.test', role: 'owner', type: 'access',
  } as unknown as ReturnType<typeof authService.verifyToken>);
}

async function request(method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const add = (source: string, target: string, type = 'runtime', description?: string) =>
  request('POST', '', { source_service_id: source, target_service_id: target, dependency_type: type, description });

async function rowCount(): Promise<number> {
  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM service_dependencies WHERE organization_id = $1', [caller.orgId]);
  return rows[0].n;
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

beforeAll(async () => {
  const app = express();
  applyBodyParsing(app);
  applyInputSanitizer(app);
  app.use('/api/dependencies', dependenciesRoutes);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/dependencies`;
});

beforeEach(async () => {
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  caller = await createCaller();
  actAs(caller);
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const orgIds = callers.map((c) => c.orgId);
  // Memberships, services and dependencies go with the organization.
  await pool.query('DELETE FROM organization_memberships WHERE organization_id = ANY($1::uuid[])', [orgIds]);
  await pool.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [orgIds]);
  await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [callers.map((c) => c.userId)]);
  await pool.end();
});

describe('GET /cycles', () => {
  interface Cycle { cycle: { service_id: string; service_name: string }[]; path: string }

  /** Every service depends on the next, the last on the first, and `path` says the same. */
  function expectRealCycle(found: Cycle, edges: [string, string][]) {
    const recorded = new Set(edges.map(([s, t]) => `${s}>${t}`));
    const ids = found.cycle.map((s) => s.service_id);
    expect(ids.length).toBeGreaterThan(1);
    expect(new Set(ids).size).toBe(ids.length);
    ids.forEach((id, i) => expect(recorded).toContain(`${id}>${ids[(i + 1) % ids.length]}`));
    const names = found.cycle.map((s) => s.service_name);
    expect(found.path).toBe([...names, names[0]].join(' → '));
  }

  it('selects the same real cycle for every order the same dependencies are written in', async () => {
    const { a, b, c } = await createServices(['a', 'b', 'c'] as const);
    // Two overlapping cycles: a -> b -> c -> a and a -> c -> a.
    const edges: [string, string][] = [[a, b], [b, c], [c, a], [a, c]];

    for (const order of permutations(edges)) {
      await pool.query('DELETE FROM service_dependencies WHERE organization_id = $1', [caller.orgId]);
      // Dependency ids are random each time, as in production.
      for (const [source, target] of order) await insertRow(source, target);

      const { status, body } = await request('GET', '/cycles');

      expect(status).toBe(200);
      expect(body.data).toEqual([{
        cycle: [{ service_id: a, service_name: 'a' }, { service_id: b, service_name: 'b' }, { service_id: c, service_name: 'c' }],
        path: 'a → b → c → a',
        dependency_ids: [],
        severity: 'error',
      }]);
      expectRealCycle(body.data[0], edges);
    }
  });

  it('reads the rows in one total order, down to several dependencies between the same two services', async () => {
    const { a, b } = await createServices(['a', 'b'] as const);
    const types = ['runtime', 'data', 'deployment', 'shared-lib'];
    const ids = types.map(() => randomUUID()).sort();
    // The shared pool sends a request's queries to the client in requestContext.
    const client = await pool.connect();
    const query = jest.spyOn(client, 'query');

    try {
      for (const order of [[0, 1, 2, 3], [3, 2, 1, 0], [2, 0, 3, 1]]) {
        await pool.query('DELETE FROM service_dependencies WHERE organization_id = $1', [caller.orgId]);
        for (const i of order) await insertRow(a, b, types[i], { id: ids[i] });
        query.mockClear();

        const cycles = await requestContext.run(client, () =>
          new DependenciesRepository().detectCircularDependencies(caller.orgId)
        );

        expect(cycles).toEqual([]);
        expect(query).toHaveBeenCalledTimes(1);
        const { rows } = await (query.mock.results[0].value as unknown as Promise<{ rows: { id: string }[] }>);
        expect(rows.map((r) => r.id)).toEqual(ids);
      }
    } finally {
      client.release();
    }
  });

  it('returns only real cycles, in the same order, on a larger graph written forwards and backwards', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `svc-${String(i).padStart(2, '0')}`);
    const byName = await createServices(names);
    const ids = names.map((n) => byName[n]);
    // Each service depends on the ones 1, 5 and 7 places on: many overlapping cycles.
    const edges = ids.flatMap((id, i) => [1, 5, 7].map((step) => [id, ids[(i + step) % ids.length]] as [string, string]));

    const answers = [];
    for (const order of [edges, [...edges].reverse()]) {
      await pool.query('DELETE FROM service_dependencies WHERE organization_id = $1', [caller.orgId]);
      for (const [source, target] of order) await insertRow(source, target);
      answers.push((await request('GET', '/cycles')).body.data as Cycle[]);
    }

    expect(answers[0].length).toBeGreaterThan(1);
    expect(answers[1]).toEqual(answers[0]);
    for (const found of answers[0]) expectRealCycle(found, edges);
  });

  it('says one was found without a total, and says so when there is none', async () => {
    const { a, b, c } = await createServices(['a', 'b', 'c'] as const);
    await insertRow(a, b);
    await insertRow(a, c);
    await insertRow(b, c);
    const none = await request('GET', '/cycles');
    expect(none.body).toEqual({ success: true, data: [], message: 'No circular dependencies detected' });

    await insertRow(b, a);
    const found = await request('GET', '/cycles');
    expect(found.body.data).toHaveLength(1);
    expect(found.body.message).toBe('Circular dependency found');
  });
});

describe('GET /impact/:serviceId', () => {
  it('counts a service linked by several dependency types once, and still lists each dependency', async () => {
    const { api, web, worker, db } = await createServices(['api', 'web', 'worker', 'db'] as const);
    await insertRow(web, api, 'runtime', { critical: true });
    await insertRow(web, api, 'data');
    await insertRow(web, api, 'shared-lib');
    await insertRow(worker, api, 'runtime');
    await insertRow(api, db, 'data');
    await insertRow(api, db, 'deployment');

    const { status, body } = await request('GET', `/impact/${api}`);

    expect(status).toBe(200);
    expect(body.data).toMatchObject({ total_downstream: 2, total_affected_if_fails: 2, total_upstream: 1, critical_path: true });
    const listed = (rows: any[]) => rows.map((r) => `${r.name}:${r.dependency_type}:${r.is_critical}`).sort();
    expect(listed(body.data.downstream_dependencies)).toEqual([
      'web:data:false', 'web:runtime:true', 'web:shared-lib:false', 'worker:runtime:false',
    ]);
    expect(listed(body.data.upstream_dependencies)).toEqual(['db:data:false', 'db:deployment:false']);
  });

  it('two services sharing a name are two services', async () => {
    const { api } = await createServices(['api'] as const);
    const first = await createServices(['web'] as const);
    const second = await createServices(['web'] as const);
    await insertRow(first.web, api);
    await insertRow(second.web, api);

    expect((await request('GET', `/impact/${api}`)).body.data.total_affected_if_fails).toBe(2);
  });

  it('stays direct: a dependent of a dependent is not counted, and every type qualifies', async () => {
    const { api, web, edge, d1, d2, d3 } = await createServices(['api', 'web', 'edge', 'd1', 'd2', 'd3'] as const);
    await insertRow(edge, web); // edge -> web -> api
    await insertRow(web, api, 'runtime');
    await insertRow(d1, api, 'data');
    await insertRow(d2, api, 'deployment');
    await insertRow(d3, api, 'shared-lib');

    const { data } = (await request('GET', `/impact/${api}`)).body;
    expect(data.total_affected_if_fails).toBe(4);
    expect(data.downstream_dependencies.map((d: any) => d.name).sort()).toEqual(['d1', 'd2', 'd3', 'web']);
    expect((await request('GET', `/impact/${edge}`)).body.data.total_affected_if_fails).toBe(0);
  });
});

describe('POST / with a dependency that already exists', () => {
  const uniqueViolation = (constraint: string) =>
    Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), { code: '23505', constraint });
  const conflict = { status: 409, body: { success: false, error: DUPLICATE_MESSAGE, message: DUPLICATE_MESSAGE } };

  it('answers 409 with a fixed message and nothing else, and writes nothing', async () => {
    const { a, b } = await createServices(['a', 'b'] as const);
    expect((await add(a, b, 'runtime', 'first')).status).toBe(201);
    // Not a stub: the real create runs, and is only watched for what it rejects with.
    const create = jest.spyOn(DependenciesRepository.prototype, 'create');

    expect(await add(a, b, 'runtime', 'second')).toEqual(conflict);

    await expect(create.mock.results[0].value).rejects.toMatchObject({
      code: '23505',
      constraint: 'service_dependencies_organization_id_source_service_id_targ_key',
    });
    expect((await request('GET', '')).body.data.map((d: any) => d.description)).toEqual(['first']);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('two requests at once: one is created, the other is the 409', async () => {
    const { a, b } = await createServices(['a', 'b'] as const);
    const statuses = (await Promise.all([add(a, b), add(a, b)])).map((r) => r.status);
    expect(statuses.sort()).toEqual([201, 409]);
    expect(await rowCount()).toBe(1);
  });

  it('another type or the opposite direction is not a duplicate', async () => {
    const { a, b } = await createServices(['a', 'b'] as const);
    for (const [source, target, type] of [[a, b, 'runtime'], [a, b, 'data'], [b, a, 'runtime']]) {
      expect((await add(source, target, type)).status).toBe(201);
    }
    expect(await rowCount()).toBe(3);
  });

  it('is recognised under the older index name too', async () => {
    const { a, b } = await createServices(['a', 'b'] as const);
    jest.spyOn(DependenciesRepository.prototype, 'create').mockRejectedValueOnce(uniqueViolation('idx_service_dependencies_unique'));
    expect(await add(a, b)).toEqual(conflict);
  });

  it.each([
    ['a unique violation on another constraint', uniqueViolation('service_dependencies_pkey')],
    ['a unique violation naming no constraint', Object.assign(new Error('duplicate'), { code: '23505' })],
    ['another database error', Object.assign(new Error('deadlock detected'), { code: '40P01' })],
  ])('%s is still the generic 500', async (_label, error) => {
    const { a, b } = await createServices(['a', 'b'] as const);
    jest.spyOn(DependenciesRepository.prototype, 'create').mockRejectedValueOnce(error);
    expect(await add(a, b)).toEqual({ status: 500, body: { success: false, error: 'Failed to create dependency', code: 'DEPENDENCY_NOT_SAVED' } });
  });

  it('the other answers of POST are unchanged, and a PUT into a duplicate is the same 409', async () => {
    const { a, b } = await createServices(['a', 'b'] as const);
    expect(await add(a, a)).toEqual({ status: 400, body: { success: false, error: "A service can't depend on itself." } });
    expect((await add(a, b, 'bogus')).status).toBe(400);
    expect(await add(a, randomUUID())).toEqual({ status: 404, body: { success: false, error: 'Service not found' } });

    await add(a, b, 'runtime');
    const { id } = (await add(a, b, 'data')).body.data;
    expect(await request('PUT', `/${id}`, { dependency_type: 'runtime' }))
      .toEqual(conflict);
    expect((await request('GET', `/${id}`)).body.data.dependency_type).toBe('data');
  });
});

describe('descriptions are stored in the input sanitizer\'s encoding and returned as stored', () => {
  // [typed, stored]. Shared shape with lib/utils/__tests__/sanitized-text.test.ts.
  const CASES: [string, string][] = [
    ['Auth/JWT', 'Auth&#x2F;JWT'],
    [`O'Brien's "main" path`, 'O&#x27;Brien&#x27;s &quot;main&quot; path'],
    ['a < b > c', 'a &lt; b &gt; c'],
    ['<script>alert("x")</script>', '&lt;script&gt;alert(&quot;x&quot;)&lt;&#x2F;script&gt;'],
    // "&" is not encoded: entities the user types are stored as typed...
    ['R&D &amp; &#39; &nbsp; &lt', 'R&D &amp; &#39; &nbsp; &lt'],
    // ...so a typed "&lt;" and a typed "<" leave the same value.
    ['&lt;', '&lt;'],
    ['<', '&lt;'],
  ];

  it.each(CASES)('%s', async (typed, stored) => {
    const { a, b } = await createServices(['a', 'b'] as const);

    const created = await add(a, b, 'runtime', typed);
    expect(created.status).toBe(201);
    expect(created.body.data.description).toBe(stored);

    const { rows } = await pool.query('SELECT description FROM service_dependencies WHERE organization_id = $1', [caller.orgId]);
    expect(rows).toEqual([{ description: stored }]);
    expect((await request('GET', '')).body.data[0].description).toBe(stored);
    expect((await request('GET', '/graph')).body.data.edges[0].data.description).toBe(stored);

    // Saving the stored value again does not encode it a second time.
    const saved = await request('PUT', `/${created.body.data.id}`, { description: stored });
    expect(saved.body.data.description).toBe(stored);
  });
});
