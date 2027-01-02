/**
 * The pricing line "N automated savings checks across …" (catalog id
 * savings-checks) states exactly the rules the server implements: their number
 * and their services, from backend/src/config/optimization-rules.ts. When a
 * rule is added, retired or planned again, this fails until the line is right.
 */
import { it, expect } from 'vitest'
import { feature } from '../plan-catalog'
import { getImplementedOptimizationRules, serviceDisplayName } from '../../../backend/src/config/optimization-rules'

it('savings-checks states the number and the services of the implemented rules', () => {
  const { label } = feature('savings-checks')
  const match = /^(\d+) automated savings checks across (.+)$/.exec(label)
  expect(match, `unexpected wording: ${label}`).not.toBeNull()

  const implemented = getImplementedOptimizationRules()
  const services = [...new Set(implemented.map((rule) => serviceDisplayName(rule.service)))]
  expect(Number(match![1])).toBe(implemented.length)
  // Sorted, not de-duplicated: a service named twice fails too.
  expect(match![2].split(/, | and /).sort()).toEqual(services.sort())
})
