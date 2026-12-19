import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { ITEM_DE_AFTER, POLICY_DE_MISSING_WHY, SEC_DENY_DE } from '../connectAwsCopy'

// The v2 copy says how many actions DevControlDenyExtras denies, and of which kinds (founder, Dec 19). Every
// number comes from the v2 template, so adding or removing a Deny fails here until the copy says so too.
const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen']

type Statement = { Sid: string; Effect: string; Action: string[] }
function denied(): string[] {
  const template = JSON.parse(readFileSync(join(process.cwd(), 'lib/aws/cloudformation/devcontrol-role.v2.template.json'), 'utf8'))
  const policies = template.Resources.DevControlRole.Properties.Policies as { PolicyName: string; PolicyDocument: { Statement: Statement[] } }[]
  const policy = policies.find((p) => p.PolicyName === 'DevControlDenyExtras')!
  expect(policy.PolicyDocument.Statement.every((s) => s.Effect === 'Deny')).toBe(true)
  return policy.PolicyDocument.Statement.flatMap((s) => s.Action)
}
const inService = (...services: string[]) => denied().filter((a) => services.includes(a.split(':')[0])).length

describe('v2 copy: DevControlDenyExtras count and breakdown', () => {
  it('states the number of actions the v2 template denies, in all three strings', () => {
    expect(denied()).toHaveLength(14)
    expect(new Set(denied()).size).toBe(14)
    const count = WORDS[denied().length]
    expect(ITEM_DE_AFTER).toContain(`AWS added ${count} actions to SecurityAudit and ViewOnlyAccess in November and December 2026`)
    expect(SEC_DENY_DE.toLowerCase()).toContain(`${count} actions aws added to securityaudit and viewonlyaccess in november and december 2026`)
    expect(POLICY_DE_MISSING_WHY).toContain(`permissions for ${count} actions it would deny`)
  })

  it('states each group’s size, and the groups add up to the total', () => {
    const stored = inService('airflow-serverless', 'aws-external-anthropic', 'bedrock')
    const wafLogs = inService('apex')
    const billed = inService('access-analyzer')
    const aboveRead = inService('aidevops', 'arc-region-switch')
    expect(stored + wafLogs + billed + aboveRead).toBe(denied().length)
    for (const copy of [ITEM_DE_AFTER, SEC_DENY_DE]) {
      expect(copy).toContain(`: ${WORDS[stored]} reads that can return content you store`)
      expect(copy).toContain(`, ${WORDS[wafLogs]} reads of AWS WAF request-log data, `)
      expect(copy).toContain(`, ${WORDS[billed]} IAM Access Analyzer checks `)
      expect(copy).toContain(`, and ${WORDS[aboveRead]} actions AWS`)
      expect(copy).toContain('above read-only access')
    }
  })
})
