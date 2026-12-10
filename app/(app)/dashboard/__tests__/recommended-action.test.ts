/**
 * PR A: the recommended action banner's ranking and states (recommendedAction.ts).
 * All findings and recommendations are fixtures.
 */
import { describe, it, expect } from 'vitest'
import type { AccountSecurityFinding, ComplianceSeverity } from '@/lib/services/account-security-findings.service'
import type { CostRecommendation } from '@/lib/types'
import { alsoOpenLine, computeRecommendedAction, type RecommendedActionInput, type SeverityCounts } from '../recommendedAction'

let n = 0
const finding = (severity: ComplianceSeverity, title: string, extra: Partial<AccountSecurityFinding> = {}): AccountSecurityFinding => ({
  id: `f-${++n}`, organization_id: 'org-test', finding_key: `k-${n}`, category: 'networking', severity, title,
  recommendation: 'r', resource_identifier: 'sg-fixture', region: 'us-east-1', status: 'active',
  detected_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-01T00:00:00Z', resolved_at: null,
  disposition: null, disposition_actor_id: null, disposition_at: null, disposition_note: null,
  evidence: null, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
  derived_status: 'active', framework_mapping: null, is_open: true, ...extra,
})
const rec = (issue: string, severity: CostRecommendation['severity'], savings: { basis?: string; amount?: number } = {}): CostRecommendation => ({
  id: `r-${++n}`, resourceId: `res-${n}`, resourceType: 'EBS', issue, potentialSavings: savings.amount ?? 0, severity, status: 'ACTIVE',
  metadata: savings.basis ? { savings_basis: savings.basis } : {}, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
})
const firm = (amount: number) => ({ basis: 'estimated: fixture', amount })
const ceiling = (amount: number) => ({ basis: 'ceiling: fixture', amount })

const ok = <T,>(data: T) => ({ data, isLoading: false, isError: false })
const COUNTS: SeverityCounts = { critical: 0, high: 0, medium: 0, low: 0 }
function input(findings: AccountSecurityFinding[], recs: CostRecommendation[], counts: Partial<SeverityCounts> = {}, active = recs.length): RecommendedActionInput {
  return { findings: ok(findings), findingCounts: ok({ ...COUNTS, ...counts }), costRecommendations: ok(recs), activeCostCount: ok(active) }
}
const shown = (i: RecommendedActionInput) => {
  const r = computeRecommendedAction(i)
  if (!r || r.state !== 'shown') throw new Error(`expected a shown item, got ${JSON.stringify(r)}`)
  return r.item
}

describe('ranking', () => {
  it('a Critical or a High finding beats any cost figure, however large', () => {
    const big = rec('Delete unattached volume', 'HIGH', firm(99_999))
    expect(shown(input([finding('high', 'Open SSH to the world')], [big], { high: 1 }))).toMatchObject({ kind: 'security', tag: 'High · Security', title: 'Open SSH to the world', href: '/security', linkLabel: 'Review finding →' })
    expect(shown(input([finding('critical', 'Root has no MFA')], [big], { critical: 1 })).tag).toBe('Critical · Security')
  })

  it('Critical ranks above High, High above Medium', () => {
    const list = [finding('medium', 'M'), finding('high', 'H'), finding('critical', 'C')]
    expect(shown(input(list, [], { critical: 1, high: 1, medium: 1 })).title).toBe('C')
    expect(shown(input(list.slice(0, 2), [], { high: 1, medium: 1 })).title).toBe('H')
  })

  it('a Medium finding beats a cost item with a figure, and an upper bound ranks below Medium too', () => {
    expect(shown(input([finding('medium', 'Medium finding')], [rec('Firm', 'HIGH', firm(500))], { medium: 1 })).kind).toBe('security')
    expect(shown(input([finding('medium', 'Medium finding')], [rec('Ceiling', 'HIGH', ceiling(900))], { medium: 1 })).kind).toBe('security')
  })

  it('cost with a figure (firm or upper bound) beats a Low finding; unpriced cost does not', () => {
    const low = finding('low', 'Low finding')
    expect(shown(input([low], [rec('Firm cost', 'LOW', firm(3))], { low: 1 }))).toMatchObject({ kind: 'cost', title: 'Firm cost', tag: 'Low · Cost', href: '/cost-optimization', linkLabel: 'Review recommendation →' })
    expect(shown(input([low], [rec('Ceiling cost', 'LOW', ceiling(3))], { low: 1 })).title).toBe('Ceiling cost')
    // No basis, a $0 figure, and a sub-cent figure are unpriced: Low security comes first in that tier.
    for (const unpriced of [rec('No basis', 'HIGH', { amount: 50 }), rec('Zero', 'HIGH', firm(0)), rec('Missing', 'HIGH', { basis: 'estimated: x' })]) {
      expect(shown(input([low], [unpriced], { low: 1 })).kind).toBe('security')
    }
  })

  it('tie order: security in list order (the repository order); cost by the largest figure, then list order', () => {
    expect(shown(input([finding('high', 'First high'), finding('high', 'Second high')], [], { high: 2 })).title).toBe('First high')
    const recs = [rec('Small', 'HIGH', firm(5)), rec('Big ceiling', 'LOW', ceiling(40)), rec('Big firm', 'MEDIUM', firm(40))]
    expect(shown(input([], recs)).title).toBe('Big ceiling')
    expect(shown(input([], [rec('A', 'LOW'), rec('B', 'HIGH')])).title).toBe('A')
  })

  it('the cost tag carries the recommendation\'s own severity', () => {
    expect(shown(input([], [rec('Med', 'MEDIUM', firm(2))])).tag).toBe('Medium · Cost')
  })
})

describe('open findings only (is_open, PR B)', () => {
  it('a dismissed or accepted-risk finding (is_open false) is never shown', () => {
    const list = [
      finding('critical', 'Dismissed', { is_open: false, disposition: 'dismissed' }),
      finding('critical', 'Accepted', { is_open: false, disposition: 'accepted_risk' }),
      finding('medium', 'Open medium'),
    ]
    expect(shown(input(list, [], { medium: 1 })).title).toBe('Open medium')
  })

  it('a finding without is_open (a backend before PR B) is not treated as open', () => {
    const legacy = finding('critical', 'Legacy')
    delete (legacy as { is_open?: boolean }).is_open
    expect(computeRecommendedAction(input([legacy], []))).toBeNull()
  })

  it('counts come from the open counts (/stats), which exclude dismissed findings; a closed finding in the list adds nothing', () => {
    const list = [finding('high', 'Shown'), finding('high', 'Dismissed', { is_open: false })]
    expect(shown(input(list, [], { high: 1 })).alsoOpen).toBeNull()
  })
})

describe('"Also open" counts exclude the shown item', () => {
  it('"1 more High · 2 Medium · 1 cost opportunity"', () => {
    const item = shown(input([finding('high', 'H1'), finding('high', 'H2')], [rec('c', 'LOW')], { high: 2, medium: 2 }, 1))
    expect(item.alsoOpen).toBe('Also open: 1 more High · 2 Medium · 1 cost opportunity')
  })

  it('a shown cost item is taken off the cost count; zero parts are left out', () => {
    expect(alsoOpenLine({ kind: 'cost', severity: 'low' }, { ...COUNTS, low: 2 }, 3)).toBe('Also open: 2 Low · 2 more cost opportunities')
    expect(alsoOpenLine({ kind: 'cost', severity: 'high' }, COUNTS, 1)).toBeNull()
    expect(alsoOpenLine({ kind: 'security', severity: 'critical' }, { ...COUNTS, critical: 1 }, 0)).toBeNull()
  })

  it('never a negative count when the list and the counts disagree', () => {
    expect(alsoOpenLine({ kind: 'security', severity: 'high' }, COUNTS, 0)).toBeNull()
  })
})

describe('states', () => {
  it('nothing open: no banner', () => {
    expect(computeRecommendedAction(input([], []))).toBeNull()
  })

  it('any source still loading: the loading state (a same-height skeleton)', () => {
    const base = input([finding('high', 'H')], [], { high: 1 })
    expect(computeRecommendedAction({ ...base, findings: { data: undefined, isLoading: true, isError: false } })).toEqual({ state: 'loading' })
    expect(computeRecommendedAction({ ...base, activeCostCount: { data: undefined, isLoading: true, isError: false } })).toEqual({ state: 'loading' })
  })

  it('either source failed: no banner, even with a priced cost item ready to show', () => {
    const base = input([], [rec('Firm', 'HIGH', firm(500))], {}, 1)
    expect(computeRecommendedAction({ ...base, findings: { data: undefined, isLoading: false, isError: true } })).toBeNull()
    expect(computeRecommendedAction({ ...base, findingCounts: { data: undefined, isLoading: false, isError: true } })).toBeNull()
    const sec = input([finding('high', 'H')], [], { high: 1 })
    expect(computeRecommendedAction({ ...sec, costRecommendations: { data: undefined, isLoading: false, isError: true } })).toBeNull()
    expect(computeRecommendedAction({ ...sec, activeCostCount: { data: undefined, isLoading: false, isError: true } })).toBeNull()
  })

  it('a failure wins over another source still loading', () => {
    const base = input([], [])
    expect(computeRecommendedAction({ ...base, findings: { data: undefined, isLoading: false, isError: true }, costRecommendations: { data: undefined, isLoading: true, isError: false } })).toBeNull()
  })
})

describe('RC-M1 (multi-region default-on PR-1): a finding from an earlier scan of a region not scanned now', () => {
  // GET /stats counts in the counted scope (getOpenStats, OD-5), so the "Also open" counts never hold it.
  const rdp = () => finding('critical', 'RDP open to the world', { region: 'eu-west-1', from_earlier_scan: true })

  it('is never the most urgent item: the in-scope critical is shown, and "Also open" is not reduced by a finding it never counted', () => {
    const ssh = finding('critical', 'SSH open to the world')
    const item = shown(input([rdp(), ssh], [], { critical: 1 }))
    expect(item.title).toBe('SSH open to the world')
    expect(item.alsoOpen).toBeNull()
    // With a second in-scope critical, "1 more Critical" (never 0, which subtracting the stale one would give).
    expect(shown(input([rdp(), ssh, finding('critical', 'Root key active')], [], { critical: 2 })).alsoOpen).toBe('Also open: 1 more Critical')
  })

  it('ranks below nothing it never claimed: a high in-scope finding, or a priced cost item, comes first', () => {
    expect(shown(input([rdp(), finding('high', 'Console user without MFA')], [], { high: 1 })).title).toBe('Console user without MFA')
    expect(shown(input([rdp()], [rec('Delete idle volume', 'HIGH', firm(40))])).title).toBe('Delete idle volume')
  })

  it('alone: no banner (it stays listed, labelled, on the Security findings card and the Security page)', () => {
    expect(computeRecommendedAction(input([rdp()], []))).toBeNull()
  })

  it('another workspace (the same finding, nothing from an earlier scan): exactly as before', () => {
    const { from_earlier_scan: _, ...plain } = rdp()
    expect(shown(input([plain, finding('critical', 'SSH open to the world')], [], { critical: 2 }))).toMatchObject({ title: 'RDP open to the world', alsoOpen: 'Also open: 1 more Critical' })
  })
})
