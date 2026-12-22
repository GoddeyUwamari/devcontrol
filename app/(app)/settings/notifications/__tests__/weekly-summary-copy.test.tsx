/**
 * The weekly summary toggle describes what the email actually contains
 * (weekly-email-step1.md, mock v1 (e), founder Nov 11): no "AI", no anomaly
 * detections, no personalized recommendations, the send time with its zone,
 * and -- for anyone who is not an owner -- that only owners receive it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import NotificationsSettingsPage from '../page'

const mocks = vi.hoisted(() => ({
  role: { current: 'owner' as string | null },
  getEmailPreferences: vi.fn(),
}))

vi.mock('@/lib/services/user-preferences.service', () => ({
  userPreferencesService: { getEmailPreferences: mocks.getEmailPreferences, updateSinglePreference: vi.fn() },
}))
vi.mock('@/lib/hooks/use-current-role', () => ({ useCurrentRole: () => mocks.role.current }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/safe-log', () => ({ logError: vi.fn() }))

const OWNER_NOTE = 'Only organization owners receive the weekly summary. This setting applies if you become an owner.'

async function renderPage() {
  render(<NotificationsSettingsPage />)
  await waitFor(() => expect(screen.getByText('Weekly summary email')).toBeTruthy())
}

beforeEach(() => {
  mocks.getEmailPreferences.mockReset().mockResolvedValue({
    weeklySummary: true, anomalyAlerts: true, costAlerts: true, deploymentAlerts: true,
  })
})

describe('weekly summary toggle copy', () => {
  it('states what the email holds and when, with no AI or unbuilt-feature claim', async () => {
    mocks.role.current = 'owner'
    await renderPage()
    expect(screen.getByText(
      "Every Monday at 09:00 UTC: last week's AWS spend, security findings, estimated savings and deployments for your organization."
    )).toBeTruthy()
    expect(screen.getByText('Sent every Monday at 09:00 UTC')).toBeTruthy()
    const card = screen.getByText('Weekly summary email').closest('div.flex.items-start.justify-between')!
    expect(card.textContent).not.toMatch(/\bAI\b|AI-powered|anomal|personali[sz]ed|comprehensive/i)
    expect(screen.queryByText('Weekly AI Summary')).toBeNull()
  })

  it('an owner sees no owner-only note', async () => {
    mocks.role.current = 'owner'
    await renderPage()
    expect(screen.queryByText(OWNER_NOTE)).toBeNull()
  })

  it.each(['admin', 'member', 'viewer'])('a %s is told only owners receive it', async (role) => {
    mocks.role.current = role
    await renderPage()
    expect(screen.getByText(OWNER_NOTE)).toBeTruthy()
  })

  it('while the role is not known yet, no note is shown', async () => {
    mocks.role.current = null
    await renderPage()
    expect(screen.queryByText(OWNER_NOTE)).toBeNull()
  })
})

describe('anomaly alerts toggle copy (founder ruling, anomalies/pr-a-fix4.md)', () => {
  it('says anomalies are checked, on which plan, and that no email alert exists yet; the switch and its labels stay', async () => {
    mocks.role.current = 'owner'
    await renderPage()
    const card = screen.getByText('Anomaly Detection Alerts').closest('div.flex.items-start.justify-between') as HTMLElement
    expect(card.querySelector('p')!.textContent).toBe(
      "Spend anomalies are checked daily on the Optimization Engine plan and above. Email alerts for anomalies aren't available yet. Your choice here is saved."
    )
    expect(card.textContent).toContain('Not sent yet')
    expect(within(card).getByRole('switch')).toBeTruthy()
    expect(screen.getAllByRole('switch')).toHaveLength(4)
    expect(document.body.textContent).not.toMatch(/detection isn.t active/i)
  })
})

describe('cost and deployment alerts toggle copy (founder ruling Dec 21, anomalies R-3)', () => {
  const rowOf = (title: string) =>
    screen.getByText(title).closest('div.flex.items-start.justify-between') as HTMLElement

  it('says each email is planned and not available yet, that the choice is saved, and keeps the switch', async () => {
    mocks.role.current = 'owner'
    await renderPage()
    expect(rowOf('Cost Alerts').querySelector('p')!.textContent).toBe(
      "Planned: emails when your AWS spending rises sharply. Cost alert emails aren't available yet. Your choice here is saved."
    )
    expect(rowOf('Deployment Alerts').querySelector('p')!.textContent).toBe(
      "Planned: emails about deployment failures and rollbacks. Deployment alert emails aren't available yet. Your choice here is saved."
    )
    for (const title of ['Cost Alerts', 'Deployment Alerts']) {
      expect(within(rowOf(title)).getByRole('switch')).toBeTruthy()
    }
    expect(document.body.textContent).not.toMatch(/Budget threshold alerts|Failure & rollback alerts|budget thresholds are exceeded|performance degradations/)
  })

  it('all three unsent alert rows say "Not sent yet" with a grey clock, not a green check', async () => {
    mocks.role.current = 'owner'
    await renderPage()
    expect(screen.getAllByText('Not sent yet')).toHaveLength(3)
    for (const title of ['Anomaly Detection Alerts', 'Cost Alerts', 'Deployment Alerts']) {
      const status = within(rowOf(title)).getByText('Not sent yet').parentElement as HTMLElement
      expect(status.querySelector('svg.lucide-clock.text-gray-400')).not.toBeNull()
      expect(rowOf(title).querySelector('svg.lucide-check')).toBeNull()
      expect(rowOf(title).querySelector('svg.text-green-600.w-4')).toBeNull()
    }
    // The weekly summary is really sent, so its green check stays.
    expect(rowOf('Weekly summary email').querySelector('svg.lucide-check.text-green-600')).not.toBeNull()
  })
})
