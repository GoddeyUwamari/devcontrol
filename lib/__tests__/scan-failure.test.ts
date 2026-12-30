/** What a failed scan says (PR-P2b, F1-F5). */
import * as fs from 'fs'
import * as path from 'path'
import { describe, expect, it } from 'vitest'
import { SCAN_DIDNT_FINISH_TEXT, incompleteScanText, scanFailureText } from '../scan-failure'

const answered = (data: unknown) => Object.assign(new Error('Request failed with status code 500'), { response: { status: 500, data } })

describe('scanFailureText', () => {
  it("is the server's own text when it sent one", () => {
    const text = 'AWS is limiting requests right now. This is temporary. Wait a few minutes, then try again. Reference: DC-BCDFGHJKLMNP.'
    expect(scanFailureText(answered({ success: false, code: 'throttled', error: text }))).toBe(text)
  })
  it.each([
    ['no answer', new Error('Network Error')],
    ["the HTTP client's own text", new Error('Request failed with status code 500')],
    ['an empty body', answered(undefined)],
    ['a page of HTML', answered('<html>504</html>')],
    ['a body without a text', answered({ success: false })],
    ['a code, not a sentence', answered({ error: 'aws_not_connected' })],
    ['a text that is not one', answered({ error: { message: 'x y' } })],
    ['nothing', undefined],
  ])('%s: the approved line (T11), never about the connection', (_label, error) => {
    expect(scanFailureText(error)).toBe("The scan didn't finish. Try again in a few minutes.")
    expect(SCAN_DIDNT_FINISH_TEXT).not.toMatch(/connect/i)
  })
  it('every page that starts a scan uses it', () => {
    for (const page of ['security/page.tsx', 'security/overview/SecurityOverviewV2.tsx', 'infrastructure/page.tsx', 'infrastructure/overview/InfrastructureOverviewV2.tsx', 'services/page.tsx']) {
      expect(fs.readFileSync(path.join(__dirname, '../../app/(app)', page), 'utf8')).toMatch(/scanFailureText\((error|err)\)/)
    }
  })
})

describe('incompleteScanText (M1): a scan that finished without every step', () => {
  const note = "Some discovery steps didn't complete, so these results may be incomplete. Run discovery again. Reference: DC-BCDFGHJKLMNP."
  it("is the server's own note, and nothing when every step completed", () => {
    expect(incompleteScanText({ errors: [note] })).toBe(note)
    for (const errors of [[], undefined, null]) expect(incompleteScanText({ errors })).toBeNull()
  })
  it('every page that starts a scan shows it instead of its success message', () => {
    for (const page of ['security/page.tsx', 'security/overview/SecurityOverviewV2.tsx', 'infrastructure/page.tsx', 'infrastructure/overview/InfrastructureOverviewV2.tsx', 'services/page.tsx']) {
      expect(fs.readFileSync(path.join(__dirname, '../../app/(app)', page), 'utf8')).toMatch(/const incomplete = incompleteScanText\(result\)\n\s+if \(incomplete\) toast\.warning\(incomplete\)\n\s+else /)
    }
  })
})
