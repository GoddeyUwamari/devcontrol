/**
 * No AI anywhere in spend-anomaly detection, severity, grouping, withdrawal or
 * resolution (founder ruling, Anomalies PR-1). The runtime import graph of
 * every spend-anomaly module is walked with the TypeScript parser (relative
 * imports followed; `import type` and type-only specifiers are erased at
 * compile time and skipped) and must reach no AI module and no AI package.
 */
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';

const SRC = path.join(__dirname, '../../..');
const ENTRY_POINTS = [
  'config/cost-anomalies.ts',
  'services/cost-anomalies/rule.ts',
  'services/cost-anomalies/series.ts',
  'services/cost-anomalies/credit-evidence.ts',
  'services/cost-anomalies/detector.ts',
  'services/cost-anomalies/piggyback.ts',
  'repositories/cost-anomalies.repository.ts',
  'jobs/cost-anomaly-daily.job.ts',
  'routes/cost-anomalies.routes.ts',
];

/** An AI module: services/ai/**, anything named for a model, an AI service or AI text. */
const AI_MODULE = /(^|\/)ai\/|(^|\/)ai-|anthropic|openai|bedrock|claude|llm|model-client|model-response|anomaly-ai|ai-insights|nl-query|insight/i;
const AI_PACKAGE = /^(@anthropic-ai\/|openai$|@aws-sdk\/client-bedrock|langchain|@langchain\/)/;

/** Runtime module specifiers of a file (type-only imports and exports skipped). */
function runtimeImports(source: string): string[] {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const typeOnly = clause?.isTypeOnly
        || (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((e) => e.isTypeOnly));
      if (!typeOnly) out.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && !node.isTypeOnly) {
      out.push((node.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      out.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

function resolve(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [`${base}.ts`, path.join(base, 'index.ts'), base]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function reachable(entries: string[]): { modules: Set<string>; packages: Set<string>; unresolved: string[] } {
  const modules = new Set<string>();
  const packages = new Set<string>();
  const unresolved: string[] = [];
  const queue = entries.map((e) => path.join(SRC, e));
  while (queue.length) {
    const file = queue.pop() as string;
    if (modules.has(file)) continue;
    modules.add(file);
    for (const spec of runtimeImports(fs.readFileSync(file, 'utf8'))) {
      if (spec.startsWith('.')) {
        const target = resolve(file, spec);
        if (target === null) unresolved.push(`${path.relative(SRC, file)} -> ${spec}`);
        else if (target.endsWith('.ts')) queue.push(target);
      } else {
        packages.add(spec);
      }
    }
  }
  return { modules, packages, unresolved };
}

describe('no AI import is reachable from the spend-anomaly path', () => {
  const graph = reachable(ENTRY_POINTS);
  const rel = [...graph.modules].map((f) => path.relative(SRC, f).split(path.sep).join('/')).sort();

  it('the walk covers the whole path (rule, detector, job, routes, the shared Cost Explorer service)', () => {
    expect(graph.unresolved).toEqual([]);
    for (const m of [...ENTRY_POINTS, 'services/aws-cost.service.ts', 'middleware/subscription.middleware.ts']) expect(rel).toContain(m);
  });

  it('no reachable module is an AI module', () => {
    expect(rel.filter((m) => AI_MODULE.test(m))).toEqual([]);
  });

  it('no reachable package is an AI package', () => {
    expect([...graph.packages].filter((p) => AI_PACKAGE.test(p))).toEqual([]);
  });

  it('the guard itself: it sees a runtime AI import, and ignores type-only ones', () => {
    expect(runtimeImports("import { x } from './ai/model-client';")).toEqual(['./ai/model-client']);
    expect(runtimeImports("import Anthropic from '@anthropic-ai/sdk';")).toEqual(['@anthropic-ai/sdk']);
    expect(runtimeImports("const m = require('../anomaly-ai.service');")).toEqual(['../anomaly-ai.service']);
    expect(runtimeImports("const m = await import('../ai/x');")).toEqual(['../ai/x']);
    expect(runtimeImports("import type { X } from './ai/model-client';")).toEqual([]);
    expect(runtimeImports("import { type X, type Y } from './ai-context-contract';")).toEqual([]);
    expect(runtimeImports("export { a } from './ai/b';")).toEqual(['./ai/b']);
    expect(AI_MODULE.test('services/anomaly-ai.service.ts')).toBe(true);
    expect(AI_MODULE.test('services/ai/model-client.ts')).toBe(true);
    expect(AI_MODULE.test('services/ai-insights.service.ts')).toBe(true);
    expect(AI_MODULE.test('services/cost-anomalies/detector.ts')).toBe(false);
    expect(AI_PACKAGE.test('@anthropic-ai/sdk')).toBe(true);
  });
});
