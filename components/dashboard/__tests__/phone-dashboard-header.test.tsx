/**
 * Phone dashboard header, Option B (founder Dec 7, "Lock B"). Phone width is the app's sm
 * breakpoint (< 640 px), so phone-only and desktop-only are the max-sm: / sm: classes; jsdom
 * has no media queries, so each view is read by dropping what that view hides.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'

const socketState = vi.hoisted(() => ({ isConnected: false }))
vi.mock('@/lib/hooks/useWebSocket', () => ({
  useWebSocket: () => ({ socket: null, isConnected: socketState.isConnected }),
}))

import { DashboardHero } from '../dashboard-hero'
import { ConnectionIndicator } from '@/components/ConnectionIndicator'

const SCAN = 'Last scan finished today, 7:00 AM · runs every 6 hours'
const LONG_NAME = "Goddey Uwamari's Extremely Long Engineering Workspace Name"

const classes = (el: Element) => (el.getAttribute('class') ?? '').split(/\s+/)
/** The text a view shows: elements that view hides (display: none) are dropped. */
function viewText(el: Element, hiddenClass: 'max-sm:hidden' | 'sm:hidden'): string {
  const copy = el.cloneNode(true) as Element
  copy.querySelectorAll(`[class~="${hiddenClass}"]`).forEach((n) => n.remove())
  return copy.textContent ?? ''
}
const phoneText = (el: Element) => viewText(el, 'max-sm:hidden')
const desktopText = (el: Element) => viewText(el, 'sm:hidden')

function hero(props: Partial<Parameters<typeof DashboardHero>[0]> = {}) {
  return render(
    <DashboardHero
      awsConnection="connected"
      orgName="Acme"
      statusLine={SCAN}
      partlyCheckedHref="/services#region-coverage"
      liveUpdates
      {...props}
    />,
  )
}

beforeEach(() => {
  socketState.isConnected = false
})

describe('header meta at phone width', () => {
  it('three lines: name + chip, scan line + live status, partly checked; no line starts with "·"', () => {
    hero()
    const line = screen.getByTestId('dashboard-meta-line')
    expect(classes(line)).toEqual(expect.arrayContaining(['max-sm:flex-col', 'max-sm:items-start']))
    const rows = [...line.children]
    expect(rows.map(phoneText)).toEqual(['AcmeAWS account connected', `${SCAN}Live updates`, 'Some regions partly checked'])
    for (const row of rows) expect(phoneText(row).trim().startsWith('·')).toBe(false)
    // "·" only between items on the same line: the scan line's own middle dot is all that is left.
    expect(phoneText(line).match(/·/g)).toHaveLength(1)
  })

  it('line 1 is one flex-wrap row; the chip wraps below a long name as one unit, never split', () => {
    hero({ orgName: LONG_NAME })
    const identity = screen.getByTestId('dashboard-meta-identity')
    expect(classes(identity)).toEqual(expect.arrayContaining(['flex', 'flex-wrap', 'items-center']))
    expect(identity.textContent).toContain(LONG_NAME)
    const chip = screen.getByTestId('connection-chip')
    expect(identity.contains(chip)).toBe(true)
    expect(classes(chip)).toContain('whitespace-nowrap')
    // The chip's own wrapper is one inline-flex item of the row, so it moves as a unit.
    expect(chip.parentElement!.parentElement).toBe(identity)
    expect(classes(chip.parentElement!)).toContain('inline-flex')
  })

  it.each([
    ['failing', 'AWS connection failing'],
    ['lost', 'AWS connection lost'],
    ['not_checked_recently', 'AWS connection not checked recently'],
  ] as const)('the chip\'s other states keep their wording on line 1 (%s)', (health, text) => {
    hero({ awsHealth: health })
    expect(phoneText(screen.getByTestId('dashboard-meta-identity'))).toBe(`Acme${text}`)
  })

  it('without a scan line the live status still has its own line, and nothing starts with "·"', () => {
    hero({ statusLine: null, partlyCheckedHref: null })
    const rows = [...screen.getByTestId('dashboard-meta-line').children]
    expect(rows.map(phoneText)).toEqual(['AcmeAWS account connected', 'Live updates'])
  })
})

describe('header meta on desktop (unchanged)', () => {
  it('one line, the same parts and separators as before; the phone rows are display: contents', () => {
    hero()
    const line = screen.getByTestId('dashboard-meta-line')
    expect(desktopText(line)).toBe(`Acme·AWS account connected·${SCAN}·Some regions partly checked`)
    expect(classes(line)).toEqual(expect.arrayContaining(['flex', 'flex-wrap', 'items-center', 'gap-x-2', 'gap-y-1.5', 'text-meta', 'text-ink-muted']))
    expect(classes(line).filter((c) => c.startsWith('sm:'))).toEqual([])
    for (const id of ['dashboard-meta-identity', 'dashboard-meta-scan']) expect(classes(screen.getByTestId(id))).toContain('sm:contents')
  })
})

describe('inline live status (the end of the scan line)', () => {
  it.each([
    [true, 'Live updates', 'bg-green-500'],
    [false, 'Live updates paused', 'bg-red-500'],
  ])('socket open = %s: "%s" with the pill\'s dot, phone only', (isConnected, label, dot) => {
    hero({ liveUpdates: isConnected })
    const status = screen.getByRole('status', { name: label })
    expect(status.textContent).toBe(label)
    expect(status.querySelector('[aria-hidden="true"]')!.className).toContain(dot)
    expect(classes(status)).toContain('sm:hidden')
    // Secondary: the scan line's own size and ink, nothing of its own.
    expect(classes(status).filter((c) => /^(?:[\w-]+:)?(?:text|font)-/.test(c))).toEqual([])
    expect(screen.getByTestId('dashboard-meta-scan').lastElementChild).toBe(status)
  })

  it('left out when the page gives no socket state', () => {
    hero({ liveUpdates: null })
    expect(screen.queryByTestId('inline-live-status')).toBeNull()
  })
})

describe('the floating pill', () => {
  it('another page (no inline status): shown at every width, as today', () => {
    render(<ConnectionIndicator />)
    const pill = screen.getByTestId('connection-indicator')
    expect(classes(pill).filter((c) => /(?:^|:)hidden$/.test(c))).toEqual([])
  })

  it.each([true, false])('the Dashboard (socket open = %s): hidden at phone width only, so exactly one status per width', (isConnected) => {
    socketState.isConnected = isConnected
    const label = isConnected ? 'Live updates' : 'Live updates paused'
    render(
      <>
        <DashboardHero awsConnection="connected" orgName="Acme" statusLine={SCAN} liveUpdates={isConnected} />
        <ConnectionIndicator />
      </>,
    )
    const pill = screen.getByTestId('connection-indicator')
    const inline = screen.getByTestId('inline-live-status')
    // Phone: the pill is display: none (out of the accessibility tree), the inline one shows.
    expect(classes(pill).filter((c) => /(?:^|:)hidden$/.test(c))).toEqual(['max-sm:hidden'])
    // Desktop: the inline one is display: none, the pill shows (it has no hiding class from sm up).
    expect(classes(inline).filter((c) => /(?:^|:)hidden$/.test(c))).toEqual(['sm:hidden'])
    expect(screen.getAllByRole('status', { name: label })).toEqual([inline, pill])
  })

  it('comes back at phone width once the inline status is gone (leaving the Dashboard)', () => {
    const { rerender } = render(
      <>
        <DashboardHero awsConnection="connected" orgName="Acme" liveUpdates />
        <ConnectionIndicator />
      </>,
    )
    expect(classes(screen.getByTestId('connection-indicator'))).toContain('max-sm:hidden')
    rerender(<ConnectionIndicator />)
    expect(classes(screen.getByTestId('connection-indicator'))).not.toContain('max-sm:hidden')
  })
})
