/**
 * /remediation truth fixes (remediation PR-0, stage-a.md §2.1 / R21):
 *   - Reject sends the reason typed into the panel (it used to send '').
 *   - The KPI counts are every workflow's, whatever tab is open (they used to
 *     count the open tab's list, so on Pending, Completed read 0).
 *   - A list failure on the counts query is an error, never zero counts.
 * Runs through the real remediation service (axios stubbed).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { api } from '@/lib/api'
import { renderWithKnownPlan } from '@/lib/contexts/__tests__/org-load-harness'
import { axiosError } from '@/lib/plan/__tests__/tier-required-fixture'
import RemediationPage from '../page'

vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 1, status: 'active' }], connection: 'connected' }) },
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/remediation',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), info: vi.fn() }) }))

const BASE = {
  organization_id: 'org-1', recommendation_id: null, resource_type: 'ec2', action_type: 'stop_instance', action_params: {},
  estimated_savings: 0, risk_level: 'low',
  approved_by: null, approved_by_email: null, approved_by_name: null, approved_at: null,
  rejected_at: null, rejection_reason: null, executed_by: null, executed_by_email: null,
  executed_by_name: null, executed_at: null, completed_at: null, execution_log: null,
  rollback_available: false, rollback_snapshot_id: null,
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
}
const wf = (id: string, resource_id: string, status: string) => ({ ...BASE, id, resource_id, status })
const PENDING = wf('wf-p', 'i-0pending', 'pending_approval')
const ALL = [PENDING, wf('wf-c1', 'i-0done1', 'completed'), wf('wf-c2', 'i-0done2', 'completed'), wf('wf-f', 'i-0failed', 'failed')]

const ok = (data: unknown) => ({ data: { success: true, data } })

/** GET /api/remediation?status=X answers only X's rows, as the server does. */
function stubList(options: { allFails?: boolean } = {}) {
  return vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    const detail = url.match(/^\/api\/remediation\/([^/?]+)$/)
    if (detail) return ok(ALL.find((w) => w.id === detail[1])) as never
    if (url === '/api/remediation') {
      if (options.allFails) throw axiosError(500, { success: false, error: 'Failed to list workflows' })
      return ok(ALL) as never
    }
    const status = url.match(/^\/api\/remediation\?status=(\w+)$/)
    if (status) return ok(ALL.filter((w) => w.status === status[1])) as never
    throw new Error(`unexpected ${url}`)
  })
}

/** The big number on the KPI tile labelled `label`. */
function kpi(label: string): string {
  const tile = screen.getAllByText(label).map((el) => el.closest('div')?.parentElement).find(Boolean)!
  return tile.querySelector('div[style*="font-size: 2rem"]')!.textContent!
}

describe('/remediation PR-0 truth fixes', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    localStorage.clear()
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('C4b-on ON-3: a completed stop on a finding whose only figure is AWS\'s (stored 0.00) adds nothing to the sum', async () => {
    const done = (id: string, estimated_savings: string) => ({ ...wf(id, `i-0${id}`, 'completed'), estimated_savings })
    const respond = (rows: unknown[]) => vi.spyOn(api, 'get').mockImplementation(async () => ok(rows) as never)
    respond([done('aws', '0.00'), done('listed', '30.00')])
    const { view } = await renderWithKnownPlan(<RemediationPage />, 'enterprise')
    await waitFor(() => expect(kpi('Estimated savings')).toMatch(/^\$30(\.00)?\/mo$/))
    view.unmount()
    respond([done('aws', '0.00')])
    await renderWithKnownPlan(<RemediationPage />, 'enterprise')
    await waitFor(() => expect(kpi('Estimated savings')).toBe('None yet'))
  })

  it('Reject sends the reason typed into the panel', async () => {
    stubList()
    const post = vi.spyOn(api, 'post').mockResolvedValue(ok({ ...PENDING, status: 'rejected' }) as never)

    await renderWithKnownPlan(<RemediationPage />, 'enterprise')
    fireEvent.click(await screen.findByText('i-0pending'))
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))
    fireEvent.change(screen.getByPlaceholderText('Rejection reason…'), { target: { value: '  not this one  ' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm Reject' })) })

    expect(post).toHaveBeenCalledWith('/api/remediation/wf-p/reject', { reason: 'not this one' })
  })

  it('Confirm Reject stays disabled with an empty or blank reason', async () => {
    stubList()
    const post = vi.spyOn(api, 'post')

    await renderWithKnownPlan(<RemediationPage />, 'enterprise')
    fireEvent.click(await screen.findByText('i-0pending'))
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }))
    fireEvent.change(screen.getByPlaceholderText('Rejection reason…'), { target: { value: '   ' } })

    expect((screen.getByRole('button', { name: 'Confirm Reject' }) as HTMLButtonElement).disabled).toBe(true)
    expect(post).not.toHaveBeenCalled()
  })

  it('the KPI counts are every workflow\'s, on the All tab and on a filtered tab', async () => {
    stubList()

    await renderWithKnownPlan(<RemediationPage />, 'enterprise')
    await screen.findByText('i-0pending')
    const counts = () => [kpi('Pending Approval'), kpi('Approved'), kpi('Completed'), kpi('Failed')]
    await waitFor(() => expect(counts()).toEqual(['1', '0', '2', '1']))

    // Each filtered tab lists only its rows; the counts never change.
    const TABS: Array<[string, string[]]> = [
      ['Pending', ['i-0pending']],
      ['Completed', ['i-0done1', 'i-0done2']],
      ['Failed', ['i-0failed']],
      ['Approved', []],
    ]
    for (const [tabName, shown] of TABS) {
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: tabName })) })
      await waitFor(() => {
        for (const w of ALL) {
          if (shown.includes(w.resource_id)) expect(screen.queryByText(w.resource_id)).not.toBeNull()
          else expect(screen.queryByText(w.resource_id)).toBeNull()
        }
      })
      expect(counts()).toEqual(['1', '0', '2', '1'])
    }
  })

  // The counts query shares its cache entry with the All tab's list, which the page always opens on,
  // so it cannot fail alone before loading once; this pins the shared failure path.
  it('if the unfiltered list (the counts) fails to load, the page shows the load error, never zero counts', async () => {
    stubList({ allFails: true })

    await renderWithKnownPlan(<RemediationPage />, 'enterprise')

    expect(await screen.findByText("Couldn't load workflows.")).toBeTruthy()
    expect(screen.queryByText('Pending Approval')).toBeNull()
  })
})
