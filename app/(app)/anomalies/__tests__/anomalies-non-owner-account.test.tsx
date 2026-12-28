/**
 * PR-P: a non-owner reads only the last four digits of an account ID, in the
 * accounts list and (Amendment 3) in the anomalies answer, so the anomalies page
 * and the dashboard row find the connected account by the server's `connected`
 * flag. Everything they show matches the owner's view.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ACCOUNT_A, ACCOUNT_B, EC2, coverage, day, detailFor, list, mainDays } from './anomalies-fixtures'
import { connectedAccountKeyOf, connectedCoverage, groupDays } from '../anomalies-model'
import { anomalyCoverage } from '../../dashboard/anomalyCoverage'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
const listed = vi.hoisted(() => ({ id: '' }))
vi.mock('@/lib/api', () => ({ default: http, api: http }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ status: 'known', isKnown: true, isPro: true, isEnterprise: false, tier: 'pro', retry: vi.fn() }) }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-under-test' } }) }))
vi.mock('@/lib/services/organizations.service', () => ({ organizationsService: { getMembers: vi.fn(async () => []) } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, account_id: listed.id, nickname: 'Production', status: 'active' }], connection: 'connected' }) },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => '/anomalies', useSearchParams: () => new URLSearchParams() }))

import AnomaliesPage from '../page'

const MASKED = `…${ACCOUNT_A.slice(-4)}`
/** A former account whose last four digits are ACCOUNT_B's. */
const TWIN = '333333333333'
const flagged = () => [coverage({ connected: true }), coverage({ awsAccountId: ACCOUNT_B, connected: false })]
/** The anomalies answer as a non-owner reads it: every account ID shortened, with the server's opaque key beside it. */
const KEYS: Record<string, string> = { [ACCOUNT_A]: 'key-one', [ACCOUNT_B]: 'key-two', [TWIN]: 'key-twin' }
const shortened = <T,>(value: T): T => JSON.parse(JSON.stringify(value), (_, v) =>
  (v && typeof v === 'object' && typeof v.awsAccountId === 'string' ? { ...v, awsAccountId: `…${v.awsAccountId.slice(-4)}`, accountKey: KEYS[v.awsAccountId] } : v))
const trend = Array.from({ length: 8 }, (_, i) => ({ date: `2026-11-${20 + i}`, reportState: 'final', byService: [{ service: 'AWS Lambda', amount: 4 }] }))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-01T15:00:00.000Z'))
  http.get.mockImplementation(async (url: string) => ({ data: { success: true, data: url === '/api/cost-anomalies' ? (listed.id === ACCOUNT_A ? (d: unknown) => d : shortened)(list(mainDays(), flagged())) : trend } }))
})
afterEach(() => vi.useRealTimers())

async function pageText(accountId: string) {
  listed.id = accountId
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const { container } = render(<QueryClientProvider client={client}><AnomaliesPage /></QueryClientProvider>)
  await screen.findAllByTestId('spend-change-row')
  const text = container.textContent
  cleanup()
  return text
}

describe('a non-owner sees the same connected account', () => {
  it('the anomalies page reads the same with the short ID as with the full one', async () => {
    const owner = await pageText(ACCOUNT_A)
    expect(owner).toContain('Production')
    expect(await pageText(MASKED)).toBe(owner)
  })

  it("the dashboard's anomaly row is the same", () => {
    const row = (listedId: string) => {
      const anomalies = listedId === ACCOUNT_A ? list(mainDays(), flagged()) : shortened(list(mainDays(), flagged()))
      return anomalyCoverage({ isDemoActive: false, plan: 'included', list: anomalies, error: null, connectedAccountId: connectedAccountKeyOf(anomalies.coverage, listedId), now: Date.now() })
    }
    expect(row(MASKED)).toEqual(row(ACCOUNT_A))
    expect(row(MASKED).row?.status).toBe('checked')
  })

  it("a former account with the same last four digits doesn't lend its runs to the connected one", () => {
    const same = [coverage({ awsAccountId: MASKED, connected: false }), coverage({ awsAccountId: MASKED, connected: true, lastDetection: null })]
    expect(connectedCoverage(same, MASKED)).toEqual([same[1]])
    expect(connectedCoverage([coverage()], ACCOUNT_A)).toHaveLength(1)
  })

  it('no flag (an older server) uses the listed ID; no connected account is never one', () => {
    expect(connectedAccountKeyOf([coverage()], ACCOUNT_A)).toBe(ACCOUNT_A)
    expect(connectedAccountKeyOf(flagged(), null)).toBeNull()
    expect(connectedAccountKeyOf(undefined, MASKED)).toBe(MASKED)
  })
})

describe('a former account with the same last four digits (review L-2)', () => {
  const MINE = '00000000-0000-4000-8000-00000000aa01'
  const THEIRS = '00000000-0000-4000-8000-00000000aa02'
  // Here the connected account is ACCOUNT_B: it and TWIN are placeholders with the same last four digits.
  const MASKED_B = `…${ACCOUNT_B.slice(-4)}`
  // Adjacent open days of one service: grouped by the last four digits they would be one row.
  const twins = () => [
    day({ id: MINE, awsAccountId: ACCOUNT_B, service: EC2, usageDay: '2026-11-25', spend: 1410, baseline: 310, severity: 'high' }),
    day({ id: THEIRS, awsAccountId: TWIN, service: EC2, usageDay: '2026-11-26', spend: 200, baseline: 80, severity: 'medium' }),
  ]
  const answer = () => shortened(list(twins(), [coverage({ awsAccountId: ACCOUNT_B, connected: true }), coverage({ awsAccountId: TWIN, connected: false })]))

  async function renderTwins() {
    listed.id = MASKED_B
    http.post.mockReset().mockResolvedValue({ data: { success: true, data: {} } })
    http.get.mockImplementation(async (url: string) => {
      const found = twins().find((d) => url === `/api/cost-anomalies/${d.id}`)
      return { data: { success: true, data: url === '/api/cost-anomalies' ? answer() : found ? shortened(detailFor([found])) : trend } }
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><AnomaliesPage /></QueryClientProvider>)
    return within(await screen.findByTestId('anomalies-table'))
  }
  afterEach(cleanup)

  it('they stay two rows, under their own names, and the account filter tells them apart', async () => {
    const table = await renderTwins()
    const rows = table.getAllByTestId('anomaly-group-row').map((r) => r.textContent)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toContain('Production')
    expect(rows[1]).toContain('Account ending 3333')
    const filter = screen.getByTestId('account-filter') as HTMLSelectElement
    expect([...filter.options].map((o) => o.textContent)).toEqual(['All accounts (2)', 'Account ending 3333', 'Production'])
    fireEvent.change(filter, { target: { value: 'key-twin' } })
    expect(table.getAllByTestId('anomaly-group-row').map((r) => r.textContent)).toEqual([rows[1]])
  })

  it.each([[0, MINE], [1, THEIRS]])('acknowledging row %i sends only its own finding', async (row, id) => {
    const table = await renderTwins()
    fireEvent.click(within(table.getAllByTestId('anomaly-group-row')[row]).getByRole('button', { name: /View details/ }))
    const panel = await screen.findByTestId('anomaly-detail')
    fireEvent.click(await within(within(panel).getByTestId('detail-actions')).findByRole('button', { name: 'Acknowledge' }))
    await waitFor(() => expect(http.post).toHaveBeenCalled())
    await within(panel).findByTestId('action-result')
    expect(http.post.mock.calls.map(([url]) => url)).toEqual([`/api/cost-anomalies/${id}/acknowledge`])
  })

  it("the dashboard counts only the connected account's open rows, as for an owner", () => {
    const row = (l: ReturnType<typeof list>) => anomalyCoverage({ isDemoActive: false, plan: 'included', list: l, error: null, connectedAccountId: connectedAccountKeyOf(l.coverage, MASKED_B), now: Date.now() }).row
    expect(row(answer())?.lines[0]).toContain('1 open')
    expect(row(answer())).toEqual(row(list(twins(), [coverage({ awsAccountId: ACCOUNT_B, connected: true }), coverage({ awsAccountId: TWIN, connected: false })])))
  })

  it('without keys (an owner, or an older server) full IDs keep them apart', () => {
    expect(groupDays(twins())).toHaveLength(2)
  })
})
