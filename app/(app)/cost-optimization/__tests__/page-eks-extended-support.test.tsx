/**
 * EKS extended support on Cost Optimization, through the existing finding
 * presentation (no new screen), with the rule catalog served exactly as
 * GET /api/cost-recommendations/optimization-rules builds it from
 * backend/src/config/optimization-rules.ts: 14 active checks across 9
 * services, EKS among them; the check listed with its approved detail; the two
 * other EKS checks still planned.
 *
 * And the rows: a priced finding ($365.00) reads "$365/mo" as an estimate
 * (never "Up to") under the EKS chip with its check named and the approved
 * description; one with no price for its region reads "No dollar estimate"
 * and shows no "$". Real page and real React Query, mocked services,
 * placeholder data only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CostOptimizationPage from '../page'
import type { CostRecommendation } from '@/lib/types'
import type { HiddenFindings } from '@/lib/services/cost-recommendations.service'
import { run } from './fixtures'
import {
  getImplementedOptimizationRules,
  getOptimizationRuleSummary,
  getOptimizationRules,
} from '../../../../backend/src/config/optimization-rules'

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
const AT = '2026-11-30T12:00:00.000Z'
const EKS_DETAIL = 'Clusters whose Kubernetes version AWS lists as in extended support and whose upgrade policy allows it; Outposts local clusters are not checked; savings estimated at the regional extended-support hourly list price'
const DESCRIPTION = 'Runs Kubernetes 1.32. AWS lists 1.32 as in extended support (standard support ended Mar 23, 2026; extended support ends Mar 23, 2027). AWS charges an extra hourly fee for clusters in extended support. The fee stops when the control plane runs a version in standard support.'

function rec(overrides: Partial<CostRecommendation> & Record<string, unknown>): CostRecommendation {
  return { organizationId: 'org-placeholder', status: 'ACTIVE', awsRegion: 'eu-west-2', createdAt: AT, updatedAt: AT, resolvedAt: null, ...overrides } as unknown as CostRecommendation
}
const EKS = rec({
  id: 'rec-eks', resourceId: 'cluster-placeholder-a', resourceName: 'cluster-placeholder-a', resourceType: 'EKS', issue: 'EKS Extended Support',
  description: DESCRIPTION, potentialSavings: 365, severity: 'HIGH',
  metadata: {
    rule_version: 1,
    eks_extended_support: { cluster_version: '1.32', version_status: 'EXTENDED_SUPPORT', region: 'eu-west-2', upgrade_policy: 'EXTENDED' },
    savings_basis: 'estimated: the eu-west-2 EKS extended-support hourly list price ($0.50/hour, 730 hours) for a cluster whose Kubernetes version AWS lists as in extended support; the standard cluster fee, nodes and upgrade work are not included; not billed cost',
    price_per_hour: 0.5, price_region: 'eu-west-2',
  },
})
const EKS_NO_PRICE = rec({
  id: 'rec-eks-2', resourceId: 'cluster-placeholder-gov', resourceName: 'cluster-placeholder-gov', resourceType: 'EKS', issue: 'EKS Extended Support', awsRegion: 'us-gov-west-1',
  description: DESCRIPTION, potentialSavings: 0, severity: 'LOW', metadata: { rule_version: 1, savings_note: 'no_price_for_region', severity_basis: 'fixed_low_unknown_price' },
})

function stats(overrides: Record<string, unknown> = {}) {
  return {
    totalRecommendations: 1, activeRecommendations: 1, totalPotentialSavings: 365, potentialSavingsByResourceType: { EKS: 365 },
    potentialSavingsCeiling: 0, potentialSavingsCeilingByResourceType: {}, estimatedFindings: 1, unestimatedFindings: 0,
    bySeverity: { high: 1, medium: 0, low: 0 },
    ...overrides,
  }
}
const EMPTY_STATS = stats({ totalRecommendations: 0, activeRecommendations: 0, totalPotentialSavings: 0, potentialSavingsByResourceType: {}, estimatedFindings: 0, bySeverity: { high: 0, medium: 0, low: 0 } })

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

beforeEach(() => {
  vi.clearAllMocks()
  svc.getOptimizationRules.mockResolvedValue(CATALOG)
  svc.getAnalysisRuns.mockResolvedValue([run({ source: 'discovery', checks: CHECKS })])
  svc.getAll.mockResolvedValue([])
  svc.getStats.mockResolvedValue(EMPTY_STATS)
  svc.getHidden.mockResolvedValue(hidden())
})

describe('EKS extended support: coverage comes from the registry', () => {
  it('14 active checks across 9 services including EKS; the check listed and explained; node/pod capacity and underutilized nodes still planned', async () => {
    const { container } = renderPage()
    await waitFor(() => expect(screen.getByTestId('coverage-card-line')).toHaveTextContent(/^AWS cost optimization · 14 active checks$/))
    // The catalog's total (35) is never shown (scan result banner PR).
    // Lookahead (?!\d|\.\d): "35." ending a sentence is caught; a decimal such as "35.7 GB" is not.
    expect(container.textContent).not.toMatch(/(?<![\d.])35(?!\d|\.\d)|of 35/)
    expect(screen.getByTestId('coverage-services-line')).toHaveTextContent(/^EC2 · EBS · RDS · S3 · Lambda · DynamoDB · NAT Gateway · EKS · CloudWatch$/)
    const names = within(screen.getByTestId('check-names')).getAllByRole('listitem').map((li) => li.textContent)
    expect(names).toHaveLength(14)
    expect(names).toContain('EKS extended support')
    expect(within(screen.getByTestId('how-checks-work')).getByText(EKS_DETAIL)).toBeInTheDocument()
    const planned = within(screen.getByTestId('planned-checks'))
    expect(planned.getByText('Planned / Coming soon (21)')).toBeInTheDocument()
    expect(planned.getByText(/EKS — Node\/pod capacity optimization/)).toBeInTheDocument()
    expect(planned.getByText(/EKS — Underutilized nodes/)).toBeInTheDocument()
    expect(planned.queryByText(/EKS extended support/)).not.toBeInTheDocument()
  })
})

describe('EKS extended support: findings on the page', () => {
  it('EKS chip, its check named, the approved description, "$365/mo" as an estimate (never "Up to"), High', async () => {
    svc.getAll.mockResolvedValue([EKS])
    svc.getStats.mockResolvedValue(stats())
    svc.getAnalysisRuns.mockResolvedValue([run({ source: 'discovery', checks: CHECKS.map((c) => (c.rule_id === 'eks_extended_support' ? { ...c, detected: 1 } : c)), detected_count: 1, new_count: 1, persisted_count: 1 })])
    renderPage()
    const cards = await screen.findAllByTestId('opportunity-card')
    const card = cards.find((c) => within(c).queryByText('EKS Extended Support'))!
    expect(within(card).getByTestId('service-chip')).toHaveTextContent('EKS')
    expect(within(card).getByTestId('opportunity-meta')).toHaveTextContent('EKS extended support')
    // Copy bundle item 1a: the cluster's name equals its ID, so it is shown once.
    expect(within(card).getByTestId('resource-region')).toHaveTextContent(/^cluster-placeholder-a · eu-west-2$/)
    expect(card).toHaveTextContent(DESCRIPTION)
    expect(card).toHaveTextContent('$365/mo')
    expect(card).toHaveTextContent(/high/i)
    expect(card).not.toHaveTextContent('Up to')
    expect(card).not.toHaveTextContent(/upgrade to|you are being billed/i)
  })

  it('no price for the region: "No dollar estimate", no "$"', async () => {
    svc.getAll.mockResolvedValue([EKS_NO_PRICE])
    svc.getStats.mockResolvedValue(stats({ totalPotentialSavings: 0, potentialSavingsByResourceType: {}, estimatedFindings: 0, unestimatedFindings: 1, bySeverity: { high: 0, medium: 0, low: 1 } }))
    renderPage()
    const cards = await screen.findAllByTestId('opportunity-card')
    const card = cards.find((c) => within(c).queryByText('EKS Extended Support'))!
    expect(within(card).getByTestId('service-chip')).toHaveTextContent('EKS')
    expect(card).toHaveTextContent('No dollar estimate')
    expect(card).not.toHaveTextContent('$')
  })
})
