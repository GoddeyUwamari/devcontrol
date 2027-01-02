import { isDeepStrictEqual } from 'util';
import type { PoolClient } from 'pg';
import { workspaceTagSql } from '../config/aws-account-scope';
import { pool } from '../config/database';
import { AuditEventAction, AuditRequestContext, insertAuditEventInTransaction } from '../services/auditEvents.service';
import {
  ServiceDependency,
  CreateDependencyRequest,
  UpdateDependencyRequest,
  DependencyFilters,
  DependencyGraph,
  DependencyGraphNode,
  DependencyGraphEdge,
  ImpactAnalysis,
  CircularDependency,
} from '../types';

/** Who is changing a dependency, for its audit record. */
export interface DependencyActor {
  userId: string;
  request: AuditRequestContext | null;
}

/**
 * COMMIT itself failed: the change and its audit record are either both saved
 * or both not, and the database never said which.
 */
export class DependencyOutcomeUnknownError extends Error {
  constructor(readonly cause: unknown) {
    super('The dependency transaction may or may not have been committed');
    this.name = 'DependencyOutcomeUnknownError';
  }
}

/**
 * Runs `work` in one transaction on a dedicated connection, tagged for
 * `organizationId` until that transaction ends (the tag RLS checks on
 * service_dependencies, services and audit_logs). Any error rolls everything
 * back and is rethrown; an error from COMMIT becomes
 * DependencyOutcomeUnknownError. A connection that could not finish its
 * transaction is destroyed, never reused.
 */
async function inWorkspaceTransaction<T>(organizationId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    let result: T;
    try {
      await client.query('BEGIN');
      await client.query(workspaceTagSql({ local: true }), [organizationId]);
      result = await work(client);
    } catch (error) {
      await client.query('ROLLBACK').catch((rollbackError: Error) => { broken = rollbackError; });
      throw error;
    }
    try {
      await client.query('COMMIT');
    } catch (error) {
      broken = error as Error;
      throw new DependencyOutcomeUnknownError(error);
    }
    return result;
  } finally {
    client.release(broken);
  }
}

type NamedDependency = ServiceDependency & { source_service_name: string | null; target_service_name: string | null };

/**
 * `dependency` with both services' names as they are now. Only this
 * organization's services are named: null for any other.
 */
async function withServiceNames(client: PoolClient, organizationId: string, dependency: ServiceDependency): Promise<NamedDependency> {
  const { rows } = await client.query<{ id: string; name: string }>(
    'SELECT id, name FROM services WHERE id = ANY($1::uuid[]) AND organization_id = $2',
    [[dependency.source_service_id, dependency.target_service_id], organizationId]
  );
  const nameOf = (id: string) => rows.find((row) => row.id === id)?.name ?? null;
  return {
    ...dependency,
    source_service_name: nameOf(dependency.source_service_id),
    target_service_name: nameOf(dependency.target_service_id),
  };
}

/**
 * The dependency, locked until the transaction ends, or null when this
 * organization has none with that id. Two edits of one dependency therefore
 * run one after the other, and the second reads what the first saved. The
 * names are read after the lock is held, so they are current too.
 */
async function lockDependency(client: PoolClient, id: string, organizationId: string): Promise<NamedDependency | null> {
  const { rows } = await client.query<ServiceDependency>(
    'SELECT * FROM service_dependencies WHERE id = $1 AND organization_id = $2 FOR UPDATE',
    [id, organizationId]
  );
  return rows[0] ? withServiceNames(client, organizationId, rows[0]) : null;
}

/**
 * The audit record of one change, in the change's own transaction. The names
 * are stored, so the record stays readable after a service is renamed or
 * deleted.
 */
async function recordDependencyEvent(
  client: PoolClient,
  action: Extract<AuditEventAction, `service_dependency.${string}`>,
  dependency: NamedDependency,
  actor: DependencyActor,
  changes: Record<string, unknown>
): Promise<void> {
  await insertAuditEventInTransaction(client, {
    organizationId: dependency.organization_id,
    actorId: actor.userId,
    action,
    resourceType: 'service_dependency',
    resourceId: dependency.id,
    changes,
    metadata: {
      source_service_id: dependency.source_service_id,
      source_service_name: dependency.source_service_name,
      target_service_id: dependency.target_service_id,
      target_service_name: dependency.target_service_name,
      dependency_type: dependency.dependency_type,
    },
    request: actor.request,
  });
}

/** The fields an edit can change. Never the services: that takes a delete and a new dependency. */
const EDITABLE_FIELDS = ['dependency_type', 'description', 'is_critical', 'metadata'] as const;

/** A field's value as compared and saved: no description is null however it was sent or stored, and an unset critical flag is false. */
function fieldValue(row: UpdateDependencyRequest, field: (typeof EDITABLE_FIELDS)[number]): unknown {
  if (field === 'description') return row.description || null;
  if (field === 'is_critical') return row.is_critical ?? false;
  return row[field] ?? null;
}

const editableValues = (row: ServiceDependency): Record<string, unknown> =>
  Object.fromEntries(EDITABLE_FIELDS.map((field) => [field, fieldValue(row, field)]));

/**
 * Every add, edit and delete made here commits together with its audit record,
 * or not at all.
 *
 * NOT audited (known gap, founder ruling pr3-8): dependencies removed because
 * one of their services was deleted. The database cascades that delete
 * (service_dependencies' foreign keys to services), so none of this code runs
 * and no service_dependency.deleted record is written for them.
 */
export class DependenciesRepository {
  /**
   * Get all dependencies with optional filters
   * Joins with services table to get service names and status -- only this
   * organization's services, so a row pointing elsewhere never names them
   */
  async findAll(organizationId: string, filters?: DependencyFilters): Promise<ServiceDependency[]> {
    let query = `
      SELECT
        sd.*,
        ss.name as source_service_name,
        ts.name as target_service_name,
        ss.status as source_service_status,
        ts.status as target_service_status
      FROM service_dependencies sd
      LEFT JOIN services ss ON sd.source_service_id = ss.id AND ss.organization_id = $1
      LEFT JOIN services ts ON sd.target_service_id = ts.id AND ts.organization_id = $1
      WHERE sd.organization_id = $1
    `;

    const params: any[] = [organizationId];
    let paramCount = 1;

    if (filters?.source_service_id) {
      paramCount++;
      params.push(filters.source_service_id);
      query += ` AND sd.source_service_id = $${paramCount}`;
    }

    if (filters?.target_service_id) {
      paramCount++;
      params.push(filters.target_service_id);
      query += ` AND sd.target_service_id = $${paramCount}`;
    }

    if (filters?.dependency_type) {
      paramCount++;
      params.push(filters.dependency_type);
      query += ` AND sd.dependency_type = $${paramCount}`;
    }

    if (filters?.is_critical !== undefined) {
      paramCount++;
      params.push(filters.is_critical);
      query += ` AND sd.is_critical = $${paramCount}`;
    }

    query += ' ORDER BY sd.created_at DESC';

    const result = await pool.query(query, params);
    return result.rows || [];
  }

  /**
   * Get dependency by ID
   */
  async findById(id: string, organizationId: string): Promise<ServiceDependency | null> {
    const query = `
      SELECT
        sd.*,
        ss.name as source_service_name,
        ts.name as target_service_name,
        ss.status as source_service_status,
        ts.status as target_service_status
      FROM service_dependencies sd
      LEFT JOIN services ss ON sd.source_service_id = ss.id AND ss.organization_id = $2
      LEFT JOIN services ts ON sd.target_service_id = ts.id AND ts.organization_id = $2
      WHERE sd.id = $1 AND sd.organization_id = $2
    `;

    const result = await pool.query(query, [id, organizationId]);
    return result.rows[0] || null;
  }

  /**
   * Create new dependency
   * Inserts only when BOTH services belong to organizationId. The ownership
   * check, a row lock on both services, and the insert are one statement, so
   * neither service can be deleted or moved to another organization in
   * between. Returns null when either service is missing or belongs to
   * another organization; callers must not distinguish those cases to the
   * client. Commits together with its audit record
   * (service_dependency.created).
   */
  async create(
    dependency: CreateDependencyRequest,
    createdBy: string,
    organizationId: string,
    actor: DependencyActor
  ): Promise<ServiceDependency | null> {
    const query = `
      INSERT INTO service_dependencies (
        organization_id,
        source_service_id,
        target_service_id,
        dependency_type,
        description,
        is_critical,
        metadata,
        created_by
      )
      SELECT
        $1::uuid, src.id, tgt.id, $4::varchar, $5::text, $6::boolean, $7::jsonb, $8::varchar
      FROM services src
      JOIN services tgt ON tgt.id = $3::uuid AND tgt.organization_id = $1::uuid
      WHERE src.id = $2::uuid AND src.organization_id = $1::uuid
      FOR SHARE OF src, tgt
      RETURNING *
    `;

    return inWorkspaceTransaction(organizationId, async (client) => {
      const result = await client.query<ServiceDependency>(query, [
        organizationId,
        dependency.source_service_id,
        dependency.target_service_id,
        dependency.dependency_type,
        dependency.description || null,
        dependency.is_critical || false,
        dependency.metadata || {},
        createdBy,
      ]);
      const created = result.rows[0];
      if (!created) return null;

      const named = await withServiceNames(client, organizationId, created);
      await recordDependencyEvent(client, 'service_dependency.created', named, actor, { after: editableValues(created) });
      return created;
    });
  }

  /**
   * Update dependency. Null when this organization has none with that id.
   *
   * Only the fields that differ from the locked row are written, with one
   * audit record (service_dependency.updated) holding their values before and
   * after. When nothing differs nothing is written: no record, and updated_at
   * ("last edited") stays. Of two edits at once the last one saved wins, and
   * both are recorded (founder ruling pr3-9). `changed` says which it was:
   * true only when the row and its record were written (3b-11).
   */
  async update(
    id: string,
    organizationId: string,
    updates: UpdateDependencyRequest,
    actor: DependencyActor
  ): Promise<{ dependency: ServiceDependency; changed: boolean } | null> {
    return inWorkspaceTransaction(organizationId, async (client) => {
      const current = await lockDependency(client, id, organizationId);
      if (!current) return null;

      const changed = EDITABLE_FIELDS.filter(
        (field) => updates[field] !== undefined && !isDeepStrictEqual(fieldValue(updates, field), fieldValue(current, field))
      );
      if (changed.length === 0) return { dependency: current, changed: false };

      const before = Object.fromEntries(changed.map((field) => [field, fieldValue(current, field)]));
      const after = Object.fromEntries(changed.map((field) => [field, fieldValue(updates, field)]));
      // `changed` holds names from EDITABLE_FIELDS only, never request input.
      const result = await client.query<ServiceDependency>(
        `UPDATE service_dependencies
            SET ${changed.map((field, i) => `${field} = $${i + 3}`).join(', ')}, updated_at = NOW()
          WHERE id = $1 AND organization_id = $2
          RETURNING *`,
        [id, organizationId, ...changed.map((field) => after[field])]
      );
      const updated: NamedDependency = {
        ...result.rows[0],
        source_service_name: current.source_service_name,
        target_service_name: current.target_service_name,
      };
      await recordDependencyEvent(client, 'service_dependency.updated', updated, actor, { before, after });
      return { dependency: updated, changed: true };
    });
  }

  /**
   * Delete dependency, with an audit record (service_dependency.deleted) of
   * what was deleted. False when this organization has none with that id.
   */
  async delete(id: string, organizationId: string, actor: DependencyActor): Promise<boolean> {
    return inWorkspaceTransaction(organizationId, async (client) => {
      const current = await lockDependency(client, id, organizationId);
      if (!current) return false;

      await client.query('DELETE FROM service_dependencies WHERE id = $1 AND organization_id = $2', [id, organizationId]);
      await recordDependencyEvent(client, 'service_dependency.deleted', current, actor, {
        before: { ...editableValues(current), created_by: current.created_by, created_at: current.created_at },
      });
      return true;
    });
  }

  /**
   * Get dependency graph (formatted for React Flow)
   * Auto-layout will be done client-side
   */
  async getGraph(organizationId: string): Promise<DependencyGraph> {
    // Get all services and dependencies for this organization
    const servicesQuery = 'SELECT * FROM services WHERE organization_id = $1 ORDER BY name';
    const dependenciesQuery = `
      SELECT * FROM service_dependencies WHERE organization_id = $1
    `;

    const [servicesResult, depsResult] = await Promise.all([
      pool.query(servicesQuery, [organizationId]),
      pool.query(dependenciesQuery, [organizationId]),
    ]);

    const services = servicesResult.rows || [];
    const dependencies = depsResult.rows || [];

    // Create nodes (services)
    // Simple grid layout initially - React Flow with Dagre will re-layout client-side
    const nodes: DependencyGraphNode[] = services.map((service, index) => ({
      id: service.id,
      type: 'default',
      position: {
        x: (index % 5) * 250,
        y: Math.floor(index / 5) * 150,
      },
      data: {
        label: service.name,
        status: service.status,
        owner: service.owner,
        template: service.template,
      },
    }));

    // Create edges (dependencies)
    const edges: DependencyGraphEdge[] = dependencies.map((dep) => ({
      id: dep.id,
      source: dep.source_service_id,
      target: dep.target_service_id,
      type: dep.is_critical ? 'step' : 'smoothstep',
      label: dep.dependency_type,
      animated: dep.is_critical,
      data: {
        dependency_type: dep.dependency_type,
        is_critical: dep.is_critical,
        description: dep.description,
      },
    }));

    return { nodes, edges };
  }

  /**
   * Get impact analysis for a service
   * Shows what depends on it (downstream) and what it depends on (upstream)
   */
  async getImpactAnalysis(serviceId: string, organizationId: string): Promise<ImpactAnalysis> {
    // Get service info
    const serviceResult = await pool.query(
      'SELECT id, name FROM services WHERE id = $1 AND organization_id = $2',
      [serviceId, organizationId]
    );

    if (serviceResult.rows.length === 0) {
      throw new Error('Service not found');
    }

    const service = serviceResult.rows[0];

    // Get upstream (what this service depends on). Both the dependency row
    // and the service on the other end must belong to this organization.
    const upstreamQuery = `
      SELECT
        s.id,
        s.name,
        sd.dependency_type,
        sd.is_critical
      FROM service_dependencies sd
      JOIN services s ON sd.target_service_id = s.id AND s.organization_id = $2
      WHERE sd.source_service_id = $1 AND sd.organization_id = $2
    `;

    // Get downstream (what depends on this service), scoped the same way
    const downstreamQuery = `
      SELECT
        s.id,
        s.name,
        sd.dependency_type,
        sd.is_critical
      FROM service_dependencies sd
      JOIN services s ON sd.source_service_id = s.id AND s.organization_id = $2
      WHERE sd.target_service_id = $1 AND sd.organization_id = $2
    `;

    const [upstreamResult, downstreamResult] = await Promise.all([
      pool.query(upstreamQuery, [serviceId, organizationId]),
      pool.query(downstreamQuery, [serviceId, organizationId]),
    ]);

    const upstream = upstreamResult.rows;
    const downstream = downstreamResult.rows;

    // Check if on critical path (has critical dependencies)
    const criticalPath = upstream.some((d) => d.is_critical) ||
                        downstream.some((d) => d.is_critical);

    // There is one row per dependency, and two services can be linked by
    // several dependency types: the totals count services, not rows.
    const countServices = (rows: { id: string }[]) => new Set(rows.map((row) => row.id)).size;
    const downstreamServices = countServices(downstream);

    return {
      service_id: service.id,
      service_name: service.name,
      upstream_dependencies: upstream,
      downstream_dependencies: downstream,
      total_upstream: countServices(upstream),
      total_downstream: downstreamServices,
      total_affected_if_fails: downstreamServices,
      critical_path: criticalPath,
    };
  }

  /**
   * Detect circular dependencies using one depth-first search
   *
   * Returns at least one cycle when the graph has any, and an empty list only
   * when it has none. Each returned cycle is real: every service in it depends
   * on the next one, and the last depends on the first.
   *
   * It does NOT return every cycle: the search visits each service once, and
   * of several cycles through the same set of services it keeps one. Never
   * present the length of this list as the number of cycles.
   *
   * The search follows the rows in query order, so the ORDER BY decides which
   * cycles are returned: the same dependencies always give the same ones.
   */
  async detectCircularDependencies(organizationId: string): Promise<CircularDependency[]> {
    // Get all dependencies for this organization
    const query = `
      SELECT
        sd.id,
        sd.source_service_id,
        sd.target_service_id,
        ss.name as source_name,
        ts.name as target_name
      FROM service_dependencies sd
      JOIN services ss ON sd.source_service_id = ss.id AND ss.organization_id = $1
      JOIN services ts ON sd.target_service_id = ts.id AND ts.organization_id = $1
      WHERE sd.organization_id = $1
      ORDER BY sd.source_service_id, sd.target_service_id, sd.id
    `;

    const result = await pool.query(query, [organizationId]);
    const dependencies = result.rows || [];

    // Build adjacency list
    const graph: Map<string, string[]> = new Map();
    const serviceNames: Map<string, string> = new Map();

    dependencies.forEach((dep) => {
      if (!graph.has(dep.source_service_id)) {
        graph.set(dep.source_service_id, []);
      }
      graph.get(dep.source_service_id)!.push(dep.target_service_id);

      serviceNames.set(dep.source_service_id, dep.source_name);
      serviceNames.set(dep.target_service_id, dep.target_name);
    });

    // DFS to find cycles
    const cycles: CircularDependency[] = [];
    const visited = new Set<string>();
    const recStack = new Set<string>();
    const path: string[] = [];

    const dfs = (node: string) => {
      visited.add(node);
      recStack.add(node);
      path.push(node);

      const neighbors = graph.get(node) || [];
      for (const neighbor of neighbors) {
        if (!visited.has(neighbor)) {
          dfs(neighbor);
        } else if (recStack.has(neighbor)) {
          // Cycle detected
          const cycleStartIndex = path.indexOf(neighbor);
          const cycle = path.slice(cycleStartIndex);

          // Build human-readable path
          const pathParts = cycle.map((id) => serviceNames.get(id) || id);
          const cyclePath = pathParts.join(' → ') + ` → ${serviceNames.get(neighbor)}`;

          // Avoid duplicate cycles (same cycle in different order)
          const cycleKey = [...cycle].sort().join(',');
          const isDuplicate = cycles.some(c => {
            const existingKey = c.cycle.map(s => s.service_id).sort().join(',');
            return existingKey === cycleKey;
          });

          if (!isDuplicate) {
            cycles.push({
              cycle: cycle.map((id) => ({
                service_id: id,
                service_name: serviceNames.get(id) || id,
              })),
              path: cyclePath,
              dependency_ids: [],
              severity: 'error',
            });
          }
        }
      }

      path.pop();
      recStack.delete(node);
    };

    // Run DFS from each unvisited node
    for (const node of graph.keys()) {
      if (!visited.has(node)) {
        dfs(node);
      }
    }

    return cycles;
  }
}
