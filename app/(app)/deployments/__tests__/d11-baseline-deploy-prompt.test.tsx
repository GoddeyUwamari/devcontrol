/**
 * D11 billing-hold truth, commit 1: the Deployments monthly-limit prompt for a workspace that is NOT held,
 * pinned at the base commit (4799ac68) before any D11 change (Stage A §10 "No test today", §11.1, §12.1;
 * inventory keep-nonheld), owner and member. A 402 from "Record deployment" closes the form and shows the
 * stored-plan sentence with "Upgrade plan". Nothing here may change while D11 is built.
 *
 * The real page, modal, service, AuthProvider and shared axios client; only the transport is stubbed
 * (deployments-record.test.tsx's pattern).
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios'
import api from '@/lib/api'
import { AuthProvider } from '@/lib/contexts/auth-context'
import { authService } from '@/lib/services/auth.service'
import { organizationsService } from '@/lib/services/organizations.service'

const h = vi.hoisted(() => ({ getSubscription: vi.fn(), openPortal: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} }),
  usePathname: () => '/deployments',
  useSearchParams: () => new URLSearchParams(),
  redirect: vi.fn(),
}))
vi.mock('@/lib/hooks/useWebSocket', () => ({ useWebSocket: () => ({ socket: null }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: (state: { enabled: boolean }) => unknown) => selector({ enabled: false }) }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ tier: 'starter', isKnown: true, billingHold: false, lacksEntitlement: () => false }) }))
vi.mock('@/lib/services/stripe.service', () => ({ getSubscription: (...a: unknown[]) => h.getSubscription(...a), openCustomerPortal: (...a: unknown[]) => h.openPortal(...a) }))

import DeploymentsPage from '../page'

const ORG = { id: '00000000-0000-4000-8000-00000000000a', name: 'Org A', slug: 'org-a' }
const USER = { id: '00000000-0000-4000-8000-0000000000aa', email: 'user@example.invalid', fullName: 'User' }
const SVC = { id: '00000000-0000-4000-8000-000000000001', name: 'api-gateway', owner: 'o@example.invalid', team_id: null, team_name: null, github_url: null, created_at: '2026-10-01T00:00:00.000Z' }

function signIn(role: string) {
  const payload = btoa(JSON.stringify({ userId: USER.id, organizationId: ORG.id, role, type: 'access' }))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  localStorage.setItem('accessToken', `eyJhbGciOiJIUzI1NiJ9.${payload}.c2lnbmF0dXJl`)
  localStorage.setItem('refreshToken', 'refresh-token')
  localStorage.setItem('user', JSON.stringify(USER))
}

const NOT_HELD_BODY = {
  success: false, error: 'Resource limit reached', code: 'RESOURCE_LIMIT_REACHED',
  details: { resourceType: 'deployments', currentUsage: 50, maxLimit: 50, tier: 'starter', message: 'You have reached your deployments this month limit (50/50). Upgrade to add more deployments this month.' },
  upgrade: { cta: 'Upgrade to pro to increase your deployments this month limit.', url: '/settings/billing?upgrade=pro', nextTier: 'pro', currentLimit: 50, nextLimit: 500 },
}
let postData: unknown = undefined
const originalAdapter = api.defaults.adapter

const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
  const [p] = (config.url ?? '').split('?')
  const respond = (status: number, data: unknown) => ({ data, status, statusText: '', headers: {}, config })
  if (config.method === 'post' && p === '/api/deployments') {
    throw new AxiosError('Request failed with status code 402', 'ERR_BAD_REQUEST', config, null, respond(402, postData) as never)
  }
  if (p === '/api/services/registered') return respond(200, { success: true, services: [SVC], total: 1 })
  if (p === '/api/deployments/stats') {
    return respond(200, { success: true, stats: { window_days: 30, total: 0, success: 0, failed: 0, in_progress: 0, no_completion_recorded: 0, unknown: 0, change_failure_rate: null, organization_has_deployments: false, last_deployment: null } })
  }
  if (p === '/api/deployments') return respond(200, { success: true, data: [], total: 0, pagination: { limit: 25, offset: 0, total: 0 } })
  return respond(200, { success: true })
}

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
})
beforeEach(() => {
  localStorage.clear()
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  vi.spyOn(authService, 'getCurrentUser').mockResolvedValue({ ...USER, organizations: [ORG] } as never)
  vi.spyOn(organizationsService, 'getAll').mockResolvedValue([ORG] as never)
  api.defaults.adapter = adapter
  h.getSubscription.mockReset()
})
afterEach(() => {
  api.defaults.adapter = originalAdapter
  vi.restoreAllMocks()
  localStorage.clear()
})

async function recordAndRefuse() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><AuthProvider><DeploymentsPage /></AuthProvider></QueryClientProvider>)
  await act(async () => {})
  fireEvent.click(await screen.findByRole('button', { name: 'Record deployment' }))
  const dialog = await screen.findByTestId('record-deployment-modal')
  await within(dialog).findByRole('option', { name: SVC.name })
  fireEvent.change(within(dialog).getByLabelText('Service'), { target: { value: SVC.id } })
  fireEvent.click(within(dialog).getByLabelText('Succeeded'))
  fireEvent.click(within(dialog).getByRole('button', { name: 'Record deployment' }))
}

describe('D11 baseline: Deployments monthly-limit prompt, not held', () => {
  for (const role of ['owner', 'admin', 'member', 'viewer']) {
    for (const [label, data] of [['bare 402', undefined], ['402 with a resource-limit body, no hold reason', NOT_HELD_BODY]] as const) {
      it(`${role}, ${label}: the form closes; the stored-plan sentence and "Upgrade plan" to the upgrade page`, async () => {
        signIn(role)
        postData = data
        await recordAndRefuse()
        const link = await screen.findByRole('link', { name: 'Upgrade plan' })
        expect(link).toHaveAttribute('href', '/settings/billing/upgrade')
        expect(link.parentElement!.textContent).toBe("⚠️You've reached the monthly limit of recorded deployments on the starter plan. Upgrade to keep recording deployments.Upgrade plan")
        expect(screen.queryByTestId('record-deployment-modal')).toBeNull()
        expect(screen.queryByRole('button', { name: 'Update billing' })).toBeNull()
        expect(h.getSubscription).not.toHaveBeenCalled()
      })
    }
  }
})
