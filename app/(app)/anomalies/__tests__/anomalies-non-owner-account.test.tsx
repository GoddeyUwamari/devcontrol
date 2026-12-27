/**
 * PR-P: a non-owner's accounts list holds only the last four digits of an account
 * ID, so the anomalies page and the dashboard row find the connected account by
 * the server's `connected` flag. Everything they show matches the owner's view.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ACCOUNT_A, ACCOUNT_B, coverage, list, mainDays } from './anomalies-fixtures'
import { connectedAccountIdOf } from '../anomalies-model'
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
const flagged = () => [coverage({ connected: true }), coverage({ awsAccountId: ACCOUNT_B, connected: false })]
const trend = Array.from({ length: 8 }, (_, i) => ({ date: `2026-11-${20 + i}`, reportState: 'final', byService: [{ service: 'AWS Lambda', amount: 4 }] }))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-01T15:00:00.000Z'))
  http.get.mockImplementation(async (url: string) => ({ data: { success: true, data: url === '/api/cost-anomalies' ? list(mainDays(), flagged()) : trend } }))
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
      const anomalies = list(mainDays(), flagged())
      return anomalyCoverage({ isDemoActive: false, plan: 'included', list: anomalies, error: null, connectedAccountId: connectedAccountIdOf(anomalies.coverage, listedId), now: Date.now() })
    }
    expect(row(MASKED)).toEqual(row(ACCOUNT_A))
    expect(row(MASKED).row?.status).toBe('checked')
  })

  it('no flag (an older server) uses the listed ID; no connected account is never one', () => {
    expect(connectedAccountIdOf([coverage()], ACCOUNT_A)).toBe(ACCOUNT_A)
    expect(connectedAccountIdOf(flagged(), null)).toBeNull()
    expect(connectedAccountIdOf(undefined, MASKED)).toBe(MASKED)
  })
})
