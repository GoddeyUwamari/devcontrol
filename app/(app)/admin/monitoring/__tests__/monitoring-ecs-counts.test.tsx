/**
 * ECS UI follow-up on /admin/monitoring (copy §3, D2): the page shares checkCountsFrom with
 * the Dashboard, so its three "undetermined" strings also show "N scaled to zero" and
 * "N deleted" on their own, and read exactly as before without them. Fixtures only (the
 * harness is monitoring-truthfulness.test.tsx's).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import MonitoringPage from '../page'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: (s: { enabled: boolean }) => unknown) => selector({ enabled: false }) }))
vi.mock('@/lib/services/alert-history.service', () => ({ alertHistoryService: { getAlertHistory: vi.fn().mockResolvedValue({ data: [] }) } }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const ec2 = { resourceId: 'i-123', name: 'i-123', description: 'EC2 · i-123', resourceType: 'ec2', status: 'healthy', uptime: 99.9, responseTimeMs: null, errorRate: null, critical: true, monitored: true }

function metrics(healthSummary: Record<string, unknown>) {
  return {
    accountId: 'acct-1', nickname: null, region: 'us-east-1', uptime: 99.9, avgResponseTimeMs: 120, requestsPerMinute: 10, errorRate: 0, monthlyCost: 100, trendPercent: 0,
    responseTimeHistory: [],
    coverage: { ec2: true, loadBalancer: false, rds: false, dynamodb: false, ecs: true, eks: false },
    resourceCounts: { ec2: { shown: 1, total: 1 }, loadBalancer: { shown: 0, total: 0 }, rds: { shown: 0, total: 0 }, lambda: { shown: 0, total: 0 }, dynamodb: { shown: 0, total: 0 }, ecs: { shown: 0, total: 0 }, eks: { shown: 0, total: 0 } },
    healthSummary, systemStatus: 'healthy', pagination: { shown: 1, total: 1, hasMore: false, cursor: null }, services: [ec2], capturedAt: new Date().toISOString(),
  }
}

function serve(data: unknown) {
  global.fetch = vi.fn().mockImplementation((url: string) => {
    if (url.includes('/api/cloudwatch/status')) return Promise.resolve({ ok: true, json: async () => ({ success: true, data: { connected: true } }) })
    if (url.includes('/api/cloudwatch/metrics')) return Promise.resolve({ ok: true, json: async () => ({ success: true, data }) })
    if (url.includes('/api/prometheus/health')) return Promise.resolve({ ok: false })
    return Promise.resolve({ ok: false, json: async () => ({}) })
  }) as unknown as typeof fetch
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => vi.restoreAllMocks())

describe('/admin/monitoring counts with ECS services scaled to zero or deleted', () => {
  // 12 reporting: 9 with no issues, 1 undetermined, 1 scaled to zero, 1 being deleted.
  const summary = { total: 13, healthy: 9, degraded: 0, critical: 0, down: 0, monitored: 12, ecs: { scaledToZero: 1, deleting: 1, inactive: 0 } }

  it('header line, status sentence and Resource Checks tile each name them on their own', async () => {
    serve(metrics(summary))
    render(<MonitoringPage />)
    const card = (await screen.findByText('9 of 12')).parentElement as HTMLElement
    expect(card).toHaveTextContent('with no issues detected · 1 undetermined · 1 scaled to zero · 1 deleted')
    expect(screen.getByTestId('check-summary')).toHaveTextContent(/^No issues detected\s*· 12 resources reporting telemetry · 9 with no issues detected · 0 with issues · 1 undetermined · 1 scaled to zero · 1 deleted$/)
    expect(document.body.textContent).toContain('No issues detected in the latest resource checks: 9 of 12 resources reporting telemetry (1 undetermined, 1 scaled to zero, 1 deleted).')
  })

  it('only neutral services (none undetermined): no "0 undetermined", the neutral parts alone', async () => {
    serve(metrics({ ...summary, monitored: 11, ecs: { scaledToZero: 2, deleting: 0, inactive: 0 } }))
    render(<MonitoringPage />)
    const card = (await screen.findByText('9 of 11')).parentElement as HTMLElement
    expect(card).toHaveTextContent('with no issues detected · 2 scaled to zero')
    expect(card).not.toHaveTextContent('undetermined')
    expect(document.body.textContent).toContain('9 of 11 resources reporting telemetry (2 scaled to zero).')
  })

  it('without neutral services, or from an answer with no ecs counts, every string reads as before', async () => {
    for (const s of [{ ...summary, monitored: 10, ecs: { scaledToZero: 0, deleting: 0, inactive: 0 } }, { total: 13, healthy: 9, degraded: 0, critical: 0, down: 0, monitored: 10 }]) {
      serve(metrics(s))
      const { unmount } = render(<MonitoringPage />)
      const card = (await screen.findByText('9 of 10')).parentElement as HTMLElement
      expect(card).toHaveTextContent(/with no issues detected · 1 undetermined$/)
      expect(screen.getByTestId('check-summary')).toHaveTextContent(/· 0 with issues · 1 undetermined$/)
      expect(document.body.textContent).toContain('9 of 10 resources reporting telemetry (1 undetermined).')
      unmount()
    }
  })
})

describe('/admin/monitoring when only ECS services scaled to zero or deleted report (founder-approved line, Dec 4)', () => {
  const only = (ecs: Record<string, number>, over: Record<string, number> = {}) => {
    const neutral = ecs.scaledToZero + ecs.deleting + ecs.inactive
    return { total: neutral, healthy: 0, degraded: 0, critical: 0, down: 0, monitored: neutral, ecs, ...over }
  }

  it.each([
    [{ scaledToZero: 1, deleting: 1, inactive: 1 }, '3 ECS services, all scaled to zero or deleted · nothing running to check', '0 of 3', '3 resources reporting telemetry', '1 scaled to zero · 2 deleted'],
    [{ scaledToZero: 0, deleting: 0, inactive: 1 }, '1 ECS service, scaled to zero or deleted · nothing running to check', '0 of 1', '1 resource reporting telemetry', '1 deleted'],
  ])('%j: the status label and the status sentence say so, never "No check results yet"', async (ecs, line, value, reporting, neutralParts) => {
    serve({ ...metrics(only(ecs)), services: [] })
    render(<MonitoringPage />)
    const summary = await screen.findByTestId('check-summary')
    expect(summary).toHaveTextContent(new RegExp(`^${line}\\s*· ${reporting} · 0 with no issues detected · 0 with issues · ${neutralParts}$`))
    expect(document.body.textContent).toContain(line)
    // The status sentence is the line itself.
    expect(screen.getAllByText(line)).toHaveLength(2)
    expect(document.body.textContent).not.toContain('No check results yet')
    expect(document.body.textContent).not.toContain('no check has produced a result yet')
    const card = (await screen.findByText(value)).parentElement as HTMLElement
    expect(card).toHaveTextContent(`with no issues detected · ${neutralParts}`)
  })

  it('an undetermined resource among them has no result: both strings stay as before', async () => {
    serve({ ...metrics(only({ scaledToZero: 1, deleting: 0, inactive: 0 }, { monitored: 2, total: 2 })), services: [] })
    render(<MonitoringPage />)
    expect(await screen.findByTestId('check-summary')).toHaveTextContent(/^No check results yet\s*· 2 resources reporting telemetry/)
    expect(document.body.textContent).toContain('2 resources are reporting telemetry, but no check has produced a result yet.')
    expect(document.body.textContent).not.toContain('nothing running to check')
  })

  it('with any passing resource the page reads as before (the line never shows)', async () => {
    serve(metrics(only({ scaledToZero: 2, deleting: 0, inactive: 0 }, { healthy: 1, monitored: 3, total: 3 })))
    render(<MonitoringPage />)
    expect(await screen.findByTestId('check-summary')).toHaveTextContent(/^No issues detected\s*·/)
    expect(document.body.textContent).not.toContain('nothing running to check')
  })
})
