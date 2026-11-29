/**
 * PR A: the "Analysis notes" line (analysisNotes.ts) and the one cost
 * opportunity card (costOpportunity.ts). Runs, catalogs and recommendations are fixtures.
 */
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import type { CostAnalysisRun, OptimizationRuleSummary } from '@/lib/services/cost-recommendations.service'
import type { CostRecommendation, RecommendationStats } from '@/lib/types'
import type { CostScanState } from '../../cost-optimization/costScanState'
import { activeChecksPart, analysisNotes, lastAnalysisPart } from '../analysisNotes'
import { opportunityFigure, pickCostOpportunity } from '../costOpportunity'

const NOW = Date.parse('2026-11-28T12:00:00Z')
const scan = (key: CostScanState['key'], extra: Partial<CostScanState> = {}): CostScanState => ({
  key, source: 'scheduled', completedAt: '2026-11-28T09:00:00Z', errorMessage: null, counts: null, failedChecks: null, uncheckedResources: null, ...extra,
})
const run = (checks: CostAnalysisRun['checks']): CostAnalysisRun => ({
  id: 'run', status: 'completed', recommendations_found: 1, total_potential_savings: null, started_at: '2026-11-28T08:59:00Z',
  completed_at: '2026-11-28T09:00:00Z', created_at: '2026-11-28T08:59:00Z', error_message: null, checks,
})
const BELOW_FLOOR = [{ rule_id: 'cloudwatch_unused_logs', issue: 'i', outcome: 'complete' as const, detected: 0, unknown: 0, cloudwatch_logs_unused: { below_floor: { count: 3, floor_gb: '0.5' } } }]
const RULES: OptimizationRuleSummary = {
  totalRules: 20, implementedCount: 12, plannedCount: 8,
  services: [
    { service: 'ec2', displayName: 'EC2', implementedCount: 4, plannedCount: 1, totalCount: 5 },
    { service: 'ebs', displayName: 'EBS', implementedCount: 3, plannedCount: 0, totalCount: 3 },
    { service: 'eks', displayName: 'EKS', implementedCount: 0, plannedCount: 4, totalCount: 4 },
  ],
}

describe('analysis notes', () => {
  it('every part, in order, in the Cost Optimization page\'s own words', () => {
    const notes = analysisNotes({ scan: scan('completed_open', { uncheckedResources: 4 }), latestRun: run(BELOW_FLOOR), rules: RULES, now: NOW })
    expect(notes).toEqual([
      "4 resources couldn't be fully checked",
      "3 CloudWatch log groups each store less than about 0.5 GB, so they aren't listed",
      '12 active cost checks across 2 service categories',
      'Last analysis about 3 hours ago (scheduled)',
    ])
  })

  it('each part is left out when its data is missing; never "0 resources couldn\'t…"', () => {
    expect(analysisNotes({ scan: scan('completed_open', { uncheckedResources: 0 }), latestRun: undefined, rules: undefined, now: NOW })).toEqual(['Last analysis about 3 hours ago (scheduled)'])
    expect(analysisNotes({ scan: scan('completed_open', { uncheckedResources: null, completedAt: null }), latestRun: run(null), rules: null, now: NOW })).toEqual([])
    const all = analysisNotes({ scan: scan('completed_open', { uncheckedResources: 0 }), latestRun: run([]), rules: { ...RULES, implementedCount: 0 }, now: NOW }).join(' ')
    expect(all).not.toMatch(/\b0 resources|\b0 active/)
  })

  it('a run still running, or none at all, has no gaps or time to report', () => {
    expect(analysisNotes({ scan: scan('running', { uncheckedResources: 4, completedAt: null, source: 'manual' }), latestRun: run(BELOW_FLOOR), rules: undefined, now: NOW })).toEqual([])
    expect(analysisNotes({ scan: scan('loading', { source: null, completedAt: null }), latestRun: undefined, rules: undefined, now: NOW })).toEqual([])
  })

  it('a failed or interrupted run says it didn\'t finish', () => {
    expect(lastAnalysisPart(scan('failed', { source: 'manual' }), NOW)).toBe("Last analysis about 3 hours ago (manual) · didn't finish")
    expect(lastAnalysisPart(scan('interrupted'), NOW)).toContain("didn't finish")
  })

  it('the catalog part counts only categories with an implemented check; singular forms', () => {
    expect(activeChecksPart({ ...RULES, implementedCount: 1, services: [RULES.services[0]] })).toBe('1 active cost check across 1 service category')
    expect(activeChecksPart({ ...RULES, services: [RULES.services[2]] })).toBeNull()
  })
})

let n = 0
const rec = (resourceType: string, severity: CostRecommendation['severity'], issue = `${resourceType} issue ${++n}`): CostRecommendation => ({
  id: `r-${++n}`, resourceId: `res-${n}`, resourceType, issue, potentialSavings: 9999, severity, status: 'ACTIVE',
  metadata: {}, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z',
})
type Totals = Pick<RecommendationStats, 'potentialSavingsByResourceType' | 'potentialSavingsCeilingByResourceType'>
const stats = (firm: Record<string, number>, ceiling: Record<string, number> = {}): Totals => ({ potentialSavingsByResourceType: firm, potentialSavingsCeilingByResourceType: ceiling })

describe('the opportunity card', () => {
  it('the group with the highest severity wins, then the highest estimate', () => {
    const recs = [rec('S3', 'LOW'), rec('EBS', 'MEDIUM'), rec('RDS', 'MEDIUM'), rec('EC2', 'LOW')]
    expect(pickCostOpportunity(recs, stats({ S3: 900, EBS: 2, RDS: 40, EC2: 1000 }))!.resourceType).toBe('RDS')
    // Severity beats any estimate.
    expect(pickCostOpportunity([rec('S3', 'LOW'), rec('EBS', 'HIGH')], stats({ S3: 9000 }))!.resourceType).toBe('EBS')
    // Any resource type, not only EC2/EBS/S3.
    expect(pickCostOpportunity([rec('NAT Gateway', 'HIGH', 'Idle NAT gateway')], stats({}))).toMatchObject({ resourceType: 'NAT Gateway', title: 'Idle NAT gateway', serviceLine: 'NAT Gateway · 1 finding' })
  })

  it('the priority tag is the group\'s most severe item, not its first row', () => {
    const card = pickCostOpportunity([rec('EBS', 'LOW'), rec('EBS', 'LOW'), rec('EBS', 'HIGH')], stats({ EBS: 3 }))!
    expect(card.priority.label).toBe('High priority')
    expect(card.serviceLine).toBe('EBS · 3 findings')
    expect(card.title).toBe('Optimize EBS volumes')
  })

  it('a firm total reads "$X/mo"; a ceiling only "Up to $X/mo" (the card tags it "Upper bound" separately)', () => {
    expect(opportunityFigure(stats({ EBS: 12.344 }), 'EBS')).toEqual({ kind: 'firm', cents: 12.34, text: '$12.34/mo' })
    expect(opportunityFigure(stats({}, { S3: 7.5 }), 'S3')).toEqual({ kind: 'ceiling', cents: 7.5, text: 'Up to $7.50/mo' })
    // A firm figure wins over a ceiling for the same type.
    expect(opportunityFigure(stats({ S3: 1 }, { S3: 7.5 }), 'S3').kind).toBe('firm')
  })

  it('a sub-cent or $0 total is no figure; an unpriced group never gets one', () => {
    for (const total of [0, 0.004, -3, Number.NaN]) {
      expect(opportunityFigure(stats({ EBS: total }, { EBS: total }), 'EBS')).toEqual({ kind: 'none' })
    }
    expect(opportunityFigure(undefined, 'EBS')).toEqual({ kind: 'none' })
    expect(pickCostOpportunity([rec('EBS', 'HIGH')], undefined)!.figure).toEqual({ kind: 'none' })
  })

  it('never reads a row\'s raw potentialSavings (every fixture row carries 9999)', () => {
    expect(pickCostOpportunity([rec('EBS', 'HIGH')], stats({ EBS: 3 }))!.figure).toMatchObject({ text: '$3.00/mo' })
    const source = fs.readFileSync(path.join(__dirname, '../costOpportunity.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(source).not.toMatch(/potentialSavings\b(?!By|Ceiling)/)
    const action = fs.readFileSync(path.join(__dirname, '../recommendedAction.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(action).not.toMatch(/\.potentialSavings\b/)
  })

  it('no active recommendation: no card', () => {
    expect(pickCostOpportunity([], stats({ EBS: 5 }))).toBeNull()
  })
})

describe('match-mock: the opportunity\'s description line', () => {
  it('the most severe item\'s own description field, trimmed', () => {
    const card = pickCostOpportunity([
      { ...rec('S3', 'LOW'), description: 'A low one' },
      { ...rec('S3', 'MEDIUM'), description: '  Moving qualifying data to Standard-IA.  ' },
    ], stats({ S3: 1 }))!
    expect(card.description).toBe('Moving qualifying data to Standard-IA.')
  })

  it('an empty, blank or absent description is no line (null), never another item\'s text or a stand-in', () => {
    for (const description of ['', '   ', undefined]) {
      const card = pickCostOpportunity([{ ...rec('EBS', 'HIGH'), description }, { ...rec('EBS', 'LOW'), description: 'Another item' }], stats({ EBS: 2 }))!
      expect(card.description, String(description)).toBeNull()
    }
  })
})
