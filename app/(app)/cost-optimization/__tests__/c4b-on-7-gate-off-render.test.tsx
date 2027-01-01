/**
 * C4b-on ON-7, gate off: the rendered scan result banner for every kind of run, and the Costs page's run
 * surfaces (Last analysis, Cost checks row), are what they were before ON-7. The input is a response body
 * as the server sends it with the gate off, read by the real service.
 * The committed snapshot was written by this same file on ON-7's base (6608fc9e). Never update it with -u.
 */
import { beforeEach, expect, it, vi } from 'vitest'
import { render } from '@testing-library/react'
import { costRecommendationsService } from '@/lib/services/cost-recommendations.service'
import { api } from '@/lib/api'
import { ScanResultBanner } from '../ScanResultBanner'
import { resultBannerContent } from '../costScanBanner'
import { deriveCostScanState } from '../costScanState'
import { lastAnalysisParts, runChecks } from '../../costs/cost-intelligence'

vi.mock('@/lib/api', () => {
  const mockApi = { get: vi.fn(), post: vi.fn() }
  return { api: mockApi, default: mockApi, handleApiResponse: (response: { data: { data: unknown } }) => response.data.data }
})
beforeEach(() => vi.clearAllMocks())

const RESULT = {
  id: 'run-placeholder', state: 'completed', completedAt: '2026-12-31T10:00:00.000Z', checksTotal: 15, checksRan: 15, failedChecks: [], services: ['EC2', 'EBS', 'RDS'],
  newCount: 0, openCount: 0, stillOpen: 0, unknownResourceCount: 0, message: null, findingsUnchanged: false,
}
it.each([
  ['complete, nothing open', {}],
  ['complete, new and still open', { newCount: 2, openCount: 5, stillOpen: 3 }],
  ['complete, counts not recorded', { newCount: null, openCount: null, stillOpen: null, unknownResourceCount: null }],
  ['resources not fully checked', { unknownResourceCount: 4 }],
  ['partial, one reason', { state: 'partial', checksRan: 14, failedChecks: [{ reason: 'timeout', count: 1 }] }],
  ['partial, two reasons and resources', { state: 'partial', checksRan: 11, failedChecks: [{ reason: 'permissions', count: 3 }, { reason: 'timeout', count: 1 }], unknownResourceCount: 1 }],
  ['failed', { state: 'failed', checksRan: 0, message: 'None of the cost checks could complete. Try again.', findingsUnchanged: true }],
  ['interrupted', { state: 'interrupted', checksRan: 0, message: 'The analysis was interrupted before it finished. Run it again.' }],
])('the banner: %s', async (_name, over) => {
  vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: { ...RESULT, ...over } } } as never)
  const result = (await costRecommendationsService.getMyRunResult())!
  const noop = () => {}
  const { container } = render(<ScanResultBanner view={{ phase: 'result', content: resultBannerContent(result) }} onClose={noop} onRetry={noop} onSeeNew={noop} />)
  expect(container.innerHTML).toMatchSnapshot()
})

const CHECKS = Array.from({ length: 15 }, (_, i) => ({ rule_id: `rule_${i}`, issue: `Issue ${i}`, outcome: 'complete', detected: 0, unknown: 0 }))
it.each([
  ['completed', {}],
  ['partial', { status: 'completed', run_state: 'partial', failed_detector_count: 1, checks: CHECKS.map((c, i) => (i === 3 ? { ...c, outcome: 'failed', failure_reason: 'timeout' } : c)) }],
  ['resources not fully checked', { unknown_resource_count: 2 }],
  ['failed', { status: 'failed', run_state: 'failed' }],
])('the Costs page\'s Last analysis: %s', (_name, over) => {
  const run = {
    id: 'run', status: 'completed', run_state: 'completed', source: 'manual', started_at: '2026-12-31T09:00:00.000Z', completed_at: '2026-12-31T10:00:00.000Z', created_at: '2026-12-31T09:00:00.000Z',
    error_message: null, recommendations_found: 1, total_potential_savings: null, detected_count: 1, new_count: 1, refreshed_count: 2, persisted_count: 3,
    suppressed_resolved_count: 0, suppressed_dismissed_count: 0, duplicate_count: 0, failed_detector_count: 0, unknown_resource_count: 0, checks: CHECKS, ...over,
  } as never
  const ok = <T,>(data: T) => ({ data, isError: false })
  const scan = deriveCostScanState({ connection: ok('connected' as const), runs: ok([run]), jobs: ok([]), isAnalyzing: false })
  expect({ scan, parts: lastAnalysisParts(scan, run), checks: runChecks(run) }).toMatchSnapshot()
})
