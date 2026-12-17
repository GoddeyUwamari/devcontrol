/**
 * C3b: log groups kept forever (Rule A) on Cost Optimization, with the rule catalog served exactly as
 * GET /api/cost-recommendations/optimization-rules builds it from backend/src/config/optimization-rules.ts:
 * "AWS cost optimization · 15 active checks", the check listed and explained with the approved S4/S5 copy, the
 * planned "Excessive log retention" row gone (same id, promoted; addition (a)), and 20 planned.
 *
 * The rows reuse the existing card (no new layout): CloudWatch chip, Low, the check named, grey "No dollar
 * estimate", the approved S2 or S3 description built by the backend's own function. No "$" on the card, and none
 * in any C3b string (binding condition 1). The long-name line counts each group once across both checks (plan
 * Q3). Real page and real React Query, mocked services, placeholder data only (no real names, IDs or ARNs).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CostOptimizationPage from '../page'
import type { CostRecommendation } from '@/lib/types'
import type { HiddenFindings } from '@/lib/services/cost-recommendations.service'
import { run } from './fixtures'
import { logGroupSummaryLines } from '../logGroupSummary'
import { getImplementedOptimizationRules, getOptimizationRuleSummary, getOptimizationRules } from '../../../../backend/src/config/optimization-rules'
import { BYTES_PER_GB, CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES, formatStoredGb } from '../../../../backend/src/config/cloudwatch-logs-size'
import { emptyCloudWatchLogsUnusedCounts } from '../../../../backend/src/services/cloudwatch-logs-unused-evaluation'
import { emptyCloudWatchLogsRetentionCounts, logGroupRetentionDescription } from '../../../../backend/src/services/cloudwatch-logs-retention-evaluation'

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() } }))
vi.mock('@/components/demo/demo-mode-toggle', () => ({ useDemoMode: () => false }))
vi.mock('@/lib/demo/sales-demo-data', () => ({ useSalesDemo: <T,>(selector: (state: { enabled: boolean }) => T) => selector({ enabled: false }) }))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => 'member' }))

const svc = vi.hoisted(() => ({ getAll: vi.fn(), getStats: vi.fn(), getAnalysisRuns: vi.fn(), getHidden: vi.fn(), getOptimizationRules: vi.fn() }))
vi.mock('@/lib/services/cost-recommendations.service', () => ({
  costRecommendationsService: {
    getMyRunResult: async () => null,
    acknowledgeRunResult: async () => undefined,
    getAll: () => svc.getAll(),
    getStats: () => svc.getStats(),
    getOptimizationRules: () => svc.getOptimizationRules(),
    getAnalysisRuns: () => svc.getAnalysisRuns(),
    getHidden: () => svc.getHidden(),
    reopen: vi.fn(), dismiss: vi.fn(), resolve: vi.fn(), analyze: vi.fn(),
  },
}))
vi.mock('@/lib/services/aws-accounts.service', () => ({ default: { getAccountsAndConnection: async () => ({ accounts: [{ id: 'account-placeholder' }], connection: 'connected' }) } }))
vi.mock('@/lib/services/aws-resources.service', () => ({ awsResourcesService: { getDiscoveryJobs: async () => [] } }))

const CATALOG = { rules: getOptimizationRules().map((rule) => ({ ...rule, parameters: [] })), summary: getOptimizationRuleSummary() }
const CHECKS = getImplementedOptimizationRules().map((rule) => ({ rule_id: rule.id, issue: rule.issue as string, outcome: 'complete' as const, detected: 0, unknown: 0 }))
const AT = '2026-12-16T06:00:00.000Z'
const NAME = 'Log groups kept forever'
const DETAIL = 'Log groups set to never expire that store about 35.7 GB or more; no dollar estimate, because the retention you need is yours to decide'
const NO_DOLLAR = /\$|\bUSD\b|dollar(?! estimate)|per month|\/mo\b/i

function rec(overrides: Partial<CostRecommendation> & Record<string, unknown>): CostRecommendation {
  return { organizationId: 'org-placeholder', status: 'ACTIVE', awsRegion: 'us-east-1', createdAt: AT, updatedAt: AT, resolvedAt: null, ...overrides } as unknown as CostRecommendation
}
const STORED = 100 * BYTES_PER_GB
function retentionFinding(id: string, retentionPolicyName: string | null, storedBytes = STORED) {
  return rec({
    id, resourceId: `/placeholder/${id}`, resourceName: `/placeholder/${id}`, resourceType: 'CloudWatch', issue: 'Log Group With No Retention Limit',
    // The backend's own description builder: the card shows exactly what the detector writes.
    description: logGroupRetentionDescription({ storedBytes, retentionPolicyName }),
    potentialSavings: 0, severity: 'LOW',
    metadata: {
      rule_version: 1, savings_note: 'stored_size_billing_basis_unconfirmed', severity_basis: 'fixed_low_unknown_price',
      cloudwatch_logs_no_retention: { stored_bytes: storedBytes, stored_gb: formatStoredGb(storedBytes), never_expire: true, retention_policy_name: retentionPolicyName },
    },
  })
}

function stats(count: number) {
  return {
    totalRecommendations: count, activeRecommendations: count, totalPotentialSavings: 0, potentialSavingsByResourceType: {},
    potentialSavingsCeiling: 0, potentialSavingsCeilingByResourceType: {}, estimatedFindings: 0, unestimatedFindings: count,
    bySeverity: { high: 0, medium: 0, low: count },
  }
}
function hidden(): HiddenFindings {
  return {
    latestRun: { id: 'run-placeholder', runState: 'completed', completedAt: AT },
    summary: { resolved: 0, dismissed: 0, stillDetected: { count: 0, estimatedMonthlySavings: 0, ceilingMonthlySavings: 0, ceilingByResourceType: {} }, notConfirmed: 0 },
    items: [],
  } as unknown as HiddenFindings
}
function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={queryClient}><CostOptimizationPage /></QueryClientProvider>)
}

/** Both C3 checks' counts on the latest run (the backend's own shapes). */
function checksWithLongNames(unusedLong: number, retentionOnlyLong: number | unknown, retentionOutcome: 'complete' | 'failed' = 'complete') {
  const unused = emptyCloudWatchLogsUnusedCounts()
  unused.evaluated = unusedLong
  unused.skipped.name_too_long = unusedLong
  const retention = emptyCloudWatchLogsRetentionCounts() as unknown as Record<string, unknown>
  retention.name_too_long_not_in_unused = retentionOnlyLong
  return CHECKS.map((c) => {
    if (c.rule_id === 'cloudwatch_unused_logs') return { ...c, cloudwatch_logs_unused: unused }
    if (c.rule_id === 'cloudwatch_log_retention') return retentionOutcome === 'complete' ? { ...c, cloudwatch_logs_retention: retention } : { ...c, outcome: 'failed' as const }
    return c
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  svc.getOptimizationRules.mockResolvedValue(CATALOG)
  svc.getAnalysisRuns.mockResolvedValue([run({ source: 'discovery', checks: CHECKS })])
  svc.getAll.mockResolvedValue([])
  svc.getStats.mockResolvedValue(stats(0))
  svc.getHidden.mockResolvedValue(hidden())
})

const summaryItems = () => within(screen.getByTestId('summary-lines')).getAllByRole('listitem').map((li) => li.textContent)

describe('C3b: coverage comes from the registry', () => {
  it('15 active checks; "Log groups kept forever" listed and explained (S4/S5); 20 planned, no "Excessive log retention" row', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('coverage-card-line')).toHaveTextContent(/^AWS cost optimization · 15 active checks$/))
    expect(screen.getByTestId('coverage-services-line')).toHaveTextContent(/^EC2 · EBS · RDS · S3 · Lambda · DynamoDB · NAT Gateway · EKS · CloudWatch$/)
    expect(screen.getByTestId('checks-count-note')).toHaveTextContent('15 active checks today — not every possible AWS cost optimization.')
    const names = within(screen.getByTestId('check-names')).getAllByRole('listitem').map((li) => li.textContent)
    expect(names).toHaveLength(15)
    expect(names).toContain(NAME)
    expect(names).toContain('Unused log groups')
    expect(within(screen.getByTestId('how-checks-work')).getByText(DETAIL)).toBeInTheDocument()
    const planned = within(screen.getByTestId('planned-checks'))
    expect(planned.getByText('Planned / Coming soon (20)')).toBeInTheDocument()
    expect(planned.queryByText(/Excessive log retention/)).not.toBeInTheDocument()
    expect(planned.queryByText(new RegExp(NAME))).not.toBeInTheDocument()
  })

  it('no findings: the all-checks empty state names 15', async () => {
    renderPage()
    expect(await screen.findByTestId('empty-all-checks')).toHaveTextContent('passed all 15 active checks')
  })
})

describe('C3b: a log group kept forever on the page (the existing card)', () => {
  it('S2: CloudWatch chip, Low, the check named, grey "No dollar estimate", the approved description; no "$" on the card', async () => {
    svc.getAll.mockResolvedValue([retentionFinding('app-forever', null)])
    svc.getStats.mockResolvedValue(stats(1))
    renderPage()
    const cards = await screen.findAllByTestId('opportunity-card')
    expect(cards).toHaveLength(1)
    const [card] = cards
    expect(within(card).getByText('Log Group With No Retention Limit')).toBeInTheDocument()
    expect(within(card).getByTestId('service-chip')).toHaveTextContent('CloudWatch')
    expect(within(card).getByTestId('opportunity-meta')).toHaveTextContent(NAME)
    expect(card).toHaveTextContent(/low/i)
    const figure = within(card).getByTestId('opportunity-savings')
    expect(figure).toHaveTextContent(/^No dollar estimate$/)
    expect(figure.querySelector('p')).toHaveClass('text-ink-muted')
    expect(card).toHaveTextContent(
      'This log group keeps its logs forever, and AWS reports that it stores 100.0 GB, which grows as new logs arrive. ' +
      "DevControl can't tell how long you need to keep these logs. " +
      "If you don't need them indefinitely, set a retention period that meets your requirements: older log events become eligible for deletion, which can reduce storage charges."
    )
    expect(card.textContent).not.toMatch(/\$/)
  })

  it('S3: the account-level policy wording, with the policy name and the S3 sentence kept (plan Q5)', async () => {
    svc.getAll.mockResolvedValue([retentionFinding('by-policy', 'placeholder-keep-everything')])
    svc.getStats.mockResolvedValue(stats(1))
    renderPage()
    const [card] = await screen.findAllByTestId('opportunity-card')
    expect(card).toHaveTextContent(
      'This log group\'s logs are kept forever by the account-level retention policy "placeholder-keep-everything", which overrides the log group\'s own setting. ' +
      'AWS reports that it stores 100.0 GB, which grows as new logs arrive. ' +
      "DevControl can't tell how long you need to keep these logs. " +
      "If you don't need them indefinitely, change that policy to keep less: older log events become eligible for deletion, which can reduce storage charges. " +
      'That policy can also apply to other log groups.'
    )
    expect(card.textContent).not.toMatch(/\$/)
  })

  it('at the floor: the floor\'s own display (35.7 GB), the shared conversion', async () => {
    svc.getAll.mockResolvedValue([retentionFinding('at-floor', null, CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES)])
    svc.getStats.mockResolvedValue(stats(1))
    renderPage()
    const [card] = await screen.findAllByTestId('opportunity-card')
    expect(card).toHaveTextContent('AWS reports that it stores 35.7 GB, which grows as new logs arrive.')
  })

  it('no total, no dollar figure anywhere on the page for unestimated findings only', async () => {
    svc.getAll.mockResolvedValue([retentionFinding('one', null), retentionFinding('two', 'placeholder-policy')])
    svc.getStats.mockResolvedValue(stats(2))
    renderPage()
    expect(await screen.findAllByTestId('opportunity-card')).toHaveLength(2)
    // Never a $0 (or $0.00) figure: unestimated findings are not a zero total.
    expect(document.body.textContent).not.toMatch(/\$0(?:\.0+)?(?![\d.])/)
  })
})

describe('C3b: names over 255 characters count once across both checks (plan Q3)', () => {
  it('both checks skipped 2, the retention check alone 1 more: one line for 3', () => {
    expect(logGroupSummaryLines(checksWithLongNames(2, 1))).toEqual([
      "3 CloudWatch log groups weren't checked because their names are longer than 255 characters.",
    ])
  })

  it('only the retention check skipped one: the singular line', async () => {
    expect(logGroupSummaryLines(checksWithLongNames(0, 1))).toEqual([
      "1 CloudWatch log group wasn't checked because its name is longer than 255 characters.",
    ])
    svc.getAnalysisRuns.mockResolvedValue([run({ source: 'discovery', checks: checksWithLongNames(0, 1), unknown_resource_count: 1 })])
    renderPage()
    await waitFor(() => expect(summaryItems()).toContain("1 CloudWatch log group wasn't checked because its name is longer than 255 characters."))
  })

  it('a failed retention check, a malformed or zero count, or an older run without it: only the unused check\'s count', () => {
    const line = (n: number) => (n === 1
      ? "1 CloudWatch log group wasn't checked because its name is longer than 255 characters."
      : `${n} CloudWatch log groups weren't checked because their names are longer than 255 characters.`)
    expect(logGroupSummaryLines(checksWithLongNames(2, 1, 'failed'))).toEqual([line(2)])
    expect(logGroupSummaryLines(checksWithLongNames(2, 0))).toEqual([line(2)])
    expect(logGroupSummaryLines(checksWithLongNames(2, '1'))).toEqual([line(2)])
    expect(logGroupSummaryLines(checksWithLongNames(2, 1.5))).toEqual([line(2)])
    expect(logGroupSummaryLines(checksWithLongNames(2, -1))).toEqual([line(2)])
    expect(logGroupSummaryLines(checksWithLongNames(2, undefined))).toEqual([line(2)])
    expect(logGroupSummaryLines(checksWithLongNames(0, 0))).toEqual([])
  })
})

describe('C3b: no dollar amount in any C3b customer-facing string (binding condition 1)', () => {
  it('both descriptions at any size, the catalog name and detail, the issue name', () => {
    const strings = [
      logGroupRetentionDescription({ storedBytes: CLOUDWATCH_LOGS_UNUSED_FLOOR_BYTES, retentionPolicyName: null }),
      logGroupRetentionDescription({ storedBytes: 9000 * BYTES_PER_GB, retentionPolicyName: 'placeholder-policy' }),
      NAME, DETAIL, 'Log Group With No Retention Limit',
    ]
    for (const s of strings) expect({ s, ok: !NO_DOLLAR.test(s) }).toEqual({ s, ok: true })
  })

  it('the homepage hero still names no C3 check (plan Q4: no homepage change)', async () => {
    const { readFileSync } = await import('fs')
    const { join } = await import('path')
    const hero = readFileSync(join(__dirname, '../../../../components/landing/HeroSection.tsx'), 'utf-8')
    expect(hero).not.toMatch(/log group|CloudWatch|Observability|retention/i)
  })
})
