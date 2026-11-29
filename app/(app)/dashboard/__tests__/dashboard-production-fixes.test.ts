/**
 * Focused coverage for the production-review fix pass: authoritative
 * opportunity count reconciliation, EC2/EBS/RDS/S3 category truthfulness,
 * evaluated-zero vs not-yet-evaluated wording, Top Risk duplicate-text
 * prevention, precise currency formatting, and provider tile state
 * presentation.
 *
 * Same source-reading approach as the sibling dashboard test files (see
 * their own doc comments for why): Dashboard/these components are wired to
 * many hooks/services, so mounting the full tree is disproportionate to
 * what these fixes need proven. These are structural regression guards.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const pageSource = readFileSync(join(__dirname, '../page.tsx'), 'utf-8')
const savingsOpportunitiesSource = readFileSync(join(__dirname, '../../../../components/dashboard/savings-opportunities.tsx'), 'utf-8')
const infrastructureIntelligenceSource = readFileSync(join(__dirname, '../../../../components/dashboard/infrastructure-intelligence.tsx'), 'utf-8')
const recentActivityCardSource = readFileSync(join(__dirname, '../../../../components/dashboard/recent-activity-card.tsx'), 'utf-8')

describe('Cost-saving opportunity reconciliation', () => {
  it('uses ONE authoritative count (costRecStats.activeRecommendations) for "Also open" -- no list-length fallback when stats fail (PR A banner)', () => {
    expect(pageSource).toMatch(/activeCostCount: \{ data: costRecStats\?\.activeRecommendations, isLoading: !organization\?\.id \|\| costRecStatsLoading, isError: costRecStatsFailed && costRecStats === undefined \}/)
    expect(pageSource).not.toMatch(/topRecs|costRecsRaw\.length/)
  })

  it('the banner and the opportunity card read the same two sources: the active list and the server\'s per-type totals', () => {
    expect(pageSource).toMatch(/costRecommendations: \{ data: costRecsRaw,/)
    expect(pageSource).toMatch(/pickCostOpportunity\(costRecsRaw, costRecStats\)/)
  })

  it('any resource type can be the opportunity, derived from the active list (no hard-coded type list, nothing marked permanently unsupported)', () => {
    expect(pageSource).not.toMatch(/OPPORTUNITY_CATEGORIES/)
    const pick = readFileSync(join(__dirname, '../costOpportunity.ts'), 'utf-8')
    expect(pick).toMatch(/recs\.forEach\(\(rec, index\) => \{[^]*?groups\.get\(rec\.resourceType\)/)
  })

  it('no RDS-specific card or title: the oversized-RDS detector is retired, so nothing names a check that never runs', () => {
    const pick = readFileSync(join(__dirname, '../costOpportunity.ts'), 'utf-8')
    expect(pick.match(/const TYPE_TITLES[^]*?\n\}/)![0]).not.toMatch(/RDS/)
    expect(pageSource.match(/const DEMO_OPPORTUNITY[^]*?\n\}/)![0]).not.toMatch(/RDS/)
  })

  it('the category list is structured as data (not one hand-written variable per type), so a new supported type is a one-line addition', () => {
    // A per-type variable pattern (ec2Opportunities/ebsOpportunities/...) would
    // indicate the old, non-extensible structure has regressed back in.
    expect(pageSource).not.toMatch(/const ec2Opportunities\s*=/)
    expect(pageSource).not.toMatch(/const ebsOpportunities\s*=/)
    expect(pageSource).not.toMatch(/const rdsOpportunities\s*=/)
  })

  it('the analysis state comes from deriveCostScanState over the \'all\' runs list, exactly as Cost Optimization reads it, not a second derivation (PR A)', () => {
    expect(pageSource).toMatch(/import \{ deriveCostScanState \} from '\.\.\/cost-optimization\/costScanState'/)
    expect(pageSource).toMatch(/queryKey: \['cost-analysis-runs', 'all', 5, organization\?\.id\],\s*queryFn: \(\) => costRecommendationsService\.getAnalysisRuns\(5, 'all'\)/)
    expect(pageSource).toMatch(/runs: \{ data: analysisRuns, isError: analysisRunsFailed && analysisRuns === undefined \}/)
    expect(pageSource).not.toMatch(/analysisRuns\?\.some\(|pickLatestAnalysis|deriveAnalysisStatus/)
  })

  it('SavingsOpportunities only ever shows "Not currently evaluated" when evaluationState is not_evaluated, never merely because a category count is 0', () => {
    expect(savingsOpportunitiesSource).toMatch(/not_evaluated:\s*'Not currently evaluated'/)
    // The truthful-zero render path must be reachable independently of count,
    // and an active recommendation is always shown whatever the state.
    expect(savingsOpportunitiesSource).toMatch(/evaluationState === 'evaluated' \|\| count > 0[^]*?countPhrase\(count\)/)
  })

  it('a genuinely evaluated, zero-result category renders a real zero ("0 detected"), not the unevaluated message', () => {
    expect(savingsOpportunitiesSource).toMatch(/function countPhrase\(count: number\): string \{\s*if \(count === 0\) return '0 detected'/)
  })

  it('"View all (N)" reads the same authoritative totalActiveCount prop, never re-summing only the 4 known categories', () => {
    expect(savingsOpportunitiesSource).not.toMatch(/items\.reduce\(/)
    expect(savingsOpportunitiesSource).toMatch(/`View all \(\$\{totalActiveCount\}\) →`/)
    // No authoritative count (stats failed): no number at all.
    expect(savingsOpportunitiesSource).toMatch(/totalActiveCount === null \? 'View all →'/)
  })
})

describe('Top Risk: no duplicated sentence', () => {
  it('shows the finding text once, with no second description slot when a risk exists (never repeats topRisk verbatim in both slots)', () => {
    expect(infrastructureIntelligenceSource).toMatch(/const description = topRisk\s*\?\s*null/)
    expect(infrastructureIntelligenceSource).not.toMatch(/description=\{\s*topRisk \?\? '/)
  })
})

describe('Security score: historical activity framing', () => {
  it('score-type activity events are labeled as a historical snapshot, distinct from the live current-score KPI', () => {
    expect(recentActivityCardSource).toMatch(/event\.type === 'score' \? 'Historical snapshot'/)
  })

  it('does not alter the real message or timestamp fields -- only the subtitle framing', () => {
    expect(recentActivityCardSource).toMatch(/\{event\.message\}/)
    expect(recentActivityCardSource).toMatch(/formatDistanceToNow\(new Date\(event\.timestamp\)/)
  })
})

describe('Infrastructure Posture: canonical System Intelligence source, no client-side alternate scoring', () => {
  it('sources the KPI from useSystemIntelligence (the same canonical, cached System Intelligence result the Infrastructure page reads), not from the AI-summary narrative', () => {
    expect(pageSource).toMatch(/import \{ useSystemIntelligence \} from '@\/lib\/hooks\/useSystemIntelligence'/)
    expect(pageSource).toMatch(/const \{ data: systemIntelligence(, isLoading: systemIntelligenceLoading)? \} = useSystemIntelligence\(organization\?\.id, !isDemoActive\)/)
    expect(pageSource).toMatch(/const displayedHealthScore = isDemoActive \? 87 : \(systemIntelligence\?\.system_score \?\? null\)/)
  })

  it('never reads the LLM-mediated aiSummaryData.overallHealth.score as the KPI value', () => {
    expect(pageSource).not.toMatch(/displayedHealthScore[^\n]*aiSummaryData\?\.overallHealth/)
    expect(pageSource).not.toMatch(/const backendHealthScore/)
  })

  it('no client-side health averaging remains (cloudHealthScore / _healthComponents and their cost/security/reliability sub-score inputs are gone)', () => {
    expect(pageSource).not.toMatch(/cloudHealthScore/)
    expect(pageSource).not.toMatch(/_healthComponents/)
    expect(pageSource).not.toMatch(/const reliabilityScore/)
  })

  it('shows "Calculating…" rather than an invented score when the canonical System Intelligence result is unavailable', () => {
    // 'Calculating…' only while the query is in flight; a settled null score is '—', never 0.
    expect(pageSource).toMatch(/const postureValue = displayedHealthScore !== null\s*\? String\(displayedHealthScore\)\s*: \(!isDemoActive && \(systemIntelligenceLoading \|\| !organization\?\.id\)\) \? 'Calculating…' : '—'/)
  })

  it('the Infrastructure Posture primary KPI card is the only consumer of displayedHealthScore -- Infrastructure Intelligence no longer duplicates it in its own "Overall Health" card', () => {
    const kpiMatch = pageSource.match(/label=\{INFRASTRUCTURE_TILE_TITLE\}\s*value=\{postureValue\}/)
    expect(kpiMatch).not.toBeNull()
    expect(pageSource).not.toMatch(/overallHealth=\{\{ score: displayedHealthScore/)
    expect(infrastructureIntelligenceSource).not.toMatch(/label="Overall Health"/)
  })
})

describe('Infrastructure Intelligence: Overall Health / Cloud Spend duplication removed, System Status links to Monitoring', () => {
  it('no longer renders Overall Health or Cloud Spend cards (they duplicated the primary KPI row above)', () => {
    expect(infrastructureIntelligenceSource).not.toMatch(/label="Overall Health"/)
    expect(infrastructureIntelligenceSource).not.toMatch(/label="Cloud Spend"/)
    expect(infrastructureIntelligenceSource).not.toMatch(/overallHealth:/)
    expect(infrastructureIntelligenceSource).not.toMatch(/cloudSpend:/)
  })

  it('keeps Top Risk and the DevControl service status card (PR-UI-b title)', () => {
    expect(infrastructureIntelligenceSource).toMatch(/>Top Risk</)
    expect(infrastructureIntelligenceSource).toMatch(/export const SERVICE_STATUS_TITLE = 'DevControl service status'/)
    expect(infrastructureIntelligenceSource).not.toMatch(/DevControl System Health/)
  })

  it('the service status card no longer links to /status (PR-UI-b, §F row 7); Top Risk keeps its own arrow', () => {
    expect(infrastructureIntelligenceSource).not.toMatch(/SYSTEM_STATUS_HREF/)
    expect(infrastructureIntelligenceSource).not.toMatch(/['"`]\/status['"`]/)
    expect(infrastructureIntelligenceSource).not.toMatch(/Open DevControl status/)
    expect(infrastructureIntelligenceSource.match(/<CardArrowLink\b/g)).toHaveLength(1)
    expect(infrastructureIntelligenceSource).not.toMatch(/<a\b/)
  })

  it('System Status no longer targets /observability -- no page exists there (live 404); /observability/* only has alerts and alert-history', () => {
    expect(infrastructureIntelligenceSource).not.toMatch(/href=["'`]\/observability["'`]/)
  })

  it('the section header still has no "View details" link -- Top Risk (AI-derived, cross-cutting) + System Status still has no single representative page', () => {
    expect(infrastructureIntelligenceSource).not.toMatch(/detailsHref\??:/)
    expect(infrastructureIntelligenceSource).not.toMatch(/href=\{?["'`]\/observability\/alerts/)
  })
})

describe('Currency formatting: precise 2-decimal display', () => {
  it('Monthly Spend uses the precise Intl.NumberFormat currency formatter, not a rounding .toLocaleString()', () => {
    expect(pageSource).toMatch(/const currencyFormatter = new Intl\.NumberFormat\('en-US', \{ style: 'currency', currency: 'USD' \}\)/)
    // Demo mode formats here; real mode's figure comes from computeDashboardSpendCard(),
    // whose describeSpend() uses the same always-2-decimal Intl currency format.
    expect(pageSource).toMatch(/currencyFormatter\.format\(DEMO_DASHBOARD_STATS\.monthlyAwsCost\)/)
    expect(pageSource).toMatch(/computeDashboardSpendCard\(/)
  })

  it('no longer uses a bare toLocaleString() for the currency display (which drops cents/rounds)', () => {
    expect(pageSource).not.toMatch(/\$\{currentSpend\.toLocaleString\(\)\}/)
  })
})

describe('Primary KPI row: all three cards link to their detail pages', () => {
  it('Monthly Spend links to /costs, Security Posture links to /security, Infrastructure Posture links to /infrastructure (arrow buttons)', () => {
    expect(pageSource).toMatch(/label=\{spendTitle\}[^]*?link=\{\{ href: '\/costs', label: 'Open costs' \}\}/)
    expect(pageSource).toMatch(/label=\{SECURITY_TILE_TITLE\}[^]*?link=\{\{ href: '\/security', label: 'Open security findings' \}\}/)
    expect(pageSource).toMatch(/label=\{INFRASTRUCTURE_TILE_TITLE\}[^]*?link=\{\{ href: '\/infrastructure', label: 'Open infrastructure' \}\}/)
    expect(pageSource).toMatch(/const SECURITY_TILE_TITLE = 'Security posture'\nconst INFRASTRUCTURE_TILE_TITLE = 'Infrastructure posture'/)
    expect(pageSource).not.toMatch(/label="Infrastructure Health"/)
  })
})

describe('Infrastructure Posture badge: canonical System Intelligence status, not a local tier', () => {
  it('reads the badge from systemIntelligence.status (demo keeps its fixed Healthy) and only maps its display words', () => {
    expect(pageSource).toMatch(/const displayedHealthStatus = isDemoActive \? 'Healthy' : \(systemIntelligence\?\.status \?\? null\)/)
    expect(pageSource).toMatch(/const postureBadgeLabel = postureStatusLabel\(displayedHealthStatus\)/)
    for (const status of ['Healthy', 'Stable', 'Degraded']) {
      expect(pageSource).toMatch(new RegExp(`displayedHealthStatus === '${status}' \\? \\{ label: postureBadgeLabel`))
    }
    // The composite is never labeled with a health word.
    expect(pageSource).not.toMatch(/label: 'Healthy'/)
    expect(pageSource).not.toMatch(/label: 'Degraded'/)
  })

  it('the old locally-invented thresholds and "Monitor" / "Needs attention" wording are gone', () => {
    expect(pageSource).not.toMatch(/displayedHealthScore >= 80/)
    expect(pageSource).not.toMatch(/displayedHealthScore >= 60/)
    expect(pageSource).not.toMatch(/label: 'Monitor'/)
    expect(pageSource).not.toMatch(/label: 'Needs attention'/)
  })

  it('the KPI value itself is still the canonical system_score (Tier 0 source unchanged)', () => {
    expect(pageSource).toMatch(/const displayedHealthScore = isDemoActive \? 87 : \(systemIntelligence\?\.system_score \?\? null\)/)
    // PR-ICONS-b: a status tier carries a filled status icon, never a trend arrow.
    expect(pageSource).toMatch(/\.\.\.\(infraHealthBadge \? \[\{ label: infraHealthBadge\.label, color: infraHealthBadge\.color, status: toneStatusKind\(infraHealthBadge\.color\)/)
    expect(pageSource).not.toMatch(/infraHealthBadge\.direction/)
  })
})

describe('Recent Activity: no destination exists for "View more" -- only an in-card toggle', () => {
  it('has no link, no href, and no "View more"/"View all" navigation affordance', () => {
    expect(recentActivityCardSource).not.toMatch(/<a\b|<Link\b|href=|View more|View all|router\.push/)
  })

  it('its only control is an in-card <button type="button"> that expands already-fetched events', () => {
    expect(recentActivityCardSource).toMatch(/<button\s+type="button"/)
    expect(recentActivityCardSource).toMatch(/Show all \$\{totalActivityCount\}/)
    expect(recentActivityCardSource).toMatch(/'Show less'/)
  })
})

describe('Cost-saving opportunities (PR A): one card, and an empty state only after a finished analysis', () => {
  it('at most one card, chosen by pickCostOpportunity; no per-category grid', () => {
    expect(pageSource).not.toMatch(/dashboardOpportunityCategories|<SavingsOpportunities\b/)
    expect(pageSource).toMatch(/opportunityCard \? \{ state: 'card', card: opportunityCard \}/)
  })

  it('nothing open says "None found" only after a finished analysis (the scan state\'s own words); otherwise it says nothing', () => {
    expect(pageSource).toMatch(/\{ state: 'none', text: costScan\.key === 'partial' \? NONE_FOUND_PARTIAL : costScan\.key\.startsWith\('completed'\) \? NONE_FOUND : null \}/)
  })

  it('a failed list or stats request is "Could not be retrieved", never an empty state', () => {
    expect(pageSource).toMatch(/\(costRecsFailed && costRecsRaw === undefined\) \|\| \(costRecStatsFailed && costRecStats === undefined\) \? \{ state: 'unavailable' \}/)
  })
})
