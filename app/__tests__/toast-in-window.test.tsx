import { readFileSync } from 'fs'
import { join } from 'path'
import { act, render, screen } from '@testing-library/react'
import postcss, { type AtRule, type Rule } from 'postcss'
import { Toaster, toast } from 'sonner'
import { afterEach, describe, expect, it } from 'vitest'

// Sonner's message list is position: fixed. A rule that gives any element around it containment, a transform,
// a filter and so on places the list against that element instead of the window, and on a page taller than the
// window every message is then out of sight (3b-1). jsdom has no layout, so this checks the cause: no such rule
// in app/globals.css matches an element around the list.
const css = postcss.parse(readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8'))
const TRAPS_FIXED: Record<string, RegExp> = {
  contain: /layout|paint|strict|content/,
  transform: /^(?!none)/,
  translate: /^(?!none)/,
  rotate: /^(?!none)/,
  scale: /^(?!none)/,
  perspective: /^(?!none)/,
  filter: /^(?!none)/,
  'backdrop-filter': /^(?!none)/,
  'will-change': /transform|perspective|filter/,
  'container-type': /size/,
  'content-visibility': /auto|hidden/,
}
const trapping: Rule[] = []
css.walkDecls((decl) => {
  const rule = decl.parent as Rule
  const inKeyframes = rule.parent?.type === 'atrule' && /keyframes$/.test((rule.parent as AtRule).name)
  if (TRAPS_FIXED[decl.prop]?.test(decl.value) && rule.type === 'rule' && !inKeyframes) trapping.push(rule)
})
const trappedBy = (element: Element) =>
  trapping.filter((rule) => element.matches(rule.selector)).map((rule) => rule.selector)

afterEach(() => act(() => { toast.dismiss() }))

describe('pop-up messages stay inside the window', () => {
  it('no rule in globals.css makes an element around the message list its frame', async () => {
    render(<Toaster />)
    act(() => { toast('Saved') })
    await screen.findByText('Saved')
    const list = document.querySelector('[data-sonner-toaster]')!
    const around: Element[] = []
    for (let element = list.parentElement; element; element = element.parentElement) around.push(element)
    // The element the rule was about, still announced.
    expect(around[0]).toHaveAttribute('aria-live', 'polite')
    for (const element of around) expect(trappedBy(element), element.tagName).toEqual([])
  })

  it('other live regions keep their containment', () => {
    render(<p aria-live="polite">3 results</p>)
    expect(trappedBy(screen.getByText('3 results'))).toHaveLength(1)
  })
})
