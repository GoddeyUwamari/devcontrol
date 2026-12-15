/**
 * Multi-region PR-6a (plan §3): the plan-count rule has one home, so no count site grows
 * its own copy that could drift from it.
 *
 *   G1. The default-VPC test on a row's metadata (`metadata->'is_default'`, T5) is written
 *       into SQL only by repositories/plan-count.repository.ts.
 *   G2. The default-VPC proof keys (`is_default_source`, `is_default_checked_at`) are
 *       written only by the discovery upsert (services/awsResourceDiscovery.ts), the one
 *       writer of the ec2:DescribeVpcs evidence (D1, FD-3).
 *   G3. The plan type lists every billing-hold and not-on-plan type literal comes from
 *       (TIER_RESOURCE_TYPES) are read only by their definition, the plan-count helper and
 *       discovery (which already read them for the types a plan scans).
 *   G4. A row's `not_counted_reason`, and the reason values 'billing_hold' and
 *       'default_vpc', appear only in the helper and in the Services list that returns
 *       them. 'not_on_plan' is checked the same way, except in
 *       services/cost-anomalies/detection-state.ts, where it is an unrelated
 *       AnomalyDetectionState value (cost anomaly detection not on the plan).
 *
 * Non-test backend source only, read with comments removed (the TypeScript printer), so a
 * doc comment that quotes a rule is not a copy of it. Each allowed file must still hold
 * its pattern, so a rename cannot leave the guard checking nothing.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.join(__dirname, '..');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'node_modules' ? [] : sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.(test|spec|d)\.ts$/.test(entry.name) ? [full] : [];
  });
}

const printer = ts.createPrinter({ removeComments: true });
/** Each non-test source file's code, comments removed, keyed by its path under src/. */
const CODE: ReadonlyMap<string, string> = new Map(
  sourceFiles(SRC).map((file) => {
    const sourceFile = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    return [path.relative(SRC, file).split(path.sep).join('/'), printer.printFile(sourceFile)] as const;
  })
);

const HELPER = 'repositories/plan-count.repository.ts';
const DISCOVERY = 'services/awsResourceDiscovery.ts';
const PLAN_TYPES_DEFINITION = 'config/plan-resource-types.ts';
const SERVICES_LIST = 'routes/services.routes.ts';
const ANOMALY_STATE = 'services/cost-anomalies/detection-state.ts';

const RULES: ReadonlyArray<{ name: string; pattern: RegExp; allowed: readonly string[]; mustHold: readonly string[] }> = [
  { name: "G1 SQL metadata->'is_default'", pattern: /->>?\s*'is_default'/, allowed: [HELPER], mustHold: [HELPER] },
  { name: 'G2 default-VPC proof keys', pattern: /\bis_default_(source|checked_at)\b/, allowed: [DISCOVERY], mustHold: [DISCOVERY] },
  {
    name: 'G3 TIER_RESOURCE_TYPES',
    pattern: /\bTIER_RESOURCE_TYPES\b/,
    allowed: [PLAN_TYPES_DEFINITION, HELPER, DISCOVERY],
    mustHold: [PLAN_TYPES_DEFINITION, HELPER, DISCOVERY],
  },
  { name: 'G4 not_counted_reason', pattern: /\bnot_counted_reason\b/, allowed: [SERVICES_LIST], mustHold: [SERVICES_LIST] },
  { name: "G4 'billing_hold'", pattern: /['"`]billing_hold['"`]/, allowed: [HELPER, SERVICES_LIST], mustHold: [HELPER, SERVICES_LIST] },
  { name: "G4 'not_on_plan'", pattern: /['"`]not_on_plan['"`]/, allowed: [HELPER, SERVICES_LIST, ANOMALY_STATE], mustHold: [HELPER, SERVICES_LIST] },
  { name: "G4 'default_vpc'", pattern: /['"`]default_vpc['"`]/, allowed: [HELPER], mustHold: [HELPER] },
];

describe('PR-6a: the plan-count rule has one home (plan §3)', () => {
  it('reads a real source tree', () => {
    expect(CODE.size).toBeGreaterThan(100);
    expect(CODE.has(HELPER)).toBe(true);
  });

  it('comments are removed before matching (a doc comment quoting the rule is not a copy)', () => {
    const quoted = "/** metadata->'is_default' */ export const x = 1;";
    const printed = printer.printFile(ts.createSourceFile('q.ts', quoted, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS));
    expect(RULES[0].pattern.test(quoted)).toBe(true);
    expect(RULES[0].pattern.test(printed)).toBe(false);
  });

  it.each(RULES.map((rule) => [rule.name, rule] as const))('%s appears only where it belongs', (_name, rule) => {
    const found = [...CODE].filter(([, code]) => rule.pattern.test(code)).map(([file]) => file).sort();
    expect(found.filter((file) => !rule.allowed.includes(file))).toEqual([]);
    for (const file of rule.mustHold) expect(found).toContain(file);
  });
});
