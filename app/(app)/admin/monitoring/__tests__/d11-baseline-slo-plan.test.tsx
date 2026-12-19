/**
 * D11 billing-hold truth, commit 1: the Operational Health "Service level objectives" row (A6) for a
 * workspace that is NOT held, pinned at the base commit (4799ac68) before any D11 change (Stage A §7 A6,
 * §11.1, §12.1; inventory keep-nonheld), owner, admin and member: a plan below Revenue Protection, or an
 * Enterprise plan the server refuses with TIER_REQUIRED (no hold reason), shows "On Revenue Protection"
 * and "See plans →" to the upgrade page. Reused, not duplicated: operational-health-page.test.tsx
 * ("Enterprise, but the server says TIER_REQUIRED", "%s: On Revenue Protection with no SLO request").
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, act, within } from '@testing-library/react'
import OperationalHealthV2 from '../operational-health/OperationalHealthV2'
import { homeOnlyCoverage } from './__fixtures__/discovery-coverage'

type Call = { path: string; resolve: (v: unknown) => void; reject: (e: unknown) => void; done?: boolean }
const m = vi.hoisted(() => ({ calls: [] as Call[], plan: { status: 'known', tier: 'pro' }, role: 'owner' as string | null }))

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

function expectOnPlan() {
  const row = screen.getByTestId('monitor-slos')
  expect(within(row).getByTestId('monitor-chip')).toHaveTextContent('On Revenue Protection')
  expect(within(row).getByRole('link', { name: 'See plans →' })).toHaveAttribute('href', '/settings/billing/upgrade')
  expect(within(row).queryByText(/billing/i)).toBeNull()
}

describe('D11 baseline: Operational Health SLO row, not held', () => {
  for (const role of ['owner', 'admin', 'member'] as const) {
    it(`${role}, Optimization Engine: "On Revenue Protection" and "See plans →"`, async () => {
      m.role = role
      m.plan = { status: 'known', tier: 'pro' }
      render(<OperationalHealthV2 />)
      await flush()
      await settle()
      expectOnPlan()
    })
    it(`${role}, Enterprise refused with TIER_REQUIRED (no reason): "On Revenue Protection" and "See plans →"`, async () => {
      m.role = role
      m.plan = { status: 'known', tier: 'enterprise' }
      render(<OperationalHealthV2 />)
      await flush()
      await answer('/api/slos/evaluate', Object.assign(new Error('402'), {
        response: { status: 402, data: { success: false, code: 'TIER_REQUIRED', details: { currentTier: 'pro', requiredTier: 'enterprise' }, upgrade: { url: '/settings/billing?upgrade=enterprise' } } },
      }), true)
      await settle()
      expectOnPlan()
    })
  }
})
