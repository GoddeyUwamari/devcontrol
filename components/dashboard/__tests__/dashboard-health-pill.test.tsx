/**
 * The dashboard's connection chip follows the connection's health (AWS connect PR D1, D1-D11;
 * PR A wording, founder L-3): "AWS account connected" (green) when health is ok or not sent
 * (a server from before D1); "AWS connection failing" / "AWS connection lost" (amber) and
 * "AWS connection not checked recently" (neutral), each linking to /connect-aws. Only these
 * conditions: no new thresholds.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { DashboardHero } from '../dashboard-hero'
import type { ConnectionHealthState } from '@/lib/services/aws-accounts.service'

function chip(awsHealth: ConnectionHealthState | null | undefined) {
  render(<DashboardHero awsConnection="connected" awsHealth={awsHealth} orgName="Org" />)
  return screen.getByTestId('connection-chip')
}

describe('the connection chip by health', () => {
  it.each([['ok'], [null], [undefined]] as const)('health %s: green "AWS account connected", not a link (D1 unchanged)', (health) => {
    const aws = chip(health)
    expect(aws).toHaveAttribute('data-state', 'connected')
    expect(aws.textContent).toBe('AWS account connected')
    expect(aws.style.background).toBe('var(--bg-success)')
    expect(aws.closest('a')).toBeNull()
  })

  it.each([
    ['failing', 'AWS connection failing'],
    ['lost', 'AWS connection lost'],
  ] as const)('%s: amber "%s", links to /connect-aws, never green (D2)', (health, text) => {
    const aws = chip(health)
    expect(aws.tagName).toBe('A')
    expect(aws).toHaveAttribute('href', '/connect-aws')
    expect(aws).toHaveAttribute('data-state', health)
    expect(aws.textContent).toBe(text)
    expect(aws.style.background).toBe('var(--bg-warning)')
    expect(aws.style.borderColor).toBe('var(--border-warning)')
    expect(aws.outerHTML).not.toMatch(/success/)
    expect(aws.textContent).not.toMatch(/connected$/)
  })

  it.each(['not_checked_recently', 'not_checked_yet'] as const)('%s: neutral "AWS connection not checked recently", links to /connect-aws, never green (D3)', (health) => {
    const aws = chip(health)
    expect(aws.tagName).toBe('A')
    expect(aws).toHaveAttribute('href', '/connect-aws')
    expect(aws).toHaveAttribute('data-state', 'not-checked')
    expect(aws.textContent).toBe('AWS connection not checked recently')
    expect(aws.className).toContain('text-ink-muted')
    expect(aws.outerHTML).not.toMatch(/success|warning/)
  })

  it.each(['unconnected', 'unknown', 'loading'] as const)('%s: no chip at all (health is ignored unless connected)', (awsConnection) => {
    render(<DashboardHero awsConnection={awsConnection} awsHealth="failing" orgName="Org" />)
    expect(screen.queryByTestId('connection-chip')).toBeNull()
    expect(document.body.textContent).not.toMatch(/AWS (account|connection)/)
  })
})
