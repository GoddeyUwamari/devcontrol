/**
 * D11 billing-hold truth: the rendered check every held placement's test runs (d11-held-placements-guard.test.ts
 * lists them). While held, a D11 placement shows no actionable upgrade CTA, no "See plans" and no upgrade dialog.
 * A disabled control (the FD-3 upgrade-page buttons) does not count; a hidden one does (CSS never satisfies this).
 * Approved exceptions keep working and are never matched: Contact Sales, Manage Billing, Cancel, "Contact us",
 * Update billing, Go to billing.
 */
import { expect, it } from 'vitest'

/** Accessible names of an upgrade CTA (the pre-D11 held texts, and any "Upgrade to …" / "Switch to …"). */
export const UPGRADE_CTA = /^\s*(See plans|Upgrade( plan| Plan| Now)?|Upgrade to .+|Switch to .+)\s*(→)?\s*$/

const nameOf = (el: Element) => (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim()

const isActionable = (el: Element) => {
  if (el.tagName === 'A') return el.hasAttribute('href') && el.getAttribute('aria-disabled') !== 'true'
  return !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true'
}

/** Every actionable upgrade CTA and upgrade dialog under `root` (default: the whole document). */
export function upgradeCtasIn(root: ParentNode = document.body): string[] {
  const found: string[] = []
  for (const el of Array.from(root.querySelectorAll('a, button, [role="button"], [role="link"]'))) {
    const name = nameOf(el)
    if (UPGRADE_CTA.test(name) && isActionable(el)) found.push(`${el.tagName.toLowerCase()} "${name}"`)
  }
  for (const dialog of Array.from(root.querySelectorAll('[role="dialog"], [role="alertdialog"]'))) {
    if (/Upgrade|See plans/.test(dialog.textContent ?? '')) found.push(`dialog "${nameOf(dialog).slice(0, 60)}"`)
  }
  return found
}

/** The held check: nothing actionable that sends the customer to buy a plan. */
export function expectNoUpgradeCta(root: ParentNode = document.body): void {
  expect(upgradeCtasIn(root)).toEqual([])
}

/**
 * A held-placement test: runs the test, then the rendered check above on whatever it left on screen. Every D11
 * held case uses it (d11-held-placements-guard.test.ts counts them); the not-held contrast cases use plain it.
 */
export function heldIt(name: string, fn: () => unknown, timeout?: number): void {
  it(name, async () => {
    await fn()
    expectNoUpgradeCta()
  }, timeout)
}
