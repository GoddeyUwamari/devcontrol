/**
 * D11 billing-hold truth, A6 (locked mock r2.1 A6; inventory a6-chip, hold-feature): the Operational Health
 * "Service level objectives" row while held, by viewer, on the rendered page. The hold is the SLO 402's
 * details.reason (useSloSummary now keeps it; a stored-Enterprise plan always asks). The row reads
 * "Not checked", the billing sentence (+ " Ask an organization owner or admin to update billing." for anyone
 * but an owner/admin), and "Go to billing →" to Billing for an owner/admin. Never "On Revenue Protection" or
 * "See plans →". Not held: d11-baseline-slo-plan.test.tsx.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, within } from '@testing-library/react'
import OperationalHealthV2 from '../operational-health/OperationalHealthV2'
import { homeOnlyCoverage } from './__fixtures__/discovery-coverage'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

type Call = { path: string; resolve: (v: unknown) => void; reject: (e: unknown) => void; done?: boolean }
const m = vi.hoisted(() => ({ calls: [] as Call[], plan: { status: 'known', tier: 'enterprise' }, role: 'owner' as string | null }))

vi.mock('@/lib/api', () => {
  const get = (path: string) => new Promise((resolve, reject) => { m.calls.push({ path, resolve, reject }) })
  const api = { get, post: get, put: get, delete: get, patch: get }
  return {
    default: api,
    api,
    handleApiResponse: (response: { data: { success: boolean; data: unknown } }) => {
      if (!response.data.success) throw new Error('API request failed')
      return response.data.data
    },
  }
})
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ status: m.plan.status, tier: m.plan.tier, isKnown: true, billingHold: false, holdReasonFor: () => undefined }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => m.role, useIsBillingAdmin: () => m.role === 'owner' || m.role === 'admin' }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const ZERO = { count: 0, measured: 0, passing: 0, needs_attention: 0, failing: 0, check_unknown: 0, check_failed: 0, neutral: 0, stopped: 0, no_activity: 0, not_enough_traffic: 0, not_measured: 0, outside_scope: 0, reporting: 0, no_telemetry: 0, unknown: 0 }
const EC2 = { ...ZERO, count: 2, measured: 2, passing: 2, reporting: 2 }
const RESOURCES = {
  status: 'ok', region: 'us-east-1', account_count: 1, multiple_accounts: false, range: '1h', collection: 'complete',
  checked_at: '2026-10-29T14:59:00.000Z', captured_at: '2026-10-29T14:59:00.000Z', inventory_capped: false, inventory_capped_reasons: [],
  type_summary: { ec2: { count: 2, passing: 2, needs_attention: 0, failing: 0, other: 0 } },
  type_breakdown: { ec2: EC2 }, fleet_summary: EC2, resources: [], pagination: { shown: 0, total: 2, has_more: false, cursor: null },
}
const ALARMS = { status: 'ok', reason: null, checked_at: '2026-10-29T14:59:00.000Z', region: 'us-east-1', in_alarm: [], in_alarm_complete: true, configured_count: 3, configured_count_complete: true, truncated: false }
const ok = (data: unknown) => ({ data: { success: true, data } })

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve() })
}
async function answer(prefix: string, value: unknown, fail = false) {
  const call = [...m.calls].reverse().find((c) => c.path.startsWith(prefix) && !c.done)
  if (!call) throw new Error(`no pending call for ${prefix}`)
  call.done = true
  if (fail) call.reject(value)
  else call.resolve(value)
  await flush()
}
async function settle() {
  await answer('/api/observability/resources', ok(RESOURCES))
  await answer('/api/observability/alarms', ok(ALARMS))
  await answer('/api/services/coverage', { data: { success: true, coverage: homeOnlyCoverage() } })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: Date.parse('2026-10-29T15:00:00Z') })
  m.calls.length = 0
  global.fetch = vi.fn(() => Promise.reject(new Error('the page must not use fetch'))) as unknown as typeof fetch
})
afterEach(() => { vi.useRealTimers() })

const SENT = {
  BILLING_RESTRICTED: 'This feature is paused because of a payment issue. Your Revenue Protection plan is unchanged — update your payment details to restore access.',
  SUBSCRIPTION_INACTIVE: "This feature is paused because your Revenue Protection subscription isn't active. Go to billing to complete or resume it.",
} as const
const ASK = 'Ask an organization owner or admin to update billing.'
const refused = (reason?: string) => Object.assign(new Error('402'), {
  response: { status: 402, data: { success: false, code: 'TIER_REQUIRED', details: { currentTier: 'free', requiredTier: 'enterprise', ...(reason ? { reason } : {}) }, upgrade: { url: '/settings/billing?upgrade=enterprise' } } },
})

async function heldRow(reason?: string) {
  render(<OperationalHealthV2 />)
  await flush()
  await answer('/api/slos/evaluate', refused(reason), true)
  await settle()
  const row = screen.getByTestId('monitor-slos')
  expect(within(row).getByTestId('monitor-chip')).toHaveTextContent('Not checked')
  expect(row).toHaveAttribute('data-state', 'not_checked')
  expect(within(row).queryByText(/On Revenue Protection/)).toBeNull()
  expect(within(row).queryByRole('link', { name: /See plans/ })).toBeNull()
  return row
}

describe('D11 A6: Operational Health SLO row while held', () => {
  for (const reason of ['BILLING_RESTRICTED', 'SUBSCRIPTION_INACTIVE'] as const) {
    for (const role of ['owner', 'admin'] as const) {
      heldIt(`${reason}, ${role}: "Not checked", the billing sentence and "Go to billing →"`, async () => {
        m.role = role
        const row = await heldRow(reason)
        expect(within(row).getByText(SENT[reason])).toBeInTheDocument()
        expect(within(row).getByRole('link', { name: 'Go to billing →' })).toHaveAttribute('href', '/settings/billing')
      })
    }
    for (const role of ['member', 'viewer', null] as const) {
      heldIt(`${reason}, ${role ?? 'role not read'}: "Not checked", the sentence + " Ask…", no link`, async () => {
        m.role = role
        const row = await heldRow(reason)
        expect(within(row).getByText(`${SENT[reason]} ${ASK}`)).toBeInTheDocument()
        expect(within(row).queryByRole('link')).toBeNull()
      })
    }
  }
})

describe('D11 A6: not held stays today\'s row', () => {
  it('Enterprise refused with TIER_REQUIRED and no reason: "On Revenue Protection" and "See plans →"', async () => {
    m.role = 'owner'
    render(<OperationalHealthV2 />)
    await flush()
    await answer('/api/slos/evaluate', refused(), true)
    await settle()
    const row = screen.getByTestId('monitor-slos')
    expect(within(row).getByTestId('monitor-chip')).toHaveTextContent('On Revenue Protection')
    expect(within(row).getByRole('link', { name: 'See plans →' })).toHaveAttribute('href', '/settings/billing/upgrade')
  })
})
