/**
 * C4b-on ON-2: no read of cost findings can skip the plan predicate, and no cost row can be
 * answered without the public mapper. Reads the source: a new SQL site that reads
 * cost_recommendations or cost_finding_detections must AND visibleCostFindingSql, or be added
 * below with the reason it may see every row.
 */
import { readFileSync, readdirSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '..', '..');
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  if (entry.isDirectory()) return entry.name === '__tests__' ? [] : files(join(dir, entry.name));
  return entry.name.endsWith('.ts') ? [join(dir, entry.name)] : [];
});

/** Sites that may read every row: file, a fragment unique to the statement, and why. */
const ALLOWED: Array<[string, string, string]> = [
  ['metrics/index.ts', 'COALESCE(SUM(potential_savings) FILTER (', 'Prometheus: internal, all organizations (plan §5, S14)'],
  ['repositories/cost-recommendations.repository.ts', "issue = $2 AND status = 'ACTIVE'`", 'reconciliation: what this scan is about to replace'],
  ['repositories/cost-recommendations.repository.ts', 'SELECT resource_id, aws_region, status', 'reconciliation: the decisions that suppress a finding'],
  ['repositories/cost-recommendations.repository.ts', 'SELECT id, resource_id, issue, aws_region, status, created_at, metadata', "reconciliation: this account's rows of the EC2 instances a scan found (ON-6)"],
  ['repositories/cost-recommendations.repository.ts', 'SELECT 1 FROM cost_recommendations', 'reconciliation: suppression inside the insert'],
  ['repositories/cost-recommendations.repository.ts', 'DELETE FROM cost_recommendations', 'writers: reconcile, RI replace, and delete() after its own guarded SELECT'],
  ['repositories/cost-recommendations.repository.ts', 'SELECT id, status, updated_at, resource_type', 'reopen(): after its guarded target SELECT'],
  ['repositories/cost-recommendations.repository.ts', "AND resource_id = $2 AND issue = $3 AND status = 'ACTIVE'`", 'reopen(): after its guarded target SELECT'],
  ['repositories/cost-recommendations.repository.ts', 'FROM cost_finding_detections', 'getHiddenFindings() and reopen(): used only for decisions the predicate let through'],
  ['repositories/cost-recommendations.repository.ts', 'SELECT 1 AS hidden FROM cost_recommendations', 'hasOpenPlanGatedFindings(): yes or no for the downgrade line (founder ruling 9, ON-7)'],
  ['services/home-region.service.ts', 'DELETE FROM cost_recommendations', 'writer: the home region change; its answer is filtered by isVisibleCostIssue'],
  ['services/remediation.service.ts', 'SELECT resource_id, aws_region FROM cost_recommendations', "a workflow's own region binding; the routes refuse a hidden id first"],
  ['services/remediation.service.ts', 'SELECT resource_id FROM cost_recommendations', "whether a workflow's own finding is in the account in use (M8 V1-B, D4): refuses or proceeds, never shown"],
  ['repositories/remediation-approvals.repository.ts', 'SELECT id, resource_id, resource_type, issue, status, metadata, aws_region', 'approvals: judges Idle Instance findings only, before anything of the row is used; a gated issue is refused'],
  ['services/stop-instance-eligibility.ts', 'SELECT id, resource_id, resource_type, issue, status, metadata', 'judges Idle Instance findings only; a gated issue is refused'],
];

/** Each SQL text (template or string literal) that reads one of the tables. */
function sites(): Array<{ file: string; sql: string }> {
  return files(SRC).flatMap((path) => {
    const source = readFileSync(path, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
    return [...source.matchAll(/\b(FROM|JOIN)\s+(cost_recommendations|cost_finding_detections)\b/g)].map((match) => {
      const start = Math.max(source.lastIndexOf('`', match.index), source.lastIndexOf("query('", match.index));
      const end = source.indexOf('`', match.index);
      return { file: relative(SRC, path), sql: source.slice(start, end + 1) };
    });
  });
}

describe('every read of cost findings', () => {
  it('ANDs the plan predicate, or is a listed exception', () => {
    const all = sites();
    expect(all.length).toBeGreaterThanOrEqual(28);
    const unguarded = all.filter(({ file, sql }) =>
      !/\$\{visible\}|\$\{visibleCostFindingSql\(rightsizingVisible(, '\w+')?\)\}/.test(sql)
      && !ALLOWED.some(([allowedFile, fragment]) => allowedFile === file && sql.includes(fragment)));
    expect(unguarded).toEqual([]);
  });

  it('every exception still names a statement that exists', () => {
    const all = sites();
    expect(ALLOWED.filter(([file, fragment]) => !all.some((site) => site.file === file && site.sql.includes(fragment)))).toEqual([]);
  });

  it('`visible` is always the organization\'s own answer', () => {
    for (const path of files(SRC)) {
      const source = readFileSync(path, 'utf8');
      for (const [line] of source.matchAll(/^.*const visible = .*$/gm)) {
        if (line.includes('visibleCostFindingSql') || /cost-recommendations\.repository|providers\/cost/.test(path)) {
          expect(line.trim()).toMatch(/^const visible = visibleCostFindingSql\(await rightsizingVisibleFor\(organizationId\)(, 'cr')?\);$/);
        }
      }
    }
  });
});

describe('every cost row in a response', () => {
  it('goes through the public mapper', () => {
    const controller = readFileSync(join(SRC, 'controllers/cost-recommendations.controller.ts'), 'utf8');
    // The rows the repository returns, and what is done with each in a response.
    for (const raw of [/\bdata: (recommendations|recommendation|updated)\b/, /\brecommendation: (result\.recommendation|resolved)\b/, /[{,]\s*(recommendations?|updated|resolved)\s*[,}]\s*;?\s*$/m]) {
      expect(controller).not.toMatch(raw);
    }
    expect(controller.match(/await toPublicCostFindings?\(organizationId, /g)).toHaveLength(6);
  });

  it('the row-returning repository methods have no other caller that could answer with a raw row', () => {
    const callers = files(SRC).flatMap((path) => {
      const source = readFileSync(path, 'utf8');
      return /new CostRecommendationsRepository\(/.test(source) && !path.endsWith('cost-recommendations.repository.ts') ? [relative(SRC, path)] : [];
    }).sort();
    // Beside the controller: the weekly summary, AI basis, health and discovery read figures only;
    // the remediation route reads a row to check it and never returns it.
    expect(callers).toEqual([
      'controllers/cost-recommendations.controller.ts',
      'repositories/weekly-summary.repository.ts',
      'routes/remediation.routes.ts',
      'services/ai/evidence/basis.ts',
      'services/awsResourceDiscovery.ts',
      'services/system-intelligence.service.ts',
    ]);
  });
});
