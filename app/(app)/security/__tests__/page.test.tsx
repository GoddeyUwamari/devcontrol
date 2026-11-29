/**
 * Coverage for the Security Overview compliance-framework truthfulness fix.
 *
 * Prior behavior (fabricated): `complianceScore = framework.enabled ? 80 : 55`,
 * `status = framework.enabled ? 'passing' : 'failing'` — invented from a
 * user-set toggle with no backend relationship to any scan outcome, and
 * never checked against `compliance_scans` at all.
 *
 * Current behavior: per-framework evaluation state is derived only from
 * `compliance_scans` rows for that `framework_id` (via `useComplianceScans`),
 * using the framework's single most-recently-created scan to decide between
 * no_evaluation / in_progress / failed / completed. Only 'completed' (with a
 * non-null `compliance_score`) ever renders a percentage; no state renders a
 * Passing/Failing judgment for real-mode custom frameworks.
 *
 * All other page dependencies (risk score, anomalies, account findings,
 * services) are mocked to safe empty/loading-free defaults so the tests can
 * isolate the compliance-framework rendering path without asserting on
 * unrelated sections.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import SecurityPage from '../page'
import type { ComplianceFramework, ComplianceScan } from '@/lib/services/compliance-frameworks.service'

let demoModeValue = false
vi.mock('@/lib/services/demo-mode.service', () => ({
  demoModeService: { isEnabled: () => demoModeValue },
}))

const mockUseComplianceFrameworks = vi.fn()
const mockUseComplianceScans = vi.fn()
vi.mock('@/lib/hooks/useComplianceFrameworks', () => ({
  useComplianceFrameworks: () => mockUseComplianceFrameworks(),
  useComplianceScans: () => mockUseComplianceScans(),
}))

vi.mock('@/lib/hooks/useRiskScore', () => ({
  useCurrentRiskScore: () => ({ data: undefined, isLoading: false }),
  useRiskScoreTrend: () => ({ data: undefined, isLoading: false }),
}))

vi.mock('@/lib/hooks/useAccountSecurityFindings', () => ({
  useAccountSecurityFindings: () => ({ data: [], isLoading: false }),
}))

vi.mock('@/lib/services/anomaly.service', () => ({
  anomalyService: {
    getAnomalies: vi.fn().mockResolvedValue({ anomalies: [] }),
    getStats: vi.fn().mockResolvedValue({ active: 0 }),
    acknowledge: vi.fn(),
    triggerScan: vi.fn().mockResolvedValue({}),
  },
}))

vi.mock('@/lib/services/aws-services.service', () => ({
  default: { discoverServices: vi.fn() },
}))

vi.mock('@/lib/services/account-security-findings.service', () => ({
  accountSecurityFindingsService: {
    acknowledge: vi.fn(),
    dismiss: vi.fn(),
    acceptRisk: vi.fn(),
  },
}))

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

function renderSecurityPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <SecurityPage />
    </QueryClientProvider>
  )
}

function makeFramework(overrides: Partial<ComplianceFramework> = {}): ComplianceFramework {
  return {
    id: 'fw-1',
    organization_id: 'org-1',
    name: 'My Custom Framework',
    description: null,
    framework_type: 'custom',
    enabled: true,
    is_default: false,
    standard_name: null,
    version: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  }
}

function makeScan(overrides: Partial<ComplianceScan> = {}): ComplianceScan {
  return {
    id: 'scan-1',
    organization_id: 'org-1',
    framework_id: 'fw-1',
    scan_type: 'manual',
    status: 'completed',
    total_resources: 10,
    compliant_resources: 9,
    non_compliant_resources: 1,
    compliance_score: 90,
    critical_issues: 0,
    high_issues: 1,
    medium_issues: 0,
    low_issues: 0,
    started_at: new Date().toISOString(),
    completed_at: new Date().toISOString(),
    duration_seconds: 10,
    created_at: new Date().toISOString(),
    ...overrides,
  }
}

describe('Security Overview — compliance framework truthfulness', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    demoModeValue = false
    mockUseComplianceScans.mockReturnValue({ scans: [], loading: false })
  })

  it('A. no framework data renders the existing neutral empty state, never a fabricated score', () => {
    mockUseComplianceFrameworks.mockReturnValue({ frameworks: [], loading: false })

    renderSecurityPage()

    expect(screen.getByText('Risk Visibility: Not Established')).toBeInTheDocument()
    expect(screen.getByText('Run a baseline scan to see your compliance posture.')).toBeInTheDocument()
    expect(screen.queryByText('87%')).not.toBeInTheDocument()
    expect(screen.queryByText('80%')).not.toBeInTheDocument()
    expect(screen.queryByText('55%')).not.toBeInTheDocument()
    expect(screen.queryByText('CIS AWS Benchmark')).not.toBeInTheDocument()
  })

  it('A(2). empty framework data never claims a failing-framework count or "all passing" — only "Not yet evaluated"', () => {
    mockUseComplianceFrameworks.mockReturnValue({ frameworks: [], loading: false })

    renderSecurityPage()

    expect(screen.queryByText(/framework.*failing/i)).not.toBeInTheDocument()
    expect(screen.queryByText('All frameworks passing')).not.toBeInTheDocument()
    expect(screen.getAllByText('Not yet evaluated').length).toBeGreaterThan(0)
  })

  it('B. framework exists, no completed scan: shows the framework name with "Not yet evaluated", never a score or Passing/Failing', () => {
    mockUseComplianceFrameworks.mockReturnValue({
      frameworks: [makeFramework({ id: 'fw-1', name: 'My Custom Framework', enabled: true })],
      loading: false,
    })
    mockUseComplianceScans.mockReturnValue({ scans: [], loading: false })

    renderSecurityPage()

    expect(screen.getByText('My Custom Framework')).toBeInTheDocument()
    expect(screen.getAllByText('Not yet evaluated').length).toBeGreaterThan(0)
    expect(screen.queryByText('80%')).not.toBeInTheDocument()
    expect(screen.queryByText('55%')).not.toBeInTheDocument()
    expect(screen.queryByText('Passing')).not.toBeInTheDocument()
    expect(screen.queryByText('Failing')).not.toBeInTheDocument()
  })

  it('C. framework with a completed scan renders the real compliance_score and issue counts, not a Passing/Failing label', () => {
    mockUseComplianceFrameworks.mockReturnValue({
      frameworks: [makeFramework({ id: 'fw-1', name: 'My Custom Framework', enabled: true })],
      loading: false,
    })
    mockUseComplianceScans.mockReturnValue({
      scans: [makeScan({ framework_id: 'fw-1', status: 'completed', compliance_score: 91, critical_issues: 1, high_issues: 3 })],
      loading: false,
    })

    renderSecurityPage()

    expect(screen.getByText('91%')).toBeInTheDocument()
    expect(screen.getByText(/1 critical/)).toBeInTheDocument()
    expect(screen.getByText(/3 high/)).toBeInTheDocument()
    expect(screen.queryByText('80%')).not.toBeInTheDocument()
    expect(screen.queryByText('55%')).not.toBeInTheDocument()
    expect(screen.queryByText('Passing')).not.toBeInTheDocument()
    expect(screen.queryByText('Failing')).not.toBeInTheDocument()
  })

  it('D. framework with a pending/running scan shows "Evaluation in progress", never a fabricated result', () => {
    mockUseComplianceFrameworks.mockReturnValue({
      frameworks: [makeFramework({ id: 'fw-1', name: 'My Custom Framework', enabled: true })],
      loading: false,
    })
    mockUseComplianceScans.mockReturnValue({
      scans: [makeScan({ framework_id: 'fw-1', status: 'running', compliance_score: null, completed_at: null })],
      loading: false,
    })

    renderSecurityPage()

    expect(screen.getByText('Evaluation in progress')).toBeInTheDocument()
    expect(screen.queryByText('80%')).not.toBeInTheDocument()
    expect(screen.queryByText('55%')).not.toBeInTheDocument()
  })

  it('E. framework with a failed scan shows "Evaluation failed", never treated as non-compliance', () => {
    mockUseComplianceFrameworks.mockReturnValue({
      frameworks: [makeFramework({ id: 'fw-1', name: 'My Custom Framework', enabled: true })],
      loading: false,
    })
    mockUseComplianceScans.mockReturnValue({
      scans: [makeScan({ framework_id: 'fw-1', status: 'failed', compliance_score: null, completed_at: null })],
      loading: false,
    })

    renderSecurityPage()

    expect(screen.getByText('Evaluation failed')).toBeInTheDocument()
    expect(screen.queryByText('Failing')).not.toBeInTheDocument()
    expect(screen.queryByText('80%')).not.toBeInTheDocument()
    expect(screen.queryByText('55%')).not.toBeInTheDocument()
  })

  it('F. multiple completed scans: the newest completed scan is selected, not an older one and not array order', () => {
    mockUseComplianceFrameworks.mockReturnValue({
      frameworks: [makeFramework({ id: 'fw-1', name: 'My Custom Framework', enabled: true })],
      loading: false,
    })
    mockUseComplianceScans.mockReturnValue({
      // Older scan listed FIRST in the array — proves selection isn't "first element".
      scans: [
        makeScan({ id: 'scan-old', framework_id: 'fw-1', status: 'completed', compliance_score: 50, critical_issues: 9, high_issues: 9, created_at: new Date(Date.now() - 100000).toISOString(), completed_at: new Date(Date.now() - 100000).toISOString() }),
        makeScan({ id: 'scan-new', framework_id: 'fw-1', status: 'completed', compliance_score: 91, critical_issues: 1, high_issues: 2, created_at: new Date().toISOString(), completed_at: new Date().toISOString() }),
      ],
      loading: false,
    })

    renderSecurityPage()

    expect(screen.getByText('91%')).toBeInTheDocument()
    expect(screen.queryByText('50%')).not.toBeInTheDocument()
  })

  it('F(2). a newer pending scan supersedes an older completed one — shows "Evaluation in progress", not the stale score', () => {
    mockUseComplianceFrameworks.mockReturnValue({
      frameworks: [makeFramework({ id: 'fw-1', name: 'My Custom Framework', enabled: true })],
      loading: false,
    })
    mockUseComplianceScans.mockReturnValue({
      scans: [
        makeScan({ id: 'scan-old', framework_id: 'fw-1', status: 'completed', compliance_score: 84, created_at: new Date(Date.now() - 100000).toISOString(), completed_at: new Date(Date.now() - 100000).toISOString() }),
        makeScan({ id: 'scan-new', framework_id: 'fw-1', status: 'running', compliance_score: null, completed_at: null, created_at: new Date().toISOString() }),
      ],
      loading: false,
    })

    renderSecurityPage()

    expect(screen.getByText('Evaluation in progress')).toBeInTheDocument()
    expect(screen.queryByText('84%')).not.toBeInTheDocument()
  })

  it('G. explicit demo mode preserves the existing FALLBACK_FRAMEWORKS demo behavior, never production scan data', () => {
    demoModeValue = true
    // In demo mode the page never uses the real hooks' data for display — but
    // both are still invoked (see follow-up: useComplianceFrameworks/useComplianceScans
    // aren't gated by !demoMode on this page), so give them harmless empty returns.
    mockUseComplianceFrameworks.mockReturnValue({ frameworks: [], loading: false })
    mockUseComplianceScans.mockReturnValue({ scans: [], loading: false })

    renderSecurityPage()

    expect(screen.getByText('CIS AWS Benchmark')).toBeInTheDocument()
    expect(screen.getByText('87%')).toBeInTheDocument()
    expect(screen.getAllByText(/1 framework failing/).length).toBeGreaterThan(0)
    expect(screen.queryByText('Risk Visibility: Not Established')).not.toBeInTheDocument()
  })

  it('regression guard: enabled=true with no completed scan still shows "Not yet evaluated", never the old fabricated 80%', () => {
    mockUseComplianceFrameworks.mockReturnValue({
      frameworks: [makeFramework({ id: 'fw-1', name: 'Enabled No Scan', enabled: true })],
      loading: false,
    })
    mockUseComplianceScans.mockReturnValue({ scans: [], loading: false })

    renderSecurityPage()

    expect(within(screen.getByText('Compliance Status').closest('div')!).getByText('Not yet evaluated')).toBeInTheDocument()
    expect(screen.queryByText('80%')).not.toBeInTheDocument()
    expect(screen.queryByText('Passing')).not.toBeInTheDocument()
  })

  it('regression guard: enabled=false with a completed 91% scan shows 91%, never the old fabricated 55% — proves the score comes from the scan, not from enabled', () => {
    mockUseComplianceFrameworks.mockReturnValue({
      frameworks: [makeFramework({ id: 'fw-2', name: 'Disabled With Scan', enabled: false })],
      loading: false,
    })
    mockUseComplianceScans.mockReturnValue({
      scans: [makeScan({ framework_id: 'fw-2', status: 'completed', compliance_score: 91 })],
      loading: false,
    })

    renderSecurityPage()

    expect(screen.getByText('91%')).toBeInTheDocument()
    expect(screen.queryByText('55%')).not.toBeInTheDocument()
    expect(screen.queryByText('Failing')).not.toBeInTheDocument()
  })
})

describe('Dashboard Compliance Frameworks row — never a fabricated figure (regression guard)', () => {
  /**
   * The dashboard used to show a static "Compliance Frameworks" value ('—' in
   * real mode). It shows a "Custom frameworks" fact (since PR A in the Across
   * DevControl Compliance row; the expressions live in dashboardCompliance.ts),
   * which in real mode may only report what the frameworks request returned: a
   * configured count, the empty state, "Unavailable" when the request failed,
   * or a loading skeleton -- never a pass count or a "passing" judgment. Demo
   * mode names only the Security Hub-backed frameworks.
   */
  const DEMO_TEXT = 'CIS AWS · PCI-DSS · NIST 800-53 · Security Hub-backed'
  const PASS_JUDGMENT = /passing|\bpass(ed)?\b|\d+\s*\/\s*\d+|\$\{[^}]+\}\s*\/\s*\$\{/i

  async function source(relPath: string) {
    const fs = await import('fs')
    const path = await import('path')
    const text = fs.readFileSync(path.join(__dirname, '../../../..', relPath), 'utf8')
    return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  }

  it('the dashboard derives the row text only from the frameworks request: demo text, configured count, or empty state', async () => {
    const compliance = await source('app/(app)/dashboard/dashboardCompliance.ts')
    const expression = compliance.match(/const customFrameworksSubtext\s*=([\s\S]*?)\n\s*\n/)?.[1].replace(/\s+/g, ' ').trim()
    expect(expression).toBe(
      `isDemoActive ? '${DEMO_TEXT}' : customFrameworks.length > 0 ? \`\${customFrameworks.length} framework\${customFrameworks.length !== 1 ? 's' : ''} configured\` : 'No custom frameworks yet'`
    )
    const realBranch = expression!.slice(expression!.indexOf(':') + 1)
    expect(realBranch).not.toMatch(PASS_JUDGMENT)
    // A failed request is "Unavailable" and an in-flight one a skeleton, in real mode only.
    expect(compliance).toMatch(/customFrameworksError\s*=\s*!isDemoActive && !!customFrameworksFetchError && customFrameworks\.length === 0/)
    const dashboard = await source('app/(app)/dashboard/page.tsx')
    expect(dashboard).toMatch(/complianceFacts\(\{\s*isDemoActive, isAwsConnected, soc2Criteria, soc2QueryError, customFrameworks, customFrameworksFetchError,\s*\}\)/)
    expect(dashboard).toMatch(/customFrameworksLoading=\{!isDemoActive && customFrameworksLoading\}/)
    expect(dashboard).toMatch(/customFrameworksError=\{customFrameworksError\}/)
  })

  it('the Compliance row renders each real-mode state without a pass count or "passing", and the demo text unchanged', async () => {
    const { ComplianceRow } = await import('@/components/dashboard/across-devcontrol-card')
    const base = {
      soc2Subtext: 'Not yet evaluated',
      soc2Loading: false,
      soc2Error: false,
      resourceComplianceStatus: 'n/a',
      resourceComplianceLoading: false,
      customFrameworksError: false,
      demo: false,
    }
    const fact = () => screen.getByTestId('across-compliance-custom-frameworks')
    const rowText = () => fact().lastElementChild?.textContent

    const loading = render(<ul><ComplianceRow {...base} customFrameworksSubtext="No custom frameworks yet" customFrameworksLoading /></ul>)
    expect(fact().textContent).toBe('Custom frameworks:')
    expect(fact().querySelector('.animate-pulse')).not.toBeNull()
    loading.unmount()

    for (const [props, expected] of [
      [{ customFrameworksSubtext: 'No custom frameworks yet' }, 'No custom frameworks yet'],
      [{ customFrameworksSubtext: '2 frameworks configured' }, '2 frameworks configured'],
      [{ customFrameworksSubtext: 'No custom frameworks yet', customFrameworksError: true }, 'Unavailable'],
      [{ customFrameworksSubtext: DEMO_TEXT }, DEMO_TEXT],
    ] as const) {
      const view = render(<ul><ComplianceRow {...base} customFrameworksLoading={false} {...props} /></ul>)
      expect(rowText()).toBe(expected)
      expect(rowText()).not.toMatch(PASS_JUDGMENT)
      view.unmount()
    }

    const component = await source('components/dashboard/across-devcontrol-card.tsx')
    expect(component).toMatch(/customFrameworksText: props\.customFrameworksError \? UNAVAILABLE : props\.customFrameworksSubtext/)
    expect(component).not.toMatch(/passing/i)
  })
})
