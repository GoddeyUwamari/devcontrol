/**
 * Custom anomaly rules are stored but not evaluated (their metrics were read
 * from AWS tags, not measured data -- see backend
 * custom-anomaly-rules.service.ts). Every place that lists rules must say so,
 * so an enabled rule is never mistaken for active monitoring.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

const rulesPageSource = readFileSync(join(__dirname, '../rules/page.tsx'), 'utf8')
// Anomalies PR-2: today's page, with its rules section, is LegacyAnomaliesPage (shown while detection is off).
const anomaliesPageSource = readFileSync(join(__dirname, '../LegacyAnomaliesPage.tsx'), 'utf8')
const newPageSources = ['../page.tsx', '../components/AnomaliesView.tsx'].map((f) => readFileSync(join(__dirname, f), 'utf8'))

describe('custom rule lists label rules as not currently evaluated', () => {
  it('/anomalies/rules labels every listed rule (PR-2: saved rules are listed as "not run")', () => {
    const at = rulesPageSource.indexOf('{rules.map((rule) =>')
    expect(at).toBeGreaterThan(-1)
    expect(rulesPageSource.slice(at)).toMatch(/\{conditionLabel\(rule\)\} · not run/)
    expect(rulesPageSource).toContain('Saved rules · not run')
  })

  it('/anomalies labels every listed rule', () => {
    const row = anomaliesPageSource.slice(anomaliesPageSource.indexOf('{rules.map(rule =>'))
    expect(row).toMatch(/Not currently evaluated/)
  })

  it('the new /anomalies page lists no custom rules', () => {
    for (const src of newPageSources) expect(src).not.toMatch(/rules\.map|customAnomalyRulesService/)
  })
})
