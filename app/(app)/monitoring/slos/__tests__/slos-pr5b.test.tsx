/**
 * Multi-region PR-5b (locked mock board 4): the SLO card's new outcomes and region disclosure, and the tile label.
 *   check_failed                badge "Couldn't check" (amber) + the locked sentence
 *   resource_ambiguous          badge "Couldn't tell which resource" (amber) + the locked sentence, naming the regions
 *   not_checked_outside_region  badge "Not checked" (slate) + "In {r}, outside your home region, {home}. Not checked right now."
 *   a read outside home         the scope line under the resource id: "... Checked because you set up this SLO."
 *   tile                        "Unresolved" (was "Unknown / No Data"), formula unchanged: total - healthy - breached
 * Synthetic identifiers only; GET bodies in the shape /api/slos/evaluate answers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { accountsResponse } from '@/components/aws/__tests__/accounts-wire'
import SLODashboardPage from '../page'
import {
  SLO_CHECK_FAILED_TEXT, SLO_READ_STATUSES, SLO_REGION_NOT_RECORDED_TEXT, sloAmbiguousSentence, sloCheckedOutsideHomeText, sloNotCheckedCardText, sloNotCheckedSentence,
  sloNotCheckedText, sloOutsideHomeDisclosure, sloOutsideHomeRegionLine,
} from '@/lib/slo-card'

const m = vi.hoisted(() => ({ items: [] as unknown[] }))
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: { href: string; children?: React.ReactNode } & Record<string, unknown>) => <a href={href} {...rest}>{children}</a> }))
vi.mock('@/lib/hooks/use-plan', () => ({ usePlan: () => ({ status: 'known', isKnown: true, isEnterprise: true, retry: async () => {} }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const HOME = 'us-east-1'
const EU = 'eu-west-1'
const NA_BUDGET = { applicable: false, allowedFailureRate: null, observedFailureRate: null, consumedFraction: null, remainingFraction: null }
const OK_BUDGET = { applicable: true, allowedFailureRate: 0.01, observedFailureRate: 0, consumedFraction: 0, remainingFraction: 1 }

function item(id: string, resourceType: 'ec2' | 'lambda' | 'load-balancer', resourceId: string, evaluation: Record<string, unknown>) {
  const sli = resourceType === 'ec2' ? 'ec2_availability' : resourceType === 'lambda' ? 'lambda_error_rate' : 'alb_error_rate'
  return {
    definition: { id, organizationId: 'org-test', name: `SLO ${id}`, resourceType, resourceId, sli, targetValue: 99, evaluationWindow: '24h', enabled: true, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
    evaluation: { observedValue: null, targetValue: 99, unit: 'percent', errorBudget: NA_BUDGET, ...evaluation },
  }
}

beforeEach(() => {
  m.items = []
  vi.spyOn(api, 'get').mockImplementation(async (url: string) => {
    if (url === '/api/aws/accounts') return accountsResponse('connected') as never
    if (url === '/api/slos/evaluate') return { data: { success: true, data: m.items } } as never
    if (url.startsWith('/api/aws-resources')) return { data: { success: true, data: [], pagination: { page: 1, limit: 100, total: 0, totalPages: 0 } } } as never
    throw new Error('unexpected GET ' + url)
  })
})
afterEach(() => { vi.restoreAllMocks() })

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}><SLODashboardPage /></QueryClientProvider>)
}
/** A tile, by its uppercase label (a card badge may carry the same word). */
const tile = (label: string) => screen.getAllByText(label).find((el) => el.tagName === 'P' && el.className.includes('uppercase'))!.parentElement as HTMLElement

describe('PR-P2b: a status this page does not know', () => {
  it.each(['connection_failed', 'something_new', '', 'constructor', undefined])('%s: a neutral "Couldn\'t check", no crash, no value, counted as unresolved', async (status) => {
    m.items = [item('u', 'lambda', 'checkout-handler', { status }), item('ok', 'ec2', 'i-0aaaaaaaaaaaaaaaa', { status: 'healthy', observedValue: 100, errorBudget: OK_BUDGET })]
    renderPage()
    expect(await screen.findByText("Couldn't check")).toHaveClass('bg-slate-100', 'text-slate-600')
    // The page is whole: the other SLO is still shown.
    expect(screen.getByText('SLO ok')).toBeInTheDocument()
    expect(tile('Unresolved')).toHaveTextContent('1')
  })
})

describe('PR-5b: SLO cards', () => {
  it('check_failed: amber "Couldn\'t check" and the locked sentence; never a value', async () => {
    m.items = [item('f', 'lambda', 'checkout-handler', { status: 'check_failed', resourceRegion: HOME, homeRegion: HOME })]
    renderPage()
    expect(await screen.findByText("Couldn't check")).toHaveClass('bg-amber-100', 'text-amber-800')
    expect(screen.getByTestId('slo-check-failed')).toHaveTextContent("A CloudWatch request for this resource failed, so there's no result for this window.")
    expect(screen.getByTestId('slo-check-failed')).toHaveClass('text-xs', 'text-amber-700', 'mb-4')
    expect(screen.queryByTestId('slo-scope')).toBeNull()
  })

  it('resource_ambiguous: amber "Couldn\'t tell which resource" and the locked Lambda sentence', async () => {
    m.items = [item('a', 'lambda', 'worker', { status: 'resource_ambiguous', ambiguousRegions: [HOME, EU] })]
    renderPage()
    expect(await screen.findByText("Couldn't tell which resource")).toHaveClass('bg-amber-100', 'text-amber-800')
    expect(screen.getByTestId('slo-ambiguous')).toHaveTextContent(
      "More than one Lambda function named worker was found, in us-east-1 and eu-west-1. DevControl didn't pick one, so this SLO wasn't checked."
    )
    expect(screen.queryByTestId('slo-scope')).toBeNull()
  })

  it('not_checked_outside_region: slate "Not checked" and the region sentence; no scope line', async () => {
    m.items = [item('n', 'ec2', 'i-0dddddddddddddddd', { status: 'not_checked_outside_region', resourceRegion: EU, homeRegion: HOME })]
    renderPage()
    expect(await screen.findByText('Not checked')).toHaveClass('bg-slate-100', 'text-slate-600')
    expect(screen.getByTestId('slo-not-checked')).toHaveTextContent('In eu-west-1, outside your home region, us-east-1. Not checked right now.')
    expect(screen.getByTestId('slo-not-checked')).toHaveClass('text-xs', 'text-slate-500', 'mb-4')
    expect(screen.queryByTestId('slo-scope')).toBeNull()
  })

  it('a read outside home discloses its region under the resource id; a home read does not', async () => {
    m.items = [
      item('eu', 'ec2', 'i-0eeeeeeeeeeeeeeee', { status: 'healthy', observedValue: 100, errorBudget: OK_BUDGET, resourceRegion: EU, homeRegion: HOME }),
      item('home', 'ec2', 'i-0aaaaaaaaaaaaaaaa', { status: 'healthy', observedValue: 100, errorBudget: OK_BUDGET, resourceRegion: HOME, homeRegion: HOME }),
    ]
    renderPage()
    const scope = await screen.findByTestId('slo-scope')
    expect(screen.getAllByTestId('slo-scope')).toHaveLength(1)
    expect(scope).toHaveTextContent('In eu-west-1, outside your home region, us-east-1. Checked because you set up this SLO.')
    expect(scope).toHaveClass('text-xs', 'text-slate-500', 'mt-0.5')
    expect(scope.previousElementSibling).toHaveTextContent('i-0eeeeeeeeeeeeeeee')
  })

  it('tiles: "Unresolved" counts everything but healthy and breached (formula unchanged); the board\'s ON example 10/2/1/7', async () => {
    const ok = { status: 'healthy', observedValue: 100, errorBudget: OK_BUDGET }
    m.items = [
      item('h1', 'ec2', 'i-0aaaaaaaaaaaaaaaa', ok), item('h2', 'ec2', 'i-0bbbbbbbbbbbbbbbb', ok),
      item('b', 'ec2', 'i-0cccccccccccccccc', { status: 'breached', observedValue: 90, errorBudget: { ...OK_BUDGET, consumedFraction: 10, remainingFraction: 0 } }),
      item('f1', 'lambda', 'fn-1', { status: 'check_failed' }), item('f2', 'lambda', 'fn-2', { status: 'check_failed' }),
      item('a', 'lambda', 'worker', { status: 'resource_ambiguous', ambiguousRegions: [HOME, EU] }),
      item('i', 'ec2', 'i-0dddddddddddddddd', { status: 'insufficient_data' }),
      item('r', 'ec2', 'i-0eeeeeeeeeeeeeeee', { status: 'resource_not_found' }),
      item('n1', 'ec2', 'i-0ffffffffffffffff', { status: 'not_checked_outside_region', resourceRegion: EU, homeRegion: HOME }),
      item('n2', 'ec2', 'i-0f0f0f0f0f0f0f0f0', { status: 'not_checked_outside_region', resourceRegion: EU, homeRegion: HOME }),
    ]
    renderPage()
    await screen.findByText("Couldn't tell which resource")
    expect(tile('SLOs Defined')).toHaveTextContent('SLOs Defined10')
    expect(tile('Healthy')).toHaveTextContent('Healthy2')
    expect(tile('Breached')).toHaveTextContent('Breached1')
    expect(tile('Unresolved')).toHaveTextContent('Unresolved7')
    expect(screen.queryByText('Unknown / No Data')).toBeNull()
  })
})

describe('PR-5b: lib/slo-card.ts', () => {
  it('locked strings (straight apostrophes)', () => {
    expect(SLO_CHECK_FAILED_TEXT).toBe("A CloudWatch request for this resource failed, so there's no result for this window.")
    expect(sloCheckedOutsideHomeText(EU, HOME)).toBe('In eu-west-1, outside your home region, us-east-1. Checked because you set up this SLO.')
    expect(sloNotCheckedText(EU, HOME)).toBe('In eu-west-1, outside your home region, us-east-1. Not checked right now.')
    expect(`${SLO_CHECK_FAILED_TEXT}${sloAmbiguousSentence('lambda', 'w', [HOME])}`).not.toMatch(/[‘’]/)
  })

  it('ambiguous sentence: one, two and three regions; none recorded; other types', () => {
    expect(sloAmbiguousSentence('lambda', 'worker', [HOME])).toBe("More than one Lambda function named worker was found, in us-east-1. DevControl didn't pick one, so this SLO wasn't checked.")
    expect(sloAmbiguousSentence('lambda', 'worker', [HOME, EU, 'ap-south-1'])).toBe("More than one Lambda function named worker was found, in us-east-1, eu-west-1 and ap-south-1. DevControl didn't pick one, so this SLO wasn't checked.")
    expect(sloAmbiguousSentence('lambda', 'worker', [])).toBe("More than one Lambda function named worker was found. DevControl didn't pick one, so this SLO wasn't checked.")
    expect(sloAmbiguousSentence('lambda', 'worker', undefined)).toBe("More than one Lambda function named worker was found. DevControl didn't pick one, so this SLO wasn't checked.")
    expect(sloAmbiguousSentence('load-balancer', 'web', [HOME, EU])).toMatch(/^More than one load balancer named web was found/)
    expect(sloAmbiguousSentence('ec2', 'i-0aaaaaaaaaaaaaaaa', [HOME, EU])).toMatch(/^More than one EC2 instance named i-0aaaaaaaaaaaaaaaa was found/)
  })

  it('disclosure: only a read status, only outside home, only with both regions', () => {
    expect(SLO_READ_STATUSES).toEqual(new Set(['healthy', 'breached', 'insufficient_data']))
    expect(sloOutsideHomeDisclosure({ status: 'breached', resourceRegion: EU, homeRegion: HOME })).toBe(sloCheckedOutsideHomeText(EU, HOME))
    expect(sloOutsideHomeDisclosure({ status: 'insufficient_data', resourceRegion: EU, homeRegion: HOME })).not.toBeNull()
    // check_failed: review L-5 (founder, Dec 11) gives it the region line only; see the review fix pass block below.
    for (const status of ['resource_ambiguous', 'not_checked_outside_region', 'not_checked_region_not_recorded', 'resource_not_found', 'aws_not_connected'] as const) {
      expect([status, sloOutsideHomeDisclosure({ status, resourceRegion: EU, homeRegion: HOME })]).toEqual([status, null])
    }
    expect(sloOutsideHomeDisclosure({ status: 'healthy', resourceRegion: HOME, homeRegion: HOME })).toBeNull()
    expect(sloOutsideHomeDisclosure({ status: 'healthy', resourceRegion: null, homeRegion: HOME })).toBeNull()
    expect(sloOutsideHomeDisclosure({ status: 'healthy', resourceRegion: EU })).toBeNull()
    expect(sloNotCheckedSentence({ resourceRegion: EU })).toBeNull()
  })
})

describe('PR-5b review fix pass (founder rulings Dec 11)', () => {
  it('L-8: no recorded region: slate "Not checked" and exactly "Not checked · Region not recorded" (U+00B7); no scope line; counted in Unresolved', async () => {
    m.items = [
      item('nr', 'ec2', 'i-0aaaaaaaaaaaaaaaa', { status: 'not_checked_region_not_recorded' }),
      item('h', 'ec2', 'i-0bbbbbbbbbbbbbbbb', { status: 'healthy', observedValue: 100, errorBudget: OK_BUDGET, resourceRegion: HOME, homeRegion: HOME }),
    ]
    renderPage()
    expect(await screen.findByText('Not checked', { selector: 'span' })).toHaveClass('bg-slate-100', 'text-slate-600')
    const sentence = screen.getByTestId('slo-not-checked')
    expect(sentence.textContent).toBe('Not checked \u00b7 Region not recorded')
    expect(sentence).toHaveClass('text-xs', 'text-slate-500', 'mb-4')
    expect(screen.queryByTestId('slo-scope')).toBeNull()
    expect(screen.queryByTestId('slo-check-failed')).toBeNull()
    // RC-N2: exact counts (a substring '1' would also accept 10 or 11).
    expect(tile('Unresolved')).toHaveTextContent(/^Unresolved1$/)
    expect(tile('Healthy')).toHaveTextContent(/^Healthy1$/)
  })

  it('L-8: the card text comes from the one rule for both not-checked statuses', () => {
    expect(SLO_REGION_NOT_RECORDED_TEXT).toBe('Not checked \u00b7 Region not recorded')
    expect(sloNotCheckedCardText({ status: 'not_checked_region_not_recorded' })).toBe(SLO_REGION_NOT_RECORDED_TEXT)
    // Even if a region pair is sent, the no-region card never names a region.
    expect(sloNotCheckedCardText({ status: 'not_checked_region_not_recorded', resourceRegion: EU, homeRegion: HOME })).toBe(SLO_REGION_NOT_RECORDED_TEXT)
    expect(sloNotCheckedCardText({ status: 'not_checked_outside_region', resourceRegion: EU, homeRegion: HOME })).toBe(sloNotCheckedText(EU, HOME))
    for (const status of ['healthy', 'breached', 'insufficient_data', 'check_failed', 'resource_ambiguous', 'resource_not_found', 'aws_not_connected'] as const) {
      expect([status, sloNotCheckedCardText({ status, resourceRegion: EU, homeRegion: HOME })]).toEqual([status, null])
    }
  })

  it('L-5: a failed card read outside home shows ONLY the region line; a successful one keeps the full locked disclosure', async () => {
    m.items = [
      item('f', 'ec2', 'i-0aaaaaaaaaaaaaaaa', { status: 'check_failed', resourceRegion: EU, homeRegion: HOME }),
      item('ok', 'ec2', 'i-0bbbbbbbbbbbbbbbb', { status: 'healthy', observedValue: 100, errorBudget: OK_BUDGET, resourceRegion: EU, homeRegion: HOME }),
    ]
    renderPage()
    await screen.findByText("Couldn't check")
    const scopes = screen.getAllByTestId('slo-scope').map((el) => el.textContent)
    expect(scopes.sort()).toEqual([
      'In eu-west-1, outside your home region, us-east-1.',
      'In eu-west-1, outside your home region, us-east-1. Checked because you set up this SLO.',
    ])
    expect(screen.getAllByText(/Checked because you set up this SLO\./)).toHaveLength(1)
    expect(screen.getByTestId('slo-check-failed')).toHaveTextContent(SLO_CHECK_FAILED_TEXT)
  })

  it('L-5: the rule, in every case', () => {
    expect(sloOutsideHomeRegionLine(EU, HOME)).toBe('In eu-west-1, outside your home region, us-east-1.')
    expect(sloOutsideHomeDisclosure({ status: 'check_failed', resourceRegion: EU, homeRegion: HOME })).toBe('In eu-west-1, outside your home region, us-east-1.')
    expect(sloOutsideHomeDisclosure({ status: 'check_failed', resourceRegion: EU, homeRegion: HOME })).not.toMatch(/Checked because/)
    for (const status of ['healthy', 'breached', 'insufficient_data'] as const) {
      expect(sloOutsideHomeDisclosure({ status, resourceRegion: EU, homeRegion: HOME })).toBe('In eu-west-1, outside your home region, us-east-1. Checked because you set up this SLO.')
    }
    // A failed home-region read, or one with a region missing: no line.
    expect(sloOutsideHomeDisclosure({ status: 'check_failed', resourceRegion: HOME, homeRegion: HOME })).toBeNull()
    expect(sloOutsideHomeDisclosure({ status: 'check_failed', resourceRegion: null, homeRegion: HOME })).toBeNull()
    expect(sloOutsideHomeDisclosure({ status: 'check_failed', resourceRegion: EU })).toBeNull()
  })

  it('L-3: the EC2 ambiguous sentence is the locked structure with "EC2 instance", exactly as the Lambda and load-balancer forms', () => {
    const tail = ", in us-east-1 and eu-west-1. DevControl didn't pick one, so this SLO wasn't checked."
    expect(sloAmbiguousSentence('ec2', 'i-0aaaaaaaaaaaaaaaa', [HOME, EU])).toBe(`More than one EC2 instance named i-0aaaaaaaaaaaaaaaa was found${tail}`)
    expect(sloAmbiguousSentence('load-balancer', 'web', [HOME, EU])).toBe(`More than one load balancer named web was found${tail}`)
    expect(sloAmbiguousSentence('lambda', 'worker', [HOME, EU])).toBe(`More than one Lambda function named worker was found${tail}`)
  })

  it('L-3: the EC2 card renders that sentence', async () => {
    m.items = [item('a', 'ec2', 'i-0aaaaaaaaaaaaaaaa', { status: 'resource_ambiguous', ambiguousRegions: [HOME, EU] })]
    renderPage()
    expect(await screen.findByTestId('slo-ambiguous')).toHaveTextContent(
      "More than one EC2 instance named i-0aaaaaaaaaaaaaaaa was found, in us-east-1 and eu-west-1. DevControl didn't pick one, so this SLO wasn't checked."
    )
  })
})
