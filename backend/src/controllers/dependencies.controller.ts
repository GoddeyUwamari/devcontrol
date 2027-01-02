import { Request, Response, NextFunction } from 'express';
import { DependenciesRepository, DependencyActor, DependencyOutcomeUnknownError } from '../repositories/dependencies.repository';
import { auditRequestContext } from '../services/auditEvents.service';
import {
  CreateDependencyRequest,
  UpdateDependencyRequest,
  DependencyFilters,
  ServiceDependencyType,
  ApiResponse,
} from '../types';
import { NotFoundError, ValidationError } from '../utils/errors';

const repository = new DependenciesRepository();

// PROVISIONAL wording, until the copy in the redesign mock is locked. This is
// the only place it is written; the page shows the API's text as it is.
const DUPLICATE_DEPENDENCY_MESSAGE = 'This dependency already exists.';

// The (source, target, type) uniqueness rule under either of its names: the
// constraint from database/migrations-admin/006 (PostgreSQL shortens the
// generated name to 63 characters) and the index from the older
// migrations/010, which defines the same table.
const DUPLICATE_DEPENDENCY_CONSTRAINTS = new Set([
  'service_dependencies_organization_id_source_service_id_targ_key',
  'idx_service_dependencies_unique',
]);

// Only the unique violation on that rule. Every other database error,
// including a unique violation on any other constraint, is left to the
// caller's generic handling.
function isDuplicateDependency(error: unknown): boolean {
  const { code, constraint } = (error ?? {}) as { code?: unknown; constraint?: unknown };
  return code === '23505' && typeof constraint === 'string' && DUPLICATE_DEPENDENCY_CONSTRAINTS.has(constraint);
}

/** The one answer to a duplicate, whether it was added or an edit would make it. */
function sendDuplicate(res: Response): void {
  res.status(409).json({
    success: false,
    error: DUPLICATE_DEPENDENCY_MESSAGE,
    message: DUPLICATE_DEPENDENCY_MESSAGE,
  });
}

/**
 * For a write that failed on the server: whether the dependency is certainly
 * as it was (rolled back, or never started), or the database never confirmed
 * the outcome. The fixed text beside it says neither.
 */
function writeFailureCode(error: unknown): 'DEPENDENCY_NOT_SAVED' | 'DEPENDENCY_OUTCOME_UNKNOWN' {
  return error instanceof DependencyOutcomeUnknownError ? 'DEPENDENCY_OUTCOME_UNKNOWN' : 'DEPENDENCY_NOT_SAVED';
}

const DEPENDENCY_TYPES: readonly ServiceDependencyType[] = ['runtime', 'data', 'deployment', 'shared-lib'];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_RE.test(value);

/**
 * The list's filters, checked. One that is sent but can't be read is refused
 * by name, never ignored: ignoring it would list more than was asked for.
 */
function parseFilters(query: Request['query']): DependencyFilters {
  const { source_service_id, target_service_id, dependency_type, is_critical } = query;
  for (const [name, value] of Object.entries({ source_service_id, target_service_id })) {
    if (value !== undefined && !isUuid(value)) throw new ValidationError(`Invalid ${name}. Must be a service ID`);
  }
  if (dependency_type !== undefined && !DEPENDENCY_TYPES.includes(dependency_type as ServiceDependencyType)) {
    throw new ValidationError(`Invalid dependency_type. Must be one of: ${DEPENDENCY_TYPES.join(', ')}`);
  }
  if (is_critical !== undefined && is_critical !== 'true' && is_critical !== 'false') {
    throw new ValidationError('Invalid is_critical. Must be true or false');
  }
  return {
    source_service_id: source_service_id as string | undefined,
    target_service_id: target_service_id as string | undefined,
    dependency_type: dependency_type as string | undefined,
    is_critical: is_critical === undefined ? undefined : is_critical === 'true',
  };
}

function actorOf(req: Request): DependencyActor {
  return { userId: req.user!.userId, request: auditRequestContext(req) };
}

/**
 * The fields of an edit that may change, checked. Everything else in the body
 * is ignored, the two services included: they never change.
 */
function parseUpdates(body: any): UpdateDependencyRequest {
  const { dependency_type, description, is_critical, metadata } = body ?? {};
  if (dependency_type !== undefined && !DEPENDENCY_TYPES.includes(dependency_type)) {
    throw new ValidationError(`Invalid dependency type. Must be one of: ${DEPENDENCY_TYPES.join(', ')}`);
  }
  if (description !== undefined && description !== null && typeof description !== 'string') {
    throw new ValidationError('Description must be text');
  }
  if (is_critical !== undefined && typeof is_critical !== 'boolean') {
    throw new ValidationError('Critical must be true or false');
  }
  if (metadata !== undefined && metadata !== null && (typeof metadata !== 'object' || Array.isArray(metadata))) {
    throw new ValidationError('Metadata must be an object');
  }
  return { dependency_type, description, is_critical, metadata };
}

export class DependenciesController {
  /**
   * GET /api/dependencies
   * Get all dependencies with optional filters
   */
  async getAll(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const organizationId = (req as any).user?.organizationId;

      if (!organizationId) {
        res.status(401).json({
          success: false,
          error: 'Organization ID not found',
        });
        return;
      }

      const filters = parseFilters(req.query);
      const dependencies = await repository.findAll(organizationId, filters);

      const response: ApiResponse = {
        success: true,
        data: dependencies || [],
        total: dependencies?.length || 0,
      };

      res.json(response);
    } catch (error) {
      if (error instanceof ValidationError) {
        res.status(400).json({
          success: false,
          error: error.message,
        });
        return;
      }
      console.error('Error fetching dependencies:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch dependencies',
      });
    }
  }

  /**
   * GET /api/dependencies/:id
   * Get dependency by ID
   */
  async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      const organizationId = (req as any).user?.organizationId;
      const dependency = isUuid(id) ? await repository.findById(id, organizationId) : null;

      if (!dependency) {
        throw new NotFoundError('Dependency');
      }

      const response: ApiResponse = {
        success: true,
        data: dependency,
      };

      res.json(response);
    } catch (error) {
      if (error instanceof NotFoundError) {
        res.status(404).json({
          success: false,
          error: error.message,
        });
      } else {
        console.error('Error fetching dependency:', error);
        res.status(500).json({
          success: false,
          error: 'Failed to fetch dependency',
        });
      }
    }
  }

  /**
   * POST /api/dependencies
   * Create new dependency (Admin+ only)
   */
  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const dependencyData: CreateDependencyRequest = req.body;

      // Validation
      if (!dependencyData.source_service_id || !dependencyData.target_service_id) {
        throw new ValidationError('Source and target service IDs are required');
      }

      // An id is the same service in any letter case.
      if (String(dependencyData.source_service_id).toLowerCase() === String(dependencyData.target_service_id).toLowerCase()) {
        throw new ValidationError("A service can't depend on itself.");
      }

      if (!DEPENDENCY_TYPES.includes(dependencyData.dependency_type)) {
        throw new ValidationError(`Invalid dependency type. Must be one of: ${DEPENDENCY_TYPES.join(', ')}`);
      }

      const createdBy = (req as any).user?.email || 'system';
      const organizationId = (req as any).organizationId!;

      // An id that is no UUID is no service: the same answer as a missing one.
      const dependency = isUuid(dependencyData.source_service_id) && isUuid(dependencyData.target_service_id)
        ? await repository.create(dependencyData, createdBy, organizationId, actorOf(req))
        : null;

      if (!dependency) {
        // Same answer whether a service doesn't exist or belongs to another
        // organization.
        res.status(404).json({
          success: false,
          error: 'Service not found',
        });
        return;
      }

      const response: ApiResponse = {
        success: true,
        data: dependency,
        message: 'Dependency created successfully',
      };

      res.status(201).json(response);
    } catch (error) {
      if (error instanceof ValidationError) {
        res.status(400).json({
          success: false,
          error: error.message,
        });
      } else if (isDuplicateDependency(error)) {
        sendDuplicate(res);
      } else {
        console.error('Error creating dependency:', error);
        res.status(500).json({
          success: false,
          error: 'Failed to create dependency',
          code: writeFailureCode(error),
        });
      }
    }
  }

  /**
   * PUT /api/dependencies/:id
   * Update dependency (Admin+ only)
   */
  async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      // An id that is no UUID is no dependency: the same answer as a missing one.
      if (!isUuid(id)) {
        throw new NotFoundError('Dependency');
      }
      const updates = parseUpdates(req.body);

      const organizationId = (req as any).user?.organizationId;
      const result = await repository.update(id, organizationId, updates, actorOf(req));

      if (!result) {
        throw new NotFoundError('Dependency');
      }

      const response: ApiResponse & { changed: boolean } = {
        success: true,
        data: result.dependency,
        // False: the dependency already had these values, so nothing was written or recorded.
        changed: result.changed,
        message: 'Dependency updated successfully',
      };

      res.json(response);
    } catch (error) {
      if (error instanceof ValidationError) {
        res.status(400).json({
          success: false,
          error: error.message,
        });
      } else if (error instanceof NotFoundError) {
        res.status(404).json({
          success: false,
          error: error.message,
        });
      } else if (isDuplicateDependency(error)) {
        sendDuplicate(res);
      } else {
        console.error('Error updating dependency:', error);
        res.status(500).json({
          success: false,
          error: 'Failed to update dependency',
          code: writeFailureCode(error),
        });
      }
    }
  }

  /**
   * DELETE /api/dependencies/:id
   * Delete dependency (Admin+ only)
   */
  async delete(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { id } = req.params;
      if (!isUuid(id)) {
        throw new NotFoundError('Dependency');
      }
      const organizationId = (req as any).user?.organizationId;
      const deleted = await repository.delete(id, organizationId, actorOf(req));

      if (!deleted) {
        throw new NotFoundError('Dependency');
      }

      const response: ApiResponse = {
        success: true,
        message: 'Dependency deleted successfully',
      };

      res.json(response);
    } catch (error) {
      if (error instanceof NotFoundError) {
        res.status(404).json({
          success: false,
          error: error.message,
        });
      } else {
        console.error('Error deleting dependency:', error);
        res.status(500).json({
          success: false,
          error: 'Failed to delete dependency',
          code: writeFailureCode(error),
        });
      }
    }
  }

  /**
   * GET /api/dependencies/graph
   * Get dependency graph formatted for React Flow
   */
  async getGraph(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const organizationId = (req as any).user?.organizationId;

      if (!organizationId) {
        res.status(401).json({
          success: false,
          error: 'Organization ID not found',
        });
        return;
      }

      const graph = await repository.getGraph(organizationId);

      const response: ApiResponse = {
        success: true,
        data: graph || { nodes: [], edges: [] },
      };

      res.json(response);
    } catch (error) {
      console.error('Error fetching dependency graph:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to fetch dependency graph',
      });
    }
  }

  /**
   * GET /api/dependencies/impact/:serviceId
   * Get impact analysis for a service
   */
  async getImpactAnalysis(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const { serviceId } = req.params;
      const organizationId = (req as any).user?.organizationId;
      // The same answer as for a service that doesn't exist.
      if (!isUuid(serviceId)) {
        throw new Error('Service not found');
      }
      const analysis = await repository.getImpactAnalysis(serviceId, organizationId);

      const response: ApiResponse = {
        success: true,
        data: analysis,
      };

      res.json(response);
    } catch (error) {
      if ((error as Error).message === 'Service not found') {
        res.status(404).json({
          success: false,
          error: 'Service not found',
        });
      } else {
        console.error('Error fetching impact analysis:', error);
        res.status(500).json({
          success: false,
          error: 'Failed to fetch impact analysis',
        });
      }
    }
  }

  /**
   * GET /api/dependencies/cycles
   * Detect circular dependencies. The answer is whether there is one, with
   * real examples; their number is not a total (see the repository method).
   */
  async detectCycles(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    try {
      const organizationId = (req as any).user?.organizationId;

      if (!organizationId) {
        res.status(401).json({
          success: false,
          error: 'Organization ID not found',
        });
        return;
      }

      const cycles = await repository.detectCircularDependencies(organizationId);

      const response: ApiResponse = {
        success: true,
        data: cycles || [],
        message: cycles && cycles.length > 0
          ? 'Circular dependency found'
          : 'No circular dependencies detected',
      };

      res.json(response);
    } catch (error) {
      console.error('Error detecting circular dependencies:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to detect circular dependencies',
      });
    }
  }
}
