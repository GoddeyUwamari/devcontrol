import type { RegisteredService, ServiceDependency } from '@/lib/types'

/** Made-up rows: names and addresses belong to nobody. */
export function dep(id: string, source: string, target: string, over: Partial<ServiceDependency> = {}): ServiceDependency {
  return {
    id, organizationId: 'org', sourceServiceId: `id-${source}`, targetServiceId: `id-${target}`, sourceServiceName: source, targetServiceName: target,
    dependencyType: 'runtime', isCritical: false, createdBy: 'owner@example.invalid', createdAt: '2026-10-01T12:00:00.000Z', updatedAt: '2026-10-01T12:00:00.000Z',
    ...over,
  } as ServiceDependency
}

export function service(name: string, over: Partial<RegisteredService> = {}): RegisteredService {
  return { id: `id-${name}`, name, owner: '', teamId: null, teamName: null, githubUrl: null, status: 'active', createdAt: '2026-10-01T12:00:00.000Z', ...over } as RegisteredService
}

/** The locked design's nine dependencies. */
export const NINE = [
  dep('d1', 'web-app', 'api-gateway'),
  dep('d2', 'mobile-bff', 'api-gateway'),
  dep('d3', 'api-gateway', 'auth-service', { isCritical: true, description: 'Validates Auth/JWT tokens on every request' }),
  dep('d4', 'api-gateway', 'orders-service'),
  dep('d5', 'api-gateway', 'billing-service'),
  dep('d6', 'auth-service', 'postgres-main', { dependencyType: 'data', isCritical: true }),
  dep('d7', 'orders-service', 'postgres-main', { dependencyType: 'data' }),
  dep('d8', 'orders-service', 'redis-cache', { dependencyType: 'data' }),
  dep('d9', 'billing-service', 'queue-worker', { dependencyType: 'deployment' }),
]
