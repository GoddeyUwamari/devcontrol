import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { ITEM_CO_AFTER } from '../connectAwsCopy'

// The v2 setup copy names how many Compute Optimizer reads the v2 template allows (founder, Dec 14).
const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
function allowActions(node: unknown): string[] | null {
  if (!node || typeof node !== 'object') return null
  const n = node as Record<string, unknown>
  if (n.Sid === 'DevControlComputeOptimizerRead' && n.Effect === 'Allow') return ([] as string[]).concat(n.Action as string | string[])
  for (const v of Object.values(n)) { const r = allowActions(v); if (r) return r }
  return null
}

describe('v2 setup copy: Compute Optimizer read count', () => {
  it('states the number of reads the v2 template allows', () => {
    const template = JSON.parse(readFileSync(join(process.cwd(), 'lib/aws/cloudformation/devcontrol-role.v2.template.json'), 'utf8'))
    const actions = allowActions(template)
    expect(actions).toHaveLength(5)
    expect(ITEM_CO_AFTER).toContain(`It allows ${WORDS[actions!.length]} reads from AWS Compute Optimizer`)
  })
})
