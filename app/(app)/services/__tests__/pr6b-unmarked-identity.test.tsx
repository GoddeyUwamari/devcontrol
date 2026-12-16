/**
 * Multi-region PR-6b, byte identity for workspaces with nothing marked (MK-1b Enterprise, MK-6 plan
 * restored, MK-7, MK-8, earlier-scan rows only): written at the PR-6b base (df2bf484) BEFORE any
 * PR-6b change, and never regenerated. The All resources section (static markup, as the locked mock
 * renders it) and the whole Services page (V2, redesign on and off) must stay byte for byte, and the
 * page must make no request it did not make before (no billing-summary read on an unmarked workspace).
 */
process.env.TZ = 'UTC'

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { AWSServicesPage, ServicesCoverage } from '@/lib/services/aws-services.service'
import { AllResourcesTable } from '../AllResourcesTable'
import { DEFAULT_FILTERS, type AllResourcesFilters } from '../allResources'
import ServicesPage from '../page'
import { tab5 } from './redesign-fixtures'
import { NOW, cov, mk1bPage, mk2PageUnmarked, mk3PageToday, page, row, statsOf, unmarked, mk1Rows, mk3Rows, type Row } from './__fixtures__/pr6b-fixtures'

const h = vi.hoisted(() => ({
  getSubscription: vi.fn(),
  stats: null as unknown,
  coverage: null as unknown,
  page: null as unknown,
  requests: [] as string[],
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/services',
}))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test', subscriptionTier: 'enterprise', effectiveTier: 'enterprise', entitlementHold: null }, organizationStatus: 'ready' }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => 'owner', useIsBillingAdmin: () => true }))
vi.mock('@/lib/hooks/use-registered-services', () => ({
  useRegisteredServices: () => ({ isPending: false, isError: false, isSuccess: true, data: [], refetch: vi.fn() }),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }))
vi.mock('@/lib/services/aws-services.service', () => ({
  default: {
    getServices: async (req: unknown) => { h.requests.push(`GET /api/services ${JSON.stringify(req)}`); return h.page },
    getStats: async () => { h.requests.push('GET /api/services/stats'); return h.stats },
    getCoverage: async () => { h.requests.push('GET /api/services/coverage'); return h.coverage },
    discoverServices: async () => { h.requests.push('POST /api/services/discover'); return {} },
  },
}))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => { h.requests.push('GET accounts'); return { accounts: [{ id: 'acct-1' }], connection: 'connected' } } } }))
vi.mock('@/lib/services/stripe.service', () => ({
  getSubscription: (...args: unknown[]) => { h.requests.push('GET /api/stripe/subscription'); return h.getSubscription(...args) },
  openCustomerPortal: vi.fn(),
}))
vi.mock('@/lib/services/platform-stats.service', () => ({
  platformStatsService: {
    getCostSummary: async () => {
      h.requests.push('GET /api/platform/costs/summary')
      return {
        spend: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: null, data: null },
        monthOverMonth: { state: 'unavailable', source: 'x', provenance: null, asOf: null, coverage: null, reason: null, data: null },
      }
    },
  },
}))

const SNAP = (name: string) => `./__snapshots__/pr6b-identity/${name}`
const noop = () => undefined
const STATS_STATE = (rows: Row[]) => ({ loading: false, unavailable: false, stats: statsOf(rows) as any })

function table(p: AWSServicesPage, rows: Row[], coverage: ServicesCoverage, filters: AllResourcesFilters = DEFAULT_FILTERS, redesign = true): string {
  return renderToStaticMarkup(
    <AllResourcesTable state={{ status: 'ready', page: p, dimmed: false }} filters={filters} searchInput={filters.search} onSearchInput={noop} onFilters={noop}
      onClearFilters={noop} onPage={noop} stats={STATS_STATE(rows)} coverage={coverage} knownNoAccount={false} teamSelectRef={createRef<HTMLSelectElement>()}
      isDiscovering={false} onAutoDiscover={noop} redesign={redesign} />,
  )
}

/** The unmarked states: every row as today. */
const MK1B = unmarked(mk1Rows)
const MK6 = unmarked(mk3Rows)
const MK7 = [row('web-1', 'ec2', 'us-east-1'), row('vol-a', 'ebs', 'us-east-1'), row('db-1', 'rds', 'us-east-1')]
const MK7_PAGE = page(MK7)
// MK-8: Starter, DescribeVpcs refused: every VPC counted, no marker.
const MK8 = [...MK7, row('cache-1', 'ec2', 'us-east-1'), ...['us-east-1', 'eu-west-1', 'us-east-2', 'us-west-2', 'ap-southeast-1', 'sa-east-1'].map((r, i) => row(`vpc-0123456789abcde${i}a`, 'vpc', r))]
const MK8_PAGE = page(MK8)
const EARLIER = unmarked((mk2PageUnmarked.services as Row[]))
const REGION: AllResourcesFilters = { ...DEFAULT_FILTERS, region: 'us-east-1' }

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  h.requests = []
  h.getSubscription.mockReset()
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

describe('PR-6b identity: All resources, nothing marked (static markup, redesign on and off)', () => {
  const cases: [string, AWSServicesPage, Row[], ServicesCoverage, AllResourcesFilters][] = [
    ['mk1b-enterprise', mk1bPage, MK1B, cov(), DEFAULT_FILTERS],
    ['mk1b-enterprise-region', page(MK1B.filter((r) => r.aws_region === 'us-east-1')), MK1B, cov(), REGION],
    ['mk6-restored', mk3PageToday, MK6, cov(), DEFAULT_FILTERS],
    ['mk7-free', MK7_PAGE, MK7, cov(), DEFAULT_FILTERS],
    ['mk8-starter-no-proof', MK8_PAGE, MK8, cov(), DEFAULT_FILTERS],
    ['earlier-scan-only', mk2PageUnmarked, EARLIER, cov(true), DEFAULT_FILTERS],
    ['earlier-scan-region', page(EARLIER.filter((r) => r.aws_region === 'us-west-2'), { countsExclude: (r) => !!r.from_earlier_scan, extra: { from_earlier_scan: 2 } }), EARLIER, cov(true), { ...DEFAULT_FILTERS, region: 'us-west-2' }],
    ['empty-nothing-discovered', page([]), [], cov(), DEFAULT_FILTERS],
    ['empty-filter-miss', page([]), MK7, cov(), { ...DEFAULT_FILTERS, type: 'lambda' }],
    ['empty-needs-attention', page([]), MK7, cov(), { ...DEFAULT_FILTERS, show: 'needs_attention' }],
  ]
  for (const [name, p, rows, coverage, filters] of cases) {
    for (const redesign of [true, false]) {
      it(`${name} (redesign ${redesign ? 'on' : 'off'})`, async () => {
        await expect(table(p, rows, coverage, filters, redesign)).toMatchFileSnapshot(SNAP(`all-resources.${name}.${redesign ? 'redesign' : 'v2'}.html`))
      })
    }
  }
})

describe('PR-6b identity: the whole Services page (V2), nothing marked, and its requests', () => {
  async function renderPage(p: AWSServicesPage, rows: Row[], coverage: ServicesCoverage) {
    h.page = p
    h.stats = statsOf(rows)
    h.coverage = coverage
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(<QueryClientProvider client={client}><ServicesPage /></QueryClientProvider>)
    await screen.findByRole('heading', { name: 'All resources' })
    await waitFor(() => expect(client.isFetching()).toBe(0))
    await waitFor(() => expect(screen.queryByText(/Loading resources/)).toBeNull())
    return view
  }
  /** The page needs a full coverage answer: tab 5 of the Services redesign fixtures (connected, home us-east-1). */
  const fullCov = (earlier = false): ServicesCoverage => {
    const c: any = tab5()
    if (earlier) {
      delete c.multi_region
      c.earlier_regions = [{ region: 'us-west-2', resources: 2, last_success_at: '2026-11-30T09:00:00.000Z', former_home: false }]
    }
    return c
  }
  const pages: [string, AWSServicesPage, Row[], ServicesCoverage][] = [
    ['mk1b-enterprise', mk1bPage, MK1B, fullCov()],
    ['mk6-restored', mk3PageToday, MK6, fullCov()],
    ['mk7-free', MK7_PAGE, MK7, fullCov()],
    ['earlier-scan-only', mk2PageUnmarked, EARLIER, fullCov(true)],
  ]
  for (const [name, p, rows, coverage] of pages) {
    for (const redesign of [true, false]) {
      it(`${name} (redesign ${redesign ? 'on' : 'off'})`, async () => {
        vi.stubEnv('NEXT_PUBLIC_SERVICES_V2', 'true')
        vi.stubEnv('NEXT_PUBLIC_SERVICES_REDESIGN', redesign ? 'true' : 'false')
        vi.stubEnv('NEXT_PUBLIC_SERVICES_COVERAGE_M6', 'false')
        const { container } = await renderPage(p, rows, coverage)
        await expect(container.innerHTML).toMatchFileSnapshot(SNAP(`services-page.${name}.${redesign ? 'redesign' : 'v2'}.html`))
        // No billing-summary read on a workspace with nothing marked (PR-6b, Q4).
        expect(h.requests).not.toContain('GET /api/stripe/subscription')
        expect(h.getSubscription).not.toHaveBeenCalled()
        await expect([...new Set(h.requests)].sort().join('\n') + '\n').toMatchFileSnapshot(SNAP(`services-page.${name}.${redesign ? 'redesign' : 'v2'}.requests.txt`))
      })
    }
  }
})
