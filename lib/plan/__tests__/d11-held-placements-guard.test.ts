/**
 * D11 billing-hold truth: the guard over D11's held placements (locked mock r2.1 inventory). Each placement names
 * its source and the test that renders it while held. That test must keep its held cases on heldIt, which runs the
 * rendered check (d11-held-guard.tsx: no actionable "See plans" / "Upgrade…" / "Switch to …", no upgrade dialog)
 * after every one of them, so an upgrade CTA can't creep back into a held branch unnoticed. Removing a placement
 * from this list, or a held test dropping heldIt, fails here.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { UPGRADE_CTA, upgradeCtasIn } from './d11-held-guard'

const ROOT = join(__dirname, '..', '..', '..')

const PLACEMENTS: readonly { placement: string; source: string; heldTest: string; minHeldCases: number }[] = [
  { placement: 'Billing Actions card, usage line and red banners (rm-upgrade-plan, approaching, banner-managed)', source: 'app/(app)/settings/billing/page.tsx', heldTest: 'app/(app)/settings/billing/__tests__/d11-billing-hold.test.tsx', minHeldCases: 5 },
  { placement: 'Upgrade page plans, heading and hold banners (upgrade-btn-held, rm-upgrade-now, contact-sales-held, upgrade-hold-banner)', source: 'app/(app)/settings/billing/upgrade/page.tsx', heldTest: 'app/(app)/settings/billing/__tests__/d11-upgrade-page-hold.test.tsx', minHeldCases: 5 },
  { placement: 'Upgrade page when the summary read fails while the plan reports a hold (L-2, upgrade-btn-held, rm-upgrade-now)', source: 'app/(app)/settings/billing/upgrade/page.tsx', heldTest: 'app/(app)/settings/billing/__tests__/d11-upgrade-page-plan-hold.test.tsx', minHeldCases: 1 },
  { placement: 'Services Scan-now prompt (frd1, rm-svc-upgrade, upd-billing)', source: 'app/(app)/services/page.tsx', heldTest: 'app/(app)/services/__tests__/d11-services-prompt-hold.test.tsx', minHeldCases: 4 },
  { placement: 'Infrastructure V2 + legacy prompt, hold line, Starter banner and scan toast (r21m1, holdline, rm-starter, rm-infra-upgrade, scan-toast-held)', source: 'app/(app)/infrastructure/overview/PlanBanners.tsx', heldTest: 'app/(app)/infrastructure/__tests__/d11-infra-hold.test.tsx', minHeldCases: 8 },
  { placement: 'Invite member toast (invite-toast, team-held, rm-invite-modal)', source: 'components/modals/invite-member-modal.tsx', heldTest: 'components/modals/__tests__/d11-invite-hold.test.tsx', minHeldCases: 1 },
  { placement: 'Deployments record prompt (deploy-held, upd-billing)', source: 'app/(app)/deployments/page.tsx', heldTest: 'app/(app)/deployments/__tests__/d11-deploy-prompt-hold.test.tsx', minHeldCases: 3 },
  { placement: 'GitHub repositories row line and header (rm-see-plans-a, a3-service-limit)', source: 'app/(app)/settings/integrations/github/_components/Repositories.tsx', heldTest: 'app/(app)/settings/integrations/github/__tests__/d11-repositories-hold.test.tsx', minHeldCases: 5 },
  { placement: 'GitHub repositories page: row lines held by the services limit reason while the plan is unknown (L-1, rm-see-plans-a)', source: 'app/(app)/settings/integrations/github/page.tsx', heldTest: 'app/(app)/settings/integrations/github/__tests__/d11-repositories-page-hold.test.tsx', minHeldCases: 2 },
  { placement: '/services/new limit notice (svcnew-roles)', source: 'app/(app)/services/new/page.tsx', heldTest: 'app/(app)/services/new/__tests__/d11-new-service-hold.test.tsx', minHeldCases: 4 },
  { placement: 'A4 Costs Ask AI banner (hold-feature, rm-see-plans-feat)', source: 'app/(app)/costs/page.tsx', heldTest: 'app/(app)/costs/__tests__/d11-ask-ai-hold.test.tsx', minHeldCases: 4 },
  { placement: 'A5 Compliance card and start line, Security V2 start line (hold-feature, rm-see-plans-feat)', source: 'app/(app)/compliance/frameworks/page.tsx', heldTest: 'app/(app)/compliance/frameworks/__tests__/d11-frameworks-hold.test.tsx', minHeldCases: 11 },
  { placement: 'Security V2 frameworks plan card (M-1: hold-feature, rm-see-plans-feat; the Compliance card\'s treatment)', source: 'app/(app)/security/overview/Frameworks.tsx', heldTest: 'app/(app)/compliance/frameworks/__tests__/d11-frameworks-hold.test.tsx', minHeldCases: 11 },
  { placement: 'A6 Operational Health SLO row (a6-chip, hold-feature)', source: 'app/(app)/admin/monitoring/operational-health/operationalHealthModel.ts', heldTest: 'app/(app)/admin/monitoring/__tests__/d11-slo-hold.test.tsx', minHeldCases: 2 },
]

describe('D11 held placements guard', () => {
  for (const p of PLACEMENTS) {
    it(`${p.placement}: its held test runs the rendered no-upgrade check on every held case`, () => {
      expect(existsSync(join(ROOT, p.source))).toBe(true)
      const test = readFileSync(join(ROOT, p.heldTest), 'utf8')
      expect(test).toMatch(/import \{ heldIt \} from '@\/lib\/plan\/__tests__\/d11-held-guard'/)
      expect((test.match(/^\s*heldIt\(/gm) ?? []).length).toBeGreaterThanOrEqual(p.minHeldCases)
    })
  }
})

describe('the rendered check itself', () => {
  const dom = (html: string) => {
    const root = document.createElement('div')
    root.innerHTML = html
    return root
  }

  it('finds every actionable upgrade CTA and an upgrade dialog', () => {
    const root = dom(`
      <a href="/settings/billing/upgrade">See plans</a>
      <a href="/x">See plans →</a>
      <button>Upgrade plan</button>
      <button>Upgrade Plan</button>
      <button>Upgrade Now</button>
      <button>Switch to Cost Control</button>
      <a href="/x">Upgrade to Revenue Protection</a>
      <button class="hidden" style="display:none">Upgrade Now</button>
      <div role="dialog">Upgrade to Cost Control</div>`)
    expect(upgradeCtasIn(root)).toHaveLength(9)
  })

  it('ignores disabled controls and the approved exceptions', () => {
    const root = dom(`
      <button disabled>Upgrade Now</button>
      <button aria-disabled="true">Switch to Cost Control</button>
      <button disabled>Unavailable while billing needs attention</button>
      <a href="/contact">Contact Sales</a>
      <button>Manage Billing</button>
      <button>Cancel Subscription</button>
      <a href="mailto:x">contact us</a>
      <button>Update billing</button>
      <a href="/settings/billing">Go to billing</a>
      <a href="/settings/billing">Go to billing →</a>`)
    expect(upgradeCtasIn(root)).toEqual([])
    expect(UPGRADE_CTA.test('Update billing')).toBe(false)
  })
})
