/**
 * Marketing homepage hero (w1): founder-locked copy and order, the labelled
 * sample panel, CTA destinations, the two-column/stacked layout, accessibility
 * and light-theme contrast. The marketing layout has no dark theme (fixed
 * white background, nothing sets `.dark`), so only light colours are checked.
 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { HeroSection } from '../HeroSection'

const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()

describe('HeroSection copy', () => {
  it('renders the left column copy exactly, in order', () => {
    render(<HeroSection />)
    const copy = screen.getByTestId('hero-copy')
    const blocks = Array.from(copy.querySelectorAll(':scope > p, :scope > h1, :scope > div, :scope > ul')).map(text)
    expect(blocks).toEqual([
      'AI-powered cloud operations & infrastructure intelligence',
      'Find the AWS waste and risks hiding in your account.',
      'Connect read-only to uncover idle resources, security risks and cloud cost drivers. No agents. No code changes.',
      'Find My AWS Waste →Take a product tour',
      'One CloudFormation stack · Takes a few minutes · Delete the stack anytime',
      'Read-only accessNo agentsAES-256 encryption',
    ])
  })

  it('puts "AWS waste" in the brand purple inside the h1', () => {
    render(<HeroSection />)
    const accent = within(screen.getByRole('heading', { level: 1 })).getByText('AWS waste')
    expect(accent.tagName).toBe('SPAN')
    expect(accent.className).toContain('text-[#7c3aed]')
  })

  it('renders the sample panel rows exactly, in order, with green amounts', () => {
    render(<HeroSection />)
    const rows = screen.getAllByTestId('hero-sample-panel-row').map((row) =>
      Array.from(row.querySelectorAll('p, [data-testid="hero-sample-panel-row-value"]')).map(text),
    )
    expect(rows).toEqual([
      ['Server running but idle', 'Waste · Idle EC2 instance', '$142/mo'],
      ['Storage attached to nothing', 'Waste · Unattached EBS volume', '$38/mo'],
      ['Old storage type, cheaper one exists', 'Optimization · gp2 to gp3 upgrade', '$21/mo'],
      ['Steady server billed on demand', 'Commitment · 1-yr Reserved Instance', '$64/mo'],
    ])
    for (const value of screen.getAllByTestId('hero-sample-panel-row-value')) {
      expect(value.className).toContain('text-[#15803D]')
    }
  })

  it('computes the total from the rows', () => {
    render(<HeroSection />)
    const sum = screen
      .getAllByTestId('hero-sample-panel-row-value')
      .reduce((acc, el) => acc + Number(text(el).replace(/[$,]|\/mo/g, '')), 0)
    expect(sum).toBe(265)
    const total = screen.getByTestId('hero-sample-panel-total')
    expect(within(total).getByText('Estimated monthly saving')).toBeInTheDocument()
    expect(text(screen.getByTestId('hero-sample-panel-total-value'))).toBe(`$${sum}/mo`)
  })

  it('labels the panel as sample data and captions it', () => {
    render(<HeroSection />)
    const panel = screen.getByRole('region', { name: 'Cost optimization Sample data' })
    expect(panel).toBe(screen.getByTestId('hero-sample-panel'))
    const tag = screen.getByTestId('hero-sample-panel-tag')
    expect(text(tag)).toBe('Sample data')
    expect(tag.className).toContain('uppercase')
    expect(panel).toHaveAccessibleDescription(
      'Illustrative example. Actual findings and savings estimates depend on your AWS account data.',
    )
    // The caption sits directly under the panel, outside its card.
    expect(screen.getByTestId('hero-sample-panel-caption').previousElementSibling).toBe(panel)
  })

  it('renders the three "What your first scan covers" cards exactly', () => {
    render(<HeroSection />)
    const coverage = screen.getByRole('region', { name: 'What your first scan covers' })
    expect(coverage).toBe(screen.getByTestId('hero-scan-coverage'))
    expect(
      within(coverage)
        .getAllByTestId('hero-scan-card')
        // icon, then [title, line], then the arrow
        .map((card) => {
          expect(Array.from(card.children).map((el) => el.tagName)).toEqual(['SPAN', 'SPAN', 'svg'])
          return Array.from(card.children[1].children).map(text)
        }),
    ).toEqual([
      ['AWS cost optimization', 'Find idle and underutilized resources.'],
      ['Security posture', 'Spot risky configurations.'],
      ['Operational health', 'Keep your cloud running efficiently.'],
    ])
    // Nothing else in the section: the heading and those three cards.
    expect(text(coverage)).toBe(
      'What your first scan covers' +
        'AWS cost optimizationFind idle and underutilized resources.' +
        'Security postureSpot risky configurations.' +
        'Operational healthKeep your cloud running efficiently.',
    )
  })

  it('renders the audit strip exactly', () => {
    render(<HeroSection />)
    const audit = screen.getByTestId('hero-audit-card')
    expect(Array.from(audit.children).map(text)).toEqual([
      'Rather talk it through?',
      'Book a free 15-minute AWS audit with our team. No commitment.',
      'Book a free audit',
    ])
  })

  it('no longer renders the old hero content', () => {
    render(<HeroSection />)
    const all = text(screen.getByTestId('hero-section'))
    for (const gone of [
      'Cloud Infrastructure Intelligence',
      'Modern Engineering Teams',
      'real-time visibility',
      'Take a Product Tour',
      'book a 15-min AWS audit',
      'Read-only IAM',
      'SOC 2',
      'hiding in your bill',
      '4 cost checks',
      'Idle RDS snapshot',
      'Low-activity instances',
      'gp2-to-gp3 migration opportunities',
      'Your own findings appear after your first scan',
      'Delete the role anytime',
      'What your first scan checks',
      'Time to first results',
      'Initial findings in minutes',
      'Revoke access anytime',
      'Estimated monthly savings where supported by available data',
    ]) {
      expect(all).not.toContain(gone)
    }
  })
})

describe('HeroSection CTAs', () => {
  it('links each CTA to its destination, primary before secondary', () => {
    render(<HeroSection />)
    const links = screen.getAllByRole('link')
    expect(links.map((a) => [a.textContent?.trim(), a.getAttribute('href')])).toEqual([
      ['Find My AWS Waste →', '/register'],
      ['Take a product tour', '/tour'],
      ['AWS cost optimizationFind idle and underutilized resources.', '/platform/costs'],
      ['Security postureSpot risky configurations.', '/solutions/security'],
      ['Operational healthKeep your cloud running efficiently.', '/platform/service-health'],
      ['Book a free audit', '/contact'],
    ])
    expect(screen.getByRole('link', { name: 'Find My AWS Waste' })).toHaveAttribute('href', '/register')
    expect(screen.getByRole('link', { name: 'Take a product tour' })).toHaveAttribute('href', '/tour')
    expect(screen.getByRole('link', { name: 'Book a free audit' })).toHaveAttribute('href', '/contact')
  })
})

describe('HeroSection layout', () => {
  it('is two columns from lg (1024px), stacked below, copy before panel', () => {
    render(<HeroSection />)
    const columns = screen.getByTestId('hero-columns')
    expect(columns.className).toMatch(/(^| )grid-cols-1( |$)/)
    expect(columns.className).toMatch(/(^| )lg:grid-cols-\[/)
    expect(columns.className).not.toMatch(/(^| )(sm|md):grid-cols-/)
    expect(Array.from(columns.children).map((el) => el.getAttribute('data-testid'))).toEqual(['hero-copy', 'hero-sample'])
  })

  it('puts the three scan cards side by side from lg, stacked below, after the columns and before the strip', () => {
    render(<HeroSection />)
    const cards = screen.getByTestId('hero-scan-cards')
    expect(cards.className).toMatch(/(^| )grid-cols-1( |$)/)
    expect(cards.className).toMatch(/(^| )lg:grid-cols-3( |$)/)
    expect(cards.className).not.toMatch(/(^| )(sm|md):grid-cols-/)
    expect(Array.from(cards.children).map((el) => el.getAttribute('data-testid'))).toEqual([
      'hero-scan-card',
      'hero-scan-card',
      'hero-scan-card',
    ])
    const coverage = screen.getByTestId('hero-scan-coverage')
    expect(screen.getByTestId('hero-columns').nextElementSibling).toBe(coverage)
    expect(coverage.nextElementSibling).toBe(screen.getByTestId('hero-audit-card'))
  })

  it('keeps the 16px side gutter at phone width', () => {
    render(<HeroSection />)
    expect(screen.getByTestId('hero-columns').parentElement?.className).toMatch(/(^| )px-4( |$)/)
  })
})

describe('HeroSection accessibility', () => {
  it('has exactly one h1 and no skipped heading levels', () => {
    const { container } = render(<HeroSection />)
    const levels = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6')).map((h) => Number(h.tagName[1]))
    expect(levels.filter((l) => l === 1)).toHaveLength(1)
    expect(levels[0]).toBe(1)
    for (let i = 1; i < levels.length; i++) expect(levels[i] - levels[i - 1]).toBeLessThanOrEqual(1)
    expect(screen.getAllByRole('heading').map(text)).toEqual([
      'Find the AWS waste and risks hiding in your account.',
      'Cost optimization',
      'What your first scan covers',
      'Rather talk it through?',
    ])
  })

  it('hides every icon from assistive technology', () => {
    const { container } = render(<HeroSection />)
    const svgs = Array.from(container.querySelectorAll('svg'))
    expect(svgs.length).toBe(12) // play, three badge checks, caption info, three card icons, three card arrows, audit bubble
    for (const svg of svgs) expect(svg).toHaveAttribute('aria-hidden', 'true')
  })

  it('gives the text-only tour link a 44px tap target (the other two CTAs are padded buttons)', () => {
    render(<HeroSection />)
    expect(screen.getByRole('link', { name: 'Take a product tour' }).className).toMatch(/(^| )min-h-11( |$)/)
  })

  it('names the badge list', () => {
    render(<HeroSection />)
    expect(within(screen.getByRole('list', { name: 'Trust badges' })).getAllByRole('listitem')).toHaveLength(3)
  })
})

// ---- Contrast (WCAG 2.x), using Tailwind's own theme values (oklch) ----------------

const require = createRequire(import.meta.url)
const THEME = readFileSync(require.resolve('tailwindcss/theme.css'), 'utf8')

/** Linear sRGB channels for a Tailwind colour token (e.g. "violet-700"), "white" or a hex. */
function linearRgb(color: string): [number, number, number] {
  if (color === 'white') return [1, 1, 1]
  if (color.startsWith('#')) {
    const n = color.slice(1)
    return [0, 2, 4].map((i) => {
      const c = parseInt(n.slice(i, i + 2), 16) / 255
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    }) as [number, number, number]
  }
  const m = THEME.match(new RegExp(`--color-${color}:\\s*oklch\\(([\\d.]+)%\\s+([\\d.]+)\\s+([\\d.]+)\\)`))
  if (!m) throw new Error(`no oklch value for ${color}`)
  const L = Number(m[1]) / 100
  const C = Number(m[2])
  const h = (Number(m[3]) * Math.PI) / 180
  const a = C * Math.cos(h)
  const b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const clamp = (v: number) => Math.min(1, Math.max(0, v))
  return [
    clamp(4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s),
  ]
}

/** A colour as a hex string (gamma-encoded sRGB). */
function toHex(color: string) {
  return `#${linearRgb(color)
    .map((c) => Math.round((c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055) * 255))
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')}`
}

/** `color` drawn at `alpha` opacity over `bg`, blended in sRGB as browsers composite. */
function over(color: string, alpha: number, bg: string) {
  const [f, b] = [toHex(color), toHex(bg)]
  return `#${[1, 3, 5]
    .map((i) => Math.round(alpha * parseInt(f.slice(i, i + 2), 16) + (1 - alpha) * parseInt(b.slice(i, i + 2), 16)))
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')}`
}

function contrast(fg: string, bg: string) {
  const lum = (c: string) => {
    const [r, g, b] = linearRgb(c)
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('HeroSection contrast (light theme)', () => {
  // The primary button's hover matches the nav's "Get Started Free" button
  // (components/layout/MarketingNav.tsx:397-401): the whole button at opacity 0.9,
  // over the hero's #F6F4FE background.
  const HOVER_TEXT = over('white', 0.9, '#F6F4FE')
  const HOVER_BG = over('#6D28D9', 0.9, '#F6F4FE')

  // [what, foreground, background]; every pair is a class combination used in HeroSection.tsx.
  // The mock's purples: #6D28D9 for the buttons and links, #7c3aed for the h1 accent.
  const PAIRS: [string, string, string][] = [
    ['eyebrow', '#6D28D9', '#F6F4FE'],
    ['h1', '#14112B', '#F6F4FE'],
    ['h1 accent', '#7c3aed', '#F6F4FE'],
    ['subheadline', '#3F3A56', '#F6F4FE'],
    ['primary button', 'white', '#6D28D9'],
    ['primary button hover', HOVER_TEXT, HOVER_BG],
    ['tour link', '#6D28D9', '#F6F4FE'],
    ['tour link hover', '#5B21B6', '#F6F4FE'],
    ['microcopy / caption', '#5B5670', '#F6F4FE'],
    ['badge text', '#14112B', 'white'],
    ['panel title / row title', '#14112B', 'white'],
    ['row subtitle', '#5B5670', 'white'],
    ['row amount', '#15803D', 'white'],
    ['sample tag', '#5B21B6', '#EDE9FE'],
    ['total label', '#2E2650', '#EDE9FE'],
    ['total value', '#5B21B6', '#EDE9FE'],
    ['scan heading', '#14112B', '#F6F4FE'],
    ['scan card title', '#14112B', 'white'],
    ['scan card line', '#5B5670', 'white'],
    ['scan card arrow', '#6D28D9', 'white'],
    ['audit heading', 'white', '#16122F'],
    ['audit body', '#D6D2E8', '#16122F'],
    ['audit button', '#16122F', 'white'],
  ]

  it.each(PAIRS)('%s meets 4.5:1 (%s on %s)', (_what, fg, bg) => {
    expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5)
  })

  it('checks the colours the component actually uses', () => {
    const { container } = render(<HeroSection />)
    const classes = new Set(
      Array.from(container.querySelectorAll('[class]')).flatMap((el) => (el.getAttribute('class') ?? '').split(/\s+/)),
    )
    const used = Array.from(classes)
      .map((c) => c.replace(/^hover:/, ''))
      .filter((c) => /^(text|bg)-(white|slate-\d+|violet-\d+|\[#[0-9a-fA-F]{6}\])$/.test(c))
      .map((c) => c.replace(/^(text|bg)-/, '').replace(/^\[(#.+)\]$/, '$1'))
    const covered = new Set(PAIRS.flatMap(([, fg, bg]) => [fg, bg]))
    // slate-100 is only the audit button's hover background behind #16122F text (darker than white: still passes).
    const uncovered = used.filter((c) => !covered.has(c) && c !== 'slate-100')
    expect(uncovered).toEqual([])
    expect(contrast('#16122F', 'slate-100')).toBeGreaterThanOrEqual(4.5)
    expect(used).not.toContain('violet-700')
  })

  it('hovers the primary button the way the nav button does (opacity 0.9, no colour change)', () => {
    render(<HeroSection />)
    const classes = screen.getByRole('link', { name: 'Find My AWS Waste' }).className.split(/\s+/)
    expect(classes).toContain('bg-[#6D28D9]')
    expect(classes).toContain('hover:opacity-90')
    expect(classes.filter((c) => c.startsWith('hover:bg-'))).toEqual([])
  })

  it('does not lift the primary button when reduced motion is requested', () => {
    render(<HeroSection />)
    const classes = screen.getByRole('link', { name: 'Find My AWS Waste' }).className.split(/\s+/)
    // The lift only exists under motion-safe: an unconditional hover:-translate-y-px
    // sets the CSS `translate` property, and its :hover rule outranks any
    // motion-reduce reset (verified in headless Chromium with reducedMotion: 'reduce').
    expect(classes).toContain('motion-safe:hover:-translate-y-px')
    expect(classes).not.toContain('hover:-translate-y-px')
    expect(classes.filter((c) => /(^|:)-?translate-/.test(c) && !c.startsWith('motion-safe:'))).toEqual([])
    expect(classes).toContain('motion-reduce:transition-none')
  })
})
