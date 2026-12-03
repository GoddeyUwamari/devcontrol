/**
 * Copy bundle item 4 (security): the Anomalies page keys every organization-scoped query by the organization's id,
 * the dashboard's shape (['cost-anomalies', 'list', orgId], ['aws-accounts', orgId]). Switching organization on the
 * SAME query cache (no reset) never shows the previous organization's answer, and prefix invalidation still reaches
 * every organization's entries. Through the real page; @/lib/api answers for whichever organization is current.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ACCOUNT_A, ACCOUNT_B, EC2, coverage, list, run } from './anomalies-fixtures'

const auth = vi.hoisted(() => ({ org: 'org-a' }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: auth.org } }) }))
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('@/lib/api', () => ({ default: http, api: http }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ status: 'known', isKnown: true, isPro: true, isEnterprise: false, tier: 'pro', retry: vi.fn() }) }))
vi.mock('@/lib/services/organizations.service', () => ({ organizationsService: { getMembers: vi.fn(async () => []) } }))
const accounts = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: () => accounts.get() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => '/anomalies', useSearchParams: () => new URLSearchParams() }))

import AnomaliesPage from '../page'
import { LIST_KEY } from '../components/AnomaliesView'

const ok = (data: unknown) => ({ data: { success: true, data } })
const trend = () => Array.from({ length: 8 }, (_, i) => ({ date: `2026-11-${20 + i}`, reportState: 'final', byService: [{ service: EC2, amount: 40 }] }))

/** Each organization's own answers: A checked 11 services in "Org A account", B checked 5 in "Org B account". */
const ORGS = {
  'org-a': { account: ACCOUNT_A, nickname: 'Org A account', checked: 11 },
  'org-b': { account: ACCOUNT_B, nickname: 'Org B account', checked: 5 },
} as const
type Org = keyof typeof ORGS
const listFor = (org: Org) => {
  const o = ORGS[org]
  const r = run({ awsAccountId: o.account, servicesEvaluated: o.checked })
  return list([], [coverage({ awsAccountId: o.account, lastDetection: r, lastSuccessfulDetection: r })])
}
const accountsFor = (org: Org) => ({ accounts: [{ id: 1, account_id: ORGS[org].account, nickname: ORGS[org].nickname, status: 'active' }], connection: 'connected' })

let holdB: Promise<void> = Promise.resolve()
beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-01T15:00:00.000Z'))
  auth.org = 'org-a'
  holdB = Promise.resolve()
  // The server answers for the organization of the request's moment (the token's, in the real app).
  http.get.mockImplementation(async (url: string) => {
    const org = auth.org as Org
    if (org === 'org-b') await holdB
    if (url === '/api/cost-anomalies') return ok(listFor(org))
    if (url === '/api/platform/costs/trend') return ok(trend())
    throw new Error(`unexpected GET ${url}`)
  })
  accounts.get.mockImplementation(async () => {
    const org = auth.org as Org
    if (org === 'org-b') await holdB
    return accountsFor(org)
  })
})
afterEach(() => vi.useRealTimers())

const page = (client: QueryClient) => <QueryClientProvider client={client}><AnomaliesPage /></QueryClientProvider>
const servicesCard = () => screen.getByTestId('card-services').textContent

describe('Copy bundle item 4: the Anomalies page\'s cache is per organization', () => {
  it('switching organization on the same cache never shows the previous organization\'s anomalies or accounts', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(page(client))
    await waitFor(() => expect(servicesCard()).toContain('11'))
    expect(screen.getByTestId('account-filter').textContent).toContain('Org A account')

    // Organization B's answers are held back: until they arrive, nothing of A's may be on the page.
    let release!: () => void
    holdB = new Promise<void>((resolve) => { release = resolve })
    auth.org = 'org-b'
    view.rerender(page(client))
    expect(document.body.textContent).not.toContain('Org A account')
    expect(screen.queryByTestId('card-services')).toBeNull()
    expect(screen.queryByTestId('anomalies-page')).toBeNull()

    release()
    await waitFor(() => expect(servicesCard()).toContain('5'))
    expect(servicesCard()).not.toContain('11')
    expect(screen.getByTestId('account-filter').textContent).toContain('Org B account')
    expect(document.body.textContent).not.toContain('Org A account')
  })

  it('every organization-scoped key names the organization; prefix invalidation still reaches both organizations', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(page(client))
    await waitFor(() => expect(servicesCard()).toContain('11'))
    auth.org = 'org-b'
    view.rerender(page(client))
    await waitFor(() => expect(servicesCard()).toContain('5'))

    const keys = client.getQueryCache().getAll().map((q) => q.queryKey)
    // The dashboard's exact keys (app/(app)/dashboard/page.tsx), so the two pages share one entry per organization.
    for (const org of ['org-a', 'org-b']) {
      expect(keys).toContainEqual(['cost-anomalies', 'list', org])
      expect(keys).toContainEqual(['aws-accounts', org])
      expect(keys).toContainEqual(['cost-anomalies', 'trend-90d', org])
    }
    for (const key of keys.filter((k) => k[0] === 'cost-anomalies' || k[0] === 'aws-accounts')) {
      expect(key.some((part) => part === 'org-a' || part === 'org-b'), JSON.stringify(key)).toBe(true)
    }

    await client.invalidateQueries({ queryKey: LIST_KEY, refetchType: 'none' })
    for (const org of ['org-a', 'org-b']) expect(client.getQueryState(['cost-anomalies', 'list', org])?.isInvalidated).toBe(true)
    await client.invalidateQueries({ queryKey: ['aws-accounts'], refetchType: 'none' })
    for (const org of ['org-a', 'org-b']) expect(client.getQueryState(['aws-accounts', org])?.isInvalidated).toBe(true)
  })
})
