/**
 * Tenant ownership is explicit in the SQL for the webhook deployment
 * de-dupe, the team -> services list, dependency creation, the dependency
 * list, impact analysis, and deployment creation -- none of them leans on
 * RLS alone.
 *
 * Every query here runs through the shared pool with NO tenant tag, as a
 * role RLS cannot filter (see the precondition test, which fails the suite
 * otherwise). RLS therefore contributes nothing: each isolation assertion
 * can only pass because of the organization predicate in the statement
 * itself. Two organizations deliberately share the same candidate
 * identifiers (metadata value, team id) or reference each other's services.
 */
import { randomUUID } from 'crypto';
import { Request, Response } from 'express';
import { pool } from '../../config/database';
import { DeploymentsRepository } from '../deployments.repository';
import { TeamsRepository } from '../teams.repository';
import { DependenciesRepository } from '../dependencies.repository';
import { DeploymentsController } from '../../controllers/deployments.controller';
import { DependenciesController } from '../../controllers/dependencies.controller';
import { TeamsController } from '../../controllers/teams.controller';
import { readComputeOptimizerReadiness, readComputeOptimizerReadinessOrNull } from '../aws-connection-checks.repository';
import { storedReadiness } from '../../services/compute-optimizer-readiness';
import { ensureSharedFixtureTable } from '../../routes/__tests__/shared-fixture-tables';

// Listeners issue their own fire-and-forget queries; irrelevant here.
jest.mock('../../services/onboardingEvents', () => ({ emitOnboardingEvent: jest.fn() }));

const deploymentsRepository = new DeploymentsRepository();
const teamsRepository = new TeamsRepository();
const dependenciesRepository = new DependenciesRepository();
const deploymentsController = new DeploymentsController();
const dependenciesController = new DependenciesController();
const teamsController = new TeamsController();

const createdOrgIds: string[] = [];
const createdUserIds: string[] = [];

function uniqueSuffix(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function insertOrg(): Promise<string> {
  const suffix = uniqueSuffix();
  const { rows } = await pool.query(
    `INSERT INTO organizations (name, slug, display_name, subscription_tier, subscription_status)
     VALUES ($1, $2, $3, 'free', 'free')
     RETURNING id`,
    [`Predicates Org ${suffix}`, `predicates-org-${suffix}`, `Predicates Org ${suffix}`]
  );
  createdOrgIds.push(rows[0].id);
  return rows[0].id as string;
}

async function insertUser(): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, full_name) VALUES ($1, 'x', 'Predicates User') RETURNING id`,
    [`predicates-${uniqueSuffix()}@example.test`]
  );
  createdUserIds.push(rows[0].id);
  return rows[0].id as string;
}

async function insertTeam(organizationId: string): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO teams (name, owner, organization_id) VALUES ($1, 'owner@example.test', $2) RETURNING id`,
    [`predicates-team-${uniqueSuffix()}`, organizationId]
  );
  return rows[0].id as string;
}

async function insertService(organizationId: string, teamId: string | null = null): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO services (name, template, owner, status, organization_id, team_id)
     VALUES ($1, 'api', 'owner@example.test', 'active', $2, $3)
     RETURNING id`,
    [`predicates-service-${uniqueSuffix()}`, organizationId, teamId]
  );
  return rows[0].id as string;
}

async function insertDeploymentRow(organizationId: string, serviceId: string, metadata: Record<string, unknown>): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO deployments (service_id, environment, aws_region, status, deployed_by, metadata, organization_id)
     VALUES ($1, 'production', 'us-east-1', 'success', 'github-actions', $2, $3)
     RETURNING id`,
    [serviceId, JSON.stringify(metadata), organizationId]
  );
  return rows[0].id as string;
}

/** Shaped like a request that already passed `authenticate` for organizationId. */
function mockReqRes(organizationId: string, body: any = {}, params: any = {}) {
  const req = {
    user: { userId: randomUUID(), email: 'admin@example.test', organizationId, role: 'admin' },
    organizationId,
    body,
    params,
    query: {},
    app: { get: () => undefined },
    get: () => undefined,
  } as unknown as Request;

  const json = jest.fn();
  const status = jest.fn();
  const res = { json, status } as unknown as Response;
  status.mockReturnValue(res);

  return { req, res, json, status };
}

async function countRows(sql: string, params: unknown[]): Promise<number> {
  const { rows } = await pool.query(sql, params);
  return parseInt(rows[0].count, 10);
}

let errorSpy: jest.SpyInstance;

beforeEach(() => {
  errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
});

afterAll(async () => {
  if (createdOrgIds.length > 0) {
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [createdOrgIds]);
  }
  await pool.query('DELETE FROM users WHERE id = ANY($1)', [createdUserIds]);
  await pool.end();
});

describe('precondition: RLS cannot be what makes these tests pass', () => {
  it('the connecting role bypasses RLS on every table involved and the connection carries no tenant tag', async () => {
    const { rows } = await pool.query(
      `SELECT c.relname,
              (r.rolsuper OR r.rolbypassrls OR c.relowner = r.oid) AND NOT c.relforcerowsecurity AS rls_cannot_filter,
              COALESCE(current_setting('app.current_organization_id', true), '') AS tenant_tag
       FROM pg_roles r, pg_class c
       WHERE r.rolname = current_user
         AND c.relnamespace = 'public'::regnamespace
         AND c.relname IN ('deployments', 'services', 'teams', 'service_dependencies')
       ORDER BY c.relname`
    );
    expect(rows.map(r => r.relname)).toEqual(['deployments', 'service_dependencies', 'services', 'teams']);
    for (const row of rows) {
      expect(row).toEqual({ relname: row.relname, rls_cannot_filter: true, tenant_tag: '' });
    }
  });
});

describe('DeploymentsRepository.findByMetadataField (webhook de-dupe)', () => {
  it('returns only the given organization\'s deployment when two organizations hold the same metadata value', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const orgC = await insertOrg();
    const jobId = `job-${uniqueSuffix()}`;
    const deploymentA = await insertDeploymentRow(orgA, await insertService(orgA), { github_job_id: jobId });
    const deploymentB = await insertDeploymentRow(orgB, await insertService(orgB), { github_job_id: jobId });

    const foundForA = await deploymentsRepository.findByMetadataField('github_job_id', jobId, orgA);
    const foundForB = await deploymentsRepository.findByMetadataField('github_job_id', jobId, orgB);

    expect(foundForA).toEqual(expect.objectContaining({ id: deploymentA, organization_id: orgA }));
    expect(foundForB).toEqual(expect.objectContaining({ id: deploymentB, organization_id: orgB }));
    // The same value recorded only by other organizations is not a match.
    expect(await deploymentsRepository.findByMetadataField('github_job_id', jobId, orgC)).toBeNull();
  });

  it('keeps the metadata lookup semantics: a different value or key does not match', async () => {
    const orgA = await insertOrg();
    const jobId = `job-${uniqueSuffix()}`;
    await insertDeploymentRow(orgA, await insertService(orgA), { github_job_id: jobId });

    expect(await deploymentsRepository.findByMetadataField('github_job_id', `${jobId}-other`, orgA)).toBeNull();
    expect(await deploymentsRepository.findByMetadataField('github_run_id', jobId, orgA)).toBeNull();
  });
});

describe('team services', () => {
  it('returns the organization\'s own services for the team, newest first, and never another organization\'s service carrying the same team id', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const teamA = await insertTeam(orgA);
    const older = await insertService(orgA, teamA);
    await pool.query(`UPDATE services SET created_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [older]);
    const newer = await insertService(orgA, teamA);
    await insertService(orgA); // same org, no team
    const foreign = await insertService(orgB, teamA); // another org pointing at org A's team

    const services = await teamsRepository.findServicesByTeamId(teamA, orgA);
    expect(services.map(s => s.id)).toEqual([newer, older]);
    expect(services.map(s => s.id)).not.toContain(foreign);

    const { req, res, json, status } = mockReqRes(orgA, {}, { id: teamA });
    await teamsController.getTeamServices(req, res);
    expect(status).not.toHaveBeenCalled();
    expect(json).toHaveBeenCalledTimes(1);
    const body = json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data.map((s: any) => s.id)).toEqual([newer, older]);
  });

  it('still answers 404 for a team that belongs to another organization', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const teamB = await insertTeam(orgB);
    await insertService(orgB, teamB);

    const { req, res, json, status } = mockReqRes(orgA, {}, { id: teamB });
    await teamsController.getTeamServices(req, res);
    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({ success: false, error: 'Team not found' });
  });
});

describe('dependency creation requires both services to belong to the organization', () => {
  async function create(organizationId: string, source: string, target: string) {
    const { req, res, json, status } = mockReqRes(organizationId, {
      source_service_id: source,
      target_service_id: target,
      dependency_type: 'runtime',
      description: 'calls',
      is_critical: true,
      metadata: { port: 443 },
    });
    // The audit record names a real user (audit_logs.user_id references users).
    req.user!.userId = await insertUser();
    await dependenciesController.create(req, res, jest.fn());
    return { json, status };
  }

  function dependencyCount(source: string, target: string): Promise<number> {
    return countRows(
      'SELECT COUNT(*) FROM service_dependencies WHERE source_service_id = $1 AND target_service_id = $2',
      [source, target]
    );
  }

  it('source and target in the same organization: created exactly as before', async () => {
    const orgA = await insertOrg();
    const source = await insertService(orgA);
    const target = await insertService(orgA);

    const { json, status } = await create(orgA, source, target);

    expect(status).toHaveBeenCalledWith(201);
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: 'Dependency created successfully',
      data: expect.objectContaining({
        organization_id: orgA,
        source_service_id: source,
        target_service_id: target,
        dependency_type: 'runtime',
        description: 'calls',
        is_critical: true,
        metadata: { port: 443 },
        created_by: 'admin@example.test',
      }),
    });
    expect(await dependencyCount(source, target)).toBe(1);
  });

  it.each([
    ['foreign source, own target', true, false],
    ['own source, foreign target', false, true],
    ['both foreign', true, true],
  ])('%s: rejected and nothing is written', async (_label, foreignSource, foreignTarget) => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const source = await insertService(foreignSource ? orgB : orgA);
    const target = await insertService(foreignTarget ? orgB : orgA);

    const { json, status } = await create(orgA, source, target);

    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({ success: false, error: 'Service not found' });
    expect(await dependencyCount(source, target)).toBe(0);
    expect(await dependenciesRepository.create(
      { source_service_id: source, target_service_id: target, dependency_type: 'runtime' } as any,
      'admin@example.test',
      orgA,
      { userId: randomUUID(), request: null }
    )).toBeNull();
    expect(await dependencyCount(source, target)).toBe(0);
  });

  it('does not disclose whether a foreign service id exists: same response as an id that exists nowhere', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const own = await insertService(orgA);
    const foreign = await insertService(orgB);

    const withForeign = await create(orgA, own, foreign);
    const withMissing = await create(orgA, own, randomUUID());

    expect(withForeign.status.mock.calls).toEqual(withMissing.status.mock.calls);
    expect(withForeign.json.mock.calls).toEqual(withMissing.json.mock.calls);
    expect(JSON.stringify(withForeign.json.mock.calls)).not.toContain(foreign);
  });

  it('existing rules are unchanged: self-dependency and an unknown type are still 400', async () => {
    const orgA = await insertOrg();
    const own = await insertService(orgA);

    const self = await create(orgA, own, own);
    expect(self.status).toHaveBeenCalledWith(400);
    expect(self.json).toHaveBeenCalledWith({ success: false, error: "A service can't depend on itself." });

    const { req, res, status } = mockReqRes(orgA, {
      source_service_id: own,
      target_service_id: await insertService(orgA),
      dependency_type: 'bogus',
    });
    await dependenciesController.create(req, res, jest.fn());
    expect(status).toHaveBeenCalledWith(400);
  });
});

describe('editing and deleting a dependency name the organization themselves', () => {
  const actor = async () => ({ userId: await insertUser(), request: null });
  const auditCount = (dependencyId: string) => countRows('SELECT COUNT(*) FROM audit_logs WHERE resource_id = $1', [dependencyId]);

  it('another organization\'s dependency is not found, unchanged and unrecorded', async () => {
    const [orgA, orgB] = [await insertOrg(), await insertOrg()];
    const id = await insertDependencyRow(orgA, await insertService(orgA), await insertService(orgA));

    expect(await dependenciesRepository.update(id, orgB, { is_critical: true }, await actor())).toBeNull();
    expect(await dependenciesRepository.delete(id, orgB, await actor())).toBe(false);

    expect(await countRows('SELECT COUNT(*) FROM service_dependencies WHERE id = $1 AND is_critical = false', [id])).toBe(1);
    expect(await auditCount(id)).toBe(0);
  });

  it('the audit record never names another organization\'s service', async () => {
    const [orgA, orgB] = [await insertOrg(), await insertOrg()];
    const own = await insertService(orgA);
    const id = await insertDependencyRow(orgA, own, await insertService(orgB));

    expect(await dependenciesRepository.delete(id, orgA, await actor())).toBe(true);

    const { rows } = await pool.query('SELECT metadata FROM audit_logs WHERE resource_id = $1', [id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ source_service_name: expect.stringMatching(/^predicates-service-/), target_service_name: null });
  });
});

/**
 * Writes a dependency row directly, skipping create()'s ownership check, so a
 * test can hold rows that reference another organization's services -- what
 * data written before that check, or by hand, may contain.
 */
async function insertDependencyRow(organizationId: string, source: string, target: string, isCritical = false): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO service_dependencies (organization_id, source_service_id, target_service_id, dependency_type, is_critical, created_by)
     VALUES ($1, $2, $3, 'runtime', $4, 'seed@example.test')
     RETURNING id`,
    [organizationId, source, target, isCritical]
  );
  return rows[0].id as string;
}

async function serviceName(id: string): Promise<string> {
  const { rows } = await pool.query('SELECT name FROM services WHERE id = $1', [id]);
  return rows[0].name as string;
}

describe('the dependency list is scoped to the organization', () => {
  it('returns only the organization\'s own rows, and never names another organization\'s service', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const sourceA = await insertService(orgA);
    const targetA = await insertService(orgA);
    const sourceB = await insertService(orgB);
    const targetB = await insertService(orgB);
    const own = await insertDependencyRow(orgA, sourceA, targetA, true);
    const foreign = await insertDependencyRow(orgB, sourceB, targetB);
    // Org A's row whose target is org B's service.
    const pointsAway = await insertDependencyRow(orgA, sourceA, targetB);

    const { req, res, json, status } = mockReqRes(orgA);
    await dependenciesController.getAll(req, res, jest.fn());

    expect(status).not.toHaveBeenCalled();
    const body = json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data.map((d: any) => d.id).sort()).toEqual([own, pointsAway].sort());
    expect(body.data.map((d: any) => d.id)).not.toContain(foreign);

    const ownRow = body.data.find((d: any) => d.id === own);
    expect(ownRow).toEqual(expect.objectContaining({
      organization_id: orgA,
      source_service_name: await serviceName(sourceA),
      target_service_name: await serviceName(targetA),
      source_service_status: 'active',
      target_service_status: 'active',
      is_critical: true,
    }));

    const awayRow = body.data.find((d: any) => d.id === pointsAway);
    expect(awayRow.source_service_name).toBe(await serviceName(sourceA));
    expect(awayRow.target_service_name).toBeNull();
    expect(awayRow.target_service_status).toBeNull();
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(await serviceName(sourceB));
    expect(serialized).not.toContain(await serviceName(targetB));
  });
});

describe('impact analysis is scoped to the organization', () => {
  async function impact(organizationId: string, serviceId: string) {
    const { req, res, json, status } = mockReqRes(organizationId, {}, { serviceId });
    await dependenciesController.getImpactAnalysis(req, res, jest.fn());
    return { json, status };
  }

  it('lists only the organization\'s own dependency rows and services in both directions', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const service = await insertService(orgA);
    const upstreamA = await insertService(orgA);
    const downstreamA = await insertService(orgA);
    const foreignB = await insertService(orgB);
    const otherB = await insertService(orgB);

    await insertDependencyRow(orgA, service, upstreamA, true);
    await insertDependencyRow(orgA, downstreamA, service);
    // Org B rows that reference org A's service id.
    await insertDependencyRow(orgB, service, otherB);
    await insertDependencyRow(orgB, otherB, service);
    // Org A rows whose other end is org B's service.
    await insertDependencyRow(orgA, service, foreignB);
    await insertDependencyRow(orgA, foreignB, service);

    const { json, status } = await impact(orgA, service);

    expect(status).not.toHaveBeenCalled();
    const body = json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data).toEqual({
      service_id: service,
      service_name: await serviceName(service),
      upstream_dependencies: [
        { id: upstreamA, name: await serviceName(upstreamA), dependency_type: 'runtime', is_critical: true },
      ],
      downstream_dependencies: [
        { id: downstreamA, name: await serviceName(downstreamA), dependency_type: 'runtime', is_critical: false },
      ],
      total_upstream: 1,
      total_downstream: 1,
      total_affected_if_fails: 1,
      critical_path: true,
    });
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(foreignB);
    expect(serialized).not.toContain(otherB);
  });

  it('another organization\'s service is a 404, the same answer as an id that exists nowhere', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const foreign = await insertService(orgB);
    await insertDependencyRow(orgB, foreign, await insertService(orgB));

    const withForeign = await impact(orgA, foreign);
    const withMissing = await impact(orgA, randomUUID());

    expect(withForeign.status).toHaveBeenCalledWith(404);
    expect(withForeign.json).toHaveBeenCalledWith({ success: false, error: 'Service not found' });
    expect(withForeign.status.mock.calls).toEqual(withMissing.status.mock.calls);
    expect(withForeign.json.mock.calls).toEqual(withMissing.json.mock.calls);
  });
});

describe('a single dependency is scoped to the organization', () => {
  it('names only the organization\'s own services, and another organization\'s dependency id is a 404', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const sourceA = await insertService(orgA);
    const targetB = await insertService(orgB);
    // Org A's row whose target is org B's service.
    const pointsAway = await insertDependencyRow(orgA, sourceA, targetB);
    const foreign = await insertDependencyRow(orgB, targetB, await insertService(orgB));

    const row = await dependenciesRepository.findById(pointsAway, orgA);
    expect(row).toEqual(expect.objectContaining({
      id: pointsAway,
      organization_id: orgA,
      source_service_name: await serviceName(sourceA),
      target_service_name: null,
      target_service_status: null,
    }));
    expect(JSON.stringify(row)).not.toContain(await serviceName(targetB));

    expect(await dependenciesRepository.findById(foreign, orgA)).toBeNull();
    const { req, res, json, status } = mockReqRes(orgA, {}, { id: foreign });
    await dependenciesController.getById(req, res, jest.fn());
    expect(status).toHaveBeenCalledWith(404);
    expect(json).toHaveBeenCalledWith({ success: false, error: 'Dependency not found' });
  });
});

describe('the dependency graph is scoped to the organization', () => {
  it('has only the organization\'s services as nodes and its own rows as edges', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const a1 = await insertService(orgA);
    const a2 = await insertService(orgA);
    const b1 = await insertService(orgB);
    const b2 = await insertService(orgB);
    const own = await insertDependencyRow(orgA, a1, a2, true);
    const foreign = await insertDependencyRow(orgB, b1, b2);

    const { req, res, json, status } = mockReqRes(orgA);
    await dependenciesController.getGraph(req, res, jest.fn());

    expect(status).not.toHaveBeenCalled();
    const body = json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data.nodes.map((n: any) => n.id).sort()).toEqual([a1, a2].sort());
    expect(body.data.nodes.find((n: any) => n.id === a1).data.label).toBe(await serviceName(a1));
    expect(body.data.edges).toEqual([
      expect.objectContaining({ id: own, source: a1, target: a2, data: expect.objectContaining({ is_critical: true }) }),
    ]);
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(foreign);
    expect(serialized).not.toContain(b1);
    expect(serialized).not.toContain(await serviceName(b1));
  });
});

describe('cycle detection is scoped to the organization', () => {
  it('finds the organization\'s own cycle, and never one through or of another organization\'s services', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const a1 = await insertService(orgA);
    const a2 = await insertService(orgA);
    const a3 = await insertService(orgA);
    const b1 = await insertService(orgB);
    const b2 = await insertService(orgB);
    // Org A's own cycle a1 -> a2 -> a1.
    await insertDependencyRow(orgA, a1, a2);
    await insertDependencyRow(orgA, a2, a1);
    // Org A rows that would close a cycle a3 -> b1 -> a3 through org B's service.
    await insertDependencyRow(orgA, a3, b1);
    await insertDependencyRow(orgA, b1, a3);
    // Org B's own cycle.
    await insertDependencyRow(orgB, b1, b2);
    await insertDependencyRow(orgB, b2, b1);

    const { req, res, json, status } = mockReqRes(orgA);
    await dependenciesController.detectCycles(req, res, jest.fn());

    expect(status).not.toHaveBeenCalled();
    const body = json.mock.calls[0][0];
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].cycle.map((s: any) => s.service_id).sort()).toEqual([a1, a2].sort());
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(b1);
    expect(serialized).not.toContain(await serviceName(b1));
    expect(serialized).not.toContain(await serviceName(b2));
  });
});

describe('deployment creation requires the service to belong to the organization', () => {
  function body(serviceId: string | undefined, extra: Record<string, unknown> = {}) {
    return {
      service_id: serviceId,
      environment: 'production',
      aws_region: 'us-east-1',
      status: 'deploying',
      deployed_by: 'platform-portal',
      ...extra,
    };
  }

  function deploymentCount(serviceId: string): Promise<number> {
    return countRows('SELECT COUNT(*) FROM deployments WHERE service_id = $1', [serviceId]);
  }

  it('a service of the same organization: created exactly as before', async () => {
    const orgA = await insertOrg();
    const service = await insertService(orgA);

    const { req, res, json, status } = mockReqRes(orgA, body(service, { metadata: { ref: 'abc' }, resources: { version: '1.2.3' } }));
    await deploymentsController.create(req, res);

    expect(status).toHaveBeenCalledWith(201);
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: 'Deployment created successfully',
      data: expect.objectContaining({
        service_id: service,
        organization_id: orgA,
        environment: 'production',
        aws_region: 'us-east-1',
        status: 'deploying',
        deployed_by: 'platform-portal',
        // No cost was given: stored as not recorded, never as 0.00.
        cost_estimate: null,
        metadata: { ref: 'abc' },
        resources: { version: '1.2.3' },
        deployed_at: expect.any(Date),
      }),
    });
    expect(await deploymentCount(service)).toBe(1);
  });

  it('another organization\'s service: rejected, nothing written, and indistinguishable from an id that exists nowhere', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const foreign = await insertService(orgB);

    const withForeign = mockReqRes(orgA, body(foreign));
    await deploymentsController.create(withForeign.req, withForeign.res);
    const withMissing = mockReqRes(orgA, body(randomUUID()));
    await deploymentsController.create(withMissing.req, withMissing.res);

    // D2-D5: was 404 "Service not found"; now the same 400 the route gives an unknown service.
    expect(withForeign.status).toHaveBeenCalledWith(400);
    expect(withForeign.json).toHaveBeenCalledWith({ success: false, error: 'Choose an existing service.' });
    expect(withForeign.status.mock.calls).toEqual(withMissing.status.mock.calls);
    expect(withForeign.json.mock.calls).toEqual(withMissing.json.mock.calls);
    expect(await deploymentCount(foreign)).toBe(0);

    expect(await deploymentsRepository.create({ ...body(foreign), organization_id: orgA } as any)).toBeNull();
    expect(await deploymentCount(foreign)).toBe(0);
  });

  it('an organization id in the request body is ignored: it cannot be used to attach to, or write into, another organization', async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const foreign = await insertService(orgB);
    const own = await insertService(orgA);

    const attack = mockReqRes(orgA, body(foreign, { organization_id: orgB }));
    await deploymentsController.create(attack.req, attack.res);
    expect(attack.status).toHaveBeenCalledWith(400); // D2-D5: was 404
    expect(await deploymentCount(foreign)).toBe(0);

    const mislabeled = mockReqRes(orgA, body(own, { organization_id: orgB }));
    await deploymentsController.create(mislabeled.req, mislabeled.res);
    expect(mislabeled.status).toHaveBeenCalledWith(201);
    expect(mislabeled.json.mock.calls[0][0].data.organization_id).toBe(orgA);
  });

  it('a missing service_id is still a 400, as before', async () => {
    const orgA = await insertOrg();

    for (const serviceId of [undefined, null]) {
      const { req, res, json, status } = mockReqRes(orgA, body(serviceId as any));
      await deploymentsController.create(req, res);
      expect(status).toHaveBeenCalledWith(400);
      expect(json).toHaveBeenCalledWith({
        success: false,
        error: 'Missing required fields: service_id, environment, aws_region, status, deployed_by',
      });
    }
  });

  it('the repository keeps an explicit deployed_at and defaults it to now otherwise (webhook path)', async () => {
    const orgA = await insertOrg();
    const service = await insertService(orgA);
    const deployedAt = new Date('2026-01-02T03:04:05.000Z');

    const explicit = await deploymentsRepository.create({ ...body(service), status: 'success', organization_id: orgA, deployed_at: deployedAt } as any);
    const defaulted = await deploymentsRepository.create({ ...body(service), status: 'success', organization_id: orgA } as any);

    expect(new Date(explicit!.deployed_at as any).toISOString()).toBe(deployedAt.toISOString());
    expect(Date.now() - new Date(defaulted!.deployed_at as any).getTime()).toBeLessThan(60_000);
  });
});

/**
 * Compute Optimizer PR-2 fix round (N-6): the readiness read names its organization in the SQL
 * (aws-connection-checks.repository.ts, readComputeOptimizerReadiness), not only through the
 * tenant tag and RLS. aws_connection_checks forces RLS, so its owner is filtered too; only a
 * superuser or a BYPASSRLS role reads it unfiltered, and the precondition requires that here.
 */
describe('the Compute Optimizer readiness read is scoped to the organization', () => {
  const accountRows: string[] = [];
  beforeAll(async () => { await ensureSharedFixtureTable(pool, 'aws_accounts'); });
  afterAll(async () => {
    if (accountRows.length > 0) await pool.query('DELETE FROM aws_accounts WHERE id = ANY($1::uuid[])', [accountRows]);
  });

  it('precondition: the connecting role bypasses the forced RLS of aws_connection_checks and the connection carries no tenant tag', async () => {
    const { rows } = await pool.query(
      `SELECT (r.rolsuper OR r.rolbypassrls) AS bypasses_forced_rls, c.relforcerowsecurity AS forced,
              COALESCE(current_setting('app.current_organization_id', true), '') AS tenant_tag
       FROM pg_roles r, pg_class c
       WHERE r.rolname = current_user AND c.oid = 'public.aws_connection_checks'::regclass`
    );
    expect(rows).toEqual([{ bypasses_forced_rls: true, forced: true, tenant_tag: '' }]);
  });

  /** One connection of `organizationId` with a stored readiness (synthetic; placeholder account ID). */
  async function connectionWithReadiness(organizationId: string, checkedAt: string): Promise<{ rowId: string; readiness: ReturnType<typeof storedReadiness> }> {
    const suffix = uniqueSuffix();
    const { rows } = await pool.query(
      `INSERT INTO aws_accounts (org_id, role_arn, account_id, external_id, region, status, connected_at)
       VALUES ($1, 'arn:aws:iam::123456789012:role/DevControlRole', $2, 'placeholder-external-id', 'us-east-1', 'active', NOW())
       RETURNING id::text AS id`,
      [organizationId, `ph-${suffix}`.slice(0, 32)]
    );
    const rowId = rows[0].id as string;
    accountRows.push(rowId);
    const readiness = storedReadiness({
      outcome: { call: 'succeeded', enrollment: 'active', readiness: 'available', failure: null },
      decision: 'call', roleKey: 'contract:2;sa:1;voa:1;roa:0', at: new Date(checkedAt), trigger: 'scan',
    });
    await pool.query(
      `INSERT INTO aws_connection_checks (aws_account_id, organization_id, last_attempt_at, last_attempt_result, consecutive_role_failures, compute_optimizer_readiness)
       VALUES ($1, $2, NOW(), 'ok', 0, $3::jsonb)`,
      [rowId, organizationId, JSON.stringify(readiness)]
    );
    return { rowId, readiness };
  }

  it("another organization's connection row id reads nothing; each organization reads its own", async () => {
    const orgA = await insertOrg();
    const orgB = await insertOrg();
    const a = await connectionWithReadiness(orgA, '2026-12-14T10:00:00.000Z');
    const b = await connectionWithReadiness(orgB, '2026-12-14T11:00:00.000Z');

    expect(await readComputeOptimizerReadiness(pool, orgA, a.rowId)).toEqual(a.readiness);
    expect(await readComputeOptimizerReadiness(pool, orgB, b.rowId)).toEqual(b.readiness);
    // Only the organization predicate in the statement can make these null (RLS is bypassed, no tenant tag).
    expect(await readComputeOptimizerReadiness(pool, orgB, a.rowId)).toBeNull();
    expect(await readComputeOptimizerReadiness(pool, orgA, b.rowId)).toBeNull();
    expect(await readComputeOptimizerReadinessOrNull(pool, orgB, a.rowId)).toBeNull();
  });
});
