import { isAxiosError } from 'axios';
import api, { handleApiResponse } from '../api';
import { decodeSanitizedText } from '../utils/sanitized-text';
import type {
  ServiceDependency,
  CreateDependencyPayload,
  UpdateDependencyPayload,
  DependencyFilters,
  DependencyGraph,
  ImpactAnalysis,
  CircularDependency,
  ApiResponse,
} from '../types';

/** How long an add, edit or delete may go without an answer before its outcome counts as unknown. */
export const WRITE_TIMEOUT_MS = 15_000;

/** The server's words for a service added as its own dependency (400). */
export const SELF_DEPENDENCY_MESSAGE = "A service can't depend on itself.";

/**
 * What a failed add, edit or delete says about the dependency. Only the
 * server's own answer may prove that nothing was saved:
 *
 * - duplicate, missing, forbidden, self: the matching 4xx, always sent before
 *   anything is saved. `missing` is the dependency for an edit or a delete,
 *   and one of the two services for an add.
 * - refused: any other 4xx: refused, for a reason the page has no words for.
 * - not-saved: 500 with DEPENDENCY_NOT_SAVED: rolled back.
 * - unknown: everything else -- DEPENDENCY_OUTCOME_UNKNOWN, no answer, a
 *   timeout, a gateway's answer, or a body this client can't read.
 */
export type DependencyWriteFailure = 'duplicate' | 'missing' | 'forbidden' | 'self' | 'refused' | 'not-saved' | 'unknown';

export function dependencyWriteFailure(error: unknown): DependencyWriteFailure {
  const response = isAxiosError(error) ? error.response : (error as { response?: { status: number; data?: unknown } } | null)?.response;
  if (!response) return 'unknown';
  const { code, error: message } = (response.data ?? {}) as { code?: unknown; error?: unknown };
  if (code === 'DEPENDENCY_NOT_SAVED') return 'not-saved';
  // Without the API's own body a 4xx came from something in between.
  if (response.status < 400 || response.status >= 500 || response.status === 408 || typeof message !== 'string') return 'unknown';
  if (response.status === 409) return 'duplicate';
  if (response.status === 404) return 'missing';
  // The role gate's words (backend rbac.middleware.ts); another 403 isn't about the role.
  if (response.status === 403 && message === 'Insufficient permissions') return 'forbidden';
  return response.status === 400 && message === SELF_DEPENDENCY_MESSAGE ? 'self' : 'refused';
}

/** A row as the API sends it, its description and service names as they were typed. */
const toDependency = (d: any): ServiceDependency => ({
  id: d.id,
  organizationId: d.organization_id,
  sourceServiceId: d.source_service_id,
  targetServiceId: d.target_service_id,
  dependencyType: d.dependency_type,
  description: decodeSanitizedText(d.description),
  isCritical: d.is_critical,
  metadata: d.metadata,
  createdBy: d.created_by,
  createdAt: d.created_at,
  updatedAt: d.updated_at,
  sourceServiceName: decodeSanitizedText(d.source_service_name),
  targetServiceName: decodeSanitizedText(d.target_service_name),
  sourceServiceStatus: d.source_service_status,
  targetServiceStatus: d.target_service_status,
});

/**
 * The /api/dependencies endpoints (backend/src/routes/dependencies.routes.ts).
 * Every read is scoped by the backend to the organization in the caller's
 * access token; writes are admin-only there.
 *
 * Descriptions and service names arrive as the backend's input sanitizer
 * stored them and are decoded here, once, for every reader: the list and its
 * search, the side panel, the graph and the exports. Nothing downstream may
 * decode them again.
 */
export const dependenciesService = {
  /**
   * Get all dependencies with optional filters
   */
  getAll: async (filters?: DependencyFilters): Promise<ServiceDependency[]> => {
    const params = new URLSearchParams();
    if (filters?.sourceServiceId) params.append('source_service_id', filters.sourceServiceId);
    if (filters?.targetServiceId) params.append('target_service_id', filters.targetServiceId);
    if (filters?.dependencyType) params.append('dependency_type', filters.dependencyType);
    if (filters?.isCritical !== undefined) params.append('is_critical', String(filters.isCritical));

    const queryString = params.toString() ? `?${params.toString()}` : '';
    const response = await api.get<ApiResponse<any>>(`/api/dependencies${queryString}`);
    const result = handleApiResponse(response);

    return (result || []).map(toDependency);
  },

  /**
   * Create new dependency (Admin+ only)
   */
  create: async (payload: CreateDependencyPayload): Promise<ServiceDependency> => {
    // Transform camelCase to snake_case for backend
    const backendPayload = {
      source_service_id: payload.sourceServiceId,
      target_service_id: payload.targetServiceId,
      dependency_type: payload.dependencyType,
      description: payload.description,
      is_critical: payload.isCritical,
      metadata: payload.metadata,
    };

    const response = await api.post<ApiResponse<any>>('/api/dependencies', backendPayload, { timeout: WRITE_TIMEOUT_MS });

    return toDependency(handleApiResponse(response));
  },

  /**
   * Edit a dependency (Admin+ only): only the fields given. The two services
   * never change. An empty description clears it. `changed` is the server's own
   * word for whether anything was saved and recorded; an answer without it
   * leaves that unknown.
   */
  update: async (id: string, payload: UpdateDependencyPayload): Promise<{ dependency: ServiceDependency; changed: boolean }> => {
    const response = await api.put<ApiResponse<any> & { changed?: unknown }>(`/api/dependencies/${id}`, {
      dependency_type: payload.dependencyType,
      description: payload.description,
      is_critical: payload.isCritical,
    }, { timeout: WRITE_TIMEOUT_MS });
    const dependency = toDependency(handleApiResponse(response));
    const { changed } = response.data;
    if (typeof changed !== 'boolean') throw new Error('The answer does not say whether the dependency changed');
    return { dependency, changed };
  },

  /**
   * Delete a dependency (Admin+ only)
   */
  delete: async (id: string): Promise<void> => {
    const response = await api.delete<ApiResponse<any>>(`/api/dependencies/${id}`, { timeout: WRITE_TIMEOUT_MS });
    handleApiResponse(response);
  },

  /**
   * Get dependency graph (React Flow format)
   */
  getGraph: async (): Promise<DependencyGraph> => {
    const response = await api.get<ApiResponse<any>>('/api/dependencies/graph');
    const result = handleApiResponse(response);

    // Backend already returns in correct format, but ensure camelCase
    return {
      nodes: (result.nodes || []).map((n: any) => ({
        id: n.id,
        type: n.type,
        position: n.position,
        data: {
          label: n.data.label,
          status: n.data.status,
          owner: n.data.owner,
          template: n.data.template,
        },
      })),
      edges: (result.edges || []).map((e: any) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        type: e.type,
        label: e.label,
        animated: e.animated,
        data: e.data ? {
          dependencyType: e.data.dependency_type,
          isCritical: e.data.is_critical,
          description: decodeSanitizedText(e.data.description),
        } : undefined,
      })),
    };
  },

  /**
   * Get impact analysis for a service
   */
  getImpactAnalysis: async (serviceId: string): Promise<ImpactAnalysis> => {
    const response = await api.get<ApiResponse<any>>(`/api/dependencies/impact/${serviceId}`);
    const a = handleApiResponse(response);

    return {
      serviceId: a.service_id,
      serviceName: a.service_name,
      upstreamDependencies: (a.upstream_dependencies || []).map((d: any) => ({
        id: d.id,
        name: d.name,
        dependencyType: d.dependency_type,
        isCritical: d.is_critical,
      })),
      downstreamDependencies: (a.downstream_dependencies || []).map((d: any) => ({
        id: d.id,
        name: d.name,
        dependencyType: d.dependency_type,
        isCritical: d.is_critical,
      })),
      totalUpstream: a.total_upstream,
      totalDownstream: a.total_downstream,
      totalAffectedIfFails: a.total_affected_if_fails,
      criticalPath: a.critical_path,
    };
  },

  /**
   * Detect circular dependencies
   */
  detectCircularDependencies: async (): Promise<CircularDependency[]> => {
    const response = await api.get<ApiResponse<any>>('/api/dependencies/cycles');
    const result = handleApiResponse(response);

    return (result || []).map((c: any) => ({
      cycle: (c.cycle || []).map((s: any) => ({
        serviceId: s.service_id,
        serviceName: s.service_name,
      })),
      path: c.path,
      dependencyIds: c.dependency_ids || [],
      severity: c.severity,
    }));
  },
};
