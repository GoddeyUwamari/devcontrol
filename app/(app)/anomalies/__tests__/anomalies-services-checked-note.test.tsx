/**
 * Copy bundle item 3a: with nothing unusual, the "Services checked" card counts every service the detector checked
 * (14+ finished days, any spend: backend series.ts servicesEvaluated), while "Spend changes by service" lists only
 * the services with charges on its day or the 7 finished days before it (anomalies-model spendChanges). When the
 * list is shorter, a note says why. Through the real page, @/lib/api answered per URL; placeholder data only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ACCOUNT_A, EC2, S3, coverage, list, mainDays, run } from './anomalies-fixtures'

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))
vi.mock('@/lib/api', () => ({ default: http, api: http }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ status: 'known', isKnown: true, isPro: true, isEnterprise: false, tier: 'pro', retry: vi.fn() }) }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-under-test' } }) }))
vi.mock('@/lib/services/organizations.service', () => ({ organizationsService: { getMembers: vi.fn(async () => []) } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, account_id: ACCOUNT_A, nickname: 'Production', status: 'active' }], connection: 'connected' }) },
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }), usePathname: () => '/anomalies', useSearchParams: () => new URLSearchParams() }))

import AnomaliesPage from '../page'

const ok = (data: unknown) => ({ data: { success: true, data } })
/** EC2 and S3 charged on Nov 20–27 (all final): two services in "Spend changes by service". */
const trend = () => Array.from({ length: 8 }, (_, i) => ({ date: `2026-11-${20 + i}`, reportState: 'final', byService: [{ service: EC2, amount: 40 }, { service: S3, amount: 4 }] }))

function serve(days = [] as ReturnType<typeof mainDays>, servicesEvaluated = 14) {
  const cov = [coverage({ lastDetection: run({ servicesEvaluated }), lastSuccessfulDetection: run({ servicesEvaluated }) })]
  http.get.mockImplementation(async (url: string) => {
    if (url === '/api/cost-anomalies') return ok(list(days, cov))
    if (url === '/api/platform/costs/trend') return ok(trend())
    throw new Error(`unexpected GET ${url}`)
  })
}
function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><AnomaliesPage /></QueryClientProvider>)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-01T15:00:00.000Z'))
})
afterEach(() => vi.useRealTimers())

describe('Copy bundle item 3a: services checked vs the services listed', () => {
  it('nothing unusual, 14 checked, 2 listed: the note says the unlisted services had no charges, at both widths', async () => {
    serve()
    renderPage()
    await screen.findAllByTestId('spend-change-row')
    expect(screen.getByTestId('card-services').textContent).toContain('14')
    const notes = screen.getAllByTestId('spend-changes-not-listed')
    expect(notes).toHaveLength(2) // the desktop table's footer and the phone list's
    for (const note of notes) {
      expect(note.textContent).toBe("Services with no charges on Nov 27 or the 7 finished days before it aren't listed, so this shows fewer than the 14 services checked.")
    }
  })

  it('no note when every checked service is listed', async () => {
    serve([], 2)
    renderPage()
    await screen.findAllByTestId('spend-change-row')
    expect(screen.queryByTestId('spend-changes-not-listed')).toBeNull()
  })

  it('no note while the card shows "Services affected" (open anomalies), not a checked count', async () => {
    serve(mainDays().filter((d) => d.awsAccountId === ACCOUNT_A))
    renderPage()
    await screen.findAllByTestId('spend-change-row')
    expect(screen.getByTestId('card-services').textContent).toMatch(/Services affected/)
    expect(screen.queryByTestId('spend-changes-not-listed')).toBeNull()
  })
})
