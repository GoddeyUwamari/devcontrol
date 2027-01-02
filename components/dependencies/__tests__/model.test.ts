/** What the Dependencies page works out from its rows: counts, order, filters, impact, the starting service and the loop. */
import { describe, expect, it } from 'vitest'
import * as m from '../model'
import { readLink, writeLink } from '../link-state'
import { dep, NINE, service } from './fixtures'

const cycle = (...names: string[]) => ({ cycle: names.map((n) => ({ serviceId: `id-${n}`, serviceName: n })), path: '', dependencyIds: [], severity: 'error' as const })

describe('words', () => {
  it('owner exactly as stored, or "No owner"; team without a doubled word, or "No team"', () => {
    expect(m.ownerText('a.chen@example.invalid')).toBe('Owner: a.chen@example.invalid')
    expect([m.ownerText(''), m.ownerText('  '), m.ownerText(null)]).toEqual(['No owner', 'No owner', 'No owner'])
    expect([m.teamText('Platform'), m.teamText('Web Team'), m.teamText(null), m.teamText(' ')]).toEqual(['Platform team', 'Web Team', 'No team', 'No team'])
  })
  it('a repository link only for a web address', () => {
    expect(m.repositoryUrl({ githubUrl: 'https://github.com/x/y' })).toBe('https://github.com/x/y')
    expect(m.repositoryUrl({ githubUrl: 'javascript:alert(1)' })).toBeNull()
    expect(m.repositoryUrl({ githubUrl: null })).toBeNull()
  })
  it('names are joined as in the design; a day shows its year only when it is another year', () => {
    expect([m.joinNames([]), m.joinNames(['a']), m.joinNames(['a', 'b']), m.joinNames(['a', 'b', 'c'])]).toEqual(['', 'a', 'a and b', 'a, b and c'])
    const now = new Date('2026-12-31T12:00:00')
    expect([m.dayText('2026-12-12T12:00:00', now), m.dayText('2025-12-12T12:00:00', now), m.dayText('nonsense', now)]).toEqual(['Dec 12', 'Dec 12, 2025', '—'])
  })
  it('edited only when updated after it was recorded', () => {
    expect(m.isEdited(NINE[0])).toBe(false)
    expect(m.isEdited(dep('x', 'a', 'b', { updatedAt: '2026-10-02T12:00:00.000Z' }))).toBe(true)
  })
})

describe('counts and order', () => {
  it('counts what the rows hold; a type with no dependency is left out', () => {
    expect([m.dependencyCount(9), m.dependencyCount(1)]).toEqual(['9 dependencies', '1 dependency'])
    expect(m.criticalCount(NINE)).toBe(2)
    expect(m.typeCounts(NINE).map((t) => t.text)).toEqual(['Runtime 5', 'Data 3', 'Deployment 1'])
  })
  it('sorts by service, then the service depended on, then type; same-named services stay apart', () => {
    expect(m.sortDependencies(NINE).map((d) => d.id)).toEqual(['d3', 'd5', 'd4', 'd6', 'd9', 'd2', 'd7', 'd8', 'd1'])
    const twins = [dep('1', 'a', 'x', { sourceServiceId: 'B' }), dep('2', 'a', 'x', { sourceServiceId: 'A' }), dep('3', 'a', 'x', { sourceServiceId: 'B', dependencyType: 'data' })]
    expect(m.sortDependencies(twins).map((d) => d.id)).toEqual(['2', '1', '3'])
  })
  it('services in no dependency', () => {
    expect(m.unlinkedServices([service('zeta'), service('web-app'), service('alpha')], NINE).map((s) => s.name)).toEqual(['alpha', 'zeta'])
  })
})

describe('filters', () => {
  const ids = (f: Partial<m.PageFilters>) => m.filterDependencies(NINE, { ...m.NO_FILTERS, ...f }).map((d) => d.id)
  it('search reads both names, the type as shown and as stored, and the description, literally', () => {
    expect(ids({ q: ' API-gateway ' })).toEqual(['d1', 'd2', 'd3', 'd4', 'd5'])
    expect(ids({ q: 'deployment' })).toEqual(['d9'])
    expect(ids({ q: 'auth/jwt' })).toEqual(['d3'])
    expect(ids({ q: '.*' })).toEqual([])
    const shared = [dep('s', 'a', 'b', { dependencyType: 'shared-lib' })]
    for (const q of ['shared library', 'shared-lib']) expect(m.filterDependencies(shared, { ...m.NO_FILTERS, q })).toHaveLength(1)
  })
  it('type and critical narrow together; search is not counted in "Filters · n"', () => {
    expect(ids({ type: 'data', critical: true })).toEqual(['d6'])
    expect(m.filterCount({ q: 'x', type: 'data', critical: true })).toBe(2)
    expect([m.isFiltered(m.NO_FILTERS), m.isFiltered({ ...m.NO_FILTERS, q: '  ' }), m.isFiltered({ ...m.NO_FILTERS, critical: true })]).toEqual([false, false, true])
  })
  it('says what it shows, and what it could not find', () => {
    expect(m.showingText(2, 9, { q: '', type: null, critical: true })).toBe('Showing 2 of 9 · Critical only')
    expect(m.showingText(1, 9, { q: 'x', type: 'data', critical: true })).toBe('Showing 1 of 9 · Data · Critical only')
    expect(m.matchText(3, 9, { q: 'x', type: null, critical: false })).toBe('3 of 9 match')
    expect(m.matchText(1, 9, { q: 'x', type: null, critical: false })).toBe('1 of 9 matches')
    expect(m.matchText(20, 186, { q: '', type: 'data', critical: true })).toBe('20 of 186 match · Data · Critical only')
    expect(m.loopShowingText(5, 7)).toBe('Showing 5 of 7 dependencies, including the loop')
    expect(m.filterText({ q: 'x', type: 'data', critical: true })).toBe('Data · Critical only')
    expect(m.filterText({ q: 'x', type: null, critical: false })).toBe('')
    expect(m.focusText({ q: '  two words ', type: 'data', critical: true })).toBe('matching “two words” · Data · Critical only')
    expect(m.focusText({ q: '   ', type: null, critical: false })).toBe('')
    expect(m.noMatchText(9, { q: 'payments', type: 'data', critical: false })).toBe('Nothing matches “payments” with the type Data.')
    expect(m.noMatchText(9, { q: 'payments', type: null, critical: false })).toBe('Nothing matches “payments”.')
    expect(m.noMatchText(9, { q: '', type: 'data', critical: true })).toBe('Showing 0 of 9 · Data · Critical only')
  })
  it('the Services tab: matching services, and the dependencies they export', () => {
    const services = ['web-app', 'api-gateway', 'auth-service', 'postgres-main', 'lonely'].map((n) => service(n))
    const named = (f: Partial<m.PageFilters>) => m.filterServices(services, NINE, { ...m.NO_FILTERS, ...f }).map((s) => s.name)
    expect(named({ q: 'lone' })).toEqual(['lonely'])
    expect(named({ critical: true })).toEqual(['api-gateway', 'auth-service', 'postgres-main'])
    const rows = (f: Partial<m.PageFilters>) => m.dependenciesOfServices(NINE, services, { ...m.NO_FILTERS, ...f }).map((d) => d.id)
    expect(rows({})).toHaveLength(9)
    expect(rows({ q: 'auth' })).toEqual(['d3', 'd6'])
    expect(rows({ q: 'auth', type: 'data' })).toEqual(['d6'])
    expect(rows({ q: 'lonely' })).toEqual([])
  })
})

describe('impact: direct dependents', () => {
  it('counts distinct services, and keeps every row', () => {
    const links = m.linksByService([...NINE, dep('d10', 'web-app', 'api-gateway', { dependencyType: 'data' })])('id-api-gateway')
    expect(links.dependents.map((s) => s.name)).toEqual(['mobile-bff', 'web-app'])
    expect([links.usedBy.length, links.usedByServices, links.dependsOnServices]).toEqual([3, 2, 3])
  })
  it('only direct ones: what depends on a dependent is not counted', () => {
    expect(m.linksByService(NINE)('id-auth-service').dependents.map((s) => s.name)).toEqual(['api-gateway'])
    expect(m.linksByService(NINE)('unknown').usedByServices).toBe(0)
  })
})

describe('the service a graph starts on', () => {
  it('the one with the most direct connections; ties by name; several dependencies to one service count once', () => {
    expect(m.startingServiceId(NINE)).toBe('id-api-gateway')
    expect(m.startingServiceId([dep('1', 'b', 'c'), dep('2', 'a', 'd')])).toBe('id-a')
    expect(m.startingServiceId([dep('1', 'z', 'y'), dep('2', 'z', 'y', { dependencyType: 'data' }), dep('3', 'm', 'n'), dep('4', 'm', 'o')])).toBe('id-m')
    expect(m.startingServiceId([])).toBeNull()
  })
  it('among the services a search left', () => {
    expect(m.startingServiceId(NINE, new Set(['id-auth-service', 'id-orders-service']))).toBe('id-orders-service')
    expect(m.startingServiceId(NINE, new Set(['none']))).toBeNull()
  })
})

describe('the loop', () => {
  const rows = [
    dep('l1', 'orders-service', 'inventory-service'), dep('l2', 'inventory-service', 'pricing-service'),
    dep('l3', 'pricing-service', 'orders-service'), dep('l4', 'pricing-service', 'orders-service', { dependencyType: 'data' }),
  ]
  const found = cycle('orders-service', 'inventory-service', 'pricing-service')
  it('lists every dependency of every pair, and says where deleting one is not enough', () => {
    const loop = m.loopFrom([found, cycle('x', 'y')], rows)!
    expect(loop.services.map((s) => s.name)).toEqual(['orders-service', 'inventory-service', 'pricing-service'])
    expect(loop.dependencies.map((d) => d.id)).toEqual(['l1', 'l2', 'l3', 'l4'])
    expect(loop.multiple.map(m.multipleText)).toEqual(['pricing-service depends on orders-service in two ways, so both would need deleting to break the loop there.'])
    expect(m.multipleText({ source: 'a', target: 'b', count: 3 })).toBe('a depends on b in three ways, so all three would need deleting to break the loop there.')
  })
  it('a pair without a row is never shown as a shorter loop', () => {
    expect(m.loopFrom([found], rows.slice(0, 2))).toBeNull()
    expect(m.loopFrom([], rows)).toBeNull()
  })
  it('names are decoded once', () => {
    const loop = m.loopFrom([{ ...found, cycle: [{ serviceId: 'id-a', serviceName: 'Auth&#x2F;API' }, { serviceId: 'id-b', serviceName: '&amp;lt;' }] }], [dep('1', 'a', 'b'), dep('2', 'b', 'a')])!
    expect(loop.services.map((s) => s.name)).toEqual(['Auth/API', '&amp;lt;'])
  })
})

describe('the page link', () => {
  it('round-trips every part, and keeps parameters it does not own', () => {
    const query = 'keep=1&view=list&tab=dependencies&q=a+b&type=data&critical=1&service=s1&dependency=d1&graph=full&unlinked=1&details=1'
    expect(writeLink(readLink(new URLSearchParams(query)), new URLSearchParams('keep=1'))).toBe(query)
  })
  it('a value it cannot read is ignored, and dropped at the next change', () => {
    const bad = new URLSearchParams('view=map&type=nope&critical=yes&tab=x&graph=half')
    expect(readLink(bad)).toEqual({ view: null, tab: 'services', q: '', type: null, critical: false, service: null, dependency: null, full: false, unlinked: false, details: false })
    expect(writeLink(readLink(bad), bad)).toBe('')
  })
})
