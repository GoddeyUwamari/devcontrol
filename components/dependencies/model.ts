import { decodeSanitizedText } from '@/lib/utils/sanitized-text'
import type { CircularDependency, DependencyType, RegisteredService, ServiceDependency } from '@/lib/types'

/**
 * Everything the Dependencies page works out from its three reads (the
 * dependencies, the registered services and the loop check). Pure: no count,
 * name or sentence on the page comes from anywhere else. Services are told
 * apart by id, never by name: names are not unique.
 */

/** Above this many registered services the list opens first and the graph starts on one service (deps-5). */
export const LARGE_WORKSPACE_SERVICES = 50

export const DEPENDENCY_TYPES: readonly DependencyType[] = ['runtime', 'data', 'deployment', 'shared-lib']

export const TYPE_LABELS: Record<DependencyType, string> = {
  runtime: 'Runtime',
  data: 'Data',
  deployment: 'Deployment',
  'shared-lib': 'Shared library',
}

export const typeLabel = (type: string): string => TYPE_LABELS[type as DependencyType] ?? type

// ── Names ───────────────────────────────────────────────────────────────────

const compareText = (a: string, b: string) => a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true }) || (a < b ? -1 : a > b ? 1 : 0)

/** By name, then by id, so two services with one name always keep their order. */
export const byName = (a: { id: string; name: string }, b: { id: string; name: string }) =>
  compareText(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

export const sourceName = (dep: ServiceDependency) => dep.sourceServiceName || dep.sourceServiceId
export const targetName = (dep: ServiceDependency) => dep.targetServiceName || dep.targetServiceId
export const pairText = (dep: ServiceDependency) => `${sourceName(dep)} → ${targetName(dep)}`

/** "a", "a and b", "a, b and c". */
export function joinNames(names: string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** "Platform team". The word is left out when the team's own name ends with it. */
export function teamText(teamName: string | null | undefined): string {
  const name = teamName?.trim()
  if (!name) return 'No team'
  return /\bteam$/i.test(name) ? name : `${name} team`
}

/** The owner exactly as stored (pr3-3). */
export const ownerText = (owner: string | null | undefined) => (owner?.trim() ? `Owner: ${owner}` : 'No owner')

/** The repository link, only when it is a web address. */
export function repositoryUrl(service: Pick<RegisteredService, 'githubUrl'>): string | null {
  return service.githubUrl && /^https?:\/\//i.test(service.githubUrl) ? service.githubUrl : null
}

/** "Dec 12", with the year when it isn't this one. */
export function dayText(iso: string, now: Date = new Date()): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  })
}

/** An insert gives both times one value; every later update moves updatedAt. */
export const isEdited = (dep: ServiceDependency) => new Date(dep.updatedAt).getTime() > new Date(dep.createdAt).getTime()

// ── Order and filters ───────────────────────────────────────────────────────

/** The page's and the exports' one order: service, then the service it depends on, then type. */
export function sortDependencies(deps: ServiceDependency[]): ServiceDependency[] {
  return [...deps].sort((a, b) =>
    compareText(sourceName(a), sourceName(b)) ||
    compareText(a.sourceServiceId, b.sourceServiceId) ||
    compareText(targetName(a), targetName(b)) ||
    compareText(a.targetServiceId, b.targetServiceId) ||
    DEPENDENCY_TYPES.indexOf(a.dependencyType) - DEPENDENCY_TYPES.indexOf(b.dependencyType))
}

export interface PageFilters {
  q: string
  type: DependencyType | null
  critical: boolean
}

export const NO_FILTERS: PageFilters = { q: '', type: null, critical: false }

const needleOf = (q: string) => q.trim().toLowerCase()
const contains = (text: string | null | undefined, needle: string) => typeof text === 'string' && text.toLowerCase().includes(needle)

export const isFiltered = (f: PageFilters) => needleOf(f.q) !== '' || f.type !== null || f.critical

/** Filters in force, for "Filters · 1". Search has its own field and isn't counted. */
export const filterCount = (f: PageFilters) => (f.type ? 1 : 0) + (f.critical ? 1 : 0)

const matchesTypeAndCritical = (dep: ServiceDependency, f: PageFilters) =>
  (f.type === null || dep.dependencyType === f.type) && (!f.critical || dep.isCritical)

/** Literal, case-insensitive: both service names, the type (as shown and as stored) and the description. */
export function filterDependencies(deps: ServiceDependency[], f: PageFilters): ServiceDependency[] {
  const needle = needleOf(f.q)
  return deps.filter((dep) => matchesTypeAndCritical(dep, f) && (!needle ||
    [sourceName(dep), targetName(dep), dep.dependencyType, typeLabel(dep.dependencyType), dep.description].some((text) => contains(text, needle))))
}

/**
 * The Services tab (above 50): services whose name matches, and, with a type
 * or critical filter on, that are in a matching dependency.
 */
export function filterServices(services: RegisteredService[], deps: ServiceDependency[], f: PageFilters): RegisteredService[] {
  const needle = needleOf(f.q)
  const linked = f.type !== null || f.critical ? linkedServiceIds(deps.filter((dep) => matchesTypeAndCritical(dep, f))) : null
  return services.filter((s) => (!needle || contains(s.name, needle)) && (!linked || linked.has(s.id)))
}

/** What the Services tab exports (pr3-7): the dependencies touching a matching service. All of them with nothing on. */
export function dependenciesOfServices(deps: ServiceDependency[], services: RegisteredService[], f: PageFilters): ServiceDependency[] {
  if (!isFiltered(f)) return deps
  const needle = needleOf(f.q)
  const ids = new Set(services.filter((s) => !needle || contains(s.name, needle)).map((s) => s.id))
  return deps.filter((dep) => matchesTypeAndCritical(dep, f) && (ids.has(dep.sourceServiceId) || ids.has(dep.targetServiceId)))
}

/** "Showing 2 of 9 · Data · Critical only". */
export function showingText(shown: number, total: number, f: PageFilters): string {
  return [`Showing ${shown} of ${total}`, filterText(f)].filter(Boolean).join(' · ')
}

/** "3 of 9 match · Data": above one service's graph, which draws only its own share of them (3bh-1). */
export function matchText(matching: number, total: number, f: PageFilters): string {
  return [`${matching} of ${total} ${matching === 1 ? 'matches' : 'match'}`, filterText(f)].filter(Boolean).join(' · ')
}

/** "Data · Critical only": the filters that are on, without the search. */
export const filterText = (f: PageFilters) => [f.type && TYPE_LABELS[f.type], f.critical && 'Critical only'].filter(Boolean).join(' · ')

/** What one service's graph is narrowed to: "matching “orders” · Critical only". Empty with no search or filter. */
export const focusText = (f: PageFilters) => [f.q.trim() && `matching “${f.q.trim()}”`, filterText(f)].filter(Boolean).join(' · ')

/** The loop is drawn whatever the filters, so with one on the count is of the lines drawn. */
export const loopShowingText = (drawn: number, total: number) => `Showing ${drawn} of ${dependencyCount(total)}, including the loop`

/**
 * Under "No dependencies match". The approved sentence names a search and a
 * type; any other combination is said with the count line's words.
 */
export function noMatchText(total: number, f: PageFilters): string {
  const q = f.q.trim()
  if (!q || f.critical) return showingText(0, total, f)
  return `Nothing matches “${q}”${f.type ? ` with the type ${TYPE_LABELS[f.type]}` : ''}.`
}

// ── Counts ──────────────────────────────────────────────────────────────────

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
export const dependencyCount = (n: number) => plural(n, 'dependency', 'dependencies')

export const criticalCount = (deps: ServiceDependency[]) => deps.filter((d) => d.isCritical).length

/** "Runtime 5", "Data 3": types with no dependency are left out. */
export function typeCounts(deps: ServiceDependency[]): { type: DependencyType; text: string }[] {
  return DEPENDENCY_TYPES
    .map((type) => ({ type, n: deps.filter((d) => d.dependencyType === type).length }))
    .filter(({ n }) => n > 0)
    .map(({ type, n }) => ({ type, text: `${TYPE_LABELS[type]} ${n}` }))
}

export function linkedServiceIds(deps: ServiceDependency[]): Set<string> {
  return new Set(deps.flatMap((d) => [d.sourceServiceId, d.targetServiceId]))
}

/** Registered services in no dependency at all, whatever the filters. */
export function unlinkedServices(services: RegisteredService[], deps: ServiceDependency[]): RegisteredService[] {
  const linked = linkedServiceIds(deps)
  return services.filter((s) => !linked.has(s.id)).sort(byName)
}

export interface ServiceLinks {
  /** Rows, as listed under the panel's headings. */
  dependsOn: ServiceDependency[]
  usedBy: ServiceDependency[]
  /** Distinct services, as the sentence and the Services tab count them. */
  dependsOnServices: number
  usedByServices: number
  /** The services that depend directly on this one, by name. */
  dependents: { id: string; name: string }[]
}

const NO_LINKS: ServiceLinks = { dependsOn: [], usedBy: [], dependsOnServices: 0, usedByServices: 0, dependents: [] }

/** Each linked service's dependencies, read once: with hundreds of services, filtering per service is slow. */
export function linksByService(deps: ServiceDependency[]): (serviceId: string) => ServiceLinks {
  const rows = new Map<string, { dependsOn: ServiceDependency[]; usedBy: ServiceDependency[] }>()
  const of = (id: string) => {
    const found = rows.get(id) ?? { dependsOn: [], usedBy: [] }
    rows.set(id, found)
    return found
  }
  for (const dep of sortDependencies(deps)) {
    of(dep.sourceServiceId).dependsOn.push(dep)
    of(dep.targetServiceId).usedBy.push(dep)
  }
  const links = new Map([...rows].map(([id, { dependsOn, usedBy }]): [string, ServiceLinks] => {
    const dependents = new Map(usedBy.map((d) => [d.sourceServiceId, { id: d.sourceServiceId, name: sourceName(d) }]))
    return [id, {
      dependsOn, usedBy,
      dependsOnServices: new Set(dependsOn.map((d) => d.targetServiceId)).size,
      usedByServices: dependents.size,
      dependents: [...dependents.values()].sort(byName),
    }]
  }))
  return (id) => links.get(id) ?? NO_LINKS
}

/** Where a one-service graph starts (pr3-6): the service with the most direct connections; ties by name. `among`: only these, as a search left them. */
export function startingServiceId(deps: ServiceDependency[], among?: Set<string>): string | null {
  const neighbors = new Map<string, { id: string; name: string; others: Set<string> }>()
  const connect = (id: string, name: string, other: string) => {
    const entry = neighbors.get(id) ?? { id, name, others: new Set<string>() }
    entry.others.add(other)
    neighbors.set(id, entry)
  }
  for (const dep of deps) {
    connect(dep.sourceServiceId, sourceName(dep), dep.targetServiceId)
    connect(dep.targetServiceId, targetName(dep), dep.sourceServiceId)
  }
  return [...neighbors.values()].filter((s) => !among || among.has(s.id)).sort((a, b) => b.others.size - a.others.size || byName(a, b))[0]?.id ?? null
}

// ── Loops ───────────────────────────────────────────────────────────────────

export interface Loop {
  /** In loop order, each depending on the next and the last on the first. */
  services: { id: string; name: string }[]
  /** Every dependency between each pair, in loop order, then by type. */
  dependencies: ServiceDependency[]
  /** Pairs joined by more than one dependency: deleting one of them wouldn't break the loop there. */
  multiple: { source: string; target: string; count: number }[]
}

/**
 * The loop shown: the first one the check returned. The check doesn't list
 * every loop, so nothing here gives a number of loops. Its rows come from the
 * full list, because the check returns no dependency ids. Null when a pair
 * has no row: the two reads saw different moments, and an incomplete list must
 * not be shown.
 */
export function loopFrom(cycles: CircularDependency[], deps: ServiceDependency[]): Loop | null {
  const services = (cycles[0]?.cycle ?? []).map((s) => ({ id: s.serviceId, name: decodeSanitizedText(s.serviceName) }))
  if (services.length === 0) return null
  const sorted = sortDependencies(deps)
  const loop: Loop = { services, dependencies: [], multiple: [] }
  for (const [i, source] of services.entries()) {
    const target = services[(i + 1) % services.length]
    const rows = sorted.filter((d) => d.sourceServiceId === source.id && d.targetServiceId === target.id)
    if (rows.length === 0) return null
    loop.dependencies.push(...rows)
    if (rows.length > 1) loop.multiple.push({ source: source.name, target: target.name, count: rows.length })
  }
  return loop
}

const COUNT_WORDS: Record<number, string> = { 2: 'two', 3: 'three', 4: 'four' }

/** "pricing-service depends on orders-service in two ways, so both would need deleting to break the loop there." */
export function multipleText({ source, target, count }: Loop['multiple'][number]): string {
  return `${source} depends on ${target} in ${COUNT_WORDS[count] ?? count} ways, so ${count === 2 ? 'both' : `all ${COUNT_WORDS[count] ?? count}`} would need deleting to break the loop there.`
}

export type LoopState =
  | { kind: 'checking' | 'none' | 'failed' }
  | { kind: 'found'; loop: Loop }
