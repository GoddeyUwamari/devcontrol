import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The page once showed a fixed "AI anomaly detected ... spike in IAM policy changes" alert whenever an
// entry's action contained "delete". Nothing analyzes these entries, so the page must not say so.
const source = readFileSync(join(process.cwd(), 'app/(app)/audit-logs/page.tsx'), 'utf8')

describe('the audit page makes no claim that entries were analyzed', () => {
  it.each(['AI anomaly', 'AI-detected', 'Unusual spike', 'outside normal usage', 'Suspicious events'])('never says "%s"', (text) => {
    expect(source).not.toContain(text)
  })

  it('counts deletions and failures in the entries shown, not over a period', () => {
    expect(source).toMatch(/label: 'Deletions',\s+value: hasLogs \? deletionCount\s+: '—', sub: 'In the entries shown'/)
    expect(source).toMatch(/label: 'Failed actions',\s+value: hasLogs \? failedCount\s+: '—', sub: 'In the entries shown'/)
  })
})
