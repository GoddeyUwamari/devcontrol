/**
 * The frontend's SERVICE label map is a copy of the backend's
 * (aws-cost.service.ts SERVICE_DISPLAY_NAMES): the two must stay equal, so a
 * service never has one name on the Costs pages and another on Anomalies.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { SERVICE_DISPLAY_NAMES, serviceLabel } from '../aws-service-names'

function backendMap(): Record<string, string> {
  const src = readFileSync(join(process.cwd(), 'backend/src/services/aws-cost.service.ts'), 'utf8')
  const body = /const SERVICE_DISPLAY_NAMES: Record<string, string> = \{([\s\S]*?)\n\}/.exec(src)?.[1]
  if (!body) throw new Error('backend SERVICE_DISPLAY_NAMES not found')
  const out: Record<string, string> = {}
  for (const m of body.matchAll(/^\s*'([^']+)':\s*'([^']+)',?\s*$/gm)) out[m[1]] = m[2]
  return out
}

describe('AWS service labels', () => {
  it('equal the backend map, entry for entry', () => {
    const backend = backendMap()
    expect(Object.keys(backend).length).toBeGreaterThan(30)
    expect(SERVICE_DISPLAY_NAMES).toEqual(backend)
  })

  it('unmapped names follow the backend rule', () => {
    expect(serviceLabel('Amazon Elastic Compute Cloud - Compute')).toBe('EC2')
    expect(serviceLabel('Amazon Bedrock')).toBe('Bedrock')
    expect(serviceLabel('Tax')).toBe('Tax')
    expect(serviceLabel('AWS ')).toBe('Unknown')
    expect(serviceLabel('Amazon A Very Long Service Name That Goes On')).toBe('A Very Long Service Name Th…')
  })
})
