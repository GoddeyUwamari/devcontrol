/**
 * D11 billing-hold truth, GitHub repositories while held (locked mock r2.1 RepoLine / RepoHeader;
 * inventory rm-see-plans-a, a3-service-limit, upd-billing), on the rendered component:
 *  - the over-limit row line (every copy): held → " · Update billing" for an owner/admin with a Stripe
 *    subscription, nothing after the sentence for anyone else; never "See plans";
 *  - the services-limit header (editable only; members never see it): ServiceLimit.reason set →
 *    "Service limit reached · Update billing" for the owner, "Service limit reached" alone otherwise.
 * Not held: d11-baseline-repositories.test.tsx.
 */
import { describe, expect, vi } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import type { GitHubRepository } from '@/lib/services/github-connection.service'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

import { Repositories } from '../_components/Repositories'
import { heldIt } from '@/lib/plan/__tests__/d11-held-guard'

const NOW = Date.parse('2026-11-25T12:00:00.000Z')
const row = () => ({
  id: 'r-mobile', github_repo_id: 'r-mobile', installation_id: '42', full_name: 'acme-inc/mobile-api', service_id: 'svc-mobile', service_name: 'mobile-api',
  deploy_rule: { v: 1, mode: 'job', workflow_name: 'CI', job_name: 'deploy-prod', branch: 'default' }, access_state: 'accessible', removed_at: null,
  last_event_at: null, held_events: 0, environments_seen: [], jobs_seen: [{ workflow_name: 'CI', job_name: 'deploy-prod' }], last_deployment_at: null,
  over_limit_this_month: 3,
}) as unknown as GitHubRepository

type Limit = { reached: boolean; upgradeAvailable: boolean; reason?: 'BILLING_RESTRICTED' | 'SUBSCRIPTION_INACTIVE' | null }
function show(o: { canManage: boolean; held: boolean; update: boolean; limit?: Limit; onClick?: () => void }) {
  render(
    <Repositories repositories={[row()]} services={[{ id: 'svc-mobile', name: 'mobile-api' }]} canManage={o.canManage} heldEventDays={7} now={NOW}
      chooseOnGitHubHref={null} onChanged={() => Promise.resolve()} serviceLimit={o.limit}
      held={o.held} updateBilling={o.update ? { onClick: o.onClick ?? vi.fn(), busy: false } : null} />,
  )
}
const LINE = '3 deployments not recorded this month: plan limit reached'

describe('D11 GitHub repositories while held', () => {
  heldIt('owner/admin with a Stripe subscription: every row line ends " · Update billing", which opens the portal', () => {
    const onClick = vi.fn()
    show({ canManage: true, held: true, update: true, onClick })
    const lines = screen.getAllByTestId('github-over-limit-r-mobile')
    expect(lines.length).toBeGreaterThan(0)
    for (const line of lines) {
      expect(line.textContent).toBe(`${LINE} · Update billing`)
      expect(within(line).queryByRole('link')).toBeNull()
    }
    fireEvent.click(within(lines[0]).getByRole('button', { name: 'Update billing' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('link', { name: 'See plans' })).toBeNull()
  })

  for (const [who, canManage] of [['managed owner/admin', true], ['member', false]] as const) {
    heldIt(`${who}: the row line alone, nothing after it`, () => {
      show({ canManage, held: true, update: false })
      for (const line of screen.getAllByTestId('github-over-limit-r-mobile')) {
        expect(line.textContent).toBe(LINE)
        expect(line.querySelector('a, button')).toBeNull()
      }
      expect(screen.queryByRole('link', { name: 'See plans' })).toBeNull()
    })
  }

  for (const reason of ['BILLING_RESTRICTED', 'SUBSCRIPTION_INACTIVE'] as const) {
    heldIt(`header, ${reason}, owner: "Service limit reached · Update billing" (even with a stale upgradeAvailable)`, () => {
      show({ canManage: true, held: true, update: true, limit: { reached: true, upgradeAvailable: true, reason } })
      const header = screen.getByTestId('github-service-limit')
      expect(header.textContent).toBe('Service limit reached · Update billing')
      expect(within(header).queryByRole('link')).toBeNull()
      expect(within(header).getByRole('button', { name: 'Update billing' })).toBeInTheDocument()
    })

    heldIt(`header, ${reason}, managed owner/admin: "Service limit reached" alone`, () => {
      show({ canManage: true, held: true, update: false, limit: { reached: true, upgradeAvailable: false, reason } })
      const header = screen.getByTestId('github-service-limit')
      expect(header.textContent).toBe('Service limit reached')
      expect(within(header).queryByRole('link')).toBeNull()
      expect(within(header).queryByRole('button')).toBeNull()
    })
  }

  heldIt('members never see the header, held or not', () => {
    show({ canManage: false, held: true, update: false, limit: { reached: true, upgradeAvailable: false, reason: 'BILLING_RESTRICTED' } })
    expect(screen.queryByTestId('github-service-limit')).toBeNull()
  })
})
