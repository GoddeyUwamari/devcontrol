/**
 * Focused coverage for the Cost Intelligence IA cleanup's /costs/efficiency
 * fix: "Pending efficiency analysis" implied a temporary, in-progress state
 * for every real running resource, when per-resource efficiency analysis
 * was never implemented at all. The copy says so honestly instead of implying
 * it's merely pending.
 *
 * Placeholder-costs PR 2 moved the resource derivations to efficiency-model.ts
 * (F-8: the score is lifecycle state only, cost removed), so both files are
 * read. Same rationale as before: the page is wired to several hooks/services,
 * so this reads the source directly as a structural/copy regression guard.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const source = readFileSync(join(__dirname, '../page.tsx'), 'utf-8') + readFileSync(join(__dirname, '../efficiency-model.ts'), 'utf-8')

describe('/costs/efficiency misleading-copy fix', () => {
  it('no longer claims analysis is "pending" for resources that were never analyzed', () => {
    expect(source).not.toMatch(/Pending efficiency analysis/)
  })

  it('honestly states efficiency analysis is not available', () => {
    expect(source).toMatch(/Efficiency analysis not available/)
  })

  it('the genuinely-different "resource not running" case is unchanged', () => {
    expect(source).toMatch(/Resource not running/)
  })

  it('does not fabricate a savings figure for the unanalyzed case (savings stays null in real mode)', () => {
    expect(source).toMatch(/savings: Object\.prototype\.hasOwnProperty\.call\(savingsByName, name\) \? savingsByName\[name\] : null/)
    expect(source).toMatch(/isDemoActive \? DEMO_WASTEFUL_SAVINGS : \{\}/)
  })

  it('the score is documented as lifecycle state only, not cost and not real utilization data (F-8)', () => {
    expect(source).toMatch(/Efficiency here uses the resource's lifecycle state only/)
    expect(source).toMatch(/Cost is not part of the score/)
    expect(source).not.toMatch(/cost-tier heuristic/)
  })
})
