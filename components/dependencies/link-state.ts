import { DEPENDENCY_TYPES, type PageFilters } from './model'
import type { DependencyType } from '@/lib/types'

/**
 * The page's state in its link: view, filters and selection. Only search text
 * and ids are in it, never a service's name. A value that can't be read is
 * ignored, and dropped at the next change; parameters this page doesn't own
 * are left alone.
 */
export interface LinkState extends PageFilters {
  /** Null: the page decides, by size and screen. */
  view: 'graph' | 'list' | null
  /** Above 50 services only. */
  tab: 'services' | 'dependencies'
  /** The selected service, or the one the graph is on. */
  service: string | null
  /** Wins over `service`. */
  dependency: string | null
  /** Above 50 services only: every linked service, not one and its neighbors. */
  full: boolean
  /** Services without dependencies are drawn or listed too. */
  unlinked: boolean
  /** On a phone: the selected service's own page is open. */
  details: boolean
}

const OWN_PARAMETERS = ['view', 'tab', 'q', 'type', 'critical', 'service', 'dependency', 'graph', 'unlinked', 'details'] as const

export function readLink(params: URLSearchParams): LinkState {
  const view = params.get('view')
  const type = params.get('type')
  return {
    view: view === 'graph' || view === 'list' ? view : null,
    tab: params.get('tab') === 'dependencies' ? 'dependencies' : 'services',
    q: params.get('q') ?? '',
    type: DEPENDENCY_TYPES.includes(type as DependencyType) ? (type as DependencyType) : null,
    critical: params.get('critical') === '1',
    service: params.get('service') || null,
    dependency: params.get('dependency') || null,
    full: params.get('graph') === 'full',
    unlinked: params.get('unlinked') === '1',
    details: params.get('details') === '1',
  }
}

/** The query string for `state`, without "?", keeping the parameters of `current` that aren't this page's. */
export function writeLink(state: LinkState, current: URLSearchParams): string {
  const params = new URLSearchParams(current)
  for (const name of OWN_PARAMETERS) params.delete(name)
  const set = (name: (typeof OWN_PARAMETERS)[number], value: string | null | false) => { if (value) params.set(name, value) }
  set('view', state.view)
  set('tab', state.tab === 'dependencies' && 'dependencies')
  set('q', state.q)
  set('type', state.type)
  set('critical', state.critical && '1')
  set('service', state.service)
  set('dependency', state.dependency)
  set('graph', state.full && 'full')
  set('unlinked', state.unlinked && '1')
  set('details', state.details && '1')
  return params.toString()
}
