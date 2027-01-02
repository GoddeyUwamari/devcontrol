/**
 * /audit-logs and its CSV export show only named columns of the server's answer,
 * which is where privacy is enforced (PR-P): neither metadata nor error text is
 * rendered or exported, and the export makes no request of its own.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const ACCOUNT = '111122223333'
const getAll = vi.hoisted(() => vi.fn())

vi.mock('@/lib/services/audit-logs.service', () => ({
  auditLogsService: { getAll, getActions: vi.fn(async () => []), getResourceTypes: vi.fn(async () => []) },
}))
vi.mock('@/lib/services/demo-mode.service', () => ({ demoModeService: { isEnabled: () => false } }))
vi.mock('@/lib/services/aws-accounts.service', () => ({
  default: { getAccountsAndConnection: async () => ({ accounts: [], connection: 'connected' }) },
}))

import AuditLogsPage from '../page'

afterEach(() => vi.unstubAllGlobals())

describe('/audit-logs privacy', () => {
  it('the page and the CSV hold no metadata and no error text', async () => {
    getAll.mockResolvedValue({ total: 1, data: [{
      id: 'a', user_email: 'member@example.com', action: 'security.scan.failed', resource_type: 'account_security_finding',
      created_at: '2026-12-26T00:00:00Z', ip_address: null, error_message: `not authorized ${ACCOUNT}`,
      metadata: { awsAccountId: ACCOUNT, error: `not authorized ${ACCOUNT}` },
    }] })
    let csv: Blob | undefined
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: (blob: Blob) => { csv = blob; return 'blob:x' }, revokeObjectURL: () => {} }))
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { container } = render(<QueryClientProvider client={client}><AuditLogsPage /></QueryClientProvider>)
    expect((await screen.findAllByText('security.scan.failed')).length).toBeGreaterThan(0)
    const requests = getAll.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }))

    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(csv!)
    })
    expect(text).toContain('"member@example.com","security.scan.failed","account_security_finding"')
    for (const shown of [text, container.innerHTML]) expect(shown).not.toMatch(/111122223333|not authorized/)
    expect(getAll.mock.calls.length).toBe(requests)
  })
})
