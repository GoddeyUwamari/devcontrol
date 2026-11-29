/**
 * Dashboard UI polish: the header (PR A), the card arrow button, and the info
 * button's tooltip and panel heading. Presentation only -- every state comes
 * from props. (The Engineering Health card is covered in
 * engineering-health-card.test.tsx.)
 */
import { describe, it, expect } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { DashboardHero } from '../dashboard-hero'
import { CardArrowLink } from '../card-arrow-link'
import { EvidenceInfo } from '../evidence-info'

describe('header (PR A)', () => {
  it('"Your AWS environment"; the old title, subtitle and the GCP / Azure "soon" chips are gone', () => {
    render(<DashboardHero awsConnection="connected" orgName="Org" />)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Your AWS environment')
    expect(document.body.textContent).not.toMatch(/AI-Powered Cloud Operations|Operational visibility across|GCP|Azure|soon/)
    expect(screen.queryByTestId('provider-pill-gcp')).toBeNull()
    expect(screen.queryByTestId('provider-pill-azure')).toBeNull()
  })

  it('the meta line: workspace · chip · scan line · the partly-checked link, in that order', () => {
    render(<DashboardHero awsConnection="connected" orgName="Acme" statusLine="Last scan finished today, 6:02 PM · runs every 6 hours" partlyCheckedHref="/services#region-coverage" />)
    const line = screen.getByTestId('dashboard-meta-line')
    expect(line.textContent).toBe('Acme·AWS account connected·Last scan finished today, 6:02 PM · runs every 6 hours·Some regions partly checked')
    const link = screen.getByTestId('dashboard-partly-checked')
    expect(link).toHaveAttribute('href', '/services#region-coverage')
    expect(link.className).toContain('decoration-dotted')
    expect(link.className).toContain('text-ink-muted')
  })

  it('each part is left out without its source: no workspace name means no "your organization" stand-in', () => {
    render(<DashboardHero awsConnection="connected" orgName={null} />)
    expect(screen.getByTestId('dashboard-meta-line').textContent).toBe('AWS account connected')
    expect(document.body.textContent).not.toMatch(/your organization/i)
    expect(screen.queryByTestId('dashboard-partly-checked')).toBeNull()
    expect(screen.queryByTestId('dashboard-header-status')).toBeNull()
  })

  it.each(['unknown', 'loading'] as const)('%s: no chip and nothing that says connected or not connected', (awsConnection) => {
    const { container } = render(<DashboardHero awsConnection={awsConnection} orgName="Org" />)
    expect(screen.queryByTestId('connection-chip')).toBeNull()
    expect(container.textContent).not.toMatch(/connected|Connect AWS/i)
  })

  it('no "Last login" and no syncing claim', () => {
    const { container } = render(<DashboardHero awsConnection="connected" orgName="Org" statusLine="Last scan finished today, 6:02 PM" />)
    expect(container.textContent).not.toMatch(/Last login|syncing|Last synced/i)
  })

  it('demo mode: the persistent "Demo data, sample figures" label beside the title', () => {
    render(<DashboardHero awsConnection="connected" orgName="WayUP Technology" isDemoActive />)
    expect(screen.getByTestId('demo-header-label')).toHaveTextContent('Demo data, sample figures')
  })
})

describe('card arrow button', () => {
  it('a 28px circle with a 0.5px border and an accent arrow; the hit area grows to 44px on touch only', () => {
    render(<CardArrowLink href="/costs" label="Open costs" />)
    const link = screen.getByRole('link', { name: 'Open costs' })
    expect(link).toHaveAttribute('href', '/costs')
    expect(link.className).toMatch(/\bw-7\b/)
    expect(link.className).toMatch(/\bh-7\b/)
    expect(link.className).toContain('border-[0.5px]')
    expect(link.className).toContain('rounded-full')
    expect(link.className).toContain('hover:bg-[var(--bg-accent)]')
    expect(link.className).toContain('focus-visible:bg-[var(--bg-accent)]')
    // 28px + 2 x 8px invisible ::before = 44px on coarse pointers
    expect(link.className).toContain('pointer-coarse:before:-inset-2')
    const icon = link.querySelector('svg.lucide-arrow-right') as SVGElement
    expect(icon.style.color).toBe('var(--text-accent)')
  })
})

describe('info button', () => {
  const info = (props: Partial<Parameters<typeof EvidenceInfo>[0]> = {}) =>
    render(<EvidenceInfo about="Month-to-Date Spend" {...props}><p>Body</p></EvidenceInfo>)

  it('"About <card>" label, pointer cursor, 44px hit area, and it is a button, never a link', () => {
    info()
    const button = screen.getByRole('button', { name: 'About Month-to-Date Spend' })
    expect(button.tagName).toBe('BUTTON')
    expect(button).toHaveAttribute('type', 'button')
    expect(button).not.toHaveAttribute('href')
    expect(button.closest('a')).toBeNull()
    expect(button.className).toMatch(/\bw-11\b/)
    expect(button.className).toMatch(/\bh-11\b/)
    expect(button.className).toContain('cursor-pointer')
    expect(button.querySelector('span')!.className).toContain('group-hover:bg-[var(--surface-1)]')
    expect(button.className).toContain('text-ink-muted')
  })

  it('focus shows the one-line tooltip; the panel opens only on click, with the new heading and the card name beneath it', async () => {
    info()
    const button = screen.getByRole('button', { name: 'About Month-to-Date Spend' })
    await act(async () => { fireEvent.focus(button) })
    expect((await screen.findAllByText('How this number is calculated')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(button)
    const dialog = screen.getByRole('dialog', { name: 'How this is calculated' })
    expect(within(dialog).getByTestId('evidence-info-subject')).toHaveTextContent('Month-to-Date Spend')
    expect(dialog).toHaveTextContent('Body')
  })

  it('Resource checks wording: tooltip and heading "How these checks work"', async () => {
    info({ about: 'Resource checks', heading: 'How these checks work', tooltip: 'How these checks work' })
    const button = screen.getByRole('button', { name: 'About Resource checks' })
    await act(async () => { fireEvent.focus(button) })
    expect((await screen.findAllByText('How these checks work')).length).toBeGreaterThan(0)
    fireEvent.click(button)
    expect(screen.getByRole('dialog', { name: 'How these checks work' })).toHaveTextContent('Resource checks')
  })
})
