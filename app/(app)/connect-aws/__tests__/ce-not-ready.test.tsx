/**
 * The Connect AWS page, Cost Explorer not-ready fix (founder rulings F2, F5, F6, Dec 2): a not_ready
 * Cost Explorer check is a separate pending state. It counts neither as passed nor as failed ("5 of 6
 * passed · 1 waiting on AWS"), opens no amber "need attention" panel, shows no DevControlReadExtras
 * hint, inline policy JSON or SCP note, and leaves "Go to dashboard" the main action. A real denial
 * keeps today's panel (the regression case), and a mixed S3-denied + Cost Explorer-pending result
 * shows both, each where it belongs. A transient Cost Explorer failure says AWS was busy.
 *
 * Every expected string is written out here, not imported from the copy module, so a changed string
 * fails. The same harness as connection-health.test.tsx (the real aws-accounts service over a mocked
 * HTTP layer).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ConnectAwsPage from '../page'
import { formatScanTime } from '../../services/coverage'
import type { ServicesCoverage } from '@/lib/services/aws-services.service'
import { expectNoRemovedText } from './removedText'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/gtag', () => ({ trackLeadQualified: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-1' } }) }))

const mockGet = vi.fn()
const mockPost = vi.fn()
vi.mock('@/lib/api', () => ({
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  },
  handleApiResponse: <T,>(response: { data: { success: boolean; data: T; message?: string } }): T => {
    if (!response.data.success) throw new Error(response.data.message || 'API request failed')
    return response.data.data
  },
}))

const mockGetCoverage = vi.fn()
vi.mock('@/lib/services/aws-services.service', () => ({
  default: { getCoverage: (...args: unknown[]) => mockGetCoverage(...args) },
}))

// ---------------------------------------------------------------------------
// Fixtures (placeholders only)
// ---------------------------------------------------------------------------

const MIN = 60_000
const HOUR = 60 * MIN
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const at = (iso: string) => formatScanTime(iso, Date.now())

const ACCOUNT = { id: 1, org_id: 'org-1', account_id: '123456789012', role_arn: 'arn:aws:iam::123456789012:role/DevControlRole', nickname: null, external_id: 'ext-123', region: 'us-east-1', connected_at: ago(48 * HOUR), status: 'active' }
const ACTIONS = ['ec2:DescribeRegions', 's3:ListAllMyBuckets', 'lambda:ListFunctions', 'cloudwatch:GetMetricData', 'ce:GetCostAndUsage', 'resource-explorer-2:Search']
const ALL_VERIFIED = ACTIONS.map((action) => ({ action, status: 'verified' }))

const COVERAGE: ServicesCoverage = {
  account: { connected: true, status: 'active', home_region: 'us-east-1' },
  scope: {
    home_region: { region: 'us-east-1', count: 7 },
    s3: { in_last_scan: true, regions: [{ region: 'us-east-1', count: 2 }] },
    cloudfront: { in_last_scan: true, count: 1 },
    enabled_regions: { known: false, count: null },
  },
  last_successful_scan_at: ago(5 * MIN),
  last_scan: { status: 'completed', started_at: ago(6 * MIN), completed_at: ago(5 * MIN), warnings: [] },
  resource_types: null,
  tags_unknown_by_type: {},
  regions: [],
  total: 10,
}

const POLICY_OK = { unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false, otherAwsManaged: [] as string[], otherCount: 0, contractVersion: 1, checkedAt: ago(3 * HOUR), trigger: 'connect' }

type Checks = Record<string, unknown>
function checks(over: Checks = {}): Checks {
  return {
    health: { state: 'ok', lastResult: 'ok', checkedAt: ago(2 * HOUR), failingSince: null, lostAt: null },
    roleReplacedAt: null,
    permissionCheck: { checks: ALL_VERIFIED, checkedAt: ago(3 * HOUR), trigger: 'connect' },
    policyCheck: POLICY_OK,
    refusedSources: { scannedAt: ago(HOUR), sources: [] },
    ...over,
  }
}
const OWNER = { checkAgain: { availableAt: null } }

let accountsBody: Record<string, unknown>
let checksAnswer: () => Promise<unknown>

function serveChecks(body: Checks) {
  checksAnswer = () => Promise.resolve({ data: { success: true, data: body } })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetCoverage.mockResolvedValue(COVERAGE)
  accountsBody = { success: true, data: [ACCOUNT], connection: { state: 'connected', health: { state: 'ok', since: ago(2 * HOUR) } } }
  serveChecks({ ...checks(), ...OWNER })
  mockGet.mockImplementation((url: string) => {
    if (url === '/api/aws/accounts') return Promise.resolve({ data: accountsBody })
    if (url === '/api/aws/accounts/checks') return checksAnswer()
    if (url === '/api/aws/accounts/connect-init') {
      return Promise.resolve({ data: { success: true, data: { externalId: 'ext-123', platformAccountId: '444455556666', trustPolicy: { Version: '2012-10-17', Statement: [] } } } })
    }
    return Promise.reject(new Error(`unexpected GET ${url}`))
  })
})

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })

function renderPage(client: QueryClient = newClient()) {
  return render(
    <QueryClientProvider client={client}>
      <ConnectAwsPage />
    </QueryClientProvider>
  )
}


const NOT_READY_STATUS = "Cost Explorer isn't available for this AWS account yet."
const NOT_READY_HELP = "This usually means Cost Explorer isn't set up or its data isn't ready yet, not a problem with your role. If Cost Explorer has never been opened in this account, open it once: in the AWS Billing and Cost Management console, choose Cost Explorer, then Launch Cost Explorer. AWS can't turn it on through its API. After that, AWS takes about a day to prepare the data. In an AWS Organizations member account, your management account controls access to Cost Explorer. DevControl updates this check the next time it reads your costs successfully. You can also use Check again."
const SCP = "If the policy is already attached, an AWS Organizations service control policy or a permissions boundary may block the call. DevControl can't see those."
const DENIED_CE_LINE = "Read Cost Explorer spend ce:GetCostAndUsage — AWS refused this call. DevControl features that rely on it may not work until the role allows it.To fix: this permission comes from the DevControlReadExtras inline policy. Check that it's attached and that its JSON matches the policy on this page."

const withCe = (ce: Record<string, unknown>, s3: Record<string, unknown> = { status: 'verified' }) =>
  ALL_VERIFIED.map((c) => (c.action === 'ce:GetCostAndUsage' ? { ...c, ...ce } : c.action === 's3:ListAllMyBuckets' ? { ...c, ...s3 } : c))

/** Saved checks with no policy compare, so the only DevControlReadExtras text could come from the permission check. */
function serveResult(list: unknown[], savedAt: string) {
  serveChecks({ ...checks({ permissionCheck: { checks: list, checkedAt: savedAt, trigger: 'connect' }, policyCheck: null }), ...OWNER })
}

describe('Cost Explorer not ready: a pending state (F5)', () => {
  it('5 verified + 1 not_ready: "5 of 6 passed · 1 waiting on AWS"; the info note; no amber panel, hint, JSON or SCP note; Go to dashboard', async () => {
    const savedAt = ago(3 * HOUR)
    serveResult(withCe({ status: 'not_ready' }), savedAt)
    renderPage()
    const fact = await screen.findByTestId('fact-permissions')
    expect(fact.textContent).toBe(`Permission checks5 of 6 passed · 1 waiting on AWS · checked ${at(savedAt)}Six of the permissions DevControl uses. Not a full review of your role.`)
    const note = await screen.findByTestId('permission-pending')
    expect(note.getAttribute('role')).toBe('note')
    expect([...note.querySelectorAll('li')].map((li) => li.textContent)).toEqual([`Read Cost Explorer spend ce:GetCostAndUsage — ${NOT_READY_STATUS}${NOT_READY_HELP}`])
    expect(within(note).getByTestId('permission-pending-help').textContent).toBe(NOT_READY_HELP)
    // Neutral, never the amber warning surface.
    expect(note.className).toContain('bg-blue-50')
    expect(note.className).not.toMatch(/amber/)
    expect(screen.queryByTestId('permission-warnings')).toBeNull()
    expect(document.querySelector('.bg-amber-50')).toBeNull()
    const text = document.body.textContent ?? ''
    // No fix or check hint (the page's static "what this role can't do" text names the policy on its own).
    expect(text).not.toContain('this permission comes from')
    expect(text).not.toContain('DevControlReadExtras inline policy')
    expect(note.textContent).not.toContain('DevControlReadExtras')
    expect(text).not.toContain(SCP)
    expect(text).not.toContain('Connected. Some permissions need attention.')
    expect(screen.queryByText('DevControlReadExtras (JSON)')).toBeNull()
    expect(screen.getByRole('button', { name: 'Go to dashboard →' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Continue to dashboard →' })).toBeNull()
    expectNoRemovedText()
  })

  it('regression: 5 verified + 1 denied keeps today\'s panel, hint, inline JSON and SCP note; no pending note', async () => {
    const savedAt = ago(3 * HOUR)
    serveResult(withCe({ status: 'denied' }), savedAt)
    renderPage()
    expect((await screen.findByTestId('fact-permissions')).textContent).toBe(`Permission checks5 of 6 passed · checked ${at(savedAt)}`)
    const panel = await screen.findByTestId('permission-warnings')
    expect(panel.className).toContain('bg-amber-50')
    expect(panel.textContent).toContain('Connected. Some permissions need attention.')
    expect([...panel.querySelectorAll('li')].map((li) => li.textContent)).toEqual([DENIED_CE_LINE])
    expect(within(panel).getByText('DevControlReadExtras (JSON)')).toBeInTheDocument()
    expect(panel.textContent).toContain(SCP)
    expect(within(panel).getByRole('button', { name: 'Continue to dashboard →' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Go to dashboard →' })).toBeNull()
    expect(screen.queryByTestId('permission-pending')).toBeNull()
    expect(document.body.textContent).not.toContain(NOT_READY_STATUS)
    expectNoRemovedText()
  })

  it('mixed: S3 denied + Cost Explorer not_ready: the amber panel lists S3 only, the info note Cost Explorer; no inline JSON', async () => {
    const savedAt = ago(3 * HOUR)
    serveResult(withCe({ status: 'not_ready' }, { status: 'denied' }), savedAt)
    renderPage()
    expect((await screen.findByTestId('fact-permissions')).textContent).toBe(`Permission checks4 of 6 passed · 1 waiting on AWS · checked ${at(savedAt)}`)
    const panel = await screen.findByTestId('permission-warnings')
    expect([...panel.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      "List S3 buckets s3:ListAllMyBuckets — AWS refused this call. DevControl features that rely on it may not work until the role allows it.To fix: SecurityAudit and ViewOnlyAccess both allow this. Check that they're attached to the role.",
    ])
    // The S3 denial is not an inline-policy action, and the pending Cost Explorer check never opens the JSON.
    expect(screen.queryByText('DevControlReadExtras (JSON)')).toBeNull()
    expect(panel.textContent).not.toContain('Cost Explorer')
    expect(within(panel).getByTestId('permission-passed').textContent).toBe('List your AWS regions · List Lambda functions · Read CloudWatch metrics · Search Resource Explorer passed')
    const note = screen.getByTestId('permission-pending')
    expect([...note.querySelectorAll('li')].map((li) => li.textContent)).toEqual([`Read Cost Explorer spend ce:GetCostAndUsage — ${NOT_READY_STATUS}${NOT_READY_HELP}`])
    expect(note.textContent).not.toContain('DevControlReadExtras')
    // Something still needs attention (S3): the panel's own button, as today.
    expect(screen.queryByRole('button', { name: 'Go to dashboard →' })).toBeNull()
    expectNoRemovedText()
  })

  it('transient: Cost Explorer not_verified with cause transient says AWS was busy (F6)', async () => {
    serveResult(withCe({ status: 'not_verified', cause: 'transient' }), ago(3 * HOUR))
    renderPage()
    const panel = await screen.findByTestId('permission-warnings')
    expect([...panel.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      "Read Cost Explorer spend ce:GetCostAndUsage — AWS was busy and didn't answer this check. It may still work.Use Check again in a few minutes.",
    ])
    expect(screen.queryByTestId('permission-pending')).toBeNull()
    expectNoRemovedText()
  })

  it('other: Cost Explorer not_verified with no cause keeps "Couldn\'t be checked" with the new hint (F6)', async () => {
    serveResult(withCe({ status: 'not_verified' }), ago(3 * HOUR))
    renderPage()
    const panel = await screen.findByTestId('permission-warnings')
    expect([...panel.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      "Read Cost Explorer spend ce:GetCostAndUsage — Couldn't be checked. It may still work.To check: this permission comes from DevControlReadExtras. If it's attached, Cost Explorer may not be set up in this account yet.",
    ])
    expectNoRemovedText()
  })

  it('after the first successful cost read (F4) the saved check is verified: 6 of 6, no note', async () => {
    serveResult(ALL_VERIFIED, ago(3 * HOUR))
    renderPage()
    expect((await screen.findByTestId('fact-permissions')).textContent).toMatch(/^Permission checks6 of 6 passed · checked /)
    expect(screen.queryByTestId('permission-pending')).toBeNull()
    expect(screen.queryByTestId('permission-warnings')).toBeNull()
  })
})
