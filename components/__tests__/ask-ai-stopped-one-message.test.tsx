/**
 * Ask AI stopped (founder ruling L3): the command palette and the Costs page show one message, and never
 * "temporarily unavailable" with the paused text. The result is what the backend's unavailableResult() sends
 * (nl-query-executor.service.ts); that it leaves `explanation` empty is pinned in nl-query-execute-route.test.ts.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ execute: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-test', name: 'Org Test' }, user: { id: 'u' } }) }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ isPro: true, tier: 'pro', isKnown: true, billingHold: false, holdReasonFor: () => undefined }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => 'owner', useIsBillingAdmin: () => true }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: (s: { enabled: boolean }) => unknown) => selector({ enabled: false }) }))
vi.mock('@/lib/services/services.service', () => ({ servicesService: { getAll: vi.fn().mockResolvedValue([]) } }))
vi.mock('@/lib/services/deployments.service', () => ({ deploymentsService: { getAll: vi.fn().mockResolvedValue([]) } }))
vi.mock('@/lib/services/infrastructure.service', () => ({ infrastructureService: { getAll: vi.fn().mockResolvedValue([]) } }))
vi.mock('@/lib/services/platform-stats.service', () => ({ platformStatsService: { getCostSummary: () => new Promise(() => {}) } }))
vi.mock('@/lib/services/cost-recommendations.service', () => ({
  costRecommendationsService: { getStats: () => new Promise(() => {}), getAll: () => new Promise(() => {}), getAnalysisRuns: () => new Promise(() => {}), getOptimizationRules: () => new Promise(() => {}) },
}))
vi.mock('@/lib/services/aws-resources.service', () => ({ awsResourcesService: { getDiscoveryJobs: async () => [] } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'a', status: 'active' }], connection: 'connected' }) } }))
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: async () => ({ account: { connected: true, status: 'active', home_region: 'xx-test-1' } }) } }))
vi.mock('@/lib/services/nl-query.service', () => ({ nlQueryService: { executeQuery: (...a: unknown[]) => h.execute(...a) } }))

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CommandPalette } from '../command-palette'
import CostsPage from '../../app/(app)/costs/page'

const PAUSED = "AI answers are paused for this workspace because of a problem in DevControl's records of your connected AWS accounts. Contact support with the reference. Reference: DC-BCDFGHJKLMNP."
const UNAVAILABLE = 'Ask AI is temporarily unavailable.'
const stopped = (message: string) => ({
  intent: { target: 'none', filters: {}, explanation: '' },
  data: { type: 'none', outcome: 'unavailable', rows: [], summary: message, columns: [], evidence: { state: 'unavailable', source: 'Ask AI', provenance: null, period: null, asOf: null, reason: message } },
  executedAt: '2026-12-30T12:00:00Z', rowCount: 0, executionMs: 0,
})
const show = (ui: React.ReactElement) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>)

const SCREENS: Array<[string, () => Promise<void>]> = [
  ['command palette', async () => {
    show(<CommandPalette />)
    await act(async () => { fireEvent.keyDown(document, { key: 'k', metaKey: true }) })
    const input = (await screen.findByRole('dialog')).querySelector('input')!
    await act(async () => { fireEvent.change(input, { target: { value: 'show all my resources' } }) })
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }) })
  }],
  ['Costs page', async () => {
    show(<CostsPage />)
    await screen.findByTestId('ask-ai')
    const input = document.getElementById('ask-ai-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'What is my AWS spend this month?' } })
    fireEvent.submit(input.closest('form')!)
  }],
]

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
  }
})
beforeEach(() => {
  vi.clearAllMocks()
  global.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof fetch
})

describe.each(SCREENS)('Ask AI stopped: %s', (_name, ask) => {
  it.each([['paused (tables disagree, malformed or missing ID)', PAUSED], ['timeout or read failure', UNAVAILABLE]])('%s: one message', async (_case, message) => {
    h.execute.mockResolvedValue(stopped(message))
    await ask()
    await waitFor(() => expect(document.body.textContent).toContain(message))
    const text = document.body.textContent ?? ''
    expect(text.split(message)).toHaveLength(2)
    expect(text.match(/temporarily unavailable/g) ?? []).toHaveLength(message === UNAVAILABLE ? 1 : 0)
  })
})
