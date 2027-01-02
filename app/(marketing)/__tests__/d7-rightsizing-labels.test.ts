/**
 * D-7 guard: DevControl makes no rightsizing recommendations today (the EC2
 * rule is `planned` and gated off; review-logs/compute-optimizer/
 * d7-rightsizing-stage-a.md §2). So every customer-visible mention of
 * rightsizing must say "coming soon" or "planned" in the same sentence.
 *
 * Scope (the pages D-7 Stage A covered): every source file under
 * app/(marketing)/ (costFeatures.ts and docs/page.tsx included), plus
 * app/(app)/ai-reports/page.tsx. Files are read from disk, not from git, so a
 * new untracked page is scanned too.
 *
 * A "sentence" is the text around a match, cut at a string quote, a JSX tag
 * edge (< >), a brace, or a full stop / ! / ? followed by whitespace. Cutting
 * can only shorten a sentence, so a mis-cut fails the test; it cannot hide an
 * unlabelled claim.
 *
 * Settled items pass as they are: pricing "(rightsizing coming soon)"
 * carries the label in its sentence. The plan-catalog badge
 * (lib/plan/plan-catalog.ts) and the /cost-optimization planned rules
 * (backend/src/config/optimization-rules.ts) are outside this scan's scope.
 */
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = join(__dirname, '..', '..', '..')
const MATCH = /right[- ]?si(z|ze|zing)|rightsiz/gi
const LABEL = /coming soon|planned/i

/**
 * Sentences allowed without a label. Each one names its file and the exact
 * sentence, and must still be found (a stale entry fails), so the list cannot
 * grow silently or outlive the text it excuses.
 */
const ALLOWLIST: readonly { file: string; sentence: string; reason: string }[] = [
  {
    file: 'app/(marketing)/changelog/page.tsx',
    sentence: 'Automated rightsizing suggestions for EC2 and RDS instances.',
    reason: 'Historical release note (v3.2.0), kept as written; the next sentence of the same entry is the correction saying it was not part of the release and is planned (checked below).',
  },
  {
    file: 'app/(marketing)/community/page.tsx',
    sentence: 'Share savings wins, ask for advice on rightsizing and Reserved Instances',
    reason: 'A community channel topic, not a DevControl capability claim (Stage A T1).',
  },
  {
    file: 'app/(marketing)/solutions/mid-market/data/midMarketQuickWins.ts',
    sentence: 'Mid-market teams typically find $15-40K in monthly savings through rightsizing and unused resource elimination.',
    reason: 'Not rendered: mid-market/page.tsx shows only `value` and `label` of these items, not this field (Stage A §6). Backlog, not D-7.',
  },
  {
    file: 'app/(marketing)/solutions/startups/data/startupFAQs.ts',
    sentence: 'Our AI analyzes your resource utilization patterns and identifies rightsizing opportunities, unused resources, and Reserved Instance recommendations.',
    reason: 'Not imported by any page (Stage A §6). Backlog, not D-7.',
  },
  {
    file: 'app/(marketing)/solutions/startups/data/startupValueCards.ts',
    sentence: 'Right-size resources automatically.',
    reason: 'Not imported by any page (Stage A §6). Backlog, not D-7.',
  },
]

const SOURCE = /\.(ts|tsx)$/
const isTestPath = (rel: string) => rel.split(sep).includes('__tests__') || /\.test\.(ts|tsx)$/.test(rel)

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

const SCANNED: readonly string[] = [
  ...walk(join(ROOT, 'app', '(marketing)')).map((p) => relative(ROOT, p)).filter((rel) => SOURCE.test(rel) && !isTestPath(rel)),
  join('app', '(app)', 'ai-reports', 'page.tsx'),
].map((rel) => rel.split(sep).join('/')).sort()

const isBoundary = (ch: string) => `'"\`<>{}`.includes(ch)
const isStop = (text: string, i: number) => '.!?'.includes(text[i]) && (i + 1 >= text.length || /\s/.test(text[i + 1]))

/** The sentence around [start, end): see the header for the cut rules. Includes the closing full stop. */
function sentenceAround(text: string, start: number, end: number): string {
  let from = start
  while (from > 0 && !(isBoundary(text[from - 1]) && text[from - 2] !== '\\') && !isStop(text, from - 1)) from--
  let to = end
  while (to < text.length && !(isBoundary(text[to]) && text[to - 1] !== '\\') && !isStop(text, to)) to++
  if (to < text.length && isStop(text, to)) to++
  return text.slice(from, to).replace(/\s+/g, ' ').trim()
}

interface Hit { file: string; line: number; sentence: string }

function scan(file: string, text: string): Hit[] {
  const hits: Hit[] = []
  for (const m of text.matchAll(MATCH)) {
    const index = m.index!
    hits.push({ file, line: text.slice(0, index).split('\n').length, sentence: sentenceAround(text, index, index + m[0].length) })
  }
  return hits
}

const allowed = (hit: Hit) => ALLOWLIST.some((a) => a.file === hit.file && a.sentence === hit.sentence)

describe('D-7: every rightsizing mention on customer pages is labelled', () => {
  const hits = SCANNED.flatMap((file) => scan(file, readFileSync(join(ROOT, file), 'utf8')))

  it('scans the Stage A pages (and finds the labelled mentions, so the scan is not empty)', () => {
    for (const file of [
      'app/(marketing)/solutions/cost-optimization/data/costFeatures.ts',
      'app/(marketing)/docs/page.tsx',
      'app/(app)/ai-reports/page.tsx',
      'app/(marketing)/platform/costs/page.tsx',
      'app/(marketing)/solutions/cost-optimization/page.tsx',
      'app/(marketing)/pricing/page.tsx',
      'app/(marketing)/tour/page.tsx',
    ]) expect(SCANNED).toContain(file)
    // 20 today: 15 labelled (D-7 B1, B2, B4–B12, the B13 correction, B14, B17; pricing) + 5 allowlisted.
    // (B3 "resize" does not match the pattern.)
    expect(hits.length).toBeGreaterThanOrEqual(20)
  })

  it('no unlabelled rightsizing sentence, outside the allowlist', () => {
    const bad = hits.filter((hit) => !LABEL.test(hit.sentence) && !allowed(hit))
    expect(bad.map((h) => `${h.file}:${h.line}: ${h.sentence}`)).toEqual([])
  })

  it('every allowlist entry still matches a sentence (no stale entries)', () => {
    for (const entry of ALLOWLIST) {
      expect(hits.some((hit) => hit.file === entry.file && hit.sentence === entry.sentence), `${entry.file}: ${entry.sentence}`).toBe(true)
    }
  })

  it('the changelog entry keeps its correction next to the original line', () => {
    const source = readFileSync(join(ROOT, 'app/(marketing)/changelog/page.tsx'), 'utf8')
    expect(source).toContain(
      "text: 'Automated rightsizing suggestions for EC2 and RDS instances. Correction (2026-12-14): automated rightsizing suggestions for EC2 and RDS instances were not part of this release; they are planned.'",
    )
  })

  it('the settled pricing line passes as it is', () => {
    expect(hits).toContainEqual(expect.objectContaining({
      file: 'app/(marketing)/pricing/page.tsx',
      sentence: 'Automated cost checks across EC2, EBS, RDS, S3, Lambda, DynamoDB, NAT Gateway, EKS and CloudWatch (rightsizing coming soon)',
    }))
  })
})
