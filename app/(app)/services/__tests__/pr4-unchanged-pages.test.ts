/**
 * PR-4 founder Q2 proof (condition 3): 2a changes servicesTruth.homeRegionCheck (the Infrastructure chip follows
 * the Services card's home row), and homeRegionCheck also feeds Connect AWS (ConnectedView.tsx:125) and
 * Operational Health (discoveryEvidence.ts:99). Their output, and Security's notCheckedLine, must be exactly what
 * main ac966209 produced for the same input. The baseline JSON was written by pinnedOutputs() on the ac966209
 * sources, for every locked round-4.2 fixture, the 2a ones included.
 *
 * Time zone: the outputs format scan times in the process's default zone ("Last scan finished today, 7:00 AM"),
 * so the file pins TZ=UTC before any module is imported (vi.hoisted runs ahead of the imports below) and puts
 * the machine's zone back afterwards. The times stay part of the comparison; the baseline was recorded under the
 * same pin, so it holds on any machine. Locale needs no pin: every formatter on this path names 'en-US'.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const PINNED_TZ = 'UTC'
const machineTz = vi.hoisted(() => {
  const before = process.env.TZ
  process.env.TZ = 'UTC'
  return before
})
import { readFileSync } from 'fs'
import { join } from 'path'
import { homeRegionCheck } from '../servicesTruth'
import { homeExplorerGap } from '../coverage'
import { PIN_FIXTURES, pinnedOutputs } from './pr4-unchanged-pages'

const BASELINE = JSON.parse(readFileSync(join(process.cwd(), 'app/(app)/services/__tests__/__fixtures__/pr4-unchanged-pages.baseline.json'), 'utf8')) as Record<string, unknown>

describe('PR-4: Connect AWS, Operational Health and Security are unchanged (baseline from main ac966209)', () => {
  beforeAll(() => {
    // The pin took: Date and Intl both format in UTC, whatever zone the machine is in.
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(PINNED_TZ)
    expect(new Date('2026-12-14T13:30:00Z').getTimezoneOffset()).toBe(0)
  })

  afterAll(() => {
    if (machineTz === undefined) delete process.env.TZ
    else process.env.TZ = machineTz
  })

  it('the baseline covers every pinned fixture', () => {
    expect(Object.keys(BASELINE).sort()).toEqual(Object.keys(PIN_FIXTURES).sort())
  })

  it.each(Object.keys(PIN_FIXTURES))('fixture %s: same output as before PR-4', (key) => {
    // JSON round trip: the baseline is JSON (undefined keys dropped, as when it was written).
    expect(JSON.parse(JSON.stringify(pinnedOutputs(PIN_FIXTURES[key])))).toEqual(BASELINE[key])
  })

  it('the proof is not vacuous: 2a does change the shared home check for exactly 4a, 4b, 4c, 4f, 4g, 4i', () => {
    const fired = Object.entries(PIN_FIXTURES).filter(([, c]) => homeExplorerGap(c) !== null).map(([k]) => k).sort()
    expect(fired).toEqual(['4a', '4b', '4c', '4f', '4g', '4i'])
    for (const k of fired) expect(homeRegionCheck(PIN_FIXTURES[k])).toEqual({ kind: 'partial', label: 'Partly checked' })
    for (const k of ['4h', '4h-2']) expect(homeRegionCheck(PIN_FIXTURES[k])?.kind).toBe(k === '4h' ? 'checked' : 'partial')
  })
})
