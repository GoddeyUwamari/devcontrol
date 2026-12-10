/**
 * Multi-region default-on PR-1, RC-M1 (founder-approved sweep): the legacy /security page (NEXT_PUBLIC_SECURITY_V2
 * off, or demo mode) lists a finding from an earlier scan of a region not scanned now with the C-5 label
 * (REDESIGN_COPY.fromEarlier), and its "{n} unresolved findings" count, which counts the rows it lists, names that
 * part (the FD-3 pattern). An in-scope finding, and every workspace with nothing from an earlier scan, is unchanged.
 * Same request boundary as security-legacy-region-3d2.test.tsx. Synthetic data only.
 */
const NOW = vi.hoisted(() => {
  process.env.TZ = 'UTC'
  const now = Date.parse('2026-10-23T15:00:00Z')
  vi.useFakeTimers({ toFake: ['Date'], now })
  return now
})

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import SecurityPage from '../page'

const m = vi.hoisted(() => ({ routes: {} as Record<string, unknown> }))

function answer(path: string): Promise<{ data: unknown }> {
  if (!(path in m.routes)) return Promise.reject(Object.assign(new Error('404'), { response: { status: 404, data: {} } }))
  return Promise.resolve({ data: { success: true, data: m.routes[path] } })
}
vi.mock('@/lib/api', () => {
  const api = { get: (p: string) => answer(p), post: (p: string) => answer(p), put: (p: string) => answer(p), delete: (p: string) => answer(p) }
  return {
    default: api, api,
    handleApiResponse: (response: { data: { success: boolean; data: unknown; message?: string } }) => {
      if (!response.data.success) throw new Error(response.data.message || 'API request failed')
      return response.data.data
    },
  }
})
vi.mock('@/lib/services/demo-mode.service', () => ({ demoModeService: { isEnabled: () => false } }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const iso = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString()
const finding = (id: string, o: Record<string, unknown>) => ({
  id, organization_id: 'org-1', finding_key: id, category: 'networking', severity: 'high', title: `Finding ${id}`,
  recommendation: `Fix ${id}`, resource_identifier: `sg-${id}`, region: 'us-east-1', status: 'active',
  detected_at: iso(10), last_seen_at: iso(0), resolved_at: null, disposition: null, disposition_actor_id: null,
  disposition_at: null, disposition_note: null, evidence: null, created_at: iso(10), updated_at: iso(0),
  derived_status: 'active', framework_mapping: null, is_open: true, ...o,
})
const RDP_PLAIN = finding('rdp', { severity: 'critical', region: 'eu-west-1', title: 'RDP open to the world', last_seen_at: iso(52) })
const RDP = { ...RDP_PLAIN, from_earlier_scan: true }
const SSH = finding('ssh', { severity: 'critical', title: 'SSH open to the world' })

function routes(findings: unknown[]) {
  m.routes = {
    '/api/risk-score/current': null,
    '/api/compliance-frameworks': [],
    '/api/compliance-frameworks/scans/list?limit=50': [],
    '/api/security/account-findings': findings,
    '/api/anomalies': { anomalies: [] },
    '/api/anomalies/stats': { active: 0, total: 0 },
  }
  global.fetch = vi.fn().mockImplementation((url: string) => {
    const { pathname, search } = new URL(url, 'http://localhost')
    const path = pathname + search
    const ok = path in m.routes
    return Promise.resolve({ ok, status: ok ? 200 : 404, json: async () => (ok ? m.routes[path] : { error: 'failed' }) } as Response)
  }) as unknown as typeof fetch
}

async function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><SecurityPage /></QueryClientProvider>)
  await waitFor(() => expect(client.isFetching()).toBe(0))
  for (let i = 0; i < 5; i++) await act(() => new Promise((r) => setTimeout(r, 0)))
  await waitFor(() => expect(client.isFetching()).toBe(0))
}
const rowOf = (title: string) => screen.getByText(title).parentElement as HTMLElement

beforeEach(() => {
  vi.setSystemTime(NOW)
  localStorage.clear()
  localStorage.setItem('accessToken', 'fake-token')
  vi.stubEnv('NEXT_PUBLIC_SECURITY_V2', 'false')
})
afterEach(() => { vi.unstubAllEnvs() })

describe('RC-M1: legacy Security, a finding from an earlier scan', () => {
  it('OFF state: the eu-west-1 "RDP open to the world" finding carries the label; the count names it; the in-scope finding has none', async () => {
    routes([RDP, SSH])
    await show()
    const labels = screen.getAllByTestId('from-earlier-scan')
    expect(labels).toHaveLength(1)
    expect(labels[0]).toHaveTextContent(/^from an earlier scan$/)
    expect(rowOf('RDP open to the world')).toContainElement(labels[0])
    expect(rowOf('SSH open to the world').querySelector('[data-testid="from-earlier-scan"]')).toBeNull()
    expect(screen.getByText('2 unresolved findings · 1 from an earlier scan')).toBeInTheDocument()
  })

  it('another workspace (nothing from an earlier scan): no label, the count exactly as before', async () => {
    routes([RDP_PLAIN, SSH])
    await show()
    expect(screen.queryAllByTestId('from-earlier-scan')).toHaveLength(0)
    expect(document.body.textContent).not.toContain('from an earlier scan')
    expect(screen.getByText('2 unresolved findings')).toBeInTheDocument()
  })
})
