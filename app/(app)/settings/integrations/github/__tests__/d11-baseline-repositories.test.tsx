/**
 * D11 billing-hold truth, commit 1: the GitHub repositories over-limit row line and the "Service limit
 * reached" header for a workspace that is NOT held, pinned at the base commit (4799ac68) before any D11
 * change (Stage A §11.1, §12.1; inventory keep-nonheld), for those who manage mappings (owner/admin,
 * can_manage) and those who don't (members). repositories.test.tsx ("board 5", "C8") pins the same through
 * the page for owners; this file adds the member's row line. Nothing here may change while D11 is built.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import type { GitHubRepository } from '@/lib/services/github-connection.service'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

import { Repositories } from '../_components/Repositories'

const NOW = Date.parse('2026-11-25T12:00:00.000Z')
const row = (over: Partial<GitHubRepository> = {}) => ({
  id: 'r-mobile', github_repo_id: 'r-mobile', installation_id: '42', full_name: 'acme-inc/mobile-api', service_id: 'svc-mobile', service_name: 'mobile-api',
  deploy_rule: { v: 1, mode: 'job', workflow_name: 'CI', job_name: 'deploy-prod', branch: 'default' }, access_state: 'accessible', removed_at: null,
  last_event_at: null, held_events: 0, environments_seen: [], jobs_seen: [{ workflow_name: 'CI', job_name: 'deploy-prod' }], last_deployment_at: null,
  over_limit_this_month: 3, ...over,
}) as unknown as GitHubRepository

function show(canManage: boolean, serviceLimit?: { reached: boolean; upgradeAvailable: boolean }) {
  render(
    <Repositories repositories={[row()]} services={[{ id: 'svc-mobile', name: 'mobile-api' }]} canManage={canManage} heldEventDays={7} now={NOW}
      chooseOnGitHubHref={null} onChanged={() => Promise.resolve()} serviceLimit={serviceLimit} />,
  )
}

describe('D11 baseline: GitHub repositories, not held', () => {
  for (const canManage of [true, false]) {
    const who = canManage ? 'owner/admin (can_manage)' : 'member'
    it(`${who}: the over-limit row line ends " · See plans" to the upgrade page; no Update billing`, () => {
      show(canManage, canManage ? { reached: false, upgradeAvailable: true } : undefined)
      // The row is drawn twice (desktop table and phone card): every copy.
      const lines = screen.getAllByTestId('github-over-limit-r-mobile')
      expect(lines.length).toBeGreaterThan(0)
      for (const line of lines) {
        expect(line.textContent).toBe('3 deployments not recorded this month: plan limit reached · See plans')
        expect(within(line).getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/settings/billing/upgrade')
      }
      expect(screen.queryByText('Update billing')).toBeNull()
    })
  }

  it('owner/admin at the services limit, upgrade offered: "Service limit reached · See plans"', () => {
    show(true, { reached: true, upgradeAvailable: true })
    const header = screen.getByTestId('github-service-limit')
    expect(header.textContent).toBe('Service limit reached · See plans')
    expect(within(header).getByRole('link', { name: 'See plans' })).toHaveAttribute('href', '/settings/billing/upgrade')
  })

  it('owner/admin at the services limit, no upgrade offered (managed or top plan): "Service limit reached" alone', () => {
    show(true, { reached: true, upgradeAvailable: false })
    const header = screen.getByTestId('github-service-limit')
    expect(header.textContent).toBe('Service limit reached')
    expect(within(header).queryByRole('link')).toBeNull()
    expect(within(header).queryByRole('button')).toBeNull()
  })

  it('members never see the header, even with a reached limit passed', () => {
    show(false, { reached: true, upgradeAvailable: true })
    expect(screen.queryByTestId('github-service-limit')).toBeNull()
  })
})
