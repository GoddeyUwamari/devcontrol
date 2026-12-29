/**
 * The older Monitoring page says something about the AWS connection only when the server did (PR-P2b
 * F6, F7): a failed connection check is not "not connected", and "Check AWS Connection" is offered only
 * for a connection that is really broken. The bodies are what the routes really send.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import MonitoringPage from '../page'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: (selector: any) => selector({ enabled: false }) }))
vi.mock('@/lib/services/alert-history.service', () => ({
  alertHistoryService: { getAlertHistory: vi.fn().mockResolvedValue({ data: [] }) },
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const CHECK_FAILED = "Couldn't check your AWS connection. Refresh to try again."
type Answer = { status: number; body: unknown } | 'network'
let status: Answer
let metrics: Answer
const reply = (answer: Answer) => {
  if (answer === 'network') throw new TypeError('Failed to fetch')
  return { ok: answer.status < 400, status: answer.status, json: async () => answer.body }
}

beforeEach(() => {
  global.fetch = vi.fn().mockImplementation(async (url: string) => {
    if (url.includes('/api/cloudwatch/status')) return reply(status)
    if (url.includes('/api/cloudwatch/metrics')) return reply(metrics)
    return { ok: false, status: 404, json: async () => ({}) }
  }) as unknown as typeof fetch
})
afterEach(() => vi.restoreAllMocks())
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
const connected: Answer = { status: 200, body: { success: true, data: { connected: true } } }

describe('F6: the connection check failed', () => {
  it.each<[string, Answer]>([
    ['a 500', { status: 500, body: { success: false, error: 'Failed to check CloudWatch status' } }],
    ['no answer', 'network'],
    ['a body without the field', { status: 200, body: { success: true, data: {} } }],
  ])('%s: the approved line with a retry, never an offer to connect AWS', async (_label, answer) => {
    status = answer
    metrics = 'network'
    const { container } = render(<MonitoringPage />)
    await settle()
    expect(await screen.findByText(CHECK_FAILED)).toBeInTheDocument()
    expect(container.textContent).not.toMatch(/Connect AWS|Connect your AWS|Check AWS Connection/)
    // Retry asks again; once the server answers, its answer is what shows.
    status = { status: 200, body: { success: true, data: { connected: false } } }
    fireEvent.click(screen.getByRole('button', { name: /Retry|Try again/i }))
    await settle()
    expect(screen.queryByText(CHECK_FAILED)).not.toBeInTheDocument()
  })
})

describe('F7: "Check AWS Connection" only for a broken connection', () => {
  it('the server says the connection is broken: offered', async () => {
    status = connected
    metrics = { status: 200, body: { success: true, data: null, connected: false, reason: 'connection_failed' } }
    render(<MonitoringPage />)
    await settle()
    expect(await screen.findByText('Check AWS Connection')).toBeInTheDocument()
  })
  it.each<[string, Answer]>([
    ['AWS throttled the role', { status: 503, body: { success: false, code: 'throttled', error: 'AWS is limiting requests right now. This is temporary. Wait a few minutes, then try again. Reference: DC-BCDFGHJKLMNP.', reference: 'DC-BCDFGHJKLMNP' } }],
    ['a 500', { status: 500, body: { success: false, error: 'Failed to fetch CloudWatch metrics' } }],
    ['no answer', 'network'],
  ])('%s: not offered', async (_label, answer) => {
    status = connected
    metrics = answer
    render(<MonitoringPage />)
    await settle()
    expect(await screen.findByText("Can't fetch CloudWatch metrics right now")).toBeInTheDocument()
    expect(screen.queryByText('Check AWS Connection')).not.toBeInTheDocument()
  })
})
