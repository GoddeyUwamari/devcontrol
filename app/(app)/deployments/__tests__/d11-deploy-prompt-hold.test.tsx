/**
 * D11 billing-hold truth, Deployments monthly-limit prompt while held (locked mock r2.1 DeployPrompt;
 * inventory deploy-held, upd-billing; FD-1, RL-1), by viewer, on the rendered page. The record 402's body
 * reaches the page (onPlanLimit(body)); while its details.reason is a billing hold the prompt shows the
 * server's details.message (real used/max), "Update billing" (Customer Portal) only for an owner/admin
 * with a Stripe subscription, nothing for anyone else, never "Upgrade plan".
 */
import { describe, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, act, waitFor } from '@testing-library/react'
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
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ tier: 'starter', isKnown: true, billingHold: true, lacksEntitlement: () => false }) }))
vi.mock('@/lib/services/stripe.service', () => ({ getSubscription: (...a: unknown[]) => h.getSubscription(...a), openCustomerPortal: (...a: unknown[]) => h.openPortal(...a) }))

import DeploymentsPage from '../page'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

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
  h.openPortal.mockReset()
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


const TAIL = "Your payment needs attention, so the Visibility plan's limits apply until it's resolved."
const heldBody = (reason: string, used: number, max: number) => ({
  success: false, error: 'Resource limit reached', code: 'RESOURCE_LIMIT_REACHED',
  details: { resourceType: 'deployments', currentUsage: used, maxLimit: max, tier: 'free', reason, message: `You've reached your monthly deployment limit (${used}/${max}). ${TAIL}` },
})
const summary = (manage: boolean) => ({ success: true, data: { tier: 'starter', plan: { entitlementHold: 'payment' }, actions: { selfServe: manage ? 'change_plan' : 'none', showUpgrade: false, manageSubscription: manage } } })

/** The prompt box around the held sentence. */
async function prompt(sentence: string) {
  const el = await screen.findByText(sentence)
  return el.closest('div.bg-amber-50') as HTMLElement
}

/** Let the held billing-summary read answer before asserting an absence (an action could only appear after it). */
async function summarySettled() {
  await waitFor(() => expect(h.getSubscription).toHaveBeenCalled())
  await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
}

describe('D11 Deployments prompt while held', () => {
  for (const [reason, used, max] of [['BILLING_RESTRICTED', 14, 10], ['SUBSCRIPTION_INACTIVE', 10, 10]] as const) {
    const sentence = `You've reached your monthly deployment limit (${used}/${max}). ${TAIL}`
    for (const role of ['owner', 'admin'] as const) {
      heldIt(`${reason} ${used}/${max}, ${role} with a Stripe subscription: deploy-held and "Update billing" (opens the portal)`, async () => {
        signIn(role)
        postData = heldBody(reason, used, max)
        h.getSubscription.mockResolvedValue(summary(true))
        h.openPortal.mockResolvedValue({ success: true, data: { url: null } })
        await recordAndRefuse()
        const box = await prompt(sentence)
        const button = await within(box).findByRole('button', { name: 'Update billing' })
        expect(box.textContent).toBe(`⚠️${sentence}Update billing`)
        expect(within(box).queryByRole('link')).toBeNull()
        expect(screen.queryByRole('link', { name: 'Upgrade plan' })).toBeNull()
        expect(screen.queryByTestId('record-deployment-modal')).toBeNull()
        fireEvent.click(button)
        await waitFor(() => expect(h.openPortal).toHaveBeenCalledTimes(1))
      })
    }

    heldIt(`${reason}, owner without a Stripe subscription (managed): the sentence alone`, async () => {
      signIn('owner')
      postData = heldBody(reason, used, max)
      h.getSubscription.mockResolvedValue(summary(false))
      await recordAndRefuse()
      const box = await prompt(sentence)
      await waitFor(() => expect(h.getSubscription).toHaveBeenCalled())
      expect(box.textContent).toBe(`⚠️${sentence}`)
      expect(within(box).queryByRole('button')).toBeNull()
      expect(within(box).queryByRole('link')).toBeNull()
    })

    for (const role of ['member', 'viewer'] as const) {
      heldIt(`${reason}, ${role}: the sentence alone, no action`, async () => {
        signIn(role)
        postData = heldBody(reason, used, max)
        h.getSubscription.mockResolvedValue(summary(true))
        await recordAndRefuse()
        const box = await prompt(sentence)
        await summarySettled()
        expect(box.textContent).toBe(`⚠️${sentence}`)
        expect(box.querySelector('a, button')).toBeNull()
      })
    }
  }
})
