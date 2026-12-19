/**
 * PR-1b part 2 (Option B, founder rulings Dec 9): the Connect page against the locked mock
 * (review-logs/compute-optimizer/part2-mock, board 0). One test per board-0 row, the v1
 * compatibility matrix rows 1-6 (Stage A §4) as the page shows them, and both offered modes:
 * offered '1' (today) and offered '2' (simulated HERE ONLY by mocking offeredTemplate.ts).
 *
 * The real aws-accounts service parses the served JSON (mocked HTTP), so the page sees what the
 * server sends. Every expected string is written out here, not imported, so a changed string fails.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ConnectAwsPage from '../page'
import { securityClaims } from '../SecurityExplanation'
import { formatScanTime } from '../../services/coverage'
import type { ServicesCoverage } from '@/lib/services/aws-services.service'
import type { PolicyCheck } from '@/lib/services/aws-accounts.service'
import { expectNoRemovedText } from './removedText'

const offered = vi.hoisted(() => ({ version: '1' as '1' | '2' }))
vi.mock('../offeredTemplate', () => ({
  get OFFERED_TEMPLATE_VERSION() { return offered.version },
  offersTemplateV2: () => offered.version === '2',
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/lib/gtag', () => ({ trackLeadQualified: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/contexts/auth-context', () => ({ useAuth: () => ({ organization: { id: 'org-1' } }) }))

const mockGet = vi.fn()
vi.mock('@/lib/api', () => ({
  default: { get: (...args: unknown[]) => mockGet(...args), post: vi.fn() },
  handleApiResponse: <T,>(response: { data: { success: boolean; data: T; message?: string } }): T => {
    if (!response.data.success) throw new Error(response.data.message || 'API request failed')
    return response.data.data
  },
}))
const mockGetCoverage = vi.fn()
vi.mock('@/lib/services/aws-services.service', () => ({ default: { getCoverage: (...args: unknown[]) => mockGetCoverage(...args) } }))

// ---------------------------------------------------------------------------
// Fixtures (placeholders only)
// ---------------------------------------------------------------------------

const HOUR = 3_600_000
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const ACCOUNT = { id: 1, org_id: 'org-1', account_id: '123456789012', role_arn: 'arn:aws:iam::123456789012:role/DevControlRole', nickname: null, external_id: 'ext-123', region: 'us-east-1', connected_at: ago(48 * HOUR), status: 'active' }
const ACTIONS = ['ec2:DescribeRegions', 's3:ListAllMyBuckets', 'lambda:ListFunctions', 'cloudwatch:GetMetricData', 'ce:GetCostAndUsage', 'resource-explorer-2:Search']
const COVERAGE: ServicesCoverage = {
  account: { connected: true, status: 'active', home_region: 'us-east-1' },
  scope: { home_region: { region: 'us-east-1', count: 7 }, s3: { in_last_scan: true, regions: [{ region: 'us-east-1', count: 2 }] }, cloudfront: { in_last_scan: true, count: 1 }, enabled_regions: { known: false, count: null } },
  last_successful_scan_at: ago(HOUR), last_scan: { status: 'completed', started_at: ago(HOUR), completed_at: ago(HOUR), warnings: [] },
  resource_types: null, tags_unknown_by_type: {}, regions: [], total: 10,
}
const POLICY_AT = ago(3 * HOUR)
/** A correct v1 role as the server serves it after PR-1b part 2 (B1), offered 1. */
const V1 = {
  unreadable: false, securityAudit: 'attached', viewOnlyAccess: 'attached', readExtras: 'matches', readOnlyAccess: false, otherAwsManaged: [] as string[], otherCount: 0,
  contractVersion: 1, computeOptimizerRead: 'missing', denyExtras: 'missing', roleContractVersion: 1, contractStatus: 'current', unreadableCause: {},
  checkedAt: POLICY_AT, trigger: 'connect',
} as Record<string, unknown>
const V2 = { ...V1, computeOptimizerRead: 'matches', denyExtras: 'matches', roleContractVersion: 2, contractStatus: 'supported' }

const PLATFORM = '999999999999'
const INIT = { externalId: 'ext-123', platformAccountId: PLATFORM, trustPolicy: { Version: '2012-10-17', Statement: [] } }
const LAUNCH_URL = 'https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/create/review?templateURL=x&stackName=DevControl&param_ExternalId=ext-123&param_RoleName=DevControlRole'

let accountsBody: Record<string, unknown>
let policyServed: Record<string, unknown> | null
let initBody: Record<string, unknown>

beforeEach(() => {
  vi.clearAllMocks()
  offered.version = '1'
  mockGetCoverage.mockResolvedValue(COVERAGE)
  accountsBody = { success: true, data: [ACCOUNT], connection: { state: 'connected', health: { state: 'ok', since: ago(2 * HOUR) } } }
  policyServed = V1
  initBody = INIT
  mockGet.mockImplementation((url: string) => {
    if (url === '/api/aws/accounts') return Promise.resolve({ data: accountsBody })
    if (url === '/api/aws/accounts/checks') {
      return Promise.resolve({ data: { success: true, data: {
        health: { state: 'ok', lastResult: 'ok', checkedAt: ago(2 * HOUR), failingSince: null, lostAt: null },
        roleReplacedAt: null,
        permissionCheck: { checks: ACTIONS.map((action) => ({ action, status: 'verified' })), checkedAt: ago(3 * HOUR), trigger: 'connect' },
        policyCheck: policyServed,
        refusedSources: { scannedAt: ago(HOUR), sources: [] },
        checkAgain: { availableAt: null },
      } } })
    }
    if (url === '/api/aws/accounts/connect-init') return Promise.resolve({ data: { success: true, data: initBody } })
    return Promise.reject(new Error(`unexpected GET ${url}`))
  })
})

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ConnectAwsPage />
    </QueryClientProvider>
  )
}

/** The connected page with `policy` served; resolves to the policies panel once it shows. */
async function connectedWith(policy: Record<string, unknown> | null) {
  policyServed = policy
  renderPage()
  return screen.findByTestId('role-policies')
}
async function setupView() {
  accountsBody = { success: true, data: [], connection: { state: 'not_connected' } }
  renderPage()
  // With Launch stack the card shows the External ID too.
  await screen.findAllByTestId('external-id-field')
}
const lines = (section: HTMLElement) => [...section.querySelectorAll('li')].map((li) => li.textContent)
const marks = (section: HTMLElement) => [...section.querySelectorAll('li')].map((li) => li.getAttribute('data-mark'))

// Board 0's strings, written out.
const SA = '✓SecurityAudit attached'
const VOA = '✓ViewOnlyAccess attached'
const RE = '✓DevControlReadExtras matches the current version'
const CO_OK = '✓DevControlComputeOptimizerRead matches the current version. DevControl doesn’t call Compute Optimizer yet.'
const DE_OK = '✓DevControlDenyExtras matches the current version'
const CO_MISSING_WHY = 'It’s part of the template v2 policy set. DevControl doesn’t use Compute Optimizer yet, so nothing stops working.'
const DE_MISSING_WHY = 'It’s part of the template v2 policy set. SecurityAudit and ViewOnlyAccess include permissions for fourteen actions it would deny; without it, those actions aren’t denied.'
const CO_MISSING = `ℹNo inline policy named DevControlComputeOptimizerRead${CO_MISSING_WHY}`
const DE_MISSING = `ℹNo inline policy named DevControlDenyExtras${DE_MISSING_WHY}`
const CO_DIFFERS = '✕DevControlComputeOptimizerRead differs from the current version'
const DE_DIFFERS = '✕DevControlDenyExtras differs from the current version, so DevControl can’t confirm its denies'
const RE_DIFFERS = '✕DevControlReadExtras differs from the current version'
const WHY_DIFFERS = 'DevControl compares its statements, actions, resources and conditions with the JSON on the setup page; order, letter case and statement IDs don’t matter. Invalid JSON also reads as different.'
const denied = (n: string) => `?${n} couldn’t be read: AWS refused the request. Reading inline policies needs SecurityAudit.`
const failed = (n: string) => `?${n} couldn’t be read: AWS didn’t answer in time or returned an error. Use Check again to retry.`
const RO_PANEL = 'ReadOnlyAccess attached: it works, but allows more than DevControl needs. To narrow it, attach the policies above, then detach ReadOnlyAccess.'
const CAN_READ_CO = 'AWS Compute Optimizer status and recommendations (allowed by the role; DevControl doesn’t read them yet)'
const DENY_RE = 'Listing the objects in your buckets, or reading Lambda function configuration, EC2 instance attributes, ECS task definitions, CloudTrail events or CloudFormation templates (DevControlReadExtras).'
const DENY_CO = 'Turning AWS Compute Optimizer on or off, changing its settings or exporting its recommendations (DevControlComputeOptimizerRead).'
const DENY_DE = 'Fourteen actions AWS added to SecurityAudit and ViewOnlyAccess in November and December 2026: six reads that can return content you store, three reads of AWS WAF request-log data, three IAM Access Analyzer checks billed per call, and two actions AWS classifies above read-only access (DevControlDenyExtras).'
const lib = (file: string) => readFileSync(join(process.cwd(), 'lib/aws', file), 'utf-8').trimEnd()

// ---------------------------------------------------------------------------
// Board 0, setup rows 1-7 (setup view)
// ---------------------------------------------------------------------------

describe('board 0 rows 1-7: the setup view follows the offered version', () => {
  const items = () => [...screen.getByTestId('attach-items').querySelectorAll(':scope > li')].map((li) => li.textContent)

  it('row 1: the template label comes from the configured template (v2 once the env names it)', async () => {
    offered.version = '2'
    initBody = { ...INIT, launchStack: { url: LAUNCH_URL, templateVersion: '2', templateUrl: 'https://template-bucket.s3.us-east-1.amazonaws.com/cloudformation/devcontrol-role/v2/devcontrol-role.v2.json' } }
    await setupView()
    expect((await screen.findByTestId('cloudformation-template')).textContent).toBe('Template v2 · View template')
  })

  it('rows 2-3, offered 2: items 4 and 5, exactly; never "rightsizing"', async () => {
    offered.version = '2'
    await setupView()
    expect(items()).toEqual([
      'The AWS managed policy SecurityAudit.',
      'The AWS managed policy ViewOnlyAccess (job-function/ViewOnlyAccess).',
      'An inline policy named DevControlReadExtras with the JSON below. It lets DevControl read your Cost Explorer totals and search your Resource Explorer index, and it blocks some reads DevControl does not need.',
      'An inline policy named DevControlComputeOptimizerRead with the JSON below. It allows five reads from AWS Compute Optimizer and denies every Compute Optimizer action that changes it. DevControl doesn’t use it yet; it’s included so a planned DevControl feature can use it without another change to your role.',
      'An inline policy named DevControlDenyExtras with the JSON below. It only denies. AWS added fourteen actions to SecurityAudit and ViewOnlyAccess in November and December 2026 that DevControl doesn’t use, and this policy denies them: six reads that can return content you store in AWS services, three reads of AWS WAF request-log data, three IAM Access Analyzer checks that AWS bills per call, and two actions AWS’s own action list classifies above read-only access.',
    ])
    expectNoRemovedText()
  })

  it('rows 2-5, offered 1 (today): three items, one JSON block, the v1 blocks panel; nothing v2 renders', async () => {
    await setupView()
    expect(items()).toHaveLength(3)
    expect(screen.queryByTestId('co-policy')).toBeNull()
    expect(screen.queryByTestId('deny-extras-policy')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Copy inline policy →' })).toHaveLength(1)
    const blocks = screen.getByTestId('blocks-panel')
    expect(blocks.querySelector('summary')!.textContent).toBe('What the inline policy blocks, and why')
    expect(blocks.querySelectorAll('li')).toHaveLength(5)
    expect(blocks.textContent).not.toMatch(/compute-optimizer|access-analyzer|DenyExtras|ComputeOptimizer/)
    expect(document.body.textContent).not.toMatch(/DevControlComputeOptimizerRead|DevControlDenyExtras|Compute Optimizer/)
    expectNoRemovedText()
  })

  // Review N-2: the setup's v2 items follow the OFFERED version only, never the configured template the server
  // serves (production refuses a v2 config one layer down, launch-stack.ts; this pins the page on its own).
  it('offered 1 while the server serves a Launch stack template labelled v2: still three items and the v1 blocks; nothing v2 renders', async () => {
    initBody = { ...INIT, launchStack: { url: LAUNCH_URL, templateVersion: '2', templateUrl: 'https://template-bucket.s3.us-east-1.amazonaws.com/cloudformation/devcontrol-role/v2/devcontrol-role.v2.json' } }
    await setupView()
    expect((await screen.findByTestId('cloudformation-template')).textContent).toBe('Template v2 · View template')
    expect(items()).toHaveLength(3)
    expect(screen.queryByTestId('co-policy')).toBeNull()
    expect(screen.queryByTestId('deny-extras-policy')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Copy inline policy →' })).toHaveLength(1)
    expect(screen.getByTestId('blocks-panel').querySelector('summary')!.textContent).toBe('What the inline policy blocks, and why')
    expect([...screen.getByTestId('security-can-read').querySelectorAll('li')]).toHaveLength(6)
    expect([...screen.getByTestId('security-denied').querySelectorAll('li')].map((li) => li.textContent?.slice(1))).toEqual([DENY_RE])
    expect(document.body.textContent).not.toMatch(/DevControlComputeOptimizerRead|DevControlDenyExtras|Compute Optimizer/)
  })

  it('row 4, offered 2: the two new JSON blocks are the lib files exactly, each with its copy button', async () => {
    offered.version = '2'
    await setupView()
    const summaries = [...document.querySelectorAll('details > summary')].map((s) => s.textContent)
    expect(summaries).toEqual(expect.arrayContaining(['DevControlReadExtras (JSON)', 'DevControlComputeOptimizerRead (JSON)', 'DevControlDenyExtras (JSON)']))
    expect(screen.getByTestId('inline-policy').textContent).toBe(lib('customer-role-inline-policy.json'))
    expect(screen.getByTestId('co-policy').textContent).toBe(lib('customer-role-co-policy.json'))
    expect(screen.getByTestId('deny-extras-policy').textContent).toBe(lib('customer-role-deny-extras-policy.json'))
    expect(screen.getAllByRole('button', { name: 'Copy inline policy →' })).toHaveLength(3)
  })

  it('row 5, offered 2: the blocks panel, exactly', async () => {
    offered.version = '2'
    await setupView()
    const blocks = screen.getByTestId('blocks-panel')
    expect(blocks.querySelector('summary')!.textContent).toBe('What the inline policies block, and why')
    expect(blocks.querySelectorAll('p')[0].textContent).toBe('SecurityAudit and ViewOnlyAccess allow some reads that come close to your stored data, and a few actions that have side effects. DevControl’s inline policies deny them, and an explicit deny always wins in AWS. For example:')
    expect([...blocks.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      's3:ListBucket: listing the objects inside your buckets',
      'lambda:GetFunctionConfiguration: Lambda function configuration',
      'ec2:DescribeInstanceAttribute: EC2 instance attributes',
      'ecs:DescribeTaskDefinition: ECS task definitions',
      'cloudtrail:LookupEvents, cloudformation:GetTemplate',
      'compute-optimizer:UpdateEnrollmentStatus: turning AWS Compute Optimizer on or off',
      'access-analyzer:CheckNoNewAccess: an IAM Access Analyzer check AWS bills per call',
    ])
    expect(blocks.querySelectorAll('p')[1].textContent).toBe('The full lists are in the JSON above.')
  })

  it.each(['1', '2'] as const)('boards 1-2 at 390 px, offered %s: long action names and JSON titles wrap inside their boxes (overflow-wrap; jsdom cannot measure, so the class is pinned)', async (version) => {
    offered.version = version
    await setupView()
    const codes = [...screen.getByTestId('blocks-panel').querySelectorAll('li code')]
    expect(codes.length).toBeGreaterThan(0)
    for (const code of codes) expect(code.className).toContain('break-words')
    const titles = [...document.querySelectorAll('details > summary')].filter((s) => /^DevControl(ComputeOptimizerRead|DenyExtras) \(JSON\)$/.test(s.textContent ?? ''))
    expect(titles).toHaveLength(version === '2' ? 2 : 0)
    for (const title of titles) expect(title.className).toContain('break-words')
    // Review L-1: item 4's policy name is one 30-character token; it wraps inside its card. The page hides horizontal
    // overflow, so a page-width check can't see it: the build's 390 px box check measures the name's own text box.
    const coName = [...screen.getByTestId('attach-items').querySelectorAll(':scope > li > strong')].filter((s) => s.textContent === 'DevControlComputeOptimizerRead')
    expect(coName).toHaveLength(version === '2' ? 1 : 0)
    for (const name of coName) expect(name.className.split(' ')).toContain('break-words')
  })

  it.each(['1', '2'] as const)('rows 6-7, offered %s: the policies note and the ReadOnlyAccess note, exactly', async (version) => {
    offered.version = version
    await setupView()
    expect(screen.getByText(/^These policies let DevControl read/).textContent).toBe(
      'These policies let DevControl read configuration and metadata. They do not let it read the contents of your S3 objects or DynamoDB items, and they don’t let it change, stop or delete your resources.'
    )
    expect(screen.getByText(/^Already connected with ReadOnlyAccess\?/).textContent).toBe(
      'Already connected with ReadOnlyAccess? It keeps working. To narrow it, attach the policies above first, then detach ReadOnlyAccess.'
    )
    expectNoRemovedText()
  })
})

// ---------------------------------------------------------------------------
// Board 0, panel rows 7-15, and the v1 compatibility matrix (Stage A §4), both offered modes
// ---------------------------------------------------------------------------

describe.each(['1', '2'] as const)("the role's policies panel, offered %s", (version) => {
  beforeEach(() => { offered.version = version })
  const supported = version === '1' ? 'current' : 'supported'

  it('row 8 / matrix row 1 (P1), a valid v1 role: three ✓ lines, both v2 rows hidden, no message', async () => {
    const section = await connectedWith({ ...V1, contractStatus: supported })
    expect(lines(section)).toEqual([SA, VOA, RE])
    expect(within(section).queryByTestId('policy-why')).toBeNull()
    expect(within(section).queryByTestId('policy-why-differs')).toBeNull()
    expect(section.textContent).not.toMatch(/DenyExtras|ComputeOptimizer|template v|policy set|contract/i)
    expectNoRemovedText()
  })

  it('row 9, a complete v2 role (P2): five ✓ lines', async () => {
    const section = await connectedWith(V2)
    expect(lines(section)).toEqual([SA, VOA, RE, CO_OK, DE_OK])
    expectNoRemovedText()
  })

  it('row 10 / matrix row 3 (P3), DenyExtras missing: ℹ, never ✕, with its why; no banner', async () => {
    const section = await connectedWith({ ...V1, computeOptimizerRead: 'matches', roleContractVersion: 'none', contractStatus: 'partial' })
    expect(lines(section)).toEqual([SA, VOA, RE, CO_OK, DE_MISSING])
    expect(marks(section)).toEqual(['ok', 'ok', 'ok', 'ok', 'info'])
    expect(section.querySelector('li[data-mark="info"] > span')!.className).toContain('text-ink-muted')
    expect(within(section).queryByTestId('policy-why-differs')).toBeNull()
  })

  it('row 10 / matrix row 3b (P4), the Compute Optimizer policy missing: ℹ with its why', async () => {
    const section = await connectedWith({ ...V1, denyExtras: 'matches', roleContractVersion: 'none', contractStatus: 'partial' })
    expect(lines(section)).toEqual([SA, VOA, RE, CO_MISSING, DE_OK])
    expect(marks(section)).toEqual(['ok', 'ok', 'ok', 'info', 'ok'])
  })

  it.each([
    ['neither attached', { securityAudit: 'missing', viewOnlyAccess: 'missing' }, false],
    ['SecurityAudit only', { viewOnlyAccess: 'missing' }, true],
    ['ViewOnlyAccess only', { securityAudit: 'missing' }, true],
  ] as const)('row 10, the DenyExtras why only when SecurityAudit/ViewOnlyAccess were evaluated as attached: %s', async (_label, over, why) => {
    const section = await connectedWith({ ...V1, ...over, computeOptimizerRead: 'matches', roleContractVersion: 'none', contractStatus: 'partial' })
    expect(lines(section)[4]).toBe(why ? DE_MISSING : 'ℹNo inline policy named DevControlDenyExtras')
  })

  it('row 11 / matrix row 4b (P5), both v2 policies edited: ✕ each, ONE shared note under the list', async () => {
    const section = await connectedWith({ ...V1, computeOptimizerRead: 'differs', denyExtras: 'differs', roleContractVersion: 'none', contractStatus: 'differs' })
    expect(lines(section)).toEqual([SA, VOA, RE, CO_DIFFERS, DE_DIFFERS])
    expect(within(section).getAllByTestId('policy-why-differs').map((p) => p.textContent)).toEqual([WHY_DIFFERS])
    expect(section.lastElementChild!.textContent).toBe(WHY_DIFFERS)
  })

  it('row 11 / matrix row 4 (P8), ReadExtras edited on a v1 role: the unchanged ✕ line, now with the note', async () => {
    const section = await connectedWith({ ...V1, readExtras: 'differs', roleContractVersion: 'none', contractStatus: 'differs' })
    expect(lines(section)).toEqual([SA, VOA, RE_DIFFERS])
    expect(within(section).getByTestId('policy-why-differs').textContent).toBe(WHY_DIFFERS)
  })

  it('row 12 / matrix row 5 (P6), unreadable with the stored cause: refused vs failed', async () => {
    const section = await connectedWith({ ...V1, computeOptimizerRead: 'unreadable', denyExtras: 'unreadable', roleContractVersion: 'unknown', contractStatus: 'unknown', unreadableCause: { computeOptimizerRead: 'denied', denyExtras: 'failed' } })
    expect(lines(section)).toEqual([SA, VOA, RE, denied('DevControlComputeOptimizerRead'), failed('DevControlDenyExtras')])
    expect(marks(section)).toEqual(['ok', 'ok', 'ok', 'unknown', 'unknown'])
  })

  it.each([
    ['refused', 'denied', denied('DevControlReadExtras')],
    ['failed or timed out', 'failed', failed('DevControlReadExtras')],
    ['saved before causes were stored', undefined, "?DevControlReadExtras couldn't be read. Reading it needs SecurityAudit."],
  ] as const)('row 12, ReadExtras unreadable, %s', async (_label, cause, line) => {
    const section = await connectedWith({ ...V1, readExtras: 'unreadable', roleContractVersion: 'unknown', contractStatus: 'unknown', unreadableCause: cause ? { readExtras: cause } : {} })
    expect(lines(section)).toEqual([SA, VOA, line])
  })

  it('row 12, more than one cause at once: every policy keeps its own', async () => {
    const section = await connectedWith({
      ...V1, readExtras: 'unreadable', computeOptimizerRead: 'unreadable', denyExtras: 'unreadable', roleContractVersion: 'unknown', contractStatus: 'unknown',
      unreadableCause: { readExtras: 'failed', computeOptimizerRead: 'denied', denyExtras: 'failed' },
    })
    expect(lines(section)).toEqual([SA, VOA, failed('DevControlReadExtras'), denied('DevControlComputeOptimizerRead'), failed('DevControlDenyExtras')])
  })

  it('a cause the server does not know is never shown as one', async () => {
    const section = await connectedWith({ ...V1, readExtras: 'unreadable', contractStatus: 'unknown', unreadableCause: { readExtras: 'timeout' } })
    expect(lines(section)[2]).toBe("?DevControlReadExtras couldn't be read. Reading it needs SecurityAudit.")
  })

  it('matrix row 2 (P7), v1 + ReadOnlyAccess: v2 rows hidden; the note says "the policies above"', async () => {
    const section = await connectedWith({ ...V1, readOnlyAccess: true, roleContractVersion: 'capable', contractStatus: 'capable' })
    expect(lines(section)).toEqual([SA, VOA, RE])
    expect(within(section).getByTestId('policy-read-only-access').textContent).toBe(RO_PANEL)
  })

  it('matrix row 2b, pure ReadOnlyAccess: its old lines, unchanged; no v2 rows', async () => {
    const section = await connectedWith({ ...V1, securityAudit: 'missing', viewOnlyAccess: 'missing', readExtras: 'missing', readOnlyAccess: true, roleContractVersion: 'capable', contractStatus: 'capable' })
    expect(lines(section)).toEqual(['✕SecurityAudit not attached', '✕ViewOnlyAccess not attached', '✕No inline policy named DevControlReadExtras'])
  })

  it('row 13 / matrix row 5b, the whole compare unreadable: unchanged', async () => {
    const section = await connectedWith({ unreadable: true, contractVersion: 1, roleContractVersion: 'unknown', contractStatus: 'unknown', checkedAt: POLICY_AT, trigger: 'connect' })
    expect(section.textContent).toBe(`Your role's policies · checked ${formatScanTime(POLICY_AT, Date.now())}DevControl couldn't read this role's policies. AWS refused the IAM calls SecurityAudit and ViewOnlyAccess allow, so they may not be attached.`)
  })

  it('row 13, not compared yet: unchanged', async () => {
    const section = await connectedWith(null)
    expect(section.textContent).toBe("Your role's policiesNot compared yet. Use Check again.")
  })

  it('matrix row 6, a compare saved before #416 (no v2 verdicts served): three lines, no v2 rows', async () => {
    const legacy = { ...V1 }
    delete legacy.computeOptimizerRead
    delete legacy.denyExtras
    delete legacy.contractStatus
    const section = await connectedWith(legacy)
    expect(lines(section)).toEqual([SA, VOA, RE])
  })

  // Review N-1: the #416-era row. #416 saved a Compute Optimizer verdict and a roleContractVersion 2, but no
  // DenyExtras verdict. The server serves denyExtras null and a recomputed 'unknown' (B1, B3); an older server
  // could pass the saved row through. Either way the page shows three lines, no v2 row, and never trusts the "2".
  it.each([
    ['as served (denyExtras null, the contract recomputed)', { ...V1, computeOptimizerRead: 'matches', denyExtras: null, roleContractVersion: 'unknown', contractStatus: 'unknown' }],
    ['as saved (no denyExtras key, a stored roleContractVersion 2, no status)', (() => {
      const saved: Record<string, unknown> = { ...V1, computeOptimizerRead: 'matches', roleContractVersion: 2 }
      delete saved.denyExtras
      delete saved.contractStatus
      return saved
    })()],
  ] as const)('the #416-era row %s: three lines, no v2 rows, no crash', async (_label, row) => {
    const section = await connectedWith(row)
    expect(lines(section)).toEqual([SA, VOA, RE])
    expect(marks(section)).toEqual(['ok', 'ok', 'ok'])
    expect(within(section).queryByTestId('policy-why')).toBeNull()
    expect(within(section).queryByTestId('policy-why-differs')).toBeNull()
    expect(section.textContent).not.toMatch(/DenyExtras|ComputeOptimizer/)
    // The security panel follows each verdict that was saved: ReadExtras and Compute Optimizer "matches", DenyExtras
    // unknown, so its deny line is never claimed.
    const denied = [...screen.getByTestId('security-denied').querySelectorAll('li')].map((li) => li.textContent?.slice(1))
    expect(denied).toEqual([DENY_RE, DENY_CO])
    expect(screen.getByTestId('security-cant').textContent).not.toContain(DENY_DE)
  })

  it.each(['current', 'supported', 'partial', 'differs', 'capable', 'unknown'])('rows 14-15: no overall status, no contract-version line, no prompt (served status %s)', async (contractStatus) => {
    const section = await connectedWith({ ...V2, contractStatus })
    expect(lines(section)).toEqual([SA, VOA, RE, CO_OK, DE_OK])
    // "current version" is the verdict lines' own wording; nothing else names a status or contract.
    expect(section.textContent!.split('the current version').join('')).not.toMatch(/current|supported|partial|capable|contract|policy set|template v|update|outdated/i)
    expectNoRemovedText()
  })
})

// ---------------------------------------------------------------------------
// Board 0, security panel rows 16-18 (S1-S3)
// ---------------------------------------------------------------------------

describe('board 0 rows 16-18: the security panel', () => {
  const canRead = () => [...screen.getByTestId('security-can-read').querySelectorAll('li')].map((li) => li.textContent?.slice(1))
  const deniedLines = () => [...screen.getByTestId('security-denied').querySelectorAll('li')].map((li) => li.textContent?.slice(1))
  const cant = () => screen.getByTestId('security-cant')
  const SIX = [
    'Configuration and metadata of EC2, EBS, RDS and Aurora, Lambda, load balancers, CloudFront, DynamoDB tables and S3 bucket settings',
    'CloudWatch metrics and alarms', 'Cost Explorer data', 'Your Resource Explorer index',
    'IAM user security settings: MFA devices, access-key metadata, console-login status', 'Security Hub findings, if you use Security Hub',
  ]

  it('row 17: three groups, exactly; "read access only" and the old title are gone', async () => {
    await setupView()
    const card = cant()
    expect(card.querySelector('h3')!.textContent).toBe('What this role can’t do')
    expect([...card.querySelectorAll(':scope > p')].map((p) => p.textContent)).toEqual([
      'Explicitly denied by DevControl’s policy',
      'Not granted by the DevControl role',
      'May be allowed elsewhere',
      'Another policy you attach to the role, or a resource policy that names it, can allow more. DevControl’s check counts other policies attached to the role but can’t see resource policies. Service control policies and permission boundaries can only restrict what the role does.',
      "A role set up with ReadOnlyAccess instead allows more than DevControl uses, so these limits don't apply to it.",
    ])
    expect([...screen.getByTestId('security-not-granted').querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      '–Changing, stopping or deleting your resources.',
      '–Reading the contents of your S3 objects or DynamoDB items.',
    ])
    expectNoRemovedText()
  })

  it('S1, setup view offered 2: the v2 set (three denies, plural) and Can read\'s Compute Optimizer line', async () => {
    offered.version = '2'
    await setupView()
    expect(canRead()).toEqual([...SIX, CAN_READ_CO])
    expect(deniedLines()).toEqual([DENY_RE, DENY_CO, DENY_DE])
    expect(cant().querySelectorAll(':scope > p')[0].textContent).toBe('Explicitly denied by DevControl’s policies')
  })

  it('setup view offered 1 (today): six Can read items, the ReadExtras deny only (singular)', async () => {
    await setupView()
    expect(canRead()).toEqual(SIX)
    expect(deniedLines()).toEqual([DENY_RE])
  })

  it.each(['1', '2'] as const)('S2, a connected v1 role, offered %s: only the ReadExtras denies; no Compute Optimizer line', async (version) => {
    offered.version = version
    await connectedWith({ ...V1, contractStatus: version === '1' ? 'current' : 'supported' })
    expect(canRead()).toEqual(SIX)
    expect(deniedLines()).toEqual([DENY_RE])
    expect(cant().querySelectorAll(':scope > p')[0].textContent).toBe('Explicitly denied by DevControl’s policy')
  })

  it('S3, a connected v2 role, all verdicts "matches", offered 2: the three denies and the Compute Optimizer line', async () => {
    offered.version = '2'
    await connectedWith({ ...V2, contractStatus: 'current' })
    expect(canRead()).toEqual([...SIX, CAN_READ_CO])
    expect(deniedLines()).toEqual([DENY_RE, DENY_CO, DENY_DE])
  })

  // Founder ruling Dec 9 (review N-3): on a connected role the Compute Optimizer Can read line follows the role's verdict,
  // not the offered version.
  it('a connected v2 role while v1 is offered: its denies and the Compute Optimizer Can read line (verdict "matches")', async () => {
    await connectedWith(V2)
    expect(deniedLines()).toEqual([DENY_RE, DENY_CO, DENY_DE])
    expect(canRead()).toEqual([...SIX, CAN_READ_CO])
  })

  it.each([
    ['DevControlDenyExtras differs', { denyExtras: 'differs' }, [DENY_RE, DENY_CO]],
    ['DevControlDenyExtras missing', { denyExtras: 'missing' }, [DENY_RE, DENY_CO]],
    ['DevControlDenyExtras unreadable', { denyExtras: 'unreadable' }, [DENY_RE, DENY_CO]],
    ['the Compute Optimizer policy differs', { computeOptimizerRead: 'differs' }, [DENY_RE, DENY_DE]],
    ['the Compute Optimizer policy unreadable', { computeOptimizerRead: 'unreadable' }, [DENY_RE, DENY_DE]],
  ] as const)('row 18, %s: that policy\'s deny line is not shown', async (_label, over, expected) => {
    offered.version = '2'
    await connectedWith({ ...V2, ...over, contractStatus: 'differs' })
    expect(deniedLines()).toEqual(expected)
  })

  // Founder ruling Dec 9, amending row 18: on a connected role DevControlReadExtras' deny line follows its verdict too,
  // and when no deny line qualifies the "Explicitly denied" group is omitted.
  // Founder ruling Dec 9 (review L-4): on a connected role "Not granted by the DevControl role" shows only when the
  // compare was read and the role has no ReadOnlyAccess, no other AWS-managed policy and no other policy counted.
  // "May be allowed elsewhere" and the ReadOnlyAccess note always stay.
  const NOT_GRANTED_TITLE = 'Not granted by the DevControl role'
  const NOT_GRANTED = ['–Changing, stopping or deleting your resources.', '–Reading the contents of your S3 objects or DynamoDB items.']
  const ELSEWHERE_GROUP = [
    'May be allowed elsewhere',
    'Another policy you attach to the role, or a resource policy that names it, can allow more. DevControl’s check counts other policies attached to the role but can’t see resource policies. Service control policies and permission boundaries can only restrict what the role does.',
    "A role set up with ReadOnlyAccess instead allows more than DevControl uses, so these limits don't apply to it.",
  ]
  const groupsWithoutDenied = [NOT_GRANTED_TITLE, ...ELSEWHERE_GROUP]
  const expectNoDeniedGroup = ({ notGranted }: { notGranted: boolean }) => {
    expect(screen.queryByTestId('security-denied')).toBeNull()
    expect(cant().textContent).not.toMatch(/Explicitly denied/)
    expect([...cant().querySelectorAll(':scope > p')].map((p) => p.textContent)).toEqual(notGranted ? groupsWithoutDenied : ELSEWHERE_GROUP)
    if (notGranted) expect(lines(screen.getByTestId('security-not-granted'))).toEqual(NOT_GRANTED)
    else expectNoNotGranted()
  }
  const expectNoNotGranted = () => {
    expect(screen.queryByTestId('security-not-granted')).toBeNull()
    expect(cant().textContent).not.toContain(NOT_GRANTED_TITLE)
    expect(cant().textContent).not.toMatch(/Changing, stopping or deleting|Reading the contents of your S3 objects/)
  }

  describe.each(['1', '2'] as const)('row 18 (amended), offered %s', (version) => {
    beforeEach(() => { offered.version = version })

    it.each(['differs', 'missing', 'unreadable'] as const)('a v1 role whose DevControlReadExtras is %s: no ReadExtras deny line, so no denied group', async (readExtras) => {
      await connectedWith({ ...V1, readExtras, roleContractVersion: readExtras === 'unreadable' ? 'unknown' : 'none', contractStatus: readExtras === 'unreadable' ? 'unknown' : 'differs' })
      expect(cant().textContent).not.toContain(DENY_RE)
      // DevControlReadExtras doesn't match, so "Not granted" is omitted too (founder ruling Dec 9, fix round 1b).
      expectNoDeniedGroup({ notGranted: false })
    })

    it('a v2 role whose DevControlReadExtras differs: the other two denies only (plural)', async () => {
      await connectedWith({ ...V2, readExtras: 'differs', roleContractVersion: 'none', contractStatus: 'differs' })
      expect(deniedLines()).toEqual([DENY_CO, DENY_DE])
      expect(cant().querySelectorAll(':scope > p')[0].textContent).toBe('Explicitly denied by DevControl’s policies')
    })

    it('DevControlReadExtras missing, only the Compute Optimizer policy matches: that one deny (singular)', async () => {
      await connectedWith({ ...V1, readExtras: 'missing', computeOptimizerRead: 'matches', roleContractVersion: 'none', contractStatus: 'differs' })
      expect(deniedLines()).toEqual([DENY_CO])
      expect(cant().querySelectorAll(':scope > p')[0].textContent).toBe('Explicitly denied by DevControl’s policy')
    })

    it('pure ReadOnlyAccess (no DevControl policy): no denied group, and no "Not granted" (L-4)', async () => {
      await connectedWith({ ...V1, securityAudit: 'missing', viewOnlyAccess: 'missing', readExtras: 'missing', readOnlyAccess: true, roleContractVersion: 'capable', contractStatus: 'capable' })
      expectNoDeniedGroup({ notGranted: false })
    })

    it('the whole compare unreadable: no denied group, and no "Not granted" (L-4)', async () => {
      await connectedWith({ unreadable: true, contractVersion: 1, roleContractVersion: 'unknown', contractStatus: 'unknown', checkedAt: POLICY_AT, trigger: 'connect' })
      expectNoDeniedGroup({ notGranted: false })
    })

    it('not compared yet: no denied group, and no "Not granted" (L-4)', async () => {
      await connectedWith(null)
      expectNoDeniedGroup({ notGranted: false })
    })
  })

  describe.each(['1', '2'] as const)('"Not granted by the DevControl role" (founder ruling Dec 9, review L-4), offered %s', (version) => {
    beforeEach(() => { offered.version = version })
    const notGrantedLines = () => lines(screen.getByTestId('security-not-granted'))

    it('the setup view: unchanged, always shown', async () => {
      await setupView()
      expect(notGrantedLines()).toEqual(NOT_GRANTED)
      expect([...cant().querySelectorAll(':scope > p')].map((p) => p.textContent).slice(-4)).toEqual(groupsWithoutDenied)
    })

    it('a connected role with no ReadOnlyAccess, no other AWS-managed policy and no other policy: shown', async () => {
      await connectedWith({ ...V1, contractStatus: version === '1' ? 'current' : 'supported' })
      expect(notGrantedLines()).toEqual(NOT_GRANTED)
      expect([...cant().querySelectorAll(':scope > p')].map((p) => p.textContent)).toEqual(['Explicitly denied by DevControl’s policy', ...groupsWithoutDenied])
    })

    it.each([
      ['ReadOnlyAccess attached (matrix row 2)', { readOnlyAccess: true, roleContractVersion: 'capable', contractStatus: 'capable' }],
      ['another AWS-managed policy attached', { otherAwsManaged: ['AmazonS3ReadOnlyAccess'] }],
      ['another policy counted (customer-managed or inline)', { otherCount: 1 }],
      ['ReadOnlyAccess, another AWS-managed policy and other policies together', { readOnlyAccess: true, otherAwsManaged: ['AmazonS3ReadOnlyAccess'], otherCount: 3, roleContractVersion: 'capable', contractStatus: 'capable' }],
    ] as const)('%s: the group is omitted; the denies that qualify, "May be allowed elsewhere" and the ReadOnlyAccess note stay', async (_label, over) => {
      await connectedWith({ ...V1, ...over })
      expectNoNotGranted()
      expect(deniedLines()).toEqual([DENY_RE])
      expect([...cant().querySelectorAll(':scope > p')].map((p) => p.textContent)).toEqual(['Explicitly denied by DevControl’s policy', ...ELSEWHERE_GROUP])
    })

    it('a v2 role with another policy counted: omitted, its three denies stay', async () => {
      await connectedWith({ ...V2, otherCount: 2 })
      expectNoNotGranted()
      expect(deniedLines()).toEqual([DENY_RE, DENY_CO, DENY_DE])
    })

    it('while the saved checks are not loaded: omitted, then shown once they arrive', async () => {
      let release: () => void = () => {}
      const held = new Promise<void>((resolve) => { release = resolve })
      const served = mockGet.getMockImplementation()!
      mockGet.mockImplementation((url: string) => (url === '/api/aws/accounts/checks' ? held.then(() => served(url)) : served(url)))
      renderPage()
      await screen.findByTestId('connected-view')
      await vi.waitFor(() => expect(mockGet).toHaveBeenCalledWith('/api/aws/accounts/checks'))
      expect(screen.queryByTestId('role-policies')).toBeNull()
      expectNoNotGranted()
      expect(screen.queryByTestId('security-denied')).toBeNull()
      expect([...cant().querySelectorAll(':scope > p')].map((p) => p.textContent)).toEqual(ELSEWHERE_GROUP)
      release()
      await screen.findByTestId('role-policies')
      expect(notGrantedLines()).toEqual(NOT_GRANTED)
    })
  })

  it('row 18, the Compute Optimizer Can read line follows its verdict on a connected role (offered 2)', async () => {
    offered.version = '2'
    await connectedWith({ ...V2, computeOptimizerRead: 'differs', contractStatus: 'differs' })
    expect(canRead()).toEqual(SIX)
  })

  describe.each(['1', '2'] as const)('fix round 1b (founder rulings Dec 9), offered %s', (version) => {
    beforeEach(() => { offered.version = version })
    const shown = () => expect(lines(screen.getByTestId('security-not-granted'))).toEqual(NOT_GRANTED)
    const omitted = () => {
      expect(screen.queryByTestId('security-not-granted')).toBeNull()
      expect(cant().textContent).not.toContain(NOT_GRANTED_TITLE)
      expect([...cant().querySelectorAll(':scope > p')].map((p) => p.textContent).slice(-3)).toEqual(ELSEWHERE_GROUP)
    }

    // Ruling 2: "Not granted" also requires every applicable DevControl inline policy to match.
    it('a v1 role whose DevControlReadExtras matches: "Not granted" shown', async () => {
      await connectedWith({ ...V1, contractStatus: version === '1' ? 'current' : 'supported' })
      shown()
    })

    it('a compare saved before #416 (no v2 verdicts served), DevControlReadExtras matches: a v1 role, shown', async () => {
      const legacy = { ...V1 }
      delete legacy.computeOptimizerRead
      delete legacy.denyExtras
      await connectedWith(legacy)
      shown()
    })

    it('a v2 role whose three inline policies match: shown', async () => {
      await connectedWith({ ...V2, contractStatus: version === '1' ? 'supported' : 'current' })
      shown()
    })

    it.each(['differs', 'missing', 'unreadable'] as const)('a v1 role whose DevControlReadExtras is %s: omitted', async (readExtras) => {
      await connectedWith({ ...V1, readExtras, roleContractVersion: 'unknown', contractStatus: 'unknown' })
      omitted()
    })

    it.each((['readExtras', 'computeOptimizerRead', 'denyExtras'] as const).flatMap((field) => (['differs', 'missing', 'unreadable'] as const).map((verdict) => [field, verdict] as const)))(
      'a v2 role whose %s is %s: omitted', async (field, verdict) => {
        await connectedWith({ ...V2, [field]: verdict, roleContractVersion: 'unknown', contractStatus: 'unknown' })
        omitted()
      })

    it('the #416-era row (Compute Optimizer matches, DenyExtras not served): a v2 role that can\'t be confirmed, omitted', async () => {
      await connectedWith({ ...V1, computeOptimizerRead: 'matches', denyExtras: null, roleContractVersion: 'unknown', contractStatus: 'unknown' })
      omitted()
    })

    // Review RL-1: a role with both v2 policies present and neither matching, or DevControlComputeOptimizerRead
    // edited and DevControlDenyExtras absent, is a v2 role, not a v1 one. Everything else qualifies for "Not
    // granted": the compare was read, DevControlReadExtras matches, no ReadOnlyAccess, no other AWS-managed
    // policy and no other policy counted. So the v2 check is the only reason the group is withheld.
    const QUALIFIES = { unreadable: false, readExtras: 'matches', readOnlyAccess: false, otherAwsManaged: [] as string[], otherCount: 0 }
    const RL1_SHAPES = [
      ['(a) both v2 policies present, neither matches', { computeOptimizerRead: 'differs', denyExtras: 'differs' }],
      ['(b) DevControlComputeOptimizerRead edited, DevControlDenyExtras absent', { computeOptimizerRead: 'differs', denyExtras: 'missing' }],
    ] as const
    const rl1Role = (v2Verdicts: Record<string, string>) => ({ ...V1, ...QUALIFIES, ...v2Verdicts, roleContractVersion: 'none', contractStatus: 'differs' })
    /** The same role with neither v2 policy: a v1 role, which qualifies. */
    const rl1V1Twin = (v2Verdicts: Record<string, string>) => ({ ...rl1Role(v2Verdicts), computeOptimizerRead: 'missing', denyExtras: 'missing' })

    it.each(RL1_SHAPES)('RL-1 %s: classified v2, not v1, so "Not granted" is omitted', async (_shape, v2Verdicts) => {
      // Classified v2: only the v2 verdicts separate it from its v1 twin, which qualifies.
      expect(securityClaims(false, rl1Role(v2Verdicts) as unknown as PolicyCheck).notGranted).toBe(false)
      expect(securityClaims(false, rl1V1Twin(v2Verdicts) as unknown as PolicyCheck).notGranted).toBe(true)

      await connectedWith(rl1Role(v2Verdicts))
      // The compare was read and DevControlReadExtras matches: its deny line shows (singular group).
      expect(deniedLines()).toEqual([DENY_RE])
      expect(cant().querySelectorAll(':scope > p')[0].textContent).toBe('Explicitly denied by DevControl’s policy')
      expect(canRead()).toEqual(SIX)
      // "Not granted by the DevControl role: changing, stopping or deleting your resources" is not shown.
      expectNoNotGranted()
      omitted()
    })

    it.each(RL1_SHAPES)('RL-1 %s, control: the same role with neither v2 policy is a v1 role, "Not granted" shown', async (_shape, v2Verdicts) => {
      await connectedWith(rl1V1Twin(v2Verdicts))
      shown()
    })

    // Ruling 3 (review N-3): Can read's Compute Optimizer line follows the connected role's verdict.
    it('a connected role whose DevControlComputeOptimizerRead matches: the Compute Optimizer Can read line', async () => {
      await connectedWith({ ...V1, computeOptimizerRead: 'matches', roleContractVersion: 'none', contractStatus: 'partial' })
      expect(canRead()).toEqual([...SIX, CAN_READ_CO])
    })

    it.each(['differs', 'missing', 'unreadable'] as const)('a connected role whose DevControlComputeOptimizerRead is %s: no Compute Optimizer Can read line', async (computeOptimizerRead) => {
      await connectedWith({ ...V2, computeOptimizerRead, roleContractVersion: 'unknown', contractStatus: 'unknown' })
      expect(canRead()).toEqual(SIX)
    })

    it('not compared yet: no Compute Optimizer Can read line', async () => {
      await connectedWith(null)
      expect(canRead()).toEqual(SIX)
    })

    it('the setup view follows the offered version', async () => {
      await setupView()
      expect(canRead()).toEqual(version === '2' ? [...SIX, CAN_READ_CO] : SIX)
    })
  })
})
