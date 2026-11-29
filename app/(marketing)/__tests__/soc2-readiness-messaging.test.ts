/**
 * Coverage for the SOC 2 Readiness product-truthfulness correction (PR1 of
 * the approved SOC 2 Readiness blueprint).
 *
 * DevControl is building SOC 2 Readiness — technical evidence and readiness
 * gaps for a customer's SOC 2 program — never a certification, an
 * independent audit, or a compliance determination DevControl itself makes.
 * Prior to this fix, numerous customer-facing surfaces (billing, the in-app
 * Enterprise page, marketing/solutions pages, dashboard upsell copy, and
 * several dormant components) claimed or implied SOC 2/HIPAA/GDPR
 * certification, an "audit in progress," a BAA available on request, or
 * automated audit-report generation — none of which exist.
 *
 * This test scans the exact source files touched by that fix (customer-facing
 * only) for the prohibited phrases and confirms the approved "readiness"
 * language replaced them. It deliberately does NOT scan the whole repo:
 * legitimate internal comments (e.g. compliance-engine.service.ts, the
 * retired /compliance page's own historical docblock), tests, and the
 * Privacy Policy legal copy (flagged separately for legal review, not
 * modified here) are out of scope and would produce false failures.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '..', '..', '..')

const CORRECTED_FILES = [
  'app/(app)/settings/billing/upgrade/page.tsx',
  'app/(app)/settings/alerts/page.tsx',
  'app/(app)/connect-aws/page.tsx',
  'app/(app)/connect-aws/connectAwsCopy.ts',
  'app/(app)/connect-aws/ConnectSetup.tsx',
  'app/(app)/connect-aws/ConnectedView.tsx',
  'app/(app)/connect-aws/SecurityExplanation.tsx',
  'app/(app)/connect-aws/connectAwsParts.tsx',
  'app/(app)/connect-aws/ConnectionChecksParts.tsx',
  'app/(app)/enterprise/page.tsx',
  'app/(app)/security/page.tsx',
  'app/(app)/dashboard/page.tsx',
  'app/(marketing)/solutions/startups/data/startupFAQs.ts',
  'app/(marketing)/solutions/startups/page.tsx',
  'app/(marketing)/solutions/security/data/securityFeatures.ts',
  'app/(marketing)/solutions/security/data/securityMetrics.ts',
  'app/(marketing)/solutions/security/page.tsx',
  'app/(marketing)/solutions/enterprise/page.tsx',
  'app/(marketing)/solutions/enterprise/data/enterpriseValueCards.ts',
  'app/(marketing)/solutions/scaleups/page.tsx',
  'app/(marketing)/solutions/mid-market/page.tsx',
  'app/(marketing)/solutions/mid-market/data/midMarketValueCards.ts',
  'app/(marketing)/solutions/mid-market/data/midMarketQuickWins.ts',
  'app/(marketing)/docs/getting-started/page.tsx',
  'app/(marketing)/tour/page.tsx',
  'components/landing/MarketingContent.tsx',
  'components/landing/PricingPreview.tsx',
  'components/dashboard/risk-score-trend-chart.tsx',
  'components/dashboard/security-posture.tsx',
  'components/dashboard/PlatformPreview.tsx',
  'components/dashboard/ValuePropCards.tsx',
  'components/dashboard/FAQ.tsx',
  'components/dashboard/TrustIndicators.tsx',
  'components/infrastructure/InfrastructureValueProps.tsx',
  'components/infrastructure/InfrastructureSecurityBadges.tsx',
  'components/billing/trust-badges.tsx',
  'components/billing/pricing-faq.tsx',
  'components/billing/upgrade-modal.tsx',
  'lib/demo/sales-demo-data.ts',
]

/** Customer-facing files from that fix that have since been deleted; they must stay deleted. */
const RETIRED_FILES = ['components/ui/security-badge.tsx']

/** Strip block/line comments so historical/explanatory comments never trip a prohibited-phrase assertion. */
function readCode(relPath: string): string {
  const full = fs.readFileSync(path.join(ROOT, relPath), 'utf-8')
  return full.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

const PROHIBITED_PATTERNS: Array<[RegExp, string]> = [
  [/SOC\s*2\s*(Type\s*II\s*)?certif(y|ied|ication)/i, 'SOC 2 certification claim'],
  [/SOC\s*2\s*audit(?!or)/i, 'SOC 2 audit claim'],
  [/SOC\s*2\s+compliant/i, 'SOC 2 compliant claim'],
  [/SOC\s*2\s+compliance\s+score/i, 'SOC 2 compliance score claim'],
  [/\bSOC\s*2\s+PASS\b|\bSOC\s*2\s+FAIL\b/i, 'SOC 2 PASS/FAIL claim'],
  [/audit\s+in\s+progress/i, '"audit in progress" claim'],
  [/audit\s+underway/i, '"audit underway" claim'],
  [/audit[- ]ready/i, '"audit-ready" claim'],
  [/compliance\s+audit\s+report/i, 'compliance audit report claim'],
  [/DevControl\s+certifies/i, 'DevControl-certifies claim'],
  [/DevControl\s+audits/i, 'DevControl-audits claim'],
  [/BAA\s+on\s+request/i, 'unsupported BAA-availability claim'],
  [/HIPAA\s+compliant/i, 'HIPAA compliant claim'],
  [/GDPR\s+compliant/i, 'GDPR compliant claim'],
  [/DPA\s+available/i, 'unsupported DPA-availability claim'],
]

describe('SOC 2 Readiness messaging — corrected customer-facing surfaces', () => {
  it.each(CORRECTED_FILES)('%s contains none of the prohibited SOC 2/HIPAA/GDPR/BAA claims', (relPath) => {
    const code = readCode(relPath)
    for (const [pattern, label] of PROHIBITED_PATTERNS) {
      expect(code, `${relPath} still contains a ${label}`).not.toMatch(pattern)
    }
  })

  it.each(RETIRED_FILES)('%s stays removed', (relPath) => {
    expect(fs.existsSync(path.join(ROOT, relPath)), `${relPath} was retired and must not return`).toBe(false)
  })

  it('the billing upgrade page no longer sells "SOC 2 & HIPAA named-control audit reports"', () => {
    const code = readCode('app/(app)/settings/billing/upgrade/page.tsx')
    expect(code).not.toMatch(/named-control audit reports/i)
    // Since CAT-1 the upgrade page renders the plan catalog's lines.
    const catalog = readCode('lib/plan/plan-catalog.ts')
    expect(catalog).not.toMatch(/named-control audit reports/i)
    expect(catalog).toMatch(/SOC 2 readiness evidence: technical checks plus your own evidence \(not a certification\)/)
  })

  it('the Enterprise page no longer claims a HIPAA BAA or GDPR compliance, and reframes SOC 2 as readiness planning', () => {
    const code = readCode('app/(app)/enterprise/page.tsx')
    expect(code).not.toMatch(/name:\s*'HIPAA'/)
    expect(code).not.toMatch(/name:\s*'GDPR'/)
    expect(code).toMatch(/SOC 2 Readiness/)
    expect(code).toMatch(/Readiness planning underway/i)
  })

  // The readiness line was removed from the Connect page only (founder decision PE-D4, AWS connect PR E):
  // SOC 2 readiness stays in the product and on pricing. The Connect page's files make no SOC 2 statement
  // at all, and the prohibited-claim scan above still covers each of them.
  it('the connect-aws page makes no SOC 2 statement (the readiness line moved off the Connect page)', () => {
    const connectFiles = CORRECTED_FILES.filter((f) => f.startsWith('app/(app)/connect-aws/'))
    // Never vacuous: the page and its six component/copy files are all scanned (PR D1b adds ConnectionChecksParts).
    expect(connectFiles).toHaveLength(7)
    for (const file of connectFiles) {
      expect(readCode(file), file).not.toMatch(/SOC\s*2/i)
    }
  })

  it('dashboard demo compliance text names only Security Hub-backed frameworks (CIS, PCI-DSS, NIST 800-53), never SOC2 or GDPR, and claims no more frameworks than it names', () => {
    // PR A: the expression moved from the page into the shared compliance module (the Compliance row).
    const code = readCode('app/(app)/dashboard/dashboardCompliance.ts')
    // The demo branch of the "Custom frameworks" fact: `isDemoActive ? '<demo text>' : <real data>`.
    const demoText = code.match(/customFrameworksSubtext\s*=\s*isDemoActive\s*\?\s*'([^']*)'/)?.[1]
    expect(demoText, 'dashboard demo framework text not found').toBeDefined()

    const SECURITY_HUB_BACKED = ['CIS AWS', 'PCI-DSS', 'NIST 800-53']
    const parts = demoText!.split(' · ')
    expect(parts[parts.length - 1]).toBe('Security Hub-backed')
    const named = parts.slice(0, -1)
    expect(named.length).toBeGreaterThan(0)
    for (const framework of named) {
      expect(SECURITY_HUB_BACKED, `"${framework}" is not a Security Hub-backed framework`).toContain(framework)
    }
    expect(new Set(named).size).toBe(named.length)
    expect(demoText).not.toMatch(/SOC\s*2|GDPR|HIPAA/i)
    // No count beyond the frameworks actually named (e.g. "4 frameworks").
    for (const [, count] of demoText!.matchAll(/(\d+)\s*frameworks?/gi)) {
      expect(Number(count)).toBeLessThanOrEqual(named.length)
    }

    expect(code).not.toMatch(/'SOC2', 'CIS AWS', 'GDPR'/)
  })

  it('the security page no longer falsely enumerates "CIS, NIST, SOC 2, PCI-DSS" as passing for any org with enabled custom frameworks', () => {
    const code = readCode('app/(app)/security/page.tsx')
    expect(code).not.toMatch(/'CIS, NIST, SOC 2, PCI-DSS'/)
    // "No failing frameworks" only asserts the absence of a failing status, never that every
    // framework was actually evaluated and passed -- see the label's own rationale.
    expect(code).toMatch(/'No failing frameworks'/)
    expect(code).not.toMatch(/'All frameworks passing'/)
  })

  it('the security page fallback demo data no longer includes a fabricated SOC 2 entry', () => {
    const code = readCode('app/(app)/security/page.tsx')
    expect(code).not.toMatch(/SOC\s*2\s*Type\s*II/)
    expect(code).not.toMatch(/FALLBACK_FRAMEWORKS[\s\S]*?SOC/i)
  })

  it('marketing solutions pages describe SOC 2 as readiness/planning, never a completed audit or certification', () => {
    for (const relPath of [
      'app/(marketing)/solutions/startups/page.tsx',
      'app/(marketing)/solutions/security/page.tsx',
      'app/(marketing)/solutions/enterprise/page.tsx',
      'app/(marketing)/solutions/scaleups/page.tsx',
      'app/(marketing)/solutions/mid-market/page.tsx',
    ]) {
      const code = readCode(relPath)
      expect(code, `${relPath} should mention SOC 2 readiness`).toMatch(/SOC 2 readiness|SOC 2 Readiness/)
    }
  })

  it('the startups FAQ no longer claims DevControl reports are used as auditor evidence or that DevControl performs SOC 2 audits', () => {
    const code = readCode('app/(marketing)/solutions/startups/data/startupFAQs.ts')
    expect(code).not.toMatch(/map directly to SOC 2 controls/i)
    expect(code).not.toMatch(/evidence during their audits/i)
    expect(code).toMatch(/independent CPA\/auditor still performs your actual SOC 2 examination/i)
  })
})

describe('/compliance/frameworks SOC 2 card — protected invariant', () => {
  /**
   * Phase 4 (SOC 2 Readiness customer-facing UI) intentionally changes this
   * invariant: the card is now wired to the real Phase 1-3 technical + customer
   * evidence backend (attribution 'soc2_evidence'), renamed "SOC 2 Readiness"
   * (was "SOC 2 Type II"), and no longer uses the disabled "not yet available"
   * lock. This is the deliberate, approved transition this file's own docblock
   * anticipated ("PR1 of the approved SOC 2 Readiness blueprint") -- not a
   * regression. The truthfulness discipline itself is unchanged and is covered
   * separately by compliance-frameworks-truthfulness.test.tsx's Test 4/10: no
   * PASS/FAIL, no certification, no Type II claim, no compliance score.
   */
  it('the real (non-demo) SOC 2 standard card is now wired to the real evidence backend ("soc2_evidence"), no longer "not_implemented" — the Phase 4 transition this file anticipated', () => {
    const code = readCode('app/(app)/compliance/frameworks/page.tsx')
    expect(code).toMatch(/key:\s*'soc2'[^}]*attribution:\s*'soc2_evidence'/)
    expect(code).not.toMatch(/key:\s*'soc2'[^}]*attribution:\s*'not_implemented'/)
    expect(code).toMatch(/name:\s*'SOC 2 Readiness'/)
  })
})
